import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { zipSync } from 'fflate'
import { vendor } from '../dist/vendor.js'
import { validateConfig } from '../dist/config.js'
import { extractArchive, globToRegExp } from '../dist/archive.js'
import { fixture } from './helpers.mjs'

for (const key of ['CI', 'RDS_NON_INTERACTIVE', 'GITHUB_TOKEN']) delete process.env[key]

const sha = value => createHash('sha256').update(value).digest('hex')
/** A minimal ustar writer for tests: [{ name, data, mode, type }] -> .tar.gz bytes. */
function tarGz(entries) {
  const blocks = []
  for (const { name, data = '', mode = 0o644, type = '0' } of entries) {
    const body = Buffer.from(data), header = Buffer.alloc(512)
    header.write(name.slice(0, 100), 0); header.write(mode.toString(8).padStart(7, '0') + '\0', 100)
    header.write('0000000\0', 108); header.write('0000000\0', 116)
    header.write(body.length.toString(8).padStart(11, '0') + '\0', 124); header.write('00000000000\0', 136)
    header.fill(32, 148, 156); header.write(type, 156); header.write('ustar\0', 257); header.write('00', 263)
    let sum = 0; for (const byte of header) sum += byte
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}
function web(pages) {
  const requests = []
  const fetcher = async (url, options = {}) => {
    requests.push({ url, headers: options.headers })
    const page = pages[url]
    if (page === undefined) return new Response('nope', { status: 404 })
    if (typeof page === 'object' && page.location) return new Response(null, { status: 302, headers: { location: page.location } })
    return new Response(page, { status: 200 })
  }
  return { fetcher, requests, pages }
}
const read = (f, path) => readFile(join(f.root, path), 'utf8')
const lock = async f => JSON.parse(await read(f, 'vendor.lock.json'))
const TOOL = 'https://cdn.example.test/tool-1.tar.gz', ZIP = 'https://cdn.example.test/tool-1.zip'
const toolTar = (extra = []) => tarGz([
  { name: 'tool-1/', type: '5' }, { name: 'tool-1/bin/tool', data: 'binary one', mode: 0o755 },
  { name: 'tool-1/share/man/tool.1', data: 'manual' }, { name: 'tool-1/LICENSE', data: 'license' }, ...extra,
])
const archiveItem = (extract = { strip: 1, exclude: ['share/**'] }) => ({ path: 'vendor/tool', url: TOOL, extract })

test('archive configuration is validated, and exactly one source is required', () => {
  const ok = file => validateConfig({ version: 1, vendor: { files: [file] } })
  assert.doesNotThrow(() => ok(archiveItem()))
  assert.doesNotThrow(() => ok({ path: 'v', github: { repo: 'owner/name', asset: 'tool-{tag}-linux.tar.gz' }, extract: { strip: 1 } }))
  assert.throws(() => ok({ path: 'v' }), /exactly one of url or github/)
  assert.throws(() => ok({ path: 'v', url: TOOL, github: { repo: 'a/b', asset: 'x' } }), /exactly one/)
  assert.throws(() => ok({ path: 'v', url: 'https://cdn.example.test/plain.js', extract: {} }), /needs a .zip, .tar.gz or .tgz/)
  assert.throws(() => ok({ path: 'v', github: { repo: 'not a repo', asset: 'x' } }), /owner\/name/)
  assert.throws(() => ok({ path: 'v', github: { repo: 'a/b', asset: '../x' } }), /file name/)
  assert.throws(() => ok({ path: 'v', github: { repo: 'a/b', asset: 'x', other: 1 } }), /Unknown vendor github field/)
  assert.throws(() => ok({ path: 'v', url: TOOL, extract: { strip: 99 } }), /strip/)
  assert.throws(() => ok({ path: 'v', url: TOOL, extract: { include: [''] } }), /patterns/)
  assert.throws(() => ok({ path: 'v', url: TOOL, extract: { depth: 1 } }), /Unknown vendor extract field/)
})

test('globs: * stays in a folder, ** crosses folders, ? is one character', () => {
  assert.ok(globToRegExp('bin/*').test('bin/tool') && !globToRegExp('bin/*').test('bin/sub/tool'))
  assert.ok(globToRegExp('**/man/**').test('a/b/man/c/d') && globToRegExp('**/man/**').test('man/x'))
  assert.ok(globToRegExp('share/**').test('share/man/tool.1') && !globToRegExp('share/**').test('other/share/x'))
  assert.ok(globToRegExp('t?ol').test('tool') && !globToRegExp('t?ol').test('t/ol') && !globToRegExp('a.b').test('axb'))
})

test('a link in the archive is refused only when it would be extracted', () => {
  // The layout of a real toolchain release: the wanted binary next to documentation links that are not wanted.
  const archive = tarGz([
    { name: 'tool-1/bin/tool', data: 'binary', mode: 0o755 },
    { name: '././@LongLink', data: 'a/long/link/target', type: 'K' },
    { name: 'tool-1/share/man/alias.1', type: '2' },
    { name: 'tool-1/bin/pipe', type: '6' },
  ])
  assert.deepEqual(extractArchive(archive, 'tar.gz', 1e6, { strip: 1, include: ['bin/tool'] }).map(file => file.path), ['bin/tool'])
  assert.deepEqual(extractArchive(archive, 'tar.gz', 1e6, { strip: 1, exclude: ['share/**', 'bin/pipe'] }).map(file => file.path), ['bin/tool'])
  assert.throws(() => extractArchive(archive, 'tar.gz', 1e6, { strip: 1, include: ['bin/*'] }), /not a plain file or folder: tool-1\/bin\/pipe/)
  assert.throws(() => extractArchive(archive, 'tar.gz', 1e6, { strip: 1, include: ['share/**'] }), /not a plain file or folder/)
  // An excluded link still cannot name a path that leaves the folder.
  assert.throws(() => extractArchive(tarGz([{ name: '../link', type: '2' }]), 'tar.gz', 1e6, { include: ['bin/**'] }), /unsafe path/)
})

test('tar.gz and zip extraction strips, filters and refuses anything that could escape or is a link', () => {
  const files = extractArchive(toolTar(), 'tar.gz', 1e6, { strip: 1, exclude: ['share/**'] })
  assert.deepEqual(files.map(file => file.path).sort(), ['LICENSE', 'bin/tool'])
  assert.equal(files.find(file => file.path === 'bin/tool').mode, 0o755)
  assert.deepEqual(extractArchive(toolTar(), 'tar.gz', 1e6, { strip: 1, include: ['bin/**'] }).map(file => file.path), ['bin/tool'])
  const zip = zipSync({ 'top/a.txt': Buffer.from('a'), 'top/sub/b.txt': Buffer.from('b'), 'loose.txt': Buffer.from('c') })
  assert.deepEqual(extractArchive(zip, 'zip', 1e6, { strip: 1 }).map(file => file.path).sort(), ['a.txt', 'sub/b.txt'])
  for (const [name, entries, pattern] of [
    ['parent segment', [{ name: 'x/../../evil', data: 'x' }], /unsafe path/],
    ['absolute', [{ name: '/etc/evil', data: 'x' }], /unsafe path/],
    ['symlink', [{ name: 'link', type: '2' }], /not a plain file/],
    ['hardlink', [{ name: 'link', type: '1' }], /not a plain file/],
    ['duplicate', [{ name: 'a', data: '1' }, { name: 'a', data: '2' }], /twice/],
  ]) assert.throws(() => extractArchive(tarGz(entries), 'tar.gz', 1e6), pattern, name)
  assert.throws(() => extractArchive(zipSync({ '../evil': Buffer.from('x') }), 'zip', 1e6), /unsafe path/)
  assert.throws(() => extractArchive(tarGz([{ name: 'big', data: 'x'.repeat(5000) }]), 'tar.gz', 1000), /maxExtractedBytes|could not be read/)
  assert.throws(() => extractArchive(Buffer.from('not an archive'), 'tar.gz', 1e6), /could not be read/)
  const damaged = Buffer.from(tarGz([{ name: 'a', data: 'x' }]).toString('base64'), 'base64')
  assert.throws(() => extractArchive(damaged.subarray(0, 20), 'tar.gz', 1e6), /could not be read|damaged|truncated/)
})

test('an archive is unpacked, every file is pinned, permissions follow the archive, and install/check use the lock', async () => {
  const w = web({ [TOOL]: toolTar() })
  const f = await fixture({ version: 1, vendor: { files: [archiveItem()] } })
  await vendor(f.ctx, 'update', w.fetcher)
  assert.equal(await read(f, 'vendor/tool/bin/tool'), 'binary one')
  assert.ok(!existsSync(join(f.root, 'vendor/tool/share')), 'excluded files are not written')
  if (process.platform !== 'win32') assert.equal((await stat(join(f.root, 'vendor/tool/bin/tool'))).mode & 0o777, 0o755)
  const entry = (await lock(f)).files['vendor/tool']
  assert.deepEqual(entry.extracted, { LICENSE: sha('license'), 'bin/tool': sha('binary one') })
  assert.equal(entry.url, TOOL)

  await vendor(f.ctx, 'check', w.fetcher)
  await writeFile(join(f.root, 'vendor/tool/bin/tool'), 'tampered')
  await assert.rejects(vendor(f.ctx, 'check', w.fetcher), /vendor\/tool\/bin\/tool: differs/)

  const fresh = await fixture({ version: 1, vendor: { files: [archiveItem()] } })
  await writeFile(join(fresh.root, 'vendor.lock.json'), await read(f, 'vendor.lock.json'))
  w.requests.length = 0
  await vendor(fresh.ctx, 'install', w.fetcher)
  assert.equal(await read(fresh, 'vendor/tool/bin/tool'), 'binary one')
  assert.equal(w.requests.length, 1)
  await vendor(fresh.ctx, 'install', w.fetcher)
  assert.equal(w.requests.length, 1, 'a complete, matching folder is not downloaded again')
  assert.ok(fresh.messages.some(line => /already current/.test(line)))

  // Changed extract settings or a swapped archive never write anything.
  const other = await fixture({ version: 1, vendor: { files: [archiveItem({ strip: 1 })] } })
  await writeFile(join(other.root, 'vendor.lock.json'), await read(f, 'vendor.lock.json'))
  await assert.rejects(vendor(other.ctx, 'install', w.fetcher), /unpacked files differ from the lock/)
  assert.ok(!existsSync(join(other.root, 'vendor/tool')))
  w.pages[TOOL] = toolTar([{ name: 'tool-1/extra', data: 'x' }])
  const swapped = await fixture({ version: 1, vendor: { files: [archiveItem()] } })
  await writeFile(join(swapped.root, 'vendor.lock.json'), await read(f, 'vendor.lock.json'))
  await assert.rejects(vendor(swapped.ctx, 'install', w.fetcher), /differs from the lock; nothing was written/)
})

test('updating to a new version removes only the files the old version had and the new one lacks', async () => {
  const w = web({ [TOOL]: toolTar() })
  const f = await fixture({ version: 1, vendor: { files: [archiveItem()] } })
  await vendor(f.ctx, 'update', w.fetcher)
  await f.file('vendor/tool/mine.txt', 'not from the archive')
  w.pages[TOOL] = tarGz([{ name: 'tool-1/bin/tool', data: 'binary two', mode: 0o755 }])
  await vendor(f.ctx, 'update', w.fetcher)
  assert.equal(await read(f, 'vendor/tool/bin/tool'), 'binary two')
  assert.ok(!existsSync(join(f.root, 'vendor/tool/LICENSE')), 'a file of the old version is gone')
  assert.equal(await read(f, 'vendor/tool/mine.txt'), 'not from the archive', 'unrelated files stay')
  assert.ok(f.messages.some(line => /changed [a-f0-9]{12} -> [a-f0-9]{12} \(1 files\)/.test(line)))
})

test('a zip archive works the same way', async () => {
  const w = web({ [ZIP]: zipSync({ 'tool-1/tool.exe': Buffer.from('exe'), 'tool-1/readme.txt': Buffer.from('r') }) })
  const f = await fixture({ version: 1, vendor: { files: [{ path: 'win', url: ZIP, extract: { strip: 1, include: ['*.exe'] } }] } })
  await vendor(f.ctx, 'update', w.fetcher)
  assert.equal(await read(f, 'win/tool.exe'), 'exe'); assert.ok(!existsSync(join(f.root, 'win/readme.txt')))
})

test('a GitHub asset with a tag needs no lookup; without a tag the latest release is resolved once and then pinned', async () => {
  const asset = 'https://github.com/owner/tool/releases/download/v2/tool-v2-linux.tar.gz'
  const pinned = web({ [asset]: toolTar() })
  const f = await fixture({ version: 1, vendor: { files: [{ path: 'vendor/tool', github: { repo: 'owner/tool', tag: 'v2', asset: 'tool-{tag}-linux.tar.gz' }, extract: { strip: 1 } }] } })
  await vendor(f.ctx, 'update', pinned.fetcher)
  assert.deepEqual(pinned.requests.map(request => request.url), [asset], 'no API request when the tag is named')
  assert.equal((await lock(f)).files['vendor/tool'].source, 'github:owner/tool')
  await vendor(f.ctx, 'check', pinned.fetcher)

  const latest = web({ 'https://api.github.com/repos/owner/tool/releases/latest': JSON.stringify({ tag_name: 'v3' }), 'https://github.com/owner/tool/releases/download/v3/tool-v3-linux.tar.gz': toolTar() })
  const g = await fixture({ version: 1, vendor: { files: [{ path: 'vendor/tool', github: { repo: 'owner/tool', asset: 'tool-{tag}-linux.tar.gz' }, extract: { strip: 1 } }] } })
  delete process.env.GITHUB_TOKEN
  await vendor(g.ctx, 'update', latest.fetcher)
  assert.equal((await lock(g)).files['vendor/tool'].url, 'https://github.com/owner/tool/releases/download/v3/tool-v3-linux.tar.gz')
  assert.ok(!latest.requests.some(request => request.headers?.Authorization))
  // install and check use the pinned URL and never ask GitHub for the latest release again.
  latest.requests.length = 0
  const h = await fixture({ version: 1, vendor: { files: g.ctx.config.vendor.files } })
  await writeFile(join(h.root, 'vendor.lock.json'), await read(g, 'vendor.lock.json'))
  await vendor(h.ctx, 'install', latest.fetcher); await vendor(h.ctx, 'check', latest.fetcher)
  assert.ok(latest.requests.every(request => request.url.includes('/releases/download/')))
  const failing = web({})
  await assert.rejects(vendor((await fixture({ version: 1, vendor: { files: g.ctx.config.vendor.files } })).ctx, 'update', failing.fetcher), /Looking up the latest release of owner\/tool for vendor\/tool failed \(HTTP 404\)/)
})

test('the GitHub token goes to the API only, never to a download', async () => {
  const w = web({ 'https://api.github.com/repos/o/t/releases/latest': JSON.stringify({ tag_name: 'v1' }), 'https://github.com/o/t/releases/download/v1/a.zip': zipSync({ 'a.txt': Buffer.from('a') }) })
  const f = await fixture({ version: 1, vendor: { files: [{ path: 'v', github: { repo: 'o/t', asset: 'a.zip' }, extract: {} }] } })
  process.env.GITHUB_TOKEN = 'synthetic-token'
  try { await vendor(f.ctx, 'update', w.fetcher) } finally { delete process.env.GITHUB_TOKEN }
  const [api, file] = w.requests
  assert.equal(api.headers.Authorization, 'Bearer synthetic-token'); assert.equal(file.headers.Authorization, undefined)
  assert.ok(!f.messages.join('\n').includes('synthetic-token'))
})

test('lock pins single files from disk without a request, and leaves archives to update', async () => {
  const w = web({})
  const f = await fixture({ version: 1, vendor: { files: [{ path: 'vendor/a.js', url: 'https://cdn.example.test/a.js' }, archiveItem()] } })
  await f.file('vendor/a.js', 'committed content')
  await vendor(f.ctx, 'lock', w.fetcher)
  assert.equal(w.requests.length, 0)
  const entry = (await lock(f)).files['vendor/a.js']
  assert.deepEqual(entry, { url: 'https://cdn.example.test/a.js', sha256: sha('committed content'), bytes: 17, source: 'disk' })
  assert.ok(!(await lock(f)).files['vendor/tool'])
  assert.ok(f.messages.some(line => /vendor\/tool: not pinned from disk \(an archive needs vendor update\)/.test(line)))
  await vendor(f.ctx, 'check', w.fetcher).catch(error => assert.match(error.message, /vendor\/tool: not in the lock/))
  // A remote that differs is reported by install, and update is the way to accept it.
  w.pages['https://cdn.example.test/a.js'] = 'upstream content'
  const g = await fixture({ version: 1, vendor: { files: [f.ctx.config.vendor.files[0]] } })
  await g.file('vendor/a.js', 'committed content'); await writeFile(join(g.root, 'vendor.lock.json'), await read(f, 'vendor.lock.json'))
  await vendor(g.ctx, 'install', w.fetcher)
  assert.equal(await read(g, 'vendor/a.js'), 'committed content', 'a matching file is left alone')
  await writeFile(join(g.root, 'vendor/a.js'), 'edited');
  await assert.rejects(vendor(g.ctx, 'install', web(w.pages).fetcher), /differs from the lock; nothing was written/)
  await assert.rejects(vendor((await fixture({ version: 1, vendor: { files: [f.ctx.config.vendor.files[0]] } })).ctx, 'lock', w.fetcher), /missing, so there is nothing to pin/)
})
