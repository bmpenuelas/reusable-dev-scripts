import { gunzipSync } from 'node:zlib'
import { unzipSync } from 'fflate'
import { Failure, requireValue } from './runtime.js'

export type ArchiveFormat = 'zip' | 'tar.gz'
export interface ExtractOptions {
  /** Leading path segments to drop from every entry (an archive's single top folder is usually 1). Entries with fewer segments are skipped. */
  strip?: number
  /** Only these paths (after stripping) are kept. Patterns support `*` (within a segment), `**` (across segments) and `?`. */
  include?: string[]
  /** These paths are dropped, also when included. */
  exclude?: string[]
}
export interface Extracted { path: string; bytes: Uint8Array; /** Unix permission bits when the format records them (tar). */ mode?: number }

export function archiveFormat(name: string): ArchiveFormat | undefined {
  if (/\.zip$/iu.test(name)) return 'zip'
  return /\.(?:tar\.gz|tgz)$/iu.test(name) ? 'tar.gz' : undefined
}

/** `*` stays inside a path segment, `**` crosses segments, `?` is one character that is not a slash. */
export function globToRegExp(pattern: string): RegExp {
  let source = ''
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        index++
        if (pattern[index + 1] === '/') { index++; source += '(?:.*/)?' } else source += '.*'
      } else source += '[^/]*'
    } else if (char === '?') source += '[^/]'
    else source += char.replace(/[.+^${}()|[\]\\]/gu, '\\$&')
  }
  return new RegExp(`^${source}$`, 'u')
}

type Entry = { name: string; bytes: Uint8Array; mode?: number; /** A link, device or other special entry: refused if it would be extracted. */ special?: boolean }
const text = (block: Uint8Array) => { const end = block.indexOf(0); return Buffer.from(end < 0 ? block : block.subarray(0, end)).toString('utf8') }
const octal = (block: Uint8Array) => { const value = text(block).trim(); return value ? Number.parseInt(value, 8) : 0 }

function readTar(data: Uint8Array, limit: number): Entry[] {
  const entries: Entry[] = []
  let offset = 0, longName: string | undefined, paxName: string | undefined, paxSize: number | undefined, total = 0
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    let checksum = 0
    for (let index = 0; index < 512; index++) checksum += index >= 148 && index < 156 ? 32 : header[index]!
    requireValue(checksum === octal(header.subarray(148, 156)), 'The archive is damaged (a tar header checksum does not match)')
    const ustar = text(header.subarray(257, 262)) === 'ustar'
    let name = text(header.subarray(0, 100))
    if (ustar) { const prefix = text(header.subarray(345, 500)); if (prefix) name = `${prefix}/${name}` }
    const size = paxSize ?? octal(header.subarray(124, 136)), type = String.fromCharCode(header[156] || 48), mode = octal(header.subarray(100, 108))
    const body = data.subarray(offset + 512, offset + 512 + size)
    requireValue(body.length === size, 'The archive is truncated')
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === 'L') { longName = text(body); continue }
    if (type === 'x') {
      paxName = undefined; paxSize = undefined
      let cursor = 0
      while (cursor < body.length) {
        const space = body.indexOf(32, cursor), length = Number.parseInt(Buffer.from(body.subarray(cursor, space)).toString('ascii'), 10)
        if (!(length > 0)) break
        const record = Buffer.from(body.subarray(space + 1, cursor + length - 1)).toString('utf8'), equals = record.indexOf('=')
        if (record.slice(0, equals) === 'path') paxName = record.slice(equals + 1)
        if (record.slice(0, equals) === 'size') paxSize = Number.parseInt(record.slice(equals + 1), 10)
        cursor += length
      }
      continue
    }
    // `g`: global pax data; `K`: the long target of the link that follows.
    if (type === 'g' || type === 'K') continue
    const entryName = longName ?? paxName ?? name
    longName = undefined; paxName = undefined; paxSize = undefined
    if (type === '5') continue
    if (type !== '0' && type !== '7') { entries.push({ name: entryName, bytes: new Uint8Array(), special: true }); continue }
    total += body.length
    requireValue(total <= limit, 'The archive expands to more than vendor.maxExtractedBytes')
    entries.push({ name: entryName, bytes: body, mode: mode & 0o777 })
  }
  return entries
}

function readZip(data: Uint8Array, limit: number): Entry[] {
  let total = 0
  const files = unzipSync(data, { filter: file => {
    if (file.name.endsWith('/')) return false
    total += file.originalSize
    requireValue(total <= limit, 'The archive expands to more than vendor.maxExtractedBytes')
    return true
  } })
  return Object.entries(files).map(([name, bytes]) => ({ name, bytes }))
}

/** A relative, forward-slash path that cannot leave its folder. */
function safePath(name: string): string {
  const path = name.replaceAll('\\', '/')
  requireValue(!!path && !path.includes('\0') && !path.startsWith('/') && !/^[A-Za-z]:/u.test(path) && !path.split('/').includes('..'), `The archive contains an unsafe path: ${JSON.stringify(name.slice(0, 80))}`)
  return path
}

/** Files of an archive after strip/include/exclude. A link or device that would be extracted is refused; absolute paths and `..` are refused anywhere. Nothing is written here. */
export function extractArchive(bytes: Uint8Array, format: ArchiveFormat, limit: number, options: ExtractOptions = {}): Extracted[] {
  let entries: Entry[]
  try { entries = format === 'zip' ? readZip(bytes, limit) : readTar(gunzipSync(bytes, { maxOutputLength: limit + 1024 * 1024 }), limit) }
  catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure('The archive could not be read (damaged, encrypted or larger than vendor.maxExtractedBytes)')
  }
  const include = (options.include ?? []).map(globToRegExp), exclude = (options.exclude ?? []).map(globToRegExp), strip = options.strip ?? 0
  const result = new Map<string, Extracted>()
  for (const entry of entries) {
    const parts = safePath(entry.name).split('/').filter(part => part && part !== '.')
    if (parts.length <= strip) continue
    const path = parts.slice(strip).join('/')
    if (include.length && !include.some(pattern => pattern.test(path))) continue
    if (exclude.some(pattern => pattern.test(path))) continue
    requireValue(!entry.special, `The archive contains an entry that is not a plain file or folder: ${entry.name}`)
    requireValue(!result.has(path), `The archive lists ${path} twice`)
    result.set(path, { path, bytes: entry.bytes, ...(entry.mode === undefined ? {} : { mode: entry.mode }) })
  }
  return [...result.values()]
}
