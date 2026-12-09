// `cloudflare setup-zone` and `zone-status`: DNS records, Cache Rules, Single Redirects, response header Transform Rules and zone settings.
// Request shapes follow the Cloudflare API reference (DNS records, Rulesets phase entrypoints, Zone settings); they were checked against
// the reference text only, not against the live API. rds owns only the rules whose `ref` is configured.
import { approve } from './interaction.js'
import { credentials, payload, record, remoteJson, rows } from './remote.js'
import { Failure, requireValue } from './runtime.js'
import type { Context } from './context.js'
import type { CloudflareSettings, ZoneCacheRule, ZoneHeaderRule, ZoneRateLimitRule, ZoneRecord, ZoneRedirectRule, ZoneSettings, ZoneWafRule } from './types.js'

const api = 'https://api.cloudflare.com/client/v4'
type Fetcher = typeof fetch
type Json = Record<string, unknown>
const REF = /^[a-z0-9_]{1,50}$/u, HEADER = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u
const MAX_EXPRESSION = 4096, MAX_TTL = 31_536_000
const PHASES = { cacheRules: 'http_request_cache_settings', redirectRules: 'http_request_dynamic_redirect', headerRules: 'http_response_headers_transform', wafCustomRules: 'http_request_firewall_custom', rateLimitRules: 'http_ratelimit' } as const
type RuleKey = keyof typeof PHASES
const ACTIONS = ['block', 'challenge', 'js_challenge', 'managed_challenge', 'log']
/**
 * Rule limits per Cloudflare plan. Only the Free row was taken from the task brief; the others are best-effort values from memory of the
 * Cloudflare plan limits and were NOT verified against the documentation: they only produce warnings. `periods` and `timeouts` are seconds.
 * A plan name that is not listed only warns that the limits could not be checked.
 */
export const PLAN_LIMITS: Record<string, { customRules: number; rateLimitRules: number; periods: number[]; timeouts: number[] | 'any'; verified: boolean }> = {
  free: { customRules: 5, rateLimitRules: 1, periods: [10], timeouts: [10], verified: true },
  pro: { customRules: 20, rateLimitRules: 2, periods: [10, 60], timeouts: [10, 60, 3600, 86_400], verified: false },
  business: { customRules: 100, rateLimitRules: 5, periods: [10, 60, 120, 300, 600], timeouts: 'any', verified: false },
  enterprise: { customRules: 1000, rateLimitRules: 100, periods: [10, 60, 120, 300, 600, 3600], timeouts: 'any', verified: false },
}
const RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'TXT']
const SETTING_IDS: Record<keyof ZoneSettings, string> = { alwaysUseHttps: 'always_use_https', minTlsVersion: 'min_tls_version', tls13: 'tls_1_3', http3: 'http3', brotli: 'brotli', crawlerHints: 'crawler_hints', earlyHints: 'early_hints', securityLevel: 'security_level' }
const text = (value: unknown) => (typeof value === 'string' ? value : '')

const shape = (value: unknown, allowed: string[], label: string) => {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), `${label} must be an object`)
  for (const key of Object.keys(value)) requireValue(allowed.includes(key), `Unknown ${label} field: ${key}`)
  return value as Json
}
const int = (value: unknown, min: number, max: number) => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
const bool = (value: unknown, label: string) => requireValue(value === undefined || typeof value === 'boolean', `${label} must be a boolean`)
const common = (rule: Json, label: string) => {
  requireValue(typeof rule.ref === 'string' && REF.test(rule.ref), `${label} ref must be 1-50 lowercase letters, digits and underscores`)
  requireValue(typeof rule.expression === 'string' && rule.expression.trim().length > 0 && rule.expression.length <= MAX_EXPRESSION, `${label} expression must be 1-${MAX_EXPRESSION} characters`)
  requireValue(rule.description === undefined || (typeof rule.description === 'string' && rule.description.length <= 500 && !/[\r\n\0]/u.test(rule.description)), `${label} description must be one line of at most 500 characters`)
}
const list = (value: unknown, label: string) => { requireValue(Array.isArray(value) && value.length > 0, `${label} must be a non-empty array`); return value as unknown[] }

function validateRecord(item: unknown) {
  const entry = shape(item, ['type', 'name', 'content', 'proxied', 'ttl', 'comment'], 'zone record')
  requireValue(RECORD_TYPES.includes(entry.type as string), `zone record type must be ${RECORD_TYPES.join(', ')}`)
  requireValue(typeof entry.name === 'string' && /^(?:@|[A-Za-z0-9_*](?:[A-Za-z0-9_.*-]*[A-Za-z0-9_*])?)$/u.test(entry.name) && entry.name.length <= 253, 'zone record name must be @, a relative name or a host name')
  requireValue(typeof entry.content === 'string' && entry.content.length > 0 && entry.content.length <= 2048 && !/[\r\n\0]/u.test(entry.content), 'zone record content must be a non-empty single line')
  if (entry.type === 'A') requireValue(/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(entry.content as string) && (entry.content as string).split('.').every(part => Number(part) <= 255), 'A record content must be an IPv4 address')
  if (entry.type === 'AAAA') requireValue(/^[0-9A-Fa-f:.]+$/u.test(entry.content as string) && (entry.content as string).includes(':'), 'AAAA record content must be an IPv6 address')
  if (entry.type === 'CNAME') requireValue(/^[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?\.?$/u.test(entry.content as string), 'CNAME record content must be a host name')
  bool(entry.proxied, 'zone record proxied')
  requireValue(entry.proxied === undefined || entry.type !== 'TXT' || entry.proxied === false, 'A TXT record cannot be proxied')
  requireValue(entry.ttl === undefined || entry.ttl === 1 || int(entry.ttl, 30, 86_400), 'zone record ttl must be 1 (automatic) or 30-86400 seconds')
  requireValue(entry.ttl === undefined || entry.ttl === 1 || entry.proxied !== true, 'A proxied zone record uses the automatic ttl (1)')
  requireValue(entry.comment === undefined || (typeof entry.comment === 'string' && entry.comment.length <= 100 && !/[\r\n\0]/u.test(entry.comment)), 'zone record comment must be one line of at most 100 characters')
}
function validateCache(item: unknown) {
  const rule = shape(item, ['ref', 'description', 'expression', 'cache', 'edgeTtl', 'browserTtl', 'serveStale', 'respectStrongEtags', 'cacheKey'], 'cache rule')
  common(rule, 'cache rule')
  requireValue(typeof rule.cache === 'boolean', 'cache rule cache must be a boolean')
  bool(rule.serveStale, 'cache rule serveStale'); bool(rule.respectStrongEtags, 'cache rule respectStrongEtags')
  if (rule.edgeTtl !== undefined) {
    const edge = shape(rule.edgeTtl, ['mode', 'default', 'statusCodeTtl'], 'cache rule edgeTtl')
    requireValue(['respect_origin', 'override_origin', 'bypass_by_default'].includes(edge.mode as string), 'cache rule edgeTtl.mode must be respect_origin, override_origin or bypass_by_default')
    requireValue(edge.default === undefined || int(edge.default, 0, MAX_TTL), `cache rule edgeTtl.default must be a whole number of seconds from 0 to ${MAX_TTL}`)
    requireValue(edge.mode !== 'override_origin' || edge.default !== undefined, 'cache rule edgeTtl.mode override_origin needs default')
    requireValue(edge.mode === 'override_origin' || edge.default === undefined, 'cache rule edgeTtl.default is only used with mode override_origin')
    if (edge.statusCodeTtl !== undefined) {
      const codes = new Set<unknown>()
      for (const entry of list(edge.statusCodeTtl, 'cache rule edgeTtl.statusCodeTtl')) {
        const status = shape(entry, ['code', 'ttl'], 'cache rule statusCodeTtl entry')
        requireValue(int(status.code, 100, 599) && !codes.has(status.code), 'cache rule statusCodeTtl.code must be a distinct HTTP status from 100 to 599')
        requireValue(int(status.ttl, -1, MAX_TTL), `cache rule statusCodeTtl.ttl must be -1 (do not cache) or 0-${MAX_TTL} seconds`)
        codes.add(status.code)
      }
    }
  }
  if (rule.browserTtl !== undefined) {
    const browser = shape(rule.browserTtl, ['mode', 'default'], 'cache rule browserTtl')
    requireValue(['respect_origin', 'override_origin', 'bypass'].includes(browser.mode as string), 'cache rule browserTtl.mode must be respect_origin, override_origin or bypass')
    requireValue(browser.default === undefined || int(browser.default, 0, MAX_TTL), `cache rule browserTtl.default must be a whole number of seconds from 0 to ${MAX_TTL}`)
    requireValue(browser.mode !== 'override_origin' || browser.default !== undefined, 'cache rule browserTtl.mode override_origin needs default')
    requireValue(browser.mode === 'override_origin' || browser.default === undefined, 'cache rule browserTtl.default is only used with mode override_origin')
  }
  if (rule.cacheKey !== undefined) {
    const key = shape(rule.cacheKey, ['ignoreQueryStringsOrder', 'excludeQueryStrings', 'includeCookies'], 'cache rule cacheKey')
    bool(key.ignoreQueryStringsOrder, 'cache rule cacheKey.ignoreQueryStringsOrder')
    const names = (value: unknown, label: string) => requireValue(Array.isArray(value) && value.length > 0 && value.every(name => typeof name === 'string' && name.length > 0 && !/[\r\n\0]/u.test(name)), `${label} must be a non-empty array of names`)
    if (key.excludeQueryStrings !== undefined && key.excludeQueryStrings !== '*') names(key.excludeQueryStrings, 'cache rule cacheKey.excludeQueryStrings (or "*")')
    if (key.includeCookies !== undefined) names(key.includeCookies, 'cache rule cacheKey.includeCookies')
  }
}
function validateWaf(item: unknown) {
  const rule = shape(item, ['ref', 'description', 'expression', 'action', 'response'], 'WAF custom rule')
  common(rule, 'WAF custom rule')
  requireValue(ACTIONS.includes(rule.action as string), `WAF custom rule action must be ${ACTIONS.join(', ')}`)
  if (rule.response !== undefined) {
    requireValue(rule.action === 'block', 'WAF custom rule response is only used with action block')
    const response = shape(rule.response, ['status', 'contentType', 'content'], 'WAF custom rule response')
    requireValue(int(response.status, 400, 499), 'WAF custom rule response.status must be 400-499')
    requireValue(typeof response.contentType === 'string' && /^[\w.+-]+\/[\w.+-]+$/u.test(response.contentType), 'WAF custom rule response.contentType must be a MIME type')
    requireValue(typeof response.content === 'string' && response.content.length > 0 && response.content.length <= 2048, 'WAF custom rule response.content must be 1-2048 characters')
  }
}
function validateRateLimit(item: unknown) {
  const rule = shape(item, ['ref', 'description', 'expression', 'action', 'requests', 'period', 'mitigationTimeout', 'characteristics', 'countingExpression'], 'rate limit rule')
  common(rule, 'rate limit rule')
  requireValue(ACTIONS.includes(rule.action as string), `rate limit rule action must be ${ACTIONS.join(', ')}`)
  requireValue(int(rule.requests, 1, 1_000_000_000), 'rate limit rule requests must be a positive whole number')
  requireValue(int(rule.period, 1, 86_400), 'rate limit rule period must be a whole number of seconds')
  requireValue(int(rule.mitigationTimeout, 0, 86_400), 'rate limit rule mitigationTimeout must be a whole number of seconds')
  if (rule.characteristics !== undefined) requireValue(Array.isArray(rule.characteristics) && rule.characteristics.length > 0 && rule.characteristics.every(name => typeof name === 'string' && /^[\w.:-]+$/u.test(name)), 'rate limit rule characteristics must be a non-empty array of field names')
  requireValue(rule.countingExpression === undefined || (typeof rule.countingExpression === 'string' && rule.countingExpression.length > 0 && rule.countingExpression.length <= MAX_EXPRESSION), 'rate limit rule countingExpression must be an expression')
}
/** Plan limit findings for the zone's WAF custom and rate limiting rules; returned as messages (the caller warns for an unlisted or unverified plan and fails for the Free plan). */
export function planLimits(target: CloudflareSettings): { errors: string[]; warnings: string[] } {
  const errors: string[] = [], warnings: string[] = [], plan = (target.plan ?? 'free').toLowerCase()
  const waf = target.wafCustomRules ?? [], limited = target.rateLimitRules ?? []
  if (!waf.length && !limited.length) return { errors, warnings }
  const limits = PLAN_LIMITS[plan]
  if (!limits) { warnings.push(`Unknown Cloudflare plan "${plan}": the rule limits were not checked (known plans: ${Object.keys(PLAN_LIMITS).join(', ')})`); return { errors, warnings } }
  const found = limits.verified ? errors : warnings
  const prefix = limits.verified ? '' : `Limits for the ${plan} plan are unverified: `
  if (waf.length > limits.customRules) found.push(`${prefix}${waf.length} WAF custom rules exceed the ${plan} plan limit of ${limits.customRules}`)
  if (limited.length > limits.rateLimitRules) found.push(`${prefix}${limited.length} rate limit rules exceed the ${plan} plan limit of ${limits.rateLimitRules}`)
  for (const rule of limited) {
    if (!limits.periods.includes(rule.period)) found.push(`${prefix}rate limit rule ${rule.ref}: period ${rule.period}s is not available on the ${plan} plan (${limits.periods.join(', ')})`)
    if (limits.timeouts !== 'any' && !limits.timeouts.includes(rule.mitigationTimeout)) found.push(`${prefix}rate limit rule ${rule.ref}: mitigationTimeout ${rule.mitigationTimeout}s is not available on the ${plan} plan (${limits.timeouts.join(', ')})`)
  }
  return { errors, warnings }
}
const isExpression = (target: string) => /^[a-z_]+\(/u.test(target) || /^(?:http|cf)\./u.test(target)
function validateRedirect(item: unknown) {
  const rule = shape(item, ['ref', 'description', 'expression', 'target', 'status', 'preserveQueryString'], 'redirect rule')
  common(rule, 'redirect rule')
  requireValue(typeof rule.target === 'string' && rule.target.length > 0 && rule.target.length <= MAX_EXPRESSION && !/[\r\n\0]/u.test(rule.target), 'redirect rule target must be a URL or an expression')
  requireValue(isExpression(rule.target as string) || /^https?:\/\/[^\s]+$/u.test(rule.target as string) || /^\/[^\s]*$/u.test(rule.target as string), 'redirect rule target must be an http(s) URL, a path starting with /, or an expression such as concat(...) or wildcard_replace(...)')
  requireValue([301, 302, 307, 308].includes(rule.status as number), 'redirect rule status must be 301, 302, 307 or 308')
  bool(rule.preserveQueryString, 'redirect rule preserveQueryString')
}
function validateHeader(item: unknown) {
  const rule = shape(item, ['ref', 'description', 'expression', 'set', 'remove'], 'header rule')
  common(rule, 'header rule')
  const names = new Set<string>()
  if (rule.set !== undefined) {
    const set = shape(rule.set, Object.keys(rule.set as object), 'header rule set')
    for (const [name, value] of Object.entries(set)) {
      requireValue(HEADER.test(name) && !names.has(name.toLowerCase()), 'header rule set names must be distinct header names')
      requireValue(typeof value === 'string' && value.length > 0 && value.length <= 2048 && !/[\r\n\0]/u.test(value), 'header rule set values must be non-empty single-line strings of at most 2048 characters')
      names.add(name.toLowerCase())
    }
  }
  if (rule.remove !== undefined) {
    for (const name of list(rule.remove, 'header rule remove')) { requireValue(typeof name === 'string' && HEADER.test(name) && !names.has(name.toLowerCase()), 'header rule remove must name distinct headers that the rule does not also set'); names.add((name as string).toLowerCase()) }
  }
  requireValue(names.size > 0, 'A header rule needs set or remove')
}
function validateZoneSettings(value: unknown) {
  const settings = shape(value, Object.keys(SETTING_IDS), 'zone settings')
  for (const key of ['alwaysUseHttps', 'tls13', 'http3', 'brotli', 'crawlerHints', 'earlyHints']) bool(settings[key], `zone settings.${key}`)
  requireValue(settings.minTlsVersion === undefined || ['1.0', '1.1', '1.2', '1.3'].includes(settings.minTlsVersion as string), 'zone settings.minTlsVersion must be 1.0, 1.1, 1.2 or 1.3')
  requireValue(settings.securityLevel === undefined || ['essentially_off', 'low', 'medium', 'high', 'under_attack'].includes(settings.securityLevel as string), 'zone settings.securityLevel must be essentially_off, low, medium, high or under_attack')
}

/** Format checks for one zone field of a Cloudflare target or environment override; called by validateConfig. */
export function validateZoneSetting(key: string, value: unknown): boolean {
  if (key === 'records') for (const item of list(value, 'zone records')) validateRecord(item)
  else if (key === 'cacheRules') for (const item of list(value, 'cacheRules')) validateCache(item)
  else if (key === 'redirectRules') for (const item of list(value, 'redirectRules')) validateRedirect(item)
  else if (key === 'headerRules') for (const item of list(value, 'headerRules')) validateHeader(item)
  else if (key === 'wafCustomRules') for (const item of list(value, 'wafCustomRules')) validateWaf(item)
  else if (key === 'rateLimitRules') for (const item of list(value, 'rateLimitRules')) validateRateLimit(item)
  else if (key === 'plan') requireValue(typeof value === 'string' && /^[A-Za-z][\w -]{0,30}$/u.test(value), 'plan must be a Cloudflare plan name such as free')
  else if (key === 'settings') validateZoneSettings(value)
  else return false
  if (key !== 'records' && key !== 'settings' && key !== 'plan') {
    const refs = (value as { ref: string }[]).map(rule => rule.ref)
    requireValue(new Set(refs).size === refs.length, `${key} refs must be distinct`)
  }
  return true
}

const sortKeys = (value: unknown): unknown => Array.isArray(value) ? value.map(sortKeys) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [key, sortKeys(item)])) : value
const same = (a: unknown, b: unknown) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b))

/** The rule as the API takes it. */
function cacheBody(rule: ZoneCacheRule): Json {
  const parameters: Json = { cache: rule.cache }
  if (rule.edgeTtl) parameters.edge_ttl = { mode: rule.edgeTtl.mode, ...(rule.edgeTtl.default !== undefined ? { default: rule.edgeTtl.default } : {}), ...(rule.edgeTtl.statusCodeTtl ? { status_code_ttl: rule.edgeTtl.statusCodeTtl.map(entry => ({ status_code: entry.code, value: entry.ttl })) } : {}) }
  if (rule.browserTtl) parameters.browser_ttl = { mode: rule.browserTtl.mode, ...(rule.browserTtl.default !== undefined ? { default: rule.browserTtl.default } : {}) }
  if (rule.serveStale !== undefined) parameters.serve_stale = { disable_stale_while_updating: !rule.serveStale }
  if (rule.respectStrongEtags !== undefined) parameters.respect_strong_etags = rule.respectStrongEtags
  if (rule.cacheKey) {
    const { ignoreQueryStringsOrder, excludeQueryStrings, includeCookies } = rule.cacheKey, custom: Json = {}
    if (excludeQueryStrings !== undefined) custom.query_string = { exclude: excludeQueryStrings === '*' ? { all: true } : { list: excludeQueryStrings } }
    if (includeCookies) custom.cookie = { include: includeCookies }
    parameters.cache_key = { ...(ignoreQueryStringsOrder !== undefined ? { ignore_query_strings_order: ignoreQueryStringsOrder } : {}), ...(Object.keys(custom).length ? { custom_key: custom } : {}) }
  }
  return { ref: rule.ref, description: rule.description ?? '', expression: rule.expression, action: 'set_cache_settings', enabled: true, action_parameters: parameters }
}
function redirectBody(rule: ZoneRedirectRule): Json {
  return { ref: rule.ref, description: rule.description ?? '', expression: rule.expression, action: 'redirect', enabled: true, action_parameters: { from_value: { status_code: rule.status, target_url: isExpression(rule.target) ? { expression: rule.target } : { value: rule.target }, preserve_query_string: rule.preserveQueryString ?? false } } }
}
function headerBody(rule: ZoneHeaderRule): Json {
  const headers: Json = {}
  for (const [name, value] of Object.entries(rule.set ?? {})) headers[name] = { operation: 'set', value }
  for (const name of rule.remove ?? []) headers[name] = { operation: 'remove' }
  return { ref: rule.ref, description: rule.description ?? '', expression: rule.expression, action: 'rewrite', enabled: true, action_parameters: { headers } }
}
function wafBody(rule: ZoneWafRule): Json {
  return { ref: rule.ref, description: rule.description ?? '', expression: rule.expression, action: rule.action, enabled: true, ...(rule.response ? { action_parameters: { response: { status_code: rule.response.status, content_type: rule.response.contentType, content: rule.response.content } } } : {}) }
}
function rateLimitBody(rule: ZoneRateLimitRule): Json {
  return { ref: rule.ref, description: rule.description ?? '', expression: rule.expression, action: rule.action, enabled: true, ratelimit: { characteristics: rule.characteristics ?? ['cf.colo.id', 'ip.src'], period: rule.period, requests_per_period: rule.requests, mitigation_timeout: rule.mitigationTimeout, ...(rule.countingExpression ? { counting_expression: rule.countingExpression } : {}) } }
}
const desiredRules = (target: CloudflareSettings, key: RuleKey): Json[] =>
  key === 'cacheRules' ? (target.cacheRules ?? []).map(cacheBody) : key === 'redirectRules' ? (target.redirectRules ?? []).map(redirectBody) : key === 'headerRules' ? (target.headerRules ?? []).map(headerBody) : key === 'wafCustomRules' ? (target.wafCustomRules ?? []).map(wafBody) : (target.rateLimitRules ?? []).map(rateLimitBody)
const ruleMatches = (current: Json, wanted: Json) =>
  current.expression === wanted.expression && current.action === wanted.action && (current.enabled !== false) === wanted.enabled && text(current.description) === wanted.description && same(current.action_parameters ?? {}, wanted.action_parameters ?? {}) && same(current.ratelimit ?? {}, wanted.ratelimit ?? {})

const settingValue = (key: keyof ZoneSettings, value: unknown) => (typeof value === 'boolean' ? (value ? 'on' : 'off') : String(value))
const normalizeContent = (type: string, content: string) => {
  const value = content.trim()
  return type === 'TXT' ? value.replace(/^"(.*)"$/su, '$1') : value.toLowerCase().replace(/\.$/u, '')
}

interface RecordStep { state: 'current' | 'create' | 'update' | 'drift' | 'conflict'; line: string; desired: Json; id?: string }
interface RuleStep { phase: string; ref: string; state: 'current' | 'create' | 'update' | 'remove' | 'unmanaged' | 'protected'; body?: Json; id?: string }
interface SettingStep { id: string; from: string; to: string }
interface PhaseState { phase: string; rulesetId?: string; steps: RuleStep[]; create: boolean }
interface Plan { records: RecordStep[]; phases: PhaseState[]; settings: SettingStep[]; failures: string[]; changes: number }

async function readPlan(ctx: Context, target: CloudflareSettings, token: string, fetcher: Fetcher, mayUpdate: boolean, prune: boolean, protectedRefs: Set<string>): Promise<Plan> {
  const zone = target.zoneId!, base = `${api}/zones/${zone}`
  const plan: Plan = { records: [], phases: [], settings: [], failures: [], changes: 0 }
  const apex = text(record(payload(await remoteJson(fetcher, base, token))).name).toLowerCase()
  requireValue(apex.length > 0, 'Unexpected provider response for the zone')
  const cache = new Map<string, Json[]>()
  for (const wanted of target.records ?? []) {
    const raw = wanted.name === '@' ? apex : wanted.name.toLowerCase()
    const name = raw === apex || raw.endsWith(`.${apex}`) ? raw : `${raw}.${apex}`
    if (!cache.has(name)) cache.set(name, rows(await remoteJson(fetcher, `${base}/dns_records?name=${encodeURIComponent(name)}&per_page=100`, token)))
    const found = cache.get(name)!, sameType = found.filter(item => item.type === wanted.type), others = found.filter(item => item.type !== wanted.type)
    const body: Json = { type: wanted.type, name, content: wanted.content, ttl: wanted.ttl ?? 1, ...(wanted.type === 'TXT' ? {} : { proxied: wanted.proxied ?? false }), ...(wanted.comment !== undefined ? { comment: wanted.comment } : {}) }
    const label = `DNS ${wanted.type} ${name}`
    const conflicting = wanted.type === 'CNAME' ? others : found.filter(item => item.type === 'CNAME')
    if (conflicting.length) { plan.records.push({ state: 'conflict', line: `${label}: conflicts with existing ${[...new Set(conflicting.map(item => text(item.type)))].join(', ')} record(s) at that name; remove them yourself, rds never deletes records`, desired: body }); continue }
    const match = sameType.find(item => normalizeContent(wanted.type, text(item.content)) === normalizeContent(wanted.type, wanted.content))
    if (!sameType.length) { plan.records.push({ state: 'create', line: `${label} -> ${wanted.content}${wanted.proxied ? ' (proxied)' : ''}: create`, desired: body }); continue }
    const existing = match ?? (sameType.length === 1 ? sameType[0]! : undefined)
    if (!existing) { plan.records.push({ state: 'drift', line: `${label}: ${sameType.length} records of that type exist and none has the configured content; reconcile them yourself`, desired: body }); continue }
    const differences: string[] = []
    if (!match) differences.push(`content ${text(existing.content)} -> ${wanted.content}`)
    if (wanted.proxied !== undefined && wanted.type !== 'TXT' && (existing.proxied === true) !== wanted.proxied) differences.push(`proxied ${existing.proxied === true} -> ${wanted.proxied}`)
    if (!differences.length) { plan.records.push({ state: 'current', line: `${label}: current`, desired: body }); continue }
    plan.records.push({ state: mayUpdate ? 'update' : 'drift', line: `${label}: ${differences.join(', ')}${mayUpdate ? ': update' : ' (differs; pass --update-records to change it)'}`, desired: body, id: text(existing.id) })
  }
  for (const key of Object.keys(PHASES) as RuleKey[]) {
    const wanted = desiredRules(target, key), phase = PHASES[key]
    if (!wanted.length && !prune) continue
    const entrypoint = await remoteJson(fetcher, `${base}/rulesets/phases/${phase}/entrypoint`, token, 'GET', undefined, true)
    const state: PhaseState = { phase, steps: [], create: false }
    if (!entrypoint) {
      if (wanted.length) { state.create = true; state.steps = wanted.map(body => ({ phase, ref: text(body.ref), state: 'create', body })) }
      plan.phases.push(state); continue
    }
    const set = record(payload(entrypoint)), current = (Array.isArray(set.rules) ? set.rules : []).map(record)
    state.rulesetId = text(set.id)
    for (const body of wanted) {
      const existing = current.find(item => item.ref === body.ref)
      if (!existing) state.steps.push({ phase, ref: text(body.ref), state: 'create', body })
      else state.steps.push({ phase, ref: text(body.ref), state: ruleMatches(existing, body) ? 'current' : 'update', body, id: text(existing.id) })
    }
    const configured = new Set(wanted.map(body => body.ref))
    for (const item of current) if (typeof item.ref === 'string' && item.ref.startsWith('rds_') && !configured.has(item.ref)) state.steps.push({ phase, ref: item.ref, state: protectedRefs.has(item.ref) ? 'protected' : prune ? 'remove' : 'unmanaged', id: text(item.id) })
    plan.phases.push(state)
  }
  if (target.settings && Object.keys(target.settings).length) {
    const current = new Map(rows(await remoteJson(fetcher, `${base}/settings`, token)).map(item => [text(item.id), item.value]))
    for (const [key, value] of Object.entries(target.settings) as [keyof ZoneSettings, unknown][]) {
      const id = SETTING_IDS[key], to = settingValue(key, value), from = current.has(id) ? String(current.get(id)) : '(unknown)'
      if (from !== to) plan.settings.push({ id, from, to })
    }
  }
  plan.changes = plan.records.filter(step => step.state === 'create' || step.state === 'update').length + plan.phases.flatMap(phase => phase.steps).filter(step => ['create', 'update', 'remove'].includes(step.state)).length + plan.settings.length
  plan.failures = plan.records.filter(step => step.state === 'drift' || step.state === 'conflict').map(step => step.line)
  return plan
}

function describe(plan: Plan, target: CloudflareSettings, log: (message: string) => void, prefix: string) {
  for (const step of plan.records) log(`${prefix} ${step.line}`)
  for (const phase of plan.phases) for (const step of phase.steps) {
    const verb = { current: 'current', create: 'create', update: 'update', remove: 'remove (--prune)', unmanaged: 'no longer configured; kept (--prune removes rules with an rds_ ref)', protected: 'managed by setup-pages; --prune skipped it' }[step.state]
    log(`${prefix} Rule ${step.ref} (${phase.phase}): ${verb}`)
  }
  for (const step of plan.settings) log(`${prefix} Setting ${step.id}: ${step.from} -> ${step.to}`)
  void target
}

/** `setup-zone` (create, update, with --update-records and --prune) and `zone-status` (read-only differences). */
export async function zoneCommand(ctx: Context, action: 'setup-zone' | 'zone-status', target: CloudflareSettings, root: string, fetcher: Fetcher = fetch): Promise<void> {
  requireValue(target.kind === 'zone' && target.zoneId && /^[a-fA-F0-9]{32}$/u.test(target.zoneId), 'Select a zone target with a 32-character hexadecimal zoneId')
  requireValue(target.records || target.cacheRules || target.redirectRules || target.headerRules || target.wafCustomRules || target.rateLimitRules || target.settings, 'The zone target configures nothing: add records, cacheRules, redirectRules, headerRules, wafCustomRules, rateLimitRules or settings')
  for (const key of ['records', 'cacheRules', 'redirectRules', 'headerRules', 'wafCustomRules', 'rateLimitRules', 'plan', 'settings'] as const) if (target[key] !== undefined) validateZoneSetting(key, target[key])
  const refs = [...(target.cacheRules ?? []), ...(target.redirectRules ?? []), ...(target.headerRules ?? []), ...(target.wafCustomRules ?? []), ...(target.rateLimitRules ?? [])].map(rule => rule.ref)
  requireValue(new Set(refs).size === refs.length, 'Rule refs must be distinct across all rule lists')
  const limits = planLimits(target)
  for (const warning of limits.warnings) ctx.log(`[rds] Warning: ${warning}`)
  requireValue(!limits.errors.length, limits.errors.join('; '))
  const setup = action === 'setup-zone'
  if (!setup) {
    for (const flag of ['yes', 'prune', 'update-records']) requireValue(ctx.flags[flag] === undefined, `--${flag} is not used by zone-status`)
    if (ctx.dryRun) { ctx.log('[plan] Read the zone and report differences from the configuration; no provider requests'); return }
  }
  const prune = ctx.boolean('prune'), update = ctx.boolean('update-records')
  if (setup) {
    await approve(ctx, `Change the DNS records, rules and settings of zone ${target.zoneId} (${ctx.environment})?`, 'Zone changes require --yes')
    await ctx.guard(root)
    if (ctx.dryRun) {
      for (const wanted of target.records ?? []) ctx.log(`[plan] DNS ${wanted.type} ${wanted.name} -> ${wanted.content}${wanted.proxied ? ' (proxied)' : ''}: create if missing${update ? ', update if it differs' : ', fail if it differs'}`)
      for (const key of Object.keys(PHASES) as RuleKey[]) for (const rule of desiredRules(target, key)) ctx.log(`[plan] Rule ${text(rule.ref)} (${PHASES[key]}): create or update`)
      for (const [key, value] of Object.entries(target.settings ?? {}) as [keyof ZoneSettings, unknown][]) ctx.log(`[plan] Setting ${SETTING_IDS[key]}: ${settingValue(key, value)} when different`)
      ctx.log(`[plan] Other rules are left untouched${prune ? '; rules with an rds_ ref that are no longer configured are removed' : ''}; no provider requests`)
      return
    }
  }
  const token = (await credentials(ctx, ctx.config.cloudflare?.credentialsFile)).CLOUDFLARE_API_TOKEN
  requireValue(token, 'Set CLOUDFLARE_API_TOKEN in the shell or credentialsFile')
  // Redirect rules that setup-pages manages for this zone are never pruned.
  const protectedRefs = new Set<string>(['rds_www_redirect'])
  for (const other of Object.values(ctx.config.cloudflare?.targets ?? {})) for (const settings of [other, ...Object.values(other.environments ?? {})]) if (other.kind === 'pages' && (settings.zoneId ?? other.zoneId) === target.zoneId && (settings.redirectRef ?? other.redirectRef)) protectedRefs.add((settings.redirectRef ?? other.redirectRef)!)
  const plan = await readPlan(ctx, target, token, fetcher, !setup || update, prune, protectedRefs)
  if (!setup) {
    describe(plan, target, ctx.log, '[rds]')
    requireValue(plan.changes === 0 && !plan.failures.length, `The zone differs from the configuration (${plan.changes + plan.failures.length} difference(s))`)
    ctx.log('[rds] The zone matches the configuration')
    return
  }
  // Nothing is changed while a record needs reconciling by hand.
  if (plan.failures.length) { describe(plan, target, ctx.log, '[rds]'); throw new Failure(`Zone not changed. ${plan.failures.length} record problem(s):\n${plan.failures.map(line => `  ${line}`).join('\n')}`) }
  const base = `${api}/zones/${target.zoneId}`, call = (path: string, method: string, body?: unknown) => remoteJson(fetcher, `${base}${path}`, token, method, body)
  for (const step of plan.records) {
    if (step.state === 'create') await call('/dns_records', 'POST', step.desired)
    else if (step.state === 'update') await call(`/dns_records/${encodeURIComponent(step.id!)}`, 'PATCH', step.desired)
    ctx.log(`[rds] ${step.line.replace(/: (create|update)$/u, (_, verb: string) => `: ${verb === 'create' ? 'created' : 'updated'}`)}`)
  }
  for (const phase of plan.phases) {
    if (phase.create) { await call(`/rulesets/phases/${phase.phase}/entrypoint`, 'PUT', { rules: phase.steps.map(step => step.body) }); for (const step of phase.steps) ctx.log(`[rds] Rule ${step.ref} (${phase.phase}): created`); continue }
    for (const step of phase.steps) {
      const rules = `/rulesets/${encodeURIComponent(phase.rulesetId!)}/rules`
      if (step.state === 'create') await call(rules, 'POST', step.body)
      else if (step.state === 'update') await call(`${rules}/${encodeURIComponent(step.id!)}`, 'PATCH', step.body)
      else if (step.state === 'remove') await call(`${rules}/${encodeURIComponent(step.id!)}`, 'DELETE')
      const done = { current: 'current', create: 'created', update: 'updated', remove: 'removed', unmanaged: 'no longer configured; kept (--prune removes rules with an rds_ ref)', protected: 'managed by setup-pages; --prune skipped it' }[step.state]
      ctx.log(`[rds] Rule ${step.ref} (${phase.phase}): ${done}`)
    }
  }
  for (const step of plan.settings) { await call(`/settings/${step.id}`, 'PATCH', { value: step.to }); ctx.log(`[rds] Setting ${step.id}: ${step.from} -> ${step.to}`) }
  ctx.log(plan.changes ? `[rds] Zone updated (${plan.changes} change(s))` : '[rds] Zone already matches the configuration')
}
