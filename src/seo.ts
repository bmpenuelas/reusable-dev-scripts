// `rds seo check`: SEO and social-sharing metadata audit of live URLs (SSR or static) or built HTML files.
// Read-only: GET requests only, bounded in time, size, redirects and concurrency, never with cookies or credentials.
import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { posix } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { globToRegExp } from './archive.js'
import { requireLanAddress } from './network.js'
import { Failure, inside, requireValue } from './runtime.js'
import { getPage, httpUrl, pool, type FetchedPage } from './seo-fetch.js'
import { linksWithRel, metaValues, scanHtml, type HtmlScan } from './seo-html.js'
import { seoRules, validateSeoTarget, type SeoLevel } from './seo-rules.js'
import { parseRobots, parseSitemap, robotsDecision, validLastmod, type Robots } from './seo-site.js'
import type { Context } from './context.js'
import type { SeoTarget } from './types.js'

export { seoRules } from './seo-rules.js'

export interface CheckSeoOptions extends SeoTarget {
  /** Base for `files` (default the current directory). */
  root?: string
  /** Check at most this many URLs and files in total. */
  maxUrls?: number
  /** Injected for tests; the global fetch otherwise. */
  fetch?: typeof fetch
}
export interface SeoFinding { rule: string; level: SeoLevel; url: string; message: string; value?: string }
export interface SeoPage { url: string; source: 'url' | 'sitemap' | 'file'; finalUrl?: string; status?: number; ms?: number; bytes?: number }
export interface SeoReport {
  /** False when any finding has level error. */
  ok: boolean
  summary: { urls: number; errors: number; warnings: number; info: number }
  pages: SeoPage[]
  findings: SeoFinding[]
}

const defaultUserAgent = 'rds-seo-check/1.0'
const sitemapLimit = 50 * 1024 * 1024
const imageLimit = 10 * 1024 * 1024
const clip = (value: string, length = 120) => { const text = value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim(); return text.length > length ? `${text.slice(0, length - 3)}...` : text }
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const stripHash = (url: string) => { const parsed = new URL(url); parsed.hash = ''; return parsed.href }
const chars = (text: string) => [...text].length

interface Run {
  target: SeoTarget
  fetcher: typeof fetch
  base: URL | undefined
  userAgent: string
  findings: SeoFinding[]
  images: Map<string, Promise<ImageInfo>>
  add(rule: string, url: string, message: string, value?: string, level?: SeoLevel): void
  get(url: string, extra?: { userAgent?: string; maxBytes?: number; accept?: string }): Promise<FetchedPage>
}
interface ImageInfo { error?: string; status?: number; contentType?: string; width?: number; height?: number }
interface Page { label: string; url: string; scan: HtmlScan; headers: Headers; offline: boolean; bytes: number }

function makeRun(target: SeoTarget, fetcher: typeof fetch, base: URL | undefined): Run {
  const findings: SeoFinding[] = []
  const userAgent = target.userAgent ?? defaultUserAgent
  return {
    target, fetcher, base, userAgent, findings, images: new Map(),
    add(rule, url, message, value, level) {
      const configured = target.rules?.[rule]
      if (configured === 'off') return
      findings.push({ rule, level: configured ?? level ?? seoRules[rule]!.level, url, message: clip(message, 300), ...(value !== undefined ? { value: clip(value) } : {}) })
    },
    get(url, extra = {}) {
      return getPage(url, { fetcher, userAgent: extra.userAgent ?? userAgent, headers: target.headers, timeout: target.timeout ?? 10, maxBytes: extra.maxBytes ?? target.maxBytes ?? 2 * 1024 * 1024, ...(extra.accept ? { accept: extra.accept } : {}) })
    },
  }
}

// ---------------------------------------------------------------- HTML rules

const languageTag = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u
const hreflangTag = /^(?:x-default|[A-Za-z]{2,3}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|\d{3}))?)$/u
const first = (values: string[]) => values.find(value => value.length > 0)
const og = (scan: HtmlScan, key: string) => first(metaValues(scan, key, ['property', 'name']))
const tw = (scan: HtmlScan, key: string) => first(metaValues(scan, key, ['name', 'property']))

function directives(scan: HtmlScan, headers: Headers) {
  const meta = new Set<string>(), header = new Set<string>()
  for (const name of ['robots', 'googlebot', 'bingbot']) for (const content of metaValues(scan, name, ['name'])) for (const token of content.toLowerCase().split(',')) meta.add(token.trim())
  let bot: string | undefined
  for (const piece of (headers.get('x-robots-tag') ?? '').toLowerCase().split(',')) {
    const match = /^\s*([a-z0-9_-]+)\s*:\s*(.*)$/u.exec(piece)
    const prefixed = match && !['unavailable_after', 'max-snippet', 'max-image-preview', 'max-video-preview'].includes(match[1]!)
    if (prefixed) bot = match[1]
    const token = (prefixed ? match[2]! : piece).trim()
    if (bot === undefined || ['googlebot', 'bingbot'].includes(bot)) header.add(token)
  }
  for (const set of [meta, header]) if (set.has('none')) { set.add('noindex'); set.add('nofollow') }
  return { meta, header }
}

interface JsonLdResult { problems: { rule: string; message: string; value?: string }[]; types: Set<string> }
function analyzeJsonLd(blocks: string[]): JsonLdResult {
  const result: JsonLdResult = { problems: [], types: new Set() }
  const collect = (node: unknown, depth: number) => {
    if (depth > 20) return
    if (Array.isArray(node)) { for (const item of node) collect(item, depth + 1); return }
    if (!isObject(node)) return
    const type = node['@type']
    for (const name of Array.isArray(type) ? type : [type]) if (typeof name === 'string') result.types.add(name.replace(/^https?:\/\/schema\.org\//u, ''))
    for (const value of Object.values(node)) collect(value, depth + 1)
  }
  blocks.forEach((text, index) => {
    let data: unknown
    try { data = JSON.parse(text.replace(/^﻿/u, '')) } catch (error) {
      result.problems.push({ rule: 'json-ld-parse', message: `JSON-LD block ${index + 1} is not valid JSON: ${error instanceof Error ? error.message : 'parse error'}`, value: text.trim().slice(0, 120) })
      return
    }
    collect(data, 0)
    for (const root of Array.isArray(data) ? data : [data]) {
      if (!isObject(root)) { result.problems.push({ rule: 'json-ld-type', message: `JSON-LD block ${index + 1} is not an object` }); continue }
      if (!('@context' in root)) result.problems.push({ rule: 'json-ld-context', message: `JSON-LD block ${index + 1} has no @context` })
      const nodes = Array.isArray(root['@graph']) ? [...(('@type' in root) ? [root] : []), ...root['@graph']] : [root]
      for (const node of nodes) {
        if (!isObject(node)) continue
        const reference = Object.keys(node).every(key => key === '@id' || key === '@context')
        if (!('@type' in node) && !reference) result.problems.push({ rule: 'json-ld-type', message: `A JSON-LD node in block ${index + 1} has no @type`, value: JSON.stringify(node).slice(0, 120) })
      }
    }
  })
  return result
}

async function imageInfo(run: Run, url: string): Promise<ImageInfo> {
  let pending = run.images.get(url)
  if (!pending) {
    pending = (async () => {
      const page = await run.get(url, { maxBytes: imageLimit, accept: 'image/*,*/*;q=0.5' })
      if (page.error) return { error: page.error }
      const contentType = (page.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      const info: ImageInfo = { status: page.status, contentType }
      if (page.status !== 200 || !contentType.startsWith('image/')) return info
      try {
        const sharp = (await import('sharp')).default
        const meta = await sharp(page.body).metadata()
        if (meta.width && meta.height) { info.width = meta.width; info.height = meta.height }
      } catch { /* Reported as unreadable by the caller. */ }
      return info
    })()
    run.images.set(url, pending)
  }
  return pending
}

/** Development servers serve plain http; that is not worth a warning. */
const isLocalHost = (host: string) => /^(?:localhost|\[::1\]|127(?:\.\d{1,3}){3})$|\.(?:localhost|test)$/iu.test(host)
/** Offline, a file cannot say whether its site serves /about or /about/, so a trailing slash is not a difference there. */
const same = (a: string, b: string, ignoreSlash = false) => {
  try { const trim = (url: string) => ignoreSlash ? stripHash(url).replace(/(?<=[^/])\/(?=\?|$)/u, '') : stripHash(url); return trim(a) === trim(b) } catch { return false }
}

/** Every per-page rule except the ones that compare pages with each other. */
async function analyzePage(run: Run, page: Page) {
  const { scan, label, headers } = page, target = run.target
  const say = (rule: string, message: string, value?: string, level?: SeoLevel) => run.add(rule, label, message, value, level)
  const expectIndexable = target.expectIndexable !== false

  if (!page.offline) {
    if (page.bytes > 1024 * 1024) say('page-size', `The HTML is ${(page.bytes / 1024 / 1024).toFixed(1)} MiB; search engines read only the first part of very large pages`, `${page.bytes} bytes`)
  }
  if (scan.lang === undefined || scan.lang === '') say('html-lang', 'The <html> element has no lang attribute')
  else if (!languageTag.test(scan.lang)) say('html-lang', 'The <html lang> value is not a valid language tag', scan.lang)

  const title = scan.title
  const titleRange = { min: target.title?.min ?? 10, max: target.title?.max ?? 60 }
  if (title === undefined || title === '') say('title', 'The page has no <title>')
  else if (chars(title) < titleRange.min || chars(title) > titleRange.max) say('title-length', `The title is ${chars(title)} characters; expected ${titleRange.min}-${titleRange.max}`, title)

  const description = first(metaValues(scan, 'description', ['name']))
  const descriptionRange = { min: target.description?.min ?? 50, max: target.description?.max ?? 160 }
  if (description === undefined) say('meta-description', 'The page has no meta description')
  else if (chars(description) < descriptionRange.min || chars(description) > descriptionRange.max) say('meta-description-length', `The description is ${chars(description)} characters; expected ${descriptionRange.min}-${descriptionRange.max}`, description)

  const viewport = first(metaValues(scan, 'viewport', ['name']))
  if (viewport === undefined) say('viewport', 'No <meta name="viewport">: the page is not mobile friendly')
  else if (!/width\s*=\s*device-width/iu.test(viewport)) say('viewport', 'The viewport does not set width=device-width', viewport)

  // Robots directives.
  const found = directives(scan, headers)
  for (const [rule, set, where] of [['robots-meta', found.meta, 'robots meta tag'], ['x-robots-tag', found.header, 'X-Robots-Tag header']] as const) {
    if (page.offline && rule === 'x-robots-tag') continue
    if (!expectIndexable) continue
    if (set.has('noindex')) say(rule, `The ${where} says noindex, but the page is expected to be indexable`, [...set].join(', '))
    if (set.has('nofollow')) say(rule, `The ${where} says nofollow: links on the page pass no ranking signals`, [...set].join(', '), 'warn')
  }
  if (!expectIndexable && !found.meta.has('noindex') && !found.header.has('noindex')) say('robots-meta', 'expectIndexable is false but the page has no noindex (robots meta or X-Robots-Tag)')

  // Canonical.
  const canonicals = linksWithRel(scan, 'canonical')
  if (canonicals.length === 0) { if (expectIndexable) say('canonical', 'The page has no canonical link') }
  else {
    if (canonicals.length > 1) say('canonical-multiple', `The page has ${canonicals.length} canonical links; search engines ignore them all when they disagree`, canonicals.map(link => link.href ?? '').join(' | '))
    const href = (canonicals[0]!.href ?? '').trim()
    if (!/^https?:\/\//iu.test(href) || !URL.canParse(href)) say('canonical-absolute', 'The canonical URL must be an absolute http(s) URL', href)
    else {
      if (run.base && new URL(href).origin !== run.base.origin) say('canonical-origin', `The canonical URL is on ${new URL(href).origin}, not ${run.base.origin}`, href)
      else if (run.base && !same(href, page.url, page.offline)) say('canonical-mismatch', 'The canonical URL differs from the URL of the page', href)
    }
  }

  // Open Graph.
  const requireOg = (key: string, rule: string, level?: SeoLevel) => { const value = og(scan, key); if (!value) say(rule, `No ${key}: shared links lose their ${key.slice(3).replace('_', ' ')}`, undefined, level); return value }
  requireOg('og:title', 'og-title'); requireOg('og:description', 'og-description')
  const ogUrl = requireOg('og:url', 'og-url')
  if (ogUrl) {
    const canonical = canonicals[0]?.href
    if (canonical && URL.canParse(canonical) && URL.canParse(ogUrl) && !same(canonical, ogUrl)) say('og-url', 'og:url differs from the canonical URL', ogUrl)
    else if (!URL.canParse(ogUrl)) say('og-url', 'og:url must be an absolute URL', ogUrl)
  }
  requireOg('og:type', 'og-type')
  requireOg('og:site_name', 'og-site-name')

  const imageUrl = og(scan, 'og:image') ?? og(scan, 'og:image:url') ?? og(scan, 'og:image:secure_url')
  const twitterCard = tw(scan, 'twitter:card')
  if (!imageUrl) say('og-image', 'No og:image: shared links show no preview image')
  else {
    const absolute = /^https?:\/\//iu.test(imageUrl)
    if (!absolute) say('og-image', 'og:image must be an absolute URL; platforms do not resolve relative ones', imageUrl, 'error')
    else if (/^http:/iu.test(imageUrl) && !isLocalHost(new URL(imageUrl).hostname)) say('og-image', 'og:image should use https', imageUrl)
    if (!first(metaValues(scan, 'og:image:alt', ['property', 'name']))) say('og-image-alt', 'No og:image:alt: the preview image has no description for screen readers')
    const minWidth = target.ogImage?.minWidth ?? 1200, minHeight = target.ogImage?.minHeight ?? 630
    let width: number | undefined, height: number | undefined
    const declared = { width: Number.parseInt(og(scan, 'og:image:width') ?? '', 10), height: Number.parseInt(og(scan, 'og:image:height') ?? '', 10) }
    const resolved = httpUrl(imageUrl, page.url)
    if (!page.offline && target.ogImage?.check !== false && resolved) {
      const info = await imageInfo(run, resolved.href)
      if (info.error) say('og-image-fetch', `The og:image could not be fetched: ${info.error}`, imageUrl)
      else if (info.status !== 200) say('og-image-fetch', `The og:image returned HTTP ${info.status}`, imageUrl)
      else if (!info.contentType?.startsWith('image/')) say('og-image-fetch', `The og:image is ${info.contentType || 'not an image'}, not image/*`, imageUrl)
      else {
        if (info.contentType === 'image/svg+xml') say('og-image-fetch', 'The og:image is an SVG; most platforms do not render it', imageUrl, 'warn')
        if (info.width && info.height) { width = info.width; height = info.height }
        else say('og-image-size', 'The og:image dimensions could not be read', imageUrl)
        if (width && height && Number.isFinite(declared.width) && Number.isFinite(declared.height) && (declared.width !== width || declared.height !== height)) say('og-image-size', `og:image:width/height declare ${declared.width}x${declared.height} but the image is ${width}x${height}`, imageUrl)
      }
    } else if (Number.isFinite(declared.width) && Number.isFinite(declared.height)) { width = declared.width; height = declared.height }
    if (width && height && (width < minWidth || height < minHeight)) say('og-image-size', `The og:image is ${width}x${height}, smaller than the recommended ${minWidth}x${minHeight}`, imageUrl)
  }

  // Twitter/X: it falls back to og:title, og:description and og:image, but needs twitter:card to pick a layout.
  if (!twitterCard) say('twitter-card', 'No twitter:card: X falls back to a small summary card at best')
  else if (!['summary', 'summary_large_image', 'app', 'player'].includes(twitterCard)) say('twitter-card', 'Unknown twitter:card type', twitterCard)
  else if (twitterCard.startsWith('summary') && !tw(scan, 'twitter:image') && !tw(scan, 'twitter:image:src') && !imageUrl) say('twitter-image', `A ${twitterCard} card needs twitter:image or an og:image fallback`)

  // JSON-LD.
  const jsonLd = analyzeJsonLd(scan.jsonLd)
  for (const problem of jsonLd.problems) say(problem.rule, problem.message, problem.value)
  for (const type of target.requireJsonLdTypes ?? []) if (!jsonLd.types.has(type.replace(/^https?:\/\/schema\.org\//u, ''))) say('json-ld-required', `No JSON-LD node of type ${type}`, type)

  // Content structure.
  if (scan.h1 === 0) say('h1', 'The page has no <h1> in its HTML (a client-rendered heading is not seen by crawlers that skip JavaScript)')
  else if (scan.h1 > 1) say('h1-multiple', `The page has ${scan.h1} <h1> elements`, String(scan.h1))
  if (scan.images.withoutAlt > 0) say('img-alt', `${scan.images.withoutAlt} of ${scan.images.total} images have no alt attribute`, String(scan.images.withoutAlt))

  // hreflang.
  const alternates = linksWithRel(scan, 'alternate'), languages = alternates.filter(link => link.hreflang !== undefined)
  if (languages.length > 0) {
    const codes = new Set<string>()
    for (const link of languages) {
      const code = (link.hreflang ?? '').trim()
      if (!hreflangTag.test(code)) say('hreflang', 'Invalid hreflang language code', code)
      else if (codes.has(code.toLowerCase())) say('hreflang', 'Duplicate hreflang code', code)
      codes.add(code.toLowerCase())
      if (!/^https?:\/\//iu.test(link.href ?? '') || !URL.canParse(link.href!)) say('hreflang', 'An hreflang link must use an absolute URL', link.href ?? '')
    }
    if (!codes.has('x-default')) say('hreflang-x-default', 'hreflang links without an x-default entry')
  }

  // Discovery links, reported for information.
  const feeds = alternates.filter(link => ['application/rss+xml', 'application/atom+xml'].includes((link.type ?? '').toLowerCase()))
  if (feeds.length) say('feed-link', `${feeds.length} feed link${feeds.length > 1 ? 's' : ''} found`, feeds.map(link => link.href ?? '').join(', '))
  const embeds = alternates.filter(link => /oembed/iu.test(link.type ?? ''))
  if (embeds.length) say('oembed-link', `${embeds.length} oEmbed link${embeds.length > 1 ? 's' : ''} found`, embeds.map(link => link.href ?? '').join(', '))
  if (!first(metaValues(scan, 'theme-color', ['name']))) say('theme-color', 'No theme-color meta')
  if (linksWithRel(scan, 'manifest').length === 0) say('manifest', 'No web app manifest link')
  if (!scan.links.some(link => (link.rel ?? '').toLowerCase().split(/\s+/u).some(token => token === 'icon' || token === 'apple-touch-icon' || token === 'apple-touch-icon-precomposed'))) say('icon', 'No icon link: browsers fall back to requesting /favicon.ico')
}

/** The fields a social crawler reads, for comparing what different user agents are served. */
function digest(scan: HtmlScan, headers: Headers): Record<string, string> {
  const found = directives(scan, headers)
  return {
    title: scan.title ?? '', description: first(metaValues(scan, 'description', ['name'])) ?? '', canonical: linksWithRel(scan, 'canonical')[0]?.href ?? '',
    robots: [...found.meta, ...found.header].filter(Boolean).sort().join(','),
    'og:title': og(scan, 'og:title') ?? '', 'og:description': og(scan, 'og:description') ?? '', 'og:image': og(scan, 'og:image') ?? '', 'og:url': og(scan, 'og:url') ?? '',
    'twitter:card': tw(scan, 'twitter:card') ?? '', 'twitter:image': tw(scan, 'twitter:image') ?? '',
  }
}

// ---------------------------------------------------------------- site files

async function loadRobots(run: Run): Promise<{ robots?: Robots; url: string }> {
  const url = new URL('/robots.txt', run.base).href
  const page = await run.get(url, { accept: 'text/plain,*/*;q=0.5' })
  if (page.error || page.status !== 200) { run.add('robots-fetch', url, page.error ? `robots.txt could not be fetched: ${page.error}` : `robots.txt returned HTTP ${page.status}`); return { url } }
  const robots = parseRobots(page.body.toString('utf8'))
  if (robots.sitemaps.length === 0) run.add('robots-sitemap', url, 'robots.txt has no Sitemap: line')
  return { robots, url }
}

interface SitemapState { urls: string[]; fetched: Set<string> }
const aggregate = (run: Run, rule: string, url: string, bad: string[], what: string, level?: SeoLevel) => {
  if (bad.length) run.add(rule, url, `${bad.length} ${what}`, bad[0], level)
}

async function loadSitemap(run: Run, url: string, state: SitemapState, depth: number, explicit: boolean): Promise<boolean> {
  state.fetched.add(url)
  const level: SeoLevel = explicit || depth > 0 ? 'error' : 'warn'
  const page = await run.get(url, { maxBytes: sitemapLimit + 1, accept: 'application/xml,text/xml,*/*;q=0.5' })
  if (page.error || page.status !== 200) { run.add('sitemap-fetch', url, page.error ? `The sitemap could not be fetched: ${page.error}` : `The sitemap returned HTTP ${page.status}`, undefined, level); return false }
  let bytes = page.body
  if (page.truncated) { run.add('sitemap-limits', url, 'The sitemap is larger than 50 MB'); return true }
  if (/\.gz(?:$|\?)/iu.test(url) || (bytes[0] === 0x1f && bytes[1] === 0x8b)) {
    try { bytes = gunzipSync(bytes, { maxOutputLength: sitemapLimit + 1 }) } catch { run.add('sitemap-limits', url, 'The sitemap is not valid gzip or is larger than 50 MB uncompressed'); return true }
  }
  if (bytes.length > sitemapLimit) { run.add('sitemap-limits', url, 'The sitemap is larger than 50 MB uncompressed'); return true }
  const parsed = parseSitemap(bytes.toString('utf8'))
  if ('error' in parsed) { run.add('sitemap-format', url, `The sitemap is not well-formed XML: ${parsed.error}`); return true }
  if (parsed.root !== 'urlset' && parsed.root !== 'sitemapindex') { run.add('sitemap-format', url, `The sitemap root is <${parsed.root.slice(0, 40)}>; expected <urlset> or <sitemapindex>`); return true }
  if (parsed.entries.length > 50000) run.add('sitemap-limits', url, `The sitemap lists ${parsed.entries.length} entries; the limit is 50,000`)
  const base = run.base!
  const locs: string[] = [], missing: string[] = [], relative: string[] = [], foreign: string[] = []
  for (const entry of parsed.entries) {
    if (!entry.loc) { missing.push(''); continue }
    const parsedLoc = httpUrl(entry.loc)
    if (!parsedLoc || !/^https?:\/\//iu.test(entry.loc)) { relative.push(entry.loc); continue }
    if (parsedLoc.host !== base.host) { foreign.push(entry.loc); continue }
    locs.push(parsedLoc.href)
  }
  aggregate(run, 'sitemap-loc', url, missing, '<loc> elements are missing or empty')
  aggregate(run, 'sitemap-loc', url, relative, '<loc> values are not absolute http(s) URLs')
  aggregate(run, 'sitemap-loc', url, foreign, `<loc> values are not on ${base.host}`)
  aggregate(run, 'sitemap-lastmod', url, parsed.entries.map(entry => entry.lastmod).filter((value): value is string => value !== undefined && !validLastmod(value)), '<lastmod> values are not W3C dates (YYYY-MM-DD or a full datetime with a zone)')
  aggregate(run, 'sitemap-image', url, parsed.entries.flatMap(entry => entry.images).filter(image => !image || !/^https?:\/\//iu.test(image)).map(image => image ?? ''), 'image:image entries have no absolute image:loc')
  if (parsed.root === 'urlset') { state.urls.push(...locs); return true }
  if (depth >= 2) { run.add('sitemap-format', url, 'Sitemap indexes are nested too deeply'); return true }
  const children = [...new Set(locs)].filter(loc => !state.fetched.has(loc))
  if (children.length > 50) run.add('sitemap-limits', url, `Only the first 50 of ${children.length} child sitemaps are read`, undefined, 'info')
  for (const child of children.slice(0, 50)) await loadSitemap(run, child, state, depth + 1, true)
  return true
}

// ---------------------------------------------------------------- files

interface FileJob { label: string; abs: string; webPath: string }
async function expandFiles(root: string, patterns: string[]): Promise<FileJob[]> {
  const jobs = new Map<string, FileJob>()
  const add = (label: string, webRoot: string) => {
    const relative = posix.relative(webRoot, label)
    const webPath = `/${relative}`.replace(/\/index\.html?$/u, '/')
    if (!jobs.has(label)) jobs.set(label, { label, abs: inside(root, label), webPath })
  }
  for (const raw of patterns) {
    const pattern = raw.replaceAll('\\', '/').replace(/^\.\//u, '')
    const segments = pattern.split('/'), literal: string[] = []
    for (const segment of segments) { if (/[*?]/u.test(segment)) break; literal.push(segment) }
    if (!/[*?]/u.test(pattern)) {
      const abs = inside(root, pattern)
      requireValue(existsSync(abs) && (await stat(abs)).isFile(), `SEO file not found: ${pattern}`)
      add(pattern, literal.slice(0, -1).join('/'))
      continue
    }
    const directory = literal.join('/'), expression = globToRegExp(pattern), matches: string[] = []
    let visited = 0
    const walk = async (dir: string) => {
      for (const entry of await readdir(inside(root, dir || '.'), { withFileTypes: true }).catch(() => [])) {
        if (entry.isSymbolicLink() || ++visited > 100000) continue
        const path = dir ? `${dir}/${entry.name}` : entry.name
        if (entry.isDirectory()) await walk(path)
        else if (entry.isFile() && expression.test(path)) matches.push(path)
      }
    }
    await walk(directory)
    requireValue(matches.length > 0, `No files match ${pattern}`)
    for (const match of matches.sort()) add(match, directory)
  }
  return [...jobs.values()]
}

// ---------------------------------------------------------------- orchestration

function resolveUrl(value: string, base: URL | undefined): string {
  const absolute = /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(value)
  requireValue(absolute || base, `The URL ${clip(value, 60)} is relative and needs a baseUrl`)
  const url = httpUrl(value, absolute ? undefined : base!.href)
  requireValue(url, `${clip(value, 60)} is not an http(s) URL without credentials`)
  url.hash = ''
  return url.href
}

function sample<T>(items: T[], count: number, how: 'first' | 'spread'): T[] {
  if (count >= items.length) return items
  if (how === 'first') return items.slice(0, count)
  return Array.from({ length: count }, (_, index) => items[count === 1 ? 0 : Math.round(index * (items.length - 1) / (count - 1))]!)
}

export async function checkSeo(options: CheckSeoOptions): Promise<SeoReport> {
  const { root = process.cwd(), maxUrls, fetch: fetcher = fetch, ...target } = options
  validateSeoTarget(target, 'SEO options')
  requireValue(!target.baseUrl?.includes('{'), 'Expand {env} and {lan-address} in baseUrl before calling checkSeo')
  if (maxUrls !== undefined) requireValue(Number.isInteger(maxUrls) && maxUrls > 0, 'maxUrls must be a positive integer')
  const given = target.urls ?? []
  let base = target.baseUrl ? new URL(resolveUrl(target.baseUrl, undefined)) : undefined
  if (!base) { const absolute = given.find(url => httpUrl(url)); if (absolute) base = new URL(new URL(absolute).origin + '/') }
  const files = target.files ?? []
  const online = given.length > 0 || (files.length === 0 && base !== undefined)
  requireValue(given.length > 0 || files.length > 0 || base, 'Nothing to check: give a baseUrl, urls or files')
  const run = makeRun(target, fetcher, base)
  const pages: SeoPage[] = []
  const order: string[] = []
  const checked: { label: string; url: string; title?: string; description?: string }[] = []

  // Site-wide files first, then pages.
  let robots: Robots | undefined
  let robotsUrl: string | undefined
  if (online && base && target.robots !== false) { const loaded = await loadRobots(run); robots = loaded.robots; robotsUrl = loaded.url; order.push(loaded.url) }
  const sitemap = { urls: [] as string[], fetched: new Set<string>() }
  if (online && base && target.sitemap !== false) {
    const explicit = target.sitemap !== undefined
    const start = typeof target.sitemap === 'string' ? resolveUrl(target.sitemap, base) : new URL('/sitemap.xml', base).href
    order.push(start)
    const loaded = await loadSitemap(run, start, sitemap, 0, explicit)
    if (!loaded && typeof target.sitemap !== 'string') for (const declared of robots?.sitemaps ?? []) {
      const url = httpUrl(declared, base.href)
      if (url && !sitemap.fetched.has(url.href)) { order.push(url.href); if (await loadSitemap(run, url.href, sitemap, 0, true)) break }
    }
  }

  const jobs: { label: string; fetchUrl: string; source: SeoPage['source'] }[] = []
  const seen = new Set<string>()
  const push = (url: string, source: SeoPage['source']) => { if (!seen.has(url)) { seen.add(url); jobs.push({ label: url, fetchUrl: url, source }) } }
  if (online) {
    for (const url of target.urls ?? (base ? [base.href] : [])) push(resolveUrl(url, base), 'url')
    const wanted = target.crawl?.fromSitemap ?? 0
    if (wanted > 0 && base) {
      const candidates = [...new Set(sitemap.urls)].filter(url => new URL(url).origin === base!.origin && !seen.has(stripHash(url)))
      for (const url of sample(candidates, wanted, target.crawl?.sample ?? 'first')) push(stripHash(url), 'sitemap')
    }
  }
  const fileJobs = files.length ? await expandFiles(root, files) : []
  let total = jobs.length + fileJobs.length
  if (maxUrls !== undefined && total > maxUrls) {
    jobs.splice(Math.max(0, maxUrls))
    fileJobs.splice(Math.max(0, maxUrls - jobs.length))
    total = jobs.length + fileJobs.length
  }

  const limit = target.concurrency ?? 4
  const slowMs = target.slowMs ?? 1500
  const maxBytes = target.maxBytes ?? 2 * 1024 * 1024
  await pool(jobs, limit, async job => {
    const label = job.label
    const info: SeoPage = { url: label, source: job.source }
    pages.push(info)
    const fetched = await run.get(job.fetchUrl)
    info.ms = fetched.ms; info.bytes = fetched.body.length
    if (fetched.error) { run.add('http-status', label, `Request failed: ${fetched.error}`); return }
    info.status = fetched.status; info.finalUrl = fetched.finalUrl
    if (fetched.redirects.length > 1) run.add('redirect', label, `${fetched.redirects.length} redirects (${fetched.redirects.map(hop => hop.status).join(' > ')}) before the final URL`, fetched.finalUrl)
    else if (fetched.redirects.length === 1) run.add('redirect', label, `Redirects (HTTP ${fetched.redirects[0]!.status}) to the final URL`, fetched.finalUrl, 'info')
    if (fetched.status !== 200) { run.add('http-status', label, `Expected HTTP 200, got ${fetched.status}${fetched.redirects.length ? ' at the final URL' : ''}`, fetched.finalUrl); return }
    if (fetched.ms > slowMs) run.add('response-time', label, `The response took ${fetched.ms} ms (limit ${slowMs} ms)`, `${fetched.ms} ms`)
    const contentType = (fetched.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
    if (contentType !== 'text/html' && contentType !== 'application/xhtml+xml') { run.add('content-type', label, `The content type is ${contentType || 'missing'}, not text/html`, contentType); return }
    if (fetched.truncated) run.add('page-size', label, `The HTML is larger than maxBytes (${maxBytes}); only the first part was checked`, `${maxBytes} bytes`)
    const scan = scanHtml(fetched.body.toString('utf8'))
    const page: Page = { label, url: fetched.finalUrl, scan, headers: fetched.headers, offline: false, bytes: fetched.body.length }
    await analyzePage(run, page)
    checked.push({ label, url: fetched.finalUrl, title: scan.title, description: first(metaValues(scan, 'description', ['name'])) })
    if (robots) for (const candidate of new Set([job.fetchUrl, fetched.finalUrl])) {
      const url = new URL(candidate)
      if (url.origin !== new URL(robotsUrl!).origin) continue
      const decision = robotsDecision(robots, url.pathname + url.search)
      if (!decision.allowed) { run.add('robots-disallow', label, 'robots.txt disallows this URL for User-agent: *', decision.pattern); break }
    }
    // Social and search bots often get different responses than a browser does.
    const reference = digest(scan, fetched.headers)
    for (const agent of target.botUserAgents ?? []) {
      const name = /[A-Za-z][\w-]*/u.exec(agent)?.[0] ?? agent.slice(0, 20)
      const other = await run.get(job.fetchUrl, { userAgent: agent })
      if (other.error) { run.add('bot-status', label, `${name} could not fetch the page: ${other.error}`); continue }
      if (other.status !== fetched.status) { run.add('bot-status', label, `${name} gets HTTP ${other.status} while the default user agent gets ${fetched.status}`, `${other.status}`); continue }
      const otherType = (other.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      if (otherType !== 'text/html' && otherType !== 'application/xhtml+xml') { run.add('bot-meta', label, `${name} gets ${otherType || 'no content type'} instead of HTML`, otherType); continue }
      const differences = Object.entries(digest(scanHtml(other.body.toString('utf8')), other.headers)).filter(([key, value]) => value !== reference[key]).map(([key]) => key)
      if (stripHash(other.finalUrl) !== stripHash(fetched.finalUrl)) differences.push('final URL')
      if (differences.length) run.add('bot-meta', label, `${name} sees different ${differences.join(', ')} than the default user agent`, differences.join(', '))
    }
  })

  // Files are checked offline, as if served from the assumed base URL.
  const scanned: { job: FileJob; scan: HtmlScan; bytes: number }[] = []
  for (const job of fileJobs) {
    const bytes = (await readFile(job.abs)).subarray(0, maxBytes)
    scanned.push({ job, scan: scanHtml(bytes.toString('utf8')), bytes: bytes.length })
  }
  let fileBase = base
  if (!fileBase) for (const { scan } of scanned) {
    const href = linksWithRel(scan, 'canonical')[0]?.href
    if (href && /^https?:\/\//iu.test(href) && URL.canParse(href)) { fileBase = new URL(new URL(href).origin + '/'); break }
  }
  // The same run (and findings list) with the base URL the files assume.
  const offlineRun: Run = fileBase === base ? run : { ...run, base: fileBase }
  for (const { job, scan, bytes } of scanned) {
    pages.push({ url: job.label, source: 'file', bytes })
    const url = fileBase ? new URL(job.webPath, fileBase).href : `file:///${job.label}`
    await analyzePage(offlineRun, { label: job.label, url, scan, headers: new Headers(), offline: true, bytes })
    checked.push({ label: job.label, url, title: scan.title, description: first(metaValues(scan, 'description', ['name'])) })
  }

  // Duplicates across the checked pages (one page reached through two inputs counts once).
  for (const [rule, field, what] of [['duplicate-title', 'title', 'title'], ['duplicate-description', 'description', 'description']] as const) {
    const groups = new Map<string, typeof checked>()
    for (const entry of checked) {
      const value = entry[field]?.toLowerCase().replace(/\s+/gu, ' ').trim()
      if (value) groups.set(value, [...(groups.get(value) ?? []).filter(other => other.url !== entry.url), entry])
    }
    for (const group of groups.values()) if (group.length > 1) for (const entry of group) run.add(rule, entry.label, `${group.length} checked URLs share this ${what}`, entry[field])
  }

  // Report in a stable order: site files, then pages in input order.
  const position = new Map<string, number>()
  for (const [index, url] of [...order, ...jobs.map(job => job.label), ...fileJobs.map(job => job.label)].entries()) if (!position.has(url)) position.set(url, index)
  const findings = [...run.findings]
  findings.sort((a, b) => (position.get(a.url) ?? 1e9) - (position.get(b.url) ?? 1e9))
  pages.sort((a, b) => (position.get(a.url) ?? 1e9) - (position.get(b.url) ?? 1e9))
  const count = (level: SeoLevel) => findings.filter(finding => finding.level === level).length
  const summary = { urls: pages.length, errors: count('error'), warnings: count('warn'), info: count('info') }
  return { ok: summary.errors === 0, summary, pages, findings }
}

// ---------------------------------------------------------------- output

export function formatSeoReport(report: SeoReport): string[] {
  const lines: string[] = []
  const groups = new Map<string, SeoFinding[]>()
  for (const finding of report.findings) groups.set(finding.url, [...(groups.get(finding.url) ?? []), finding])
  const pageUrls = new Set(report.pages.map(page => page.url))
  // Site-wide files (robots.txt, sitemaps) come first, then pages in input order.
  for (const [url, found] of groups) {
    if (pageUrls.has(url)) continue
    lines.push(`${found.some(f => f.level === 'error') ? 'FAIL' : found.some(f => f.level === 'warn') ? 'WARN' : 'info'} ${url}`)
    for (const finding of found) lines.push(formatFinding(finding))
  }
  for (const page of report.pages) {
    const details = [page.status ? `HTTP ${page.status}` : '', page.ms !== undefined ? `${page.ms} ms` : ''].filter(Boolean).join(', ')
    const found = groups.get(page.url) ?? []
    lines.push(`${found.some(f => f.level === 'error') ? 'FAIL' : found.some(f => f.level === 'warn') ? 'WARN' : 'ok  '} ${page.url}${details ? ` (${details})` : ''}`)
    for (const finding of found) lines.push(formatFinding(finding))
  }
  const { summary } = report
  lines.push(`SEO check: ${summary.errors} error${summary.errors === 1 ? '' : 's'}, ${summary.warnings} warning${summary.warnings === 1 ? '' : 's'}, ${summary.info} info across ${summary.urls} URL${summary.urls === 1 ? '' : 's'}`)
  return lines
}
const formatFinding = (finding: SeoFinding) => `  ${finding.level.padEnd(5)} ${finding.rule.padEnd(22)} ${finding.message}${finding.value !== undefined ? ` [${finding.value}]` : ''}`

// ---------------------------------------------------------------- command

/** `rds seo check`. */
export async function seoCheck(ctx: Context, fetcher: typeof fetch = fetch) {
  const urlFlags = ctx.repeated.url ?? [], fileFlags = ctx.repeated.file ?? []
  const section = ctx.config.seo
  const names = Object.keys(section?.targets ?? {})
  let name = ctx.string('target', '')
  if (!name && names.length === 1) name = names[0]!
  requireValue(!name || (section && Object.hasOwn(section.targets, name)), 'Select a configured seo target with --target')
  requireValue(name || urlFlags.length || fileFlags.length, names.length ? 'Select a configured seo target with --target, or pass --url or --file' : 'Pass --url or --file, or configure seo.targets')
  const configured = name ? section!.targets[name]! : undefined
  let useOverrides = true
  if (configured && (configured.environments !== undefined || configured.baseUrl?.includes('{env}'))) {
    // --env wins, then the target's own defaultEnvironment, then the top-level one; `false` runs the base target as it is.
    if (ctx.flags.env === undefined && configured.defaultEnvironment === false) {
      requireValue(!configured.baseUrl?.includes('{env}'), 'A seo target with defaultEnvironment false cannot use {env}; pass --env')
      useOverrides = false
    } else if (ctx.flags.env === undefined && typeof configured.defaultEnvironment === 'string') ctx.environment = configured.defaultEnvironment
    else ctx.requireEnvironment('SEO checks')
  }
  const { environments, defaultEnvironment: _unused, ...base } = configured ?? {}
  void _unused
  const override = (useOverrides ? environments?.[ctx.environment] : undefined) ?? {}
  const merged: SeoTarget = { ...base, ...override, ...(base.rules || override.rules ? { rules: { ...base.rules, ...override.rules } } : {}), ...(base.headers || override.headers ? { headers: { ...base.headers, ...override.headers } } : {}) }
  if (urlFlags.length || fileFlags.length) {
    // Explicit arguments replace the configured URL lists and the sitemap crawl; every other setting stays.
    delete merged.urls; delete merged.files; delete merged.crawl
    if (urlFlags.length) merged.urls = urlFlags
    if (fileFlags.length) merged.files = fileFlags
  }
  const maxText = ctx.string('max-urls', '')
  const maxUrls = maxText ? Number(maxText) : undefined
  requireValue(maxUrls === undefined || (Number.isInteger(maxUrls) && maxUrls > 0), '--max-urls must be a positive integer')
  validateSeoTarget(merged, name ? `seo target ${name}` : 'seo options', true)
  requireValue(merged.baseUrl !== undefined || merged.urls !== undefined || merged.files !== undefined, 'The seo target needs a baseUrl, urls or files')

  if (ctx.dryRun) {
    const crawl = merged.crawl?.fromSitemap ?? 0
    ctx.log(`[plan] SEO check${name ? ` of target ${JSON.stringify(name)}` : ''} (read-only GET requests; none are made in a dry run)`)
    if (merged.baseUrl) ctx.log(`[plan]   base URL: ${merged.baseUrl.replaceAll('{env}', ctx.environment)}`)
    if (merged.urls?.length) ctx.log(`[plan]   URLs: ${merged.urls.join(', ')}`)
    else if (!merged.files?.length) ctx.log('[plan]   URLs: the base URL')
    if (merged.files?.length) ctx.log(`[plan]   files (offline): ${merged.files.join(', ')}`)
    if (merged.baseUrl || merged.urls?.some(url => httpUrl(url))) ctx.log(`[plan]   robots.txt: ${merged.robots === false ? 'no' : 'yes'}; sitemap: ${merged.sitemap === false ? 'no' : typeof merged.sitemap === 'string' ? merged.sitemap : '/sitemap.xml'}${crawl ? `; up to ${crawl} more URLs from the sitemap (${merged.crawl?.sample ?? 'first'})` : ''}`)
    if (merged.botUserAgents?.length) ctx.log(`[plan]   bot user agents: ${merged.botUserAgents.join(', ')}`)
    if (maxUrls !== undefined) ctx.log(`[plan]   at most ${maxUrls} URLs`)
    return
  }
  if (merged.baseUrl?.includes('{lan-address}')) merged.baseUrl = merged.baseUrl.replaceAll('{lan-address}', requireLanAddress('the seo target'))
  if (merged.baseUrl) merged.baseUrl = merged.baseUrl.replaceAll('{env}', ctx.environment)
  const report = await checkSeo({ ...merged, root: ctx.root, ...(maxUrls !== undefined ? { maxUrls } : {}), fetch: fetcher })
  const json = ctx.boolean('json')
  if (json) ctx.log(JSON.stringify(report, null, 2))
  else for (const line of formatSeoReport(report)) ctx.log(line)
  const strict = ctx.boolean('strict')
  if (!report.ok || (strict && report.summary.warnings > 0)) {
    const { errors, warnings } = report.summary
    throw new Failure(`SEO check found ${errors} error${errors === 1 ? '' : 's'}${strict && warnings ? ` and ${warnings} warning${warnings === 1 ? '' : 's'} (--strict)` : ''}`)
  }
}
