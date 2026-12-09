// Rule registry and configuration validation for `rds seo check`. docs/commands.md lists the same ids.
import { requireValue } from './runtime.js'
import type { SeoTarget } from './types.js'

export type SeoLevel = 'error' | 'warn' | 'info'

/** Stable rule ids with their default level (a rule can report a lower level for a milder case, see the docs). */
export const seoRules: Record<string, { level: SeoLevel; description: string }> = {
  'http-status': { level: 'error', description: 'The final response is not HTTP 200, or the request failed' },
  'redirect': { level: 'warn', description: 'More than one redirect (a single redirect is info); reports the final URL' },
  'content-type': { level: 'error', description: 'The response is not text/html' },
  'response-time': { level: 'warn', description: 'The response took longer than slowMs' },
  'page-size': { level: 'warn', description: 'The HTML is over 1 MiB or was cut at maxBytes' },
  'html-lang': { level: 'warn', description: 'The <html lang> attribute is missing or malformed' },
  'title': { level: 'error', description: 'No <title>' },
  'title-length': { level: 'warn', description: 'The title is shorter or longer than title.min/max' },
  'duplicate-title': { level: 'warn', description: 'Several checked URLs share a title' },
  'meta-description': { level: 'warn', description: 'No meta description' },
  'meta-description-length': { level: 'warn', description: 'The description is shorter or longer than description.min/max' },
  'duplicate-description': { level: 'warn', description: 'Several checked URLs share a description' },
  'viewport': { level: 'warn', description: 'No meta viewport with width=device-width' },
  'canonical': { level: 'warn', description: 'No canonical link' },
  'canonical-multiple': { level: 'error', description: 'More than one canonical link' },
  'canonical-absolute': { level: 'error', description: 'The canonical URL is empty, relative or not http(s)' },
  'canonical-origin': { level: 'error', description: 'The canonical URL is on another origin than baseUrl' },
  'canonical-mismatch': { level: 'warn', description: 'The canonical URL differs from the final URL of the page' },
  'robots-meta': { level: 'error', description: 'noindex (or, with expectIndexable false, a missing noindex) or nofollow in a robots meta tag' },
  'x-robots-tag': { level: 'error', description: 'The same check on the X-Robots-Tag response header' },
  'og-title': { level: 'warn', description: 'No og:title' },
  'og-description': { level: 'warn', description: 'No og:description' },
  'og-url': { level: 'warn', description: 'No og:url, or it differs from the canonical URL' },
  'og-type': { level: 'warn', description: 'No og:type' },
  'og-site-name': { level: 'info', description: 'No og:site_name' },
  'og-image': { level: 'warn', description: 'No og:image (warn), a relative URL (error) or plain http (warn)' },
  'og-image-fetch': { level: 'error', description: 'The og:image is unreachable or not an image/* response' },
  'og-image-size': { level: 'warn', description: 'The og:image is smaller than ogImage.minWidth x minHeight, unreadable, or its declared size is wrong' },
  'og-image-alt': { level: 'warn', description: 'No og:image:alt' },
  'twitter-card': { level: 'warn', description: 'No twitter:card, or an unknown card type' },
  'twitter-image': { level: 'warn', description: 'A summary card has neither twitter:image nor og:image' },
  'json-ld-parse': { level: 'error', description: 'A JSON-LD block is not valid JSON' },
  'json-ld-context': { level: 'warn', description: 'A JSON-LD block has no @context' },
  'json-ld-type': { level: 'warn', description: 'A JSON-LD node has no @type' },
  'json-ld-required': { level: 'error', description: 'A type in requireJsonLdTypes is missing' },
  'h1': { level: 'warn', description: 'No <h1>' },
  'h1-multiple': { level: 'warn', description: 'More than one <h1>' },
  'img-alt': { level: 'warn', description: 'Images without an alt attribute (counted)' },
  'hreflang': { level: 'error', description: 'An hreflang link has a relative URL, an invalid language code or a duplicate code' },
  'hreflang-x-default': { level: 'warn', description: 'hreflang links without an x-default entry' },
  'feed-link': { level: 'info', description: 'RSS or Atom discovery links found' },
  'oembed-link': { level: 'info', description: 'oEmbed discovery links found' },
  'theme-color': { level: 'info', description: 'No theme-color meta' },
  'manifest': { level: 'info', description: 'No web app manifest link' },
  'icon': { level: 'warn', description: 'No icon link' },
  'bot-status': { level: 'error', description: 'A bot user agent gets another status than the default user agent' },
  'bot-meta': { level: 'warn', description: 'A bot user agent sees different metadata than the default user agent' },
  'robots-fetch': { level: 'warn', description: 'robots.txt could not be fetched' },
  'robots-sitemap': { level: 'warn', description: 'robots.txt has no Sitemap: line' },
  'robots-disallow': { level: 'error', description: 'robots.txt disallows a checked URL for User-agent: *' },
  'sitemap-fetch': { level: 'warn', description: 'The sitemap could not be fetched (error when sitemap is configured explicitly)' },
  'sitemap-format': { level: 'error', description: 'The sitemap is not well-formed XML with a urlset or sitemapindex root' },
  'sitemap-limits': { level: 'error', description: 'More than 50,000 URLs or more than 50 MB in one sitemap file' },
  'sitemap-loc': { level: 'error', description: 'A <loc> is missing, relative, or on another host than baseUrl' },
  'sitemap-lastmod': { level: 'warn', description: 'A <lastmod> is not a W3C date' },
  'sitemap-image': { level: 'warn', description: 'An image:image entry has no absolute image:loc' },
}

const levelName = /^[a-z][a-z0-9-]*$/u
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const sensitiveHeader = /^(?:authorization|proxy-authorization|cookie|set-cookie|host|content-length|transfer-encoding)$|token|secret|password|passwd|credential|api[-_]?key|auth|session/iu
const printable = /^[\x20-\x7e]+$/u

function count(value: unknown, label: string, min = 0, max = Number.MAX_SAFE_INTEGER) {
  requireValue(typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max, `${label} must be an integer from ${min} to ${max}`)
}
function range(value: unknown, label: string) {
  requireValue(isObject(value), `${label} must be an object`)
  for (const key of Object.keys(value)) requireValue(key === 'min' || key === 'max', `Unknown ${label} field: ${key}`)
  if (value.min !== undefined) count(value.min, `${label}.min`)
  if (value.max !== undefined) count(value.max, `${label}.max`, 1)
  if (typeof value.min === 'number' && typeof value.max === 'number') requireValue(value.min <= value.max, `${label}.min must not exceed ${label}.max`)
}
function strings(value: unknown, label: string, check: (item: string) => boolean = item => item.length > 0 && !/[\0\r\n]/u.test(item)) {
  requireValue(Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string' && check(item)), `${label} must be a non-empty array of valid strings`)
}

const targetFields = ['baseUrl', 'urls', 'files', 'sitemap', 'robots', 'crawl', 'userAgent', 'botUserAgents', 'expectIndexable', 'title', 'description', 'ogImage', 'requireJsonLdTypes', 'rules', 'timeout', 'maxBytes', 'headers', 'slowMs', 'concurrency']

/** The same check for configuration, library options and `--url` arguments: an absolute http(s) URL without credentials after `{env}` and `{lan-address}` are filled in. */
export function validateSeoBaseUrl(value: unknown, label = 'seo baseUrl') {
  requireValue(typeof value === 'string' && value.length > 0, `${label} must be a non-empty string`)
  const probe = value.replaceAll('{env}', 'env').replaceAll('{lan-address}', '127.0.0.1')
  requireValue(URL.canParse(probe), `${label} must be an absolute http(s) URL`)
  const url = new URL(probe)
  requireValue((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && !url.hash, `${label} must be an absolute http(s) URL without credentials or a fragment`)
}

export function validateSeoTarget(target: unknown, label: string, partial = false): asserts target is SeoTarget {
  requireValue(isObject(target), `${label} must be an object`)
  for (const key of Object.keys(target)) requireValue(targetFields.includes(key) || (!partial && (key === 'environments' || key === 'defaultEnvironment')), `Unknown ${label} field: ${key}`)
  if (target.defaultEnvironment !== undefined) requireValue(target.defaultEnvironment === false || (typeof target.defaultEnvironment === 'string' && /^[a-zA-Z][\w-]*$/u.test(target.defaultEnvironment)), `${label}.defaultEnvironment must be an environment name or false`)
  if (target.baseUrl !== undefined) validateSeoBaseUrl(target.baseUrl, `${label}.baseUrl`)
  if (target.urls !== undefined) strings(target.urls, `${label}.urls`)
  if (target.files !== undefined) strings(target.files, `${label}.files`, item => item.length > 0 && !/[\0\r\n]/u.test(item) && !/^(?:[A-Za-z]:|[\\/])/u.test(item) && !item.split(/[\\/]/u).includes('..'))
  if (target.sitemap !== undefined) requireValue(typeof target.sitemap === 'boolean' || (typeof target.sitemap === 'string' && target.sitemap.length > 0 && !/[\0\r\n\s]/u.test(target.sitemap)), `${label}.sitemap must be a boolean or a non-empty path or URL`)
  for (const field of ['robots', 'expectIndexable'] as const) if (target[field] !== undefined) requireValue(typeof target[field] === 'boolean', `${label}.${field} must be a boolean`)
  if (target.crawl !== undefined) {
    requireValue(isObject(target.crawl), `${label}.crawl must be an object`)
    for (const key of Object.keys(target.crawl)) requireValue(key === 'fromSitemap' || key === 'sample', `Unknown ${label}.crawl field: ${key}`)
    if (target.crawl.fromSitemap !== undefined) count(target.crawl.fromSitemap, `${label}.crawl.fromSitemap`, 0, 10000)
    if (target.crawl.sample !== undefined) requireValue(target.crawl.sample === 'first' || target.crawl.sample === 'spread', `${label}.crawl.sample must be first or spread`)
    if (target.sitemap === false) requireValue(!target.crawl.fromSitemap, `${label}.crawl.fromSitemap needs the sitemap`)
  }
  if (target.userAgent !== undefined) requireValue(typeof target.userAgent === 'string' && printable.test(target.userAgent) && target.userAgent.length <= 300, `${label}.userAgent must be printable ASCII text`)
  if (target.botUserAgents !== undefined) strings(target.botUserAgents, `${label}.botUserAgents`, item => printable.test(item) && item.length <= 300)
  for (const field of ['title', 'description'] as const) if (target[field] !== undefined) range(target[field], `${label}.${field}`)
  if (target.ogImage !== undefined) {
    requireValue(isObject(target.ogImage), `${label}.ogImage must be an object`)
    for (const key of Object.keys(target.ogImage)) requireValue(['minWidth', 'minHeight', 'check'].includes(key), `Unknown ${label}.ogImage field: ${key}`)
    for (const field of ['minWidth', 'minHeight']) if (target.ogImage[field] !== undefined) count(target.ogImage[field], `${label}.ogImage.${field}`, 1, 100000)
    if (target.ogImage.check !== undefined) requireValue(typeof target.ogImage.check === 'boolean', `${label}.ogImage.check must be a boolean`)
  }
  if (target.requireJsonLdTypes !== undefined) strings(target.requireJsonLdTypes, `${label}.requireJsonLdTypes`, item => /^[A-Za-z][\w.:/-]*$/u.test(item))
  if (target.rules !== undefined) {
    requireValue(isObject(target.rules), `${label}.rules must map rule ids to error, warn or off`)
    for (const [id, level] of Object.entries(target.rules)) {
      requireValue(levelName.test(id) && Object.hasOwn(seoRules, id), `Unknown ${label}.rules id: ${id.slice(0, 60)}`)
      requireValue(level === 'error' || level === 'warn' || level === 'off', `${label}.rules.${id} must be error, warn or off`)
    }
  }
  if (target.timeout !== undefined) requireValue(typeof target.timeout === 'number' && target.timeout > 0 && target.timeout <= 300, `${label}.timeout must be a number of seconds from 0 to 300`)
  if (target.slowMs !== undefined) requireValue(typeof target.slowMs === 'number' && target.slowMs > 0, `${label}.slowMs must be a positive number of milliseconds`)
  if (target.maxBytes !== undefined) count(target.maxBytes, `${label}.maxBytes`, 1024, 64 * 1024 * 1024)
  if (target.concurrency !== undefined) count(target.concurrency, `${label}.concurrency`, 1, 16)
  if (target.headers !== undefined) {
    requireValue(isObject(target.headers), `${label}.headers must be an object`)
    for (const [name, value] of Object.entries(target.headers)) {
      requireValue(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name) && typeof value === 'string' && printable.test(value), `${label}.headers needs valid header names and printable ASCII values`)
      requireValue(!sensitiveHeader.test(name) && !/^(?:bearer|basic)\s/iu.test(value), `${label}.headers must not carry credentials; ${name.slice(0, 40)} is refused`)
    }
  }
  if (!partial) requireValue(target.baseUrl !== undefined || target.urls !== undefined || target.files !== undefined, `${label} needs a baseUrl, urls or files`)
}

export function validateSeo(section: unknown) {
  requireValue(isObject(section), 'Invalid seo configuration')
  for (const key of Object.keys(section)) requireValue(key === 'targets', `Unknown seo field: ${key}`)
  requireValue(isObject(section.targets), 'seo.targets must be an object')
  for (const [name, target] of Object.entries(section.targets)) {
    requireValue(/^[\w.-]+$/u.test(name), 'seo target names may use letters, digits, dot, dash and underscore')
    validateSeoTarget(target, `seo target ${name}`)
    const environments = (target as Record<string, unknown>).environments
    if (environments === undefined) continue
    requireValue(isObject(environments), `seo target ${name}.environments must be an object`)
    for (const [environment, override] of Object.entries(environments)) {
      requireValue(/^[a-zA-Z][\w-]*$/u.test(environment), `seo target ${name} has an invalid environment name`)
      validateSeoTarget(override, `seo target ${name}.environments.${environment}`, true)
    }
  }
}
