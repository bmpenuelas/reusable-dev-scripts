import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, readFile, rm } from 'node:fs/promises'
import { archiveFormat, extractArchive, type ArchiveFormat, type Extracted } from './archive.js'
import { Failure, inside, requireValue, writeChanged } from './runtime.js'
import type { Context } from './context.js'
import type { Config, VendorFile } from './types.js'

const defaultLimit = 64 * 1024 * 1024, defaultExtracted = 1024 ** 3, redirects = new Set([301, 302, 303, 307, 308])
type Entry = { url: string; sha256: string; bytes: number; source?: string; extracted?: Record<string, string> }
type Lock = { version: 1; files: Record<string, Entry> }
type Item = VendorFile & { id: string; target: string; format?: ArchiveFormat }
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
/** Lock keys are the configured paths with forward slashes, so a lock file is the same on every platform. */
const key = (path: string) => path.replaceAll('\\', '/').replace(/^\.\//u, '')
const githubUrl = (repo: string, tag: string, asset: string) => `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`

export function validateVendor(vendor: Config['vendor']): void {
  if (!vendor) return
  requireValue(Array.isArray(vendor.files) && vendor.files.length > 0, 'vendor.files must be a non-empty list')
  if (vendor.lockFile !== undefined) requireValue(typeof vendor.lockFile === 'string' && vendor.lockFile.length > 0 && !vendor.lockFile.includes('\0'), 'vendor.lockFile must be a non-empty filename')
  for (const name of ['maxBytes', 'maxExtractedBytes'] as const) if (vendor[name] !== undefined) requireValue(Number.isInteger(vendor[name]) && vendor[name]! > 0 && vendor[name]! <= 4 * 1024 ** 3, `vendor.${name} must be a positive integer up to 4 GiB`)
  const seen = new Set<string>()
  const list = (value: unknown, label: string) => { if (value !== undefined) requireValue(Array.isArray(value) && value.every(x => typeof x === 'string' && x.length > 0 && !x.includes('\0')), `${label} must be a list of patterns`) }
  for (const file of vendor.files) {
    requireValue(file !== null && typeof file === 'object' && !Array.isArray(file), 'Each vendor file needs a path and a url or github source')
    for (const field of Object.keys(file)) requireValue(['path', 'url', 'github', 'extract'].includes(field), `Unknown vendor file field: ${field}`)
    requireValue(typeof file.path === 'string' && file.path.length > 0 && !file.path.includes('\0') && !/^[/\\]|^[A-Za-z]:/u.test(file.path), 'A vendor file path must be a relative path')
    requireValue(!seen.has(key(file.path)), 'Vendor file paths must be unique')
    seen.add(key(file.path))
    requireValue((file.url === undefined) !== (file.github === undefined), 'A vendor file needs exactly one of url or github')
    if (file.url !== undefined) {
      let url: URL | undefined
      try { url = new URL(file.url) } catch { /* reported below */ }
      requireValue(url?.protocol === 'https:' && !url.username && !url.password && !url.hash, 'A vendor url must be an HTTPS address without credentials or a fragment')
    }
    if (file.github !== undefined) {
      const github = file.github as unknown as Record<string, unknown>
      requireValue(github !== null && typeof github === 'object' && !Array.isArray(github), 'vendor github must be an object')
      for (const field of Object.keys(github)) requireValue(['repo', 'tag', 'asset'].includes(field), `Unknown vendor github field: ${field}`)
      requireValue(typeof github.repo === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(github.repo), 'vendor github.repo must be owner/name')
      requireValue(github.tag === undefined || (typeof github.tag === 'string' && /^[\w.+-]+$/u.test(github.tag)), 'vendor github.tag must be a release tag')
      requireValue(typeof github.asset === 'string' && /^[\w.+{}-]+$/u.test(github.asset), 'vendor github.asset must be a file name, optionally with {tag}')
    }
    if (file.extract !== undefined) {
      const extract = file.extract as unknown as Record<string, unknown>
      requireValue(extract !== null && typeof extract === 'object' && !Array.isArray(extract), 'vendor extract must be an object')
      for (const field of Object.keys(extract)) requireValue(['strip', 'include', 'exclude'].includes(field), `Unknown vendor extract field: ${field}`)
      requireValue(extract.strip === undefined || (Number.isInteger(extract.strip) && (extract.strip as number) >= 0 && (extract.strip as number) <= 8), 'vendor extract.strip must be a whole number up to 8')
      list(extract.include, 'vendor extract.include'); list(extract.exclude, 'vendor extract.exclude')
      const name = file.github?.asset ?? new URL(file.url!).pathname
      requireValue(archiveFormat(name) !== undefined, 'vendor extract needs a .zip, .tar.gz or .tgz archive')
    }
  }
}

/** HTTPS only, at most five redirects (each also HTTPS), a size limit, and no URL or response text in any message. */
async function download(fetcher: typeof fetch, id: string, url: string, limit: number): Promise<Buffer> {
  const host = new URL(url).host
  let current = url
  for (let hop = 0; hop <= 5; hop++) {
    let response: Response
    try { response = await fetcher(current, { redirect: 'manual', signal: AbortSignal.timeout(120_000), headers: { 'User-Agent': 'reusable-dev-scripts' } }) }
    catch { throw new Failure(`Download of ${id} from ${host} failed; check connectivity`) }
    if (redirects.has(response.status)) {
      const next = response.headers.get('location')
      requireValue(next, `The server for ${id} redirected without a location`)
      const target = new URL(next, current)
      requireValue(target.protocol === 'https:' && !target.username && !target.password, `The download of ${id} was redirected to an address that is not plain HTTPS; refusing`)
      current = target.href
      continue
    }
    requireValue(response.ok, `Download of ${id} from ${host} failed (HTTP ${response.status})`)
    const declared = Number(response.headers.get('content-length'))
    requireValue(!(declared > limit), `${id} is larger than vendor.maxBytes`)
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength
        requireValue(size <= limit, `${id} is larger than vendor.maxBytes`)
        chunks.push(chunk)
      }
    } catch (error) {
      if (error instanceof Failure) throw error
      throw new Failure(`Download of ${id} from ${host} was interrupted`)
    }
    return Buffer.concat(chunks)
  }
  throw new Failure(`The download of ${id} was redirected too many times`)
}

/** The newest release tag of a repository. A GITHUB_TOKEN, if set, is sent to api.github.com only. */
async function latestTag(fetcher: typeof fetch, id: string, repo: string): Promise<string> {
  let response: Response
  const token = process.env.GITHUB_TOKEN
  try { response = await fetcher(`https://api.github.com/repos/${repo}/releases/latest`, { redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { 'User-Agent': 'reusable-dev-scripts', Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } }) }
  catch { throw new Failure(`Looking up the latest release of ${repo} for ${id} failed; check connectivity`) }
  requireValue(response.ok, `Looking up the latest release of ${repo} for ${id} failed (HTTP ${response.status}); name a tag in vendor github.tag to avoid the lookup`)
  let tag: unknown
  try { tag = ((await response.json()) as { tag_name?: unknown }).tag_name } catch { /* reported below */ }
  requireValue(typeof tag === 'string' && /^[\w.+-]+$/u.test(tag), `The latest release of ${repo} has no usable tag`)
  return tag
}

async function readLock(path: string): Promise<Lock> {
  const content = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return undefined })
  if (content === undefined) return { version: 1, files: {} }
  let parsed: unknown
  try { parsed = JSON.parse(content) } catch { throw new Failure('The vendor lock file is not valid JSON') }
  const lock = parsed as Partial<Lock> | null
  requireValue(lock && lock.version === 1 && lock.files && typeof lock.files === 'object' && !Array.isArray(lock.files), 'The vendor lock file is not a version 1 lock')
  for (const entry of Object.values(lock.files)) {
    requireValue(entry && typeof entry.url === 'string' && /^[a-f0-9]{64}$/u.test(entry.sha256) && Number.isInteger(entry.bytes), 'The vendor lock file has an invalid entry')
    if (entry.extracted !== undefined) requireValue(entry.extracted && typeof entry.extracted === 'object' && Object.values(entry.extracted).every(hash => /^[a-f0-9]{64}$/u.test(hash)), 'The vendor lock file has an invalid entry')
  }
  return { version: 1, files: lock.files }
}
const lockText = (lock: Lock) => `${JSON.stringify({ version: 1, files: Object.fromEntries(Object.entries(lock.files).sort(([a], [b]) => a.localeCompare(b))) }, null, 2)}\n`

/** The URL a configured item must have, or undefined while it follows a repository's latest release. */
const expectedUrl = (item: Item) => item.url ?? (item.github?.tag ? githubUrl(item.github.repo, item.github.tag, item.github.asset.replaceAll('{tag}', item.github.tag)) : undefined)
const sourceOf = (item: Item) => item.github ? `github:${item.github.repo}` : undefined

/** The files a downloaded item becomes: itself, or the extracted contents of an archive. */
function materialize(item: Item, bytes: Buffer, limit: number): { relative: string; bytes: Uint8Array; mode?: number }[] {
  if (!item.format) return [{ relative: '', bytes }]
  return extractArchive(bytes, item.format, limit, item.extract).map((file: Extracted) => ({ relative: file.path, bytes: file.bytes, ...(file.mode === undefined ? {} : { mode: file.mode }) }))
}
const extractedHashes = (files: { relative: string; bytes: Uint8Array }[]) => Object.fromEntries(files.map(file => [file.relative, sha256(file.bytes)]).sort(([a], [b]) => a!.localeCompare(b!)))

async function writeItem(item: Item, files: { relative: string; bytes: Uint8Array; mode?: number }[], previous?: Entry) {
  if (!item.format) { await writeChanged(item.target, files[0]!.bytes); return }
  for (const file of files) {
    const target = inside(item.target, file.relative)
    await writeChanged(target, file.bytes)
    // Archives record permissions (a tool unpacked here must stay executable); Windows has no such bits.
    if (file.mode !== undefined && process.platform !== 'win32') await chmod(target, file.mode || 0o644)
  }
  // A file the previous version had and this one does not is removed, so an upgrade leaves no stale tool behind.
  const keep = new Set(files.map(file => file.relative))
  for (const old of Object.keys(previous?.extracted ?? {})) if (!keep.has(old)) await rm(inside(item.target, old), { force: true })
}

/**
 * Files fetched from the web and pinned by SHA-256 in a committed lock file: single files, archives that are unpacked
 * (each unpacked file is pinned too) and GitHub release assets.
 * `update` is the only command that trusts new content: it fetches, writes and pins. `install` re-fetches and refuses anything
 * that differs from the lock. `check` is offline and compares the files on disk with the lock. `lock` pins single files that
 * are already on disk, without downloading, for a project that vendors them by hand today.
 */
export async function vendor(ctx: Context, action: string, fetcher: typeof fetch = fetch) {
  const config = ctx.section('vendor'), root = ctx.moduleRoot('vendor')
  validateVendor(config)
  const lockPath = inside(root, config.lockFile ?? 'vendor.lock.json')
  const limit = config.maxBytes ?? defaultLimit, extractedLimit = config.maxExtractedBytes ?? defaultExtracted
  const items: Item[] = config.files.map(file => {
    const format = file.extract ? archiveFormat(file.github?.asset ?? new URL(file.url!).pathname) : undefined
    return { ...file, id: key(file.path), target: inside(root, file.path), ...(format ? { format } : {}) }
  })
  requireValue(new Set(items.map(item => item.target)).size === items.length && !items.some(item => item.target === lockPath || item.target === root), 'Vendor files must be distinct, must not be the lock file and must not be the project root')
  const only = ctx.string('only')
  const selected = only ? only.split(',').map(name => key(name.trim())).filter(Boolean) : []
  for (const name of selected) requireValue(items.some(item => item.id === name), `--only names a file that is not configured: ${name}`)
  const chosen = selected.length ? items.filter(item => selected.includes(item.id)) : items
  const lock = await readLock(lockPath)
  const short = (hash: string) => hash.slice(0, 12)

  if (ctx.dryRun) {
    const verb = { update: 'Download and pin', check: 'Compare with the lock', lock: 'Pin from disk', install: 'Fetch and verify' }[action] ?? action
    for (const item of chosen) ctx.log(`[plan] ${verb} ${item.id}; no request is made`)
    return
  }

  if (action === 'check') {
    const problems: string[] = []
    for (const item of items) {
      const entry = lock.files[item.id]
      if (!entry) { problems.push(`${item.id}: not in the lock (run vendor update)`); continue }
      const url = expectedUrl(item)
      if ((url !== undefined && entry.url !== url) || (entry.source !== undefined && entry.source !== 'disk' && entry.source !== sourceOf(item))) problems.push(`${item.id}: the lock was made for another source (run vendor update)`)
      if (item.format) {
        for (const [relative, hash] of Object.entries(entry.extracted ?? {})) {
          const file = inside(item.target, relative)
          if (!existsSync(file)) problems.push(`${item.id}/${relative}: missing (run vendor install)`)
          else if (sha256(await readFile(file)) !== hash) problems.push(`${item.id}/${relative}: differs from the lock (run vendor install, or vendor update to accept the change)`)
        }
        continue
      }
      if (!existsSync(item.target)) { problems.push(`${item.id}: missing (run vendor install)`); continue }
      if (sha256(await readFile(item.target)) !== entry.sha256) problems.push(`${item.id}: differs from the lock (run vendor install, or vendor update to accept the change)`)
    }
    for (const name of Object.keys(lock.files)) if (!items.some(item => item.id === name)) problems.push(`${name}: in the lock but no longer configured (run vendor update)`)
    requireValue(!problems.length, `Vendored files do not match the lock:\n${problems.map(problem => `  ${problem}`).join('\n')}`)
    ctx.log(`[rds] ${items.length} vendored item(s) match the lock`)
    return
  }

  if (action === 'lock') {
    for (const item of chosen) {
      if (item.format || item.github) { ctx.log(`[rds] ${item.id}: not pinned from disk (${item.format ? 'an archive' : 'a release asset'} needs vendor update)`); continue }
      requireValue(existsSync(item.target), `${item.id} is missing, so there is nothing to pin; run vendor update`)
      const bytes = await readFile(item.target), hash = sha256(bytes), before = lock.files[item.id]
      lock.files[item.id] = { url: item.url!, sha256: hash, bytes: bytes.length, source: 'disk' }
      ctx.log(`[rds] ${item.id}: pinned from disk ${before && before.sha256 !== hash ? `${short(before.sha256)} -> ` : ''}${short(hash)} (not compared with the url; vendor install will report a difference)`)
    }
    await writeChanged(lockPath, lockText(lock))
    return
  }

  if (action === 'update') {
    for (const item of chosen) {
      let url = expectedUrl(item)
      if (!url) { const tag = await latestTag(fetcher, item.id, item.github!.repo); url = githubUrl(item.github!.repo, tag, item.github!.asset.replaceAll('{tag}', tag)) }
      const bytes = await download(fetcher, item.id, url, limit), hash = sha256(bytes), before = lock.files[item.id]
      const files = materialize(item, bytes, extractedLimit)
      await writeItem(item, files, before)
      const source = sourceOf(item)
      lock.files[item.id] = { url, sha256: hash, bytes: bytes.length, ...(source ? { source } : {}), ...(item.format ? { extracted: extractedHashes(files) } : {}) }
      ctx.log(`[rds] ${item.id}: ${before ? (before.sha256 === hash ? 'unchanged' : `changed ${short(before.sha256)} -> ${short(hash)}`) : `new ${short(hash)}`}${item.format ? ` (${files.length} files)` : ''}`)
    }
    if (!selected.length) for (const name of Object.keys(lock.files)) if (!items.some(item => item.id === name)) { delete lock.files[name]; ctx.log(`[rds] ${name}: removed from the lock (no longer configured); the file itself is left alone`) }
    await writeChanged(lockPath, lockText(lock))
    return
  }

  // install
  for (const item of chosen) requireValue(lock.files[item.id], `${item.id} is not in the lock; run vendor update first and review the result`)
  for (const item of chosen) {
    const entry = lock.files[item.id]!, url = expectedUrl(item)
    requireValue(url === undefined || entry.url === url, `${item.id}: the lock was made for another source; run vendor update and review the result`)
    const current = item.format
      ? (await Promise.all(Object.entries(entry.extracted ?? {}).map(async ([relative, hash]) => { const file = inside(item.target, relative); return existsSync(file) && sha256(await readFile(file)) === hash }))).every(Boolean) && Object.keys(entry.extracted ?? {}).length > 0
      : existsSync(item.target) && sha256(await readFile(item.target)) === entry.sha256
    if (current) { ctx.log(`[rds] ${item.id}: already current`); continue }
    const bytes = await download(fetcher, item.id, entry.url, limit)
    requireValue(sha256(bytes) === entry.sha256, `${item.id}: the downloaded content differs from the lock; nothing was written. If the change is expected, run vendor update and review it`)
    const files = materialize(item, bytes, extractedLimit)
    if (item.format) {
      const now = extractedHashes(files)
      requireValue(JSON.stringify(now) === JSON.stringify(Object.fromEntries(Object.entries(entry.extracted ?? {}).sort(([a], [b]) => a.localeCompare(b)))), `${item.id}: the unpacked files differ from the lock (the extract settings changed?); nothing was written. Run vendor update and review it`)
    }
    await writeItem(item, files, entry)
    ctx.log(`[rds] ${item.id}: installed ${short(entry.sha256)}`)
  }
}
