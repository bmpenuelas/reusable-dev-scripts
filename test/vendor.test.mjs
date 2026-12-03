import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { vendor } from '../dist/vendor.js'
import { validateConfig } from '../dist/config.js'
import { fixture } from './helpers.mjs'

for (const key of ['CI', 'RDS_NON_INTERACTIVE', 'GITHUB_TOKEN']) delete process.env[key]

const sha = text => createHash('sha256').update(text).digest('hex')
const A = 'https://cdn.example.test/a.js', B = 'https://cdn.example.test/skins/b.js?token=never-print-this'
/** A web server in memory: url -> body, or { status, location } for a redirect. Records every request. */
function web(pages) {
  const requests = []
  const fetcher = async (url, options) => {
    requests.push({ url, redirect: options.redirect })
    const page = pages[url]
    if (!page) return new Response('nope', { status: 404 })
    if (typeof page === 'string') return new Response(page, { status: 200 })
    return new Response(page.body ?? null, { status: page.status ?? 200, headers: page.location ? { location: page.location } : {} })
  }
  return { fetcher, requests, pages }
}
const files = [{ path: 'vendor/a.js', url: A }, { path: 'vendor/skins/b.js', url: B }]
async function setup(flags = {}, config = {}) {
  return fixture({ version: 1, vendor: { files, ...config } }, flags)
}
const read = async (f, path) => readFile(join(f.root, path), 'utf8')
const lock = async f => JSON.parse(await read(f, 'vendor.lock.json'))

test('vendor configuration accepts only plain HTTPS files with unique relative paths', () => {
  assert.doesNotThrow(() => validateConfig({ version: 1, vendor: { files } }))
  const bad = (entry, pattern) => assert.throws(() => validateConfig({ version: 1, vendor: { files: [entry] } }), pattern)
  bad({ path: 'a', url: 'http://example.test/a' }, /HTTPS/)
  bad({ path: 'a', url: 'https://user:pass@example.test/a' }, /HTTPS/)
  bad({ path: 'a', url: 'https://example.test/a#frag' }, /HTTPS/)
  bad({ path: 'a', url: 'not a url' }, /HTTPS/)
  bad({ path: '/abs', url: A }, /relative/)
  bad({ path: 'a', url: A, extra: 1 }, /Unknown vendor file field/)
  assert.throws(() => validateConfig({ version: 1, vendor: { files: [files[0], { path: './vendor/a.js', url: B }] } }), /unique/)
  assert.throws(() => validateConfig({ version: 1, vendor: { files: [] } }), /non-empty/)
  assert.throws(() => validateConfig({ version: 1, vendor: { files, maxBytes: 0 } }), /maxBytes/)
  assert.throws(() => validateConfig({ version: 1, vendor: { files, other: 1 } }), /Unknown vendor field/)
})

test('update downloads, writes and pins; repeating it changes nothing; a changed remote is reported', async () => {
  const w = web({ [A]: 'alpha', [B]: 'beta' })
  const f = await setup()
  await vendor(f.ctx, 'update', w.fetcher)
  assert.equal(await read(f, 'vendor/a.js'), 'alpha')
  assert.equal(await read(f, 'vendor/skins/b.js'), 'beta')
  assert.deepEqual(await lock(f), { version: 1, files: { 'vendor/a.js': { url: A, sha256: sha('alpha'), bytes: 5 }, 'vendor/skins/b.js': { url: B, sha256: sha('beta'), bytes: 4 } } })
  assert.ok(w.requests.every(request => request.redirect === 'manual'))
  assert.ok(f.messages.some(line => /vendor\/a\.js: new/.test(line)))

  const again = await setup()
  await writeFile(join(again.root, 'vendor.lock.json'), await read(f, 'vendor.lock.json'))
  await vendor(again.ctx, 'update', w.fetcher)
  assert.ok(again.messages.some(line => /vendor\/a\.js: unchanged/.test(line)))

  w.pages[A] = 'alpha two'
  await vendor(again.ctx, 'update', w.fetcher)
  assert.ok(again.messages.some(line => /vendor\/a\.js: changed [a-f0-9]{12} -> [a-f0-9]{12}/.test(line)))
  assert.equal((await lock(again)).files['vendor/a.js'].sha256, sha('alpha two'))
  assert.ok(!f.messages.concat(again.messages).join('\n').includes('never-print-this'), 'a URL is never logged')
})

test('update --only touches one file and rejects an unknown one; a dropped file leaves the lock but stays on disk', async () => {
  const w = web({ [A]: 'alpha', [B]: 'beta' })
  const f = await setup({ only: 'vendor/a.js' })
  await vendor(f.ctx, 'update', w.fetcher)
  assert.deepEqual(w.requests.map(request => request.url), [A])
  assert.deepEqual(Object.keys((await lock(f)).files), ['vendor/a.js'])
  await assert.rejects(vendor((await setup({ only: 'nope.js' })).ctx, 'update', w.fetcher), /not configured/)

  const both = await setup()
  await vendor(both.ctx, 'update', w.fetcher)
  const shrunk = await setup({}, { files: [files[0]], root: '.' })
  await writeFile(join(shrunk.root, 'vendor.lock.json'), await read(both, 'vendor.lock.json'))
  await vendor(shrunk.ctx, 'update', w.fetcher)
  assert.deepEqual(Object.keys((await lock(shrunk)).files), ['vendor/a.js'])
  assert.ok(shrunk.messages.some(line => /vendor\/skins\/b\.js: removed from the lock/.test(line)))
})

test('check is offline and reports every difference together', async () => {
  const w = web({ [A]: 'alpha', [B]: 'beta' })
  const f = await setup()
  await vendor(f.ctx, 'update', w.fetcher)
  const before = w.requests.length
  await vendor(f.ctx, 'check', w.fetcher)
  assert.equal(w.requests.length, before, 'check makes no request')
  assert.ok(f.messages.some(line => /2 vendored item\(s\) match/.test(line)))

  await writeFile(join(f.root, 'vendor/a.js'), 'tampered')
  await writeFile(join(f.root, 'vendor.lock.json'), JSON.stringify({ version: 1, files: { ...(await lock(f)).files, 'old/gone.js': { url: A, sha256: sha('x'), bytes: 1 } } }))
  await rm(join(f.root, 'vendor/skins/b.js'))
  await assert.rejects(vendor(f.ctx, 'check', w.fetcher), error => /vendor\/a\.js: differs/.test(error.message) && /vendor\/skins\/b\.js: missing/.test(error.message) && /old\/gone\.js: in the lock but no longer configured/.test(error.message))

  const unpinned = await setup()
  await assert.rejects(vendor(unpinned.ctx, 'check', w.fetcher), /not in the lock/)
  const moved = await setup()
  await vendor(moved.ctx, 'update', w.fetcher)
  const other = await setup({}, { files: [{ path: 'vendor/a.js', url: 'https://other.example.test/a.js' }, files[1]] })
  await writeFile(join(other.root, 'vendor.lock.json'), await read(moved, 'vendor.lock.json'))
  await other.file('vendor/a.js', 'alpha')
  await other.file('vendor/skins/b.js', 'beta')
  await assert.rejects(vendor(other.ctx, 'check', w.fetcher), /made for another source/)
})

test('install fetches only what is missing or changed and refuses content that differs from the lock', async () => {
  const w = web({ [A]: 'alpha', [B]: 'beta' })
  const source = await setup()
  await vendor(source.ctx, 'update', w.fetcher)
  const lockText = await read(source, 'vendor.lock.json')

  const fresh = await setup()
  await writeFile(join(fresh.root, 'vendor.lock.json'), lockText)
  w.requests.length = 0
  await vendor(fresh.ctx, 'install', w.fetcher)
  assert.equal(await read(fresh, 'vendor/a.js'), 'alpha')
  assert.equal(w.requests.length, 2)
  w.requests.length = 0
  await vendor(fresh.ctx, 'install', w.fetcher)
  assert.equal(w.requests.length, 0, 'current files are not downloaded again')
  assert.ok(fresh.messages.some(line => /already current/.test(line)))

  // The remote changed since the lock was made: nothing is written and the lock stays.
  w.pages[A] = 'swapped'
  const attacked = await setup()
  await writeFile(join(attacked.root, 'vendor.lock.json'), lockText)
  await assert.rejects(vendor(attacked.ctx, 'install', w.fetcher), /differs from the lock; nothing was written/)
  assert.ok(!existsSync(join(attacked.root, 'vendor/a.js')))
  assert.equal(await read(attacked, 'vendor.lock.json'), lockText)

  await assert.rejects(vendor((await setup()).ctx, 'install', w.fetcher), /not in the lock; run vendor update first/)
})

test('downloads follow HTTPS redirects only, are bounded, and fail without leaking URLs or response text', async () => {
  const w = web({
    [A]: { status: 302, location: 'https://mirror.example.test/a.js' }, 'https://mirror.example.test/a.js': 'alpha',
    [B]: { status: 302, location: 'http://plain.example.test/b.js' },
  })
  const f = await setup()
  await assert.rejects(vendor(f.ctx, 'update', w.fetcher), /not plain HTTPS/)
  assert.equal(await read(f, 'vendor/a.js'), 'alpha', 'the first file was written before the second failed')
  assert.ok(!existsSync(join(f.root, 'vendor.lock.json')), 'a failed update does not write a partial lock')

  const loop = web({ [A]: { status: 301, location: A } })
  await assert.rejects(vendor((await setup({}, { files: [files[0]] })).ctx, 'update', loop.fetcher), /redirected too many times/)
  const missing = web({})
  await assert.rejects(vendor((await setup({}, { files: [files[1]] })).ctx, 'update', missing.fetcher), error => /HTTP 404/.test(error.message) && !error.message.includes('never-print-this') && !error.message.includes('nope'))
  const big = web({ [A]: 'x'.repeat(50) })
  await assert.rejects(vendor((await setup({}, { files: [files[0]], maxBytes: 10 })).ctx, 'update', big.fetcher), /larger than vendor\.maxBytes/)
  const broken = async () => { throw new Error('secret network detail') }
  await assert.rejects(vendor((await setup({}, { files: [files[0]] })).ctx, 'update', broken), error => /failed; check connectivity/.test(error.message) && !/secret network detail/.test(error.message))
})

test('a dry run plans and makes no request; the lock file cannot be a vendored file', async () => {
  const w = web({ [A]: 'alpha', [B]: 'beta' })
  const f = await setup({ 'dry-run': true })
  await vendor(f.ctx, 'update', w.fetcher)
  await vendor(f.ctx, 'install', w.fetcher)
  assert.equal(w.requests.length, 0)
  assert.ok(f.messages.every(line => line.startsWith('[plan]')))
  assert.ok(!existsSync(join(f.root, 'vendor')))
  await assert.rejects(vendor((await setup({}, { files: [{ path: 'vendor.lock.json', url: A }] })).ctx, 'update', w.fetcher), /not be the lock file/)
  await assert.rejects(vendor((await setup({}, { files: [{ path: '../escape.js', url: A }] })).ctx, 'update', w.fetcher), /inside its project/)
})
