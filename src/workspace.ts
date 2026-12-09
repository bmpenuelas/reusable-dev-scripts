// Workspace discovery for `rds bundle node`: pnpm-workspace.yaml (a small YAML subset) or package.json `workspaces`, and pnpm catalogs.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { requireValue } from './runtime.js'

export interface WorkspacePackage { name: string; version: string; dir: string; pkg: Record<string, unknown> }
export interface Workspace {
  root: string
  packages: Map<string, WorkspacePackage>
  byDir(directory: string): WorkspacePackage | undefined
  /** Resolve a `catalog:` or `catalog:<name>` specifier for dependency `name`. */
  catalog(spec: string, name: string): string
}

type Yaml = string | null | Yaml[] | { [key: string]: Yaml }
const UNSUPPORTED = 'pnpm-workspace.yaml uses YAML that rds does not read (anchors, block scalars, flow maps or list items that are maps); simplify it or use package.json workspaces'

function unquote(text: string): string {
  const value = text.trim()
  if (value.startsWith("'")) { requireValue(value.endsWith("'") && value.length >= 2, UNSUPPORTED); return value.slice(1, -1).replaceAll("''", "'") }
  if (value.startsWith('"')) {
    requireValue(value.endsWith('"') && value.length >= 2, UNSUPPORTED)
    try { return JSON.parse(value) as string } catch { throw new Error(UNSUPPORTED) }
  }
  return value
}
function stripComment(line: string): string {
  let quote = ''
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!
    if (quote) { if (char === quote) quote = ''; continue }
    if (char === '"' || char === "'") { if (index === 0 || /[\s:[,-]/u.test(line[index - 1]!)) quote = char; continue }
    if (char === '#' && (index === 0 || /\s/u.test(line[index - 1]!))) return line.slice(0, index)
  }
  return line
}
function scalar(text: string): Yaml {
  const value = text.trim()
  requireValue(!/^[&*|>{!]/u.test(value) && !/^[|>][+-]?$/u.test(value), UNSUPPORTED)
  if (value.startsWith('[')) {
    requireValue(value.endsWith(']'), UNSUPPORTED)
    const inner = value.slice(1, -1).trim()
    return inner ? inner.split(',').map(item => unquote(item)) : []
  }
  if (value === '~' || value === 'null' || value === '') return null
  return unquote(value)
}
/** Splits `key: value`, with an optionally quoted key. Returns undefined when the line is not a mapping entry. */
function entry(text: string): [string, string] | undefined {
  if (text.startsWith("'") || text.startsWith('"')) {
    const close = text.indexOf(text[0]!, 1)
    requireValue(close > 0, UNSUPPORTED)
    const rest = text.slice(close + 1)
    if (!rest.startsWith(':')) return undefined
    return [unquote(text.slice(0, close + 1)), rest.slice(1).trim()]
  }
  const match = /^([^:\s][^:]*?)\s*:(?:\s+(.*))?$/u.exec(text)
  return match ? [match[1]!, (match[2] ?? '').trim()] : undefined
}

/** Reads the subset of YAML that pnpm-workspace.yaml uses: nested maps, lists of scalars, quoted keys and scalars, comments. */
export function parseYamlSubset(source: string): Yaml {
  const lines = source.replace(/^﻿/u, '').split(/\r?\n/u).map(raw => {
    const text = stripComment(raw).trimEnd()
    return { indent: text.length - text.trimStart().length, text: text.trim(), tab: /^\s*\t/u.test(raw) }
  }).filter(line => line.text.length > 0 && line.text !== '---' && line.text !== '...')
  requireValue(lines.every(line => !line.tab), 'pnpm-workspace.yaml must be indented with spaces')
  let position = 0
  const block = (indent: number): Yaml => {
    const first = lines[position]
    if (!first || first.indent < indent) return null
    if (first.text === '-' || first.text.startsWith('- ')) {
      const items: Yaml[] = []
      while (position < lines.length && lines[position]!.indent === first.indent && (lines[position]!.text === '-' || lines[position]!.text.startsWith('- '))) {
        const item = lines[position]!.text.slice(1).trim()
        // A list item that is itself a map (`- key: value`) is not supported.
        requireValue(item.length > 0 && !/^[^'"[]*:(\s|$)/u.test(item), UNSUPPORTED)
        items.push(scalar(item)); position++
      }
      return items
    }
    const map: { [key: string]: Yaml } = {}
    while (position < lines.length && lines[position]!.indent === first.indent) {
      const line = lines[position]!, pair = entry(line.text)
      requireValue(pair, UNSUPPORTED)
      const [key, rest] = pair
      position++
      if (rest) { map[key] = scalar(rest); continue }
      const next = lines[position]
      // A list may sit at the same indentation as its key.
      if (next && (next.indent > line.indent || (next.indent === line.indent && (next.text === '-' || next.text.startsWith('- '))))) map[key] = block(next.indent)
      else map[key] = null
    }
    requireValue(position >= lines.length || lines[position]!.indent < first.indent, UNSUPPORTED)
    return map
  }
  const result = block(lines[0]?.indent ?? 0)
  requireValue(position >= lines.length, UNSUPPORTED)
  return result
}

/** Glob to RegExp over `/`-separated relative paths: `**` any depth, `*` and `?` within one segment. */
export function globToRegExp(pattern: string): RegExp {
  let out = ''
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!
    if (char === '*' && pattern[index + 1] === '*') {
      if (pattern[index + 2] === '/') { out += '(?:.*/)?'; index += 2 } else { out += '.*'; index++ }
    } else if (char === '*') out += '[^/]*'
    else if (char === '?') out += '[^/]'
    else out += char.replace(/[.+^${}()|[\]\\]/gu, '\\$&')
  }
  return new RegExp(`^${out}$`, 'u')
}
export const posix = (path: string) => path.replaceAll('\\', '/')
const normalizePattern = (pattern: string) => posix(pattern).replace(/^\.\//u, '').replace(/\/+$/u, '')
const hasPackage = (dir: string) => existsSync(join(dir, 'package.json'))
const childDirectories = (dir: string): string[] => {
  try { return readdirSync(dir, { withFileTypes: true }).filter(item => item.isDirectory() && item.name !== 'node_modules' && !item.name.startsWith('.')).map(item => item.name).sort() } catch { return [] }
}
function expand(root: string, base: string, segments: string[]): string[] {
  if (!segments.length) return hasPackage(join(root, base)) ? [base] : []
  const [segment, ...rest] = segments
  const dir = join(root, base)
  const child = (name: string) => base ? `${base}/${name}` : name
  if (segment === '**') {
    const found = expand(root, base, rest)
    for (const name of childDirectories(dir)) found.push(...expand(root, child(name), segments))
    return found
  }
  if (/[*?]/u.test(segment!)) {
    const matcher = globToRegExp(segment!)
    return childDirectories(dir).filter(name => matcher.test(name)).flatMap(name => expand(root, child(name), rest))
  }
  return expand(root, child(segment!), rest)
}

const key = (path: string) => { let value = resolve(path); try { value = realpathSync(value) } catch { /* not on disk */ } return process.platform === 'win32' ? value.toLowerCase() : value }
const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
const readJson = (path: string): Record<string, unknown> => {
  try { const value: unknown = JSON.parse(readFileSync(path, 'utf8')); requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), 'not an object'); return value as Record<string, unknown> }
  catch { throw new Error(`Cannot read ${path} as a JSON object`) }
}
export const readPackageJson = readJson

/** Finds the workspace packages of the project at `root` (pnpm-workspace.yaml `packages`, else package.json `workspaces`) and its pnpm catalogs. */
export function loadWorkspace(root: string): Workspace {
  let patterns: string[] = []
  let yaml: Record<string, Yaml> | undefined
  const yamlFile = join(root, 'pnpm-workspace.yaml')
  if (existsSync(yamlFile)) {
    const parsed = parseYamlSubset(readFileSync(yamlFile, 'utf8'))
    requireValue(parsed === null || (typeof parsed === 'object' && !Array.isArray(parsed)), 'pnpm-workspace.yaml must be a mapping')
    yaml = (parsed ?? {}) as Record<string, Yaml>
    const list = yaml.packages
    requireValue(list === undefined || list === null || (Array.isArray(list) && list.every(item => typeof item === 'string')), 'pnpm-workspace.yaml packages must be a list of globs')
    patterns = (list ?? []) as string[]
  }
  const rootJson = join(root, 'package.json')
  if (!patterns.length && existsSync(rootJson)) {
    const workspaces = readJson(rootJson).workspaces
    const list = Array.isArray(workspaces) ? workspaces : (workspaces && typeof workspaces === 'object' ? (workspaces as { packages?: unknown }).packages : undefined)
    requireValue(list === undefined || (Array.isArray(list) && list.every(item => typeof item === 'string')), 'package.json workspaces must be a list of globs')
    patterns = (list ?? []) as string[]
  }
  const includes = patterns.filter(pattern => !pattern.startsWith('!')).map(normalizePattern)
  const excludes = patterns.filter(pattern => pattern.startsWith('!')).map(pattern => globToRegExp(normalizePattern(pattern.slice(1))))
  const packages = new Map<string, WorkspacePackage>(), dirs = new Map<string, WorkspacePackage>()
  for (const pattern of includes) {
    for (const rel of [...new Set(expand(root, '', pattern.split('/').filter(Boolean)))].sort()) {
      if (excludes.some(matcher => matcher.test(rel))) continue
      const dir = resolve(root, rel), pkg = readJson(join(dir, 'package.json')), name = text(pkg.name)
      if (!name || packages.has(name)) continue
      const found = { name, version: text(pkg.version) ?? '0.0.0', dir, pkg }
      packages.set(name, found); dirs.set(key(dir), found)
    }
  }
  const catalogs = (): Record<string, Record<string, Yaml> | undefined> => {
    const result: Record<string, Record<string, Yaml> | undefined> = {}
    const named = yaml?.catalogs
    if (named && typeof named === 'object' && !Array.isArray(named)) for (const [catalog, entries] of Object.entries(named)) if (entries && typeof entries === 'object' && !Array.isArray(entries)) result[catalog] = entries
    const plain = yaml?.catalog
    if (plain && typeof plain === 'object' && !Array.isArray(plain)) result.default = plain
    return result
  }
  return {
    root, packages,
    byDir: directory => dirs.get(key(directory)),
    catalog(spec, name) {
      const catalogName = spec.slice('catalog:'.length).trim() || 'default'
      requireValue(yaml, `Cannot resolve "${spec}" for ${name}: there is no pnpm-workspace.yaml with catalogs at ${relative(process.cwd(), root) || '.'} (only pnpm catalogs are supported)`)
      const version = catalogs()[catalogName]?.[name]
      requireValue(typeof version === 'string' && version.length > 0, `Cannot resolve "${spec}" for ${name}: pnpm-workspace.yaml has no ${catalogName === 'default' ? 'catalog' : `catalogs.${catalogName}`} entry for it`)
      return version
    },
  }
}
