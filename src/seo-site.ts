// Pure parsers for robots.txt and XML sitemaps used by the SEO audit. No I/O.
import { decodeEntities } from './seo-html.js'

export interface RobotsRule { allow: boolean; pattern: string }
export interface Robots { rules: RobotsRule[]; sitemaps: string[] }

/** Rules of the `User-agent: *` groups plus every `Sitemap:` line. */
export function parseRobots(text: string): Robots {
  const robots: Robots = { rules: [], sitemaps: [] }
  let agents: string[] = [], collecting = true
  for (const raw of text.replace(/^﻿/u, '').split(/\r\n|\r|\n/u)) {
    const line = raw.replace(/#.*$/u, '').trim()
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const field = line.slice(0, colon).trim().toLowerCase(), value = line.slice(colon + 1).trim()
    if (field === 'user-agent') {
      if (!collecting) { agents = []; collecting = true }
      agents.push(value.toLowerCase())
    } else if (field === 'sitemap') { if (value) robots.sitemaps.push(value) }
    else if (field === 'allow' || field === 'disallow') {
      collecting = false
      if (value && agents.includes('*')) robots.rules.push({ allow: field === 'allow', pattern: value })
    } else collecting = false
  }
  return robots
}

function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$')
  const source = (anchored ? pattern.slice(0, -1) : pattern).split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&')).join('.*')
  return new RegExp(`^${source}${anchored ? '$' : ''}`, 'u').test(path)
}

/** Longest matching pattern wins; Allow beats Disallow on a tie; no match means allowed. `path` includes the query string. */
export function robotsDecision(robots: Robots, path: string): { allowed: boolean; pattern?: string } {
  let best: RobotsRule | undefined
  for (const rule of robots.rules) {
    if (!patternMatches(rule.pattern, path)) continue
    if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)) best = rule
  }
  return best ? { allowed: best.allow, pattern: best.pattern } : { allowed: true }
}

export interface SitemapEntry { loc?: string; lastmod?: string; images: (string | undefined)[] }
export interface Sitemap { root: string; entries: SitemapEntry[] }

/** A minimal XML reader: enough to validate sitemap shape. Returns an error text for malformed XML. Entities are never expanded beyond the five predefined and numeric ones. */
export function parseSitemap(xml: string): Sitemap | { error: string } {
  const stack: { name: string; text: string; entry?: SitemapEntry }[] = []
  const entries: SitemapEntry[] = []
  let root: string | undefined, index = 0, current: SitemapEntry | undefined, image: { loc?: string } | undefined
  const local = (name: string) => name.slice(name.indexOf(':') + 1)
  const text = xml.replace(/^﻿/u, '')
  const close = (name: string) => {
    const top = stack.pop()
    const depth = stack.length
    if (!top) return
    const value = decodeEntities(top.text).trim()
    if (depth === 2 && local(top.name) === 'loc' && current) current.loc = value
    else if (depth === 2 && local(top.name) === 'lastmod' && current) current.lastmod = value
    else if (depth === 3 && local(top.name) === 'loc' && image) image.loc = value
    else if (depth === 2 && top.name.includes(':') && local(top.name) === 'image' && current) { current.images.push(image?.loc); image = undefined }
    else if (depth === 1 && (local(top.name) === 'url' || local(top.name) === 'sitemap') && current) { entries.push(current); current = undefined }
  }
  while (index < text.length) {
    const open = text.indexOf('<', index)
    if (open < 0) { if (stack.length) stack[stack.length - 1]!.text += text.slice(index); break }
    if (stack.length && open > index) stack[stack.length - 1]!.text += text.slice(index, open)
    if (text.startsWith('<!--', open)) {
      const end = text.indexOf('-->', open + 4)
      if (end < 0) return { error: 'unterminated comment' }
      index = end + 3; continue
    }
    if (text.startsWith('<![CDATA[', open)) {
      const end = text.indexOf(']]>', open + 9)
      if (end < 0) return { error: 'unterminated CDATA section' }
      if (stack.length) stack[stack.length - 1]!.text += text.slice(open + 9, end).replace(/&/gu, '&amp;')
      index = end + 3; continue
    }
    if (text[open + 1] === '?' || text[open + 1] === '!') {
      const end = text.indexOf('>', open + 2)
      if (end < 0) return { error: 'unterminated declaration' }
      index = end + 1; continue
    }
    let end = open + 1, quote = ''
    for (; end < text.length; end++) {
      const char = text[end]!
      if (quote) { if (char === quote) quote = '' } else if (char === '"' || char === "'") quote = char
      else if (char === '>') break
    }
    if (end >= text.length) return { error: 'unterminated tag' }
    const body = text.slice(open + 1, end)
    index = end + 1
    if (body.startsWith('/')) {
      const name = body.slice(1).trim()
      if (!stack.length || stack[stack.length - 1]!.name !== name) return { error: `unexpected closing tag </${name.slice(0, 40)}>` }
      close(name); continue
    }
    const selfClosing = body.endsWith('/')
    const name = body.replace(/\/$/u, '').trim().split(/\s/u)[0] ?? ''
    if (!name) return { error: 'empty tag name' }
    if (root === undefined) {
      if (stack.length === 0) root = local(name)
    } else if (stack.length === 0) return { error: 'more than one root element' }
    stack.push({ name, text: '' })
    if (stack.length === 2 && (local(name) === 'url' || local(name) === 'sitemap')) current = { images: [] }
    if (stack.length === 3 && name.includes(':') && local(name) === 'image' && current) image = {}
    if (selfClosing) close(name)
  }
  if (root === undefined) return { error: 'no root element' }
  if (stack.length) return { error: `unclosed <${stack[stack.length - 1]!.name.slice(0, 40)}>` }
  return { root, entries }
}

/** W3C datetime: YYYY, YYYY-MM, YYYY-MM-DD or a full date with time and a zone. */
export function validLastmod(value: string): boolean {
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2})))?)?)?$/u.exec(value)
  if (!match) return false
  const [, year, month, day, hour, minute, second, zoneHour, zoneMinute] = match
  if (month !== undefined && (Number(month) < 1 || Number(month) > 12)) return false
  if (day !== undefined && (Number(day) < 1 || Number(day) > new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate())) return false
  if (hour !== undefined && (Number(hour) > 23 || Number(minute) > 59 || (second !== undefined && Number(second) > 59))) return false
  if (zoneHour !== undefined && (Number(zoneHour) > 23 || Number(zoneMinute) > 59)) return false
  return true
}
