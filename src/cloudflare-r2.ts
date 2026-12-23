// `cloudflare setup-r2`: an R2 bucket with its CORS and lifecycle rules, and optional bucket-scoped S3 credentials.
// API shapes follow the Cloudflare API reference (fetched 2026-12-08):
// - Buckets: https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/create/ (POST /accounts/{id}/r2/buckets,
//   body { name, locationHint }, optional `cf-r2-jurisdiction` header; GET /accounts/{id}/r2/buckets/{name} reads one bucket).
// - CORS: https://developers.cloudflare.com/api/resources/r2/subresources/buckets/subresources/cors/methods/update/ and .../get/
//   (rules: { allowed: { origins, methods, headers? }, exposeHeaders?, maxAgeSeconds?, id? }).
// - Lifecycle: https://developers.cloudflare.com/api/resources/r2/subresources/buckets/subresources/lifecycle/methods/update/ and .../get/
//   (rules: { id, enabled, conditions: { prefix }, deleteObjectsTransition?, abortMultipartUploadsTransition?, storageClassTransitions? },
//   conditions { type: 'Age', maxAge: <seconds> }; a PUT replaces every rule, Cloudflare's default multipart abort rule included).
// - Tokens: https://developers.cloudflare.com/r2/api/tokens/ (Access Key ID = token id, Secret Access Key = SHA-256 hex of the token
//   value; bucket resource `com.cloudflare.edge.r2.bucket.<ACCOUNT_ID>_<JURISDICTION>_<BUCKET_NAME>`, jurisdiction `default` when none;
//   permission groups "Workers R2 Storage Bucket Item Write" / "... Read"), https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/create/
//   (POST /accounts/{id}/tokens needs "Account API Tokens Write") and .../tokens/subresources/permission_groups/methods/list/.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, relative } from 'node:path'
import { parseEnv } from 'node:util'
import { approve } from './interaction.js'
import { credentials as providerCredentials, payload, record, rows } from './remote.js'
import { Failure, outputPath, requireValue } from './runtime.js'
import type { Context } from './context.js'
import type { CloudflareSettings, R2CorsRule, R2LifecycleRule } from './types.js'

const api = 'https://api.cloudflare.com/client/v4'
const JURISDICTIONS = ['default', 'eu', 'fedramp'], LOCATIONS = ['wnam', 'enam', 'weur', 'eeur', 'apac', 'oc'], METHODS = ['GET', 'PUT', 'HEAD', 'POST', 'DELETE']
const BUCKET = /^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/u
const HEADER = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u
const ORIGIN = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?::\d{1,5})?$/u
const LOCAL_ORIGIN = /^http:\/\/localhost(?::\d{1,5})?$/u
const DAY = 86_400
const KEY_ID = 'R2_ACCESS_KEY_ID', SECRET = 'R2_SECRET_ACCESS_KEY', TOKEN_ID = 'R2_TOKEN_ID'
const PERMISSION = { 'read-write': 'Workers R2 Storage Bucket Item Write', read: 'Workers R2 Storage Bucket Item Read' } as const

const strings = (value: unknown, pattern: RegExp, label: string, empty = false) =>
  requireValue(Array.isArray(value) && (empty || value.length > 0) && value.every(item => typeof item === 'string' && pattern.test(item)) && new Set(value).size === value.length, label)
const shape = (value: unknown, allowed: string[], label: string) => {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), `${label} must be an object`)
  for (const key of Object.keys(value)) requireValue(allowed.includes(key), `Unknown ${label} field: ${key}`)
}
const wholeDays = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 36_500

/** Format checks for one R2 field of a Cloudflare target or environment override; called by validateConfig. */
export function validateR2Setting(key: string, value: unknown): boolean {
  if (key === 'bucket') requireValue(typeof value === 'string' && BUCKET.test(value), 'R2 bucket must be 3-63 lowercase letters, digits and hyphens, not starting or ending with a hyphen')
  else if (key === 'jurisdiction') requireValue(JURISDICTIONS.includes(value as string), `R2 jurisdiction must be ${JURISDICTIONS.join(', ')}`)
  else if (key === 'locationHint') requireValue(LOCATIONS.includes(value as string), `R2 locationHint must be ${LOCATIONS.join(', ')}`)
  else if (key === 'cors') {
    requireValue(Array.isArray(value) && value.length > 0, 'R2 cors must be a non-empty array of rules')
    for (const rule of value as unknown[]) {
      shape(rule, ['origins', 'methods', 'headers', 'exposeHeaders', 'maxAgeSeconds'], 'R2 cors rule')
      const { origins, methods, headers, exposeHeaders, maxAgeSeconds } = rule as Record<string, unknown>
      requireValue(Array.isArray(origins) && origins.length > 0 && origins.every(origin => typeof origin === 'string' && (ORIGIN.test(origin) || LOCAL_ORIGIN.test(origin))), 'R2 cors origins must be https origins (scheme, host and optional port, no path), or http://localhost[:port] for development')
      strings(methods, /^(?:GET|PUT|HEAD|POST|DELETE)$/u, `R2 cors methods must be distinct values of ${METHODS.join(', ')}`)
      if (headers !== undefined) strings(headers, HEADER, 'R2 cors headers must be distinct header names or *')
      if (exposeHeaders !== undefined) strings(exposeHeaders, HEADER, 'R2 cors exposeHeaders must be distinct header names')
      if (maxAgeSeconds !== undefined) requireValue(typeof maxAgeSeconds === 'number' && Number.isInteger(maxAgeSeconds) && maxAgeSeconds >= 0 && maxAgeSeconds <= DAY, 'R2 cors maxAgeSeconds must be a whole number from 0 to 86400')
    }
  } else if (key === 'lifecycle') {
    requireValue(Array.isArray(value), 'R2 lifecycle must be an array of rules')
    const ids = new Set<string>()
    for (const rule of value as unknown[]) {
      shape(rule, ['id', 'prefix', 'deleteAfterDays', 'abortMultipartAfterDays'], 'R2 lifecycle rule')
      const { id, prefix, deleteAfterDays, abortMultipartAfterDays } = rule as Record<string, unknown>
      requireValue(typeof id === 'string' && /^[\w .-]{1,64}$/u.test(id) && !ids.has(id), 'R2 lifecycle rule ids must be distinct names of up to 64 letters, digits, spaces, dots, dashes or underscores')
      ids.add(id)
      if (prefix !== undefined) requireValue(typeof prefix === 'string' && prefix.length <= 1024 && !prefix.includes('\0'), 'R2 lifecycle prefix must be a string')
      requireValue(deleteAfterDays !== undefined || abortMultipartAfterDays !== undefined, 'An R2 lifecycle rule needs deleteAfterDays or abortMultipartAfterDays')
      for (const days of [deleteAfterDays, abortMultipartAfterDays]) if (days !== undefined) requireValue(wholeDays(days), 'R2 lifecycle days must be whole numbers from 1 to 36500')
    }
  } else if (key === 'credentials') {
    shape(value, ['file', 'tokenName', 'access'], 'R2 credentials')
    const { file, tokenName, access } = value as Record<string, unknown>
    requireValue(typeof file === 'string' && file.length > 0 && !file.includes('\0'), 'R2 credentials.file must be a project-relative file')
    requireValue(typeof tokenName === 'string' && tokenName.trim().length > 0 && tokenName.length <= 120, 'R2 credentials.tokenName must be 1-120 characters')
    requireValue(access === undefined || access === 'read-write' || access === 'read', 'R2 credentials.access must be read-write or read')
  } else return false
  return true
}

/** No response bodies or underlying fetch errors are surfaced: either can contain secrets. `accept` lists non-2xx statuses returned to the caller. */
async function request(fetcher: typeof fetch, url: string, token: string, options: { method?: string; body?: unknown; jurisdiction?: string; accept?: number[] } = {}): Promise<{ status: number; value: unknown }> {
  const { method = 'GET', body, jurisdiction, accept = [] } = options
  let response: Response
  try {
    response = await fetcher(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(jurisdiction ? { 'cf-r2-jurisdiction': jurisdiction } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  } catch { throw new Error('Provider request failed; check connectivity and credentials') }
  if (accept.includes(response.status)) return { status: response.status, value: undefined }
  requireValue(response.ok, `Provider request failed (HTTP ${response.status}); inspect the provider dashboard`)
  if (response.status === 204) return { status: 204, value: null }
  let value: unknown
  try { value = await response.json() } catch { throw new Error('Provider returned invalid JSON') }
  requireValue(!value || typeof value !== 'object' || !('success' in value) || value.success !== false, 'Provider rejected the request; inspect the provider dashboard')
  return { status: response.status, value }
}

const sorted = (values: unknown) => (Array.isArray(values) ? values.map(String) : []).sort()
/** Rule order and the remote `id` do not matter; header names are case-insensitive. */
function corsKey(rules: unknown[]): string {
  return JSON.stringify(rules.map(rule => {
    const item = record(rule), allowed = item.allowed ? record(item.allowed) : {}
    return JSON.stringify({ origins: sorted(allowed.origins), methods: sorted(allowed.methods).map(x => x.toUpperCase()), headers: sorted(allowed.headers).map(x => x.toLowerCase()), expose: sorted(item.exposeHeaders).map(x => x.toLowerCase()), maxAge: item.maxAgeSeconds ?? null })
  }).sort())
}
function lifecycleKey(rules: unknown[]): string {
  const age = (transition: unknown) => {
    if (transition === undefined || transition === null) return null
    const condition = record(record(transition).condition)
    return condition.type === 'Age' ? condition.maxAge : `${String(condition.type)}:${String(condition.date)}`
  }
  return JSON.stringify(rules.map(rule => {
    const item = record(rule), conditions = item.conditions ? record(item.conditions) : {}
    const storage = Array.isArray(item.storageClassTransitions) && item.storageClassTransitions.length ? item.storageClassTransitions : null
    return JSON.stringify({ id: item.id, enabled: item.enabled === true, prefix: conditions.prefix ?? '', delete: age(item.deleteObjectsTransition), abort: age(item.abortMultipartUploadsTransition), storage })
  }).sort())
}
const corsBody = (rules: R2CorsRule[]) => rules.map(rule => ({
  allowed: { origins: rule.origins, methods: rule.methods, ...(rule.headers ? { headers: rule.headers } : {}) },
  ...(rule.exposeHeaders ? { exposeHeaders: rule.exposeHeaders } : {}), ...(rule.maxAgeSeconds !== undefined ? { maxAgeSeconds: rule.maxAgeSeconds } : {}),
}))
const lifecycleBody = (rules: R2LifecycleRule[]) => rules.map(rule => ({
  id: rule.id, enabled: true, conditions: { prefix: rule.prefix ?? '' },
  ...(rule.deleteAfterDays ? { deleteObjectsTransition: { condition: { type: 'Age', maxAge: rule.deleteAfterDays * DAY } } } : {}),
  ...(rule.abortMultipartAfterDays ? { abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: rule.abortMultipartAfterDays * DAY } } } : {}),
}))
const remoteRules = (value: unknown) => {
  if (value === undefined || value === null) return []
  const result = record(payload(value)), list = result.rules ?? []
  requireValue(Array.isArray(list), 'Unexpected provider response for bucket rules')
  return list as unknown[]
}

export type GitIgnoreState = 'ignored' | 'not-ignored' | 'tracked' | 'unavailable'
/** Whether Git ignores a project-relative path. Git missing or no repository is `unavailable`. */
export function gitIgnoreState(ctx: Context, path: string): GitIgnoreState {
  // An inherited alternate index or work tree must not hide a tracked credential file.
  const options = { cwd: ctx.root, env: Object.fromEntries(Object.entries(ctx.childEnvironment()).filter(([name]) => !/^GIT_/iu.test(name))), stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'], windowsHide: true }
  try { if (execFileSync('git', ['ls-files', '-z', '--', path], options).length) return 'tracked' } catch { return 'unavailable' }
  try { execFileSync('git', ['check-ignore', '-q', '--', path], options); return 'ignored' }
  catch (error) { return (error as { status?: number }).status === 1 ? 'not-ignored' : 'unavailable' }
}

function manualCredentials(bucket: string, file: string, access: 'read-write' | 'read'): Failure {
  return new Failure(`The provisioning token may not create API tokens (it needs the account permission "Account API Tokens Write"). Nothing was written to ${file}. Either grant that permission and re-run, or create the token yourself: Cloudflare dashboard > R2 Object Storage > Manage API tokens > Create Account API token, permission "Object ${access === 'read' ? 'Read only' : 'Read & Write'}", applied to the bucket ${bucket} only; then put its Access Key ID as ${KEY_ID} and its Secret Access Key as ${SECRET} into ${file}`)
}

/** Creates a bucket-scoped account token and writes its S3 credentials, unless the file already holds them. Nothing is written before the token exists. */
async function ensureCredentials(ctx: Context, target: CloudflareSettings, fetcher: typeof fetch, token: string, account: string): Promise<'created' | 'present'> {
  const settings = target.credentials!, file = outputPath(ctx.root, settings.file), access = settings.access ?? 'read-write', shown = settings.file
  const existing = existsSync(file) ? await readFile(file, 'utf8') : ''
  const values = parseEnv(existing)
  if (values[KEY_ID] && values[SECRET]) return 'present'
  requireValue(!values[KEY_ID] && !values[SECRET] && !values[TOKEN_ID], `${shown} holds only part of the R2 credentials; complete or remove ${KEY_ID}, ${SECRET} and ${TOKEN_ID} yourself, then re-run`)
  const groups = await request(fetcher, `${api}/accounts/${account}/tokens/permission_groups?name=${encodeURIComponent(PERMISSION[access])}`, token, { accept: [403] })
  if (groups.status === 403) throw manualCredentials(target.bucket!, shown, access)
  const group = rows(groups.value).find(row => row.name === PERMISSION[access] && (!Array.isArray(row.scopes) || row.scopes.includes('com.cloudflare.edge.r2.bucket')))
  requireValue(group && typeof group.id === 'string', `The permission group "${PERMISSION[access]}" was not found for this account`)
  const resource = `com.cloudflare.edge.r2.bucket.${account}_${target.jurisdiction ?? 'default'}_${target.bucket!}`
  const created = await request(fetcher, `${api}/accounts/${account}/tokens`, token, { method: 'POST', accept: [403], body: { name: settings.tokenName, policies: [{ effect: 'allow', permission_groups: [{ id: group.id }], resources: { [resource]: '*' } }] } })
  if (created.status === 403) throw manualCredentials(target.bucket!, shown, access)
  const result = record(payload(created.value)), id = result.id, value = result.value
  requireValue(typeof id === 'string' && id.length > 0 && typeof value === 'string' && value.length > 0, 'Unexpected provider response for the created token; check the account API tokens in the dashboard')
  const secret = createHash('sha256').update(value).digest('hex')
  const content = `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${KEY_ID}=${id}\n${SECRET}=${secret}\n${TOKEN_ID}=${id}\n`
  // Written next to the file and renamed over it, so a failure never leaves a half-written credentials file.
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.rds-${process.pid}.tmp`
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx' })
    await rename(temporary, file)
  } catch (error) { await rm(temporary, { force: true }); throw error }
  return 'created'
}

export async function setupR2(ctx: Context, target: CloudflareSettings, root: string, fetcher: typeof fetch = fetch, git: (ctx: Context, path: string) => GitIgnoreState = gitIgnoreState): Promise<void> {
  requireValue(target.kind === 'r2' && target.bucket, 'Select an R2 target with a bucket')
  for (const [key, value] of Object.entries({ bucket: target.bucket, jurisdiction: target.jurisdiction, locationHint: target.locationHint, cors: target.cors, lifecycle: target.lifecycle, credentials: target.credentials })) if (value !== undefined) validateR2Setting(key, value)
  const development = ctx.environment === 'development'
  requireValue(development || !(target.cors ?? []).some(rule => rule.origins.some(origin => LOCAL_ORIGIN.test(origin))), 'http://localhost CORS origins are accepted only in the development environment; use https origins or an environment override')
  if (target.credentials) {
    const file = outputPath(ctx.root, target.credentials.file), path = relative(ctx.root, file).replaceAll('\\', '/')
    const state = git(ctx, path)
    requireValue(state !== 'tracked' && state !== 'not-ignored', `${target.credentials.file} must be Git-ignored and untracked before it can hold R2 credentials`)
    if (state === 'unavailable') ctx.log(`[rds] Warning: Git is not available here, so it could not be checked that ${target.credentials.file} is ignored`)
  }
  await approve(ctx, `Create or update the R2 bucket ${target.bucket}, its CORS and lifecycle rules${target.credentials ? ' and its S3 credentials' : ''}?`, 'R2 resource creation requires --yes')
  await ctx.guard(root)
  const jurisdiction = target.jurisdiction
  if (ctx.dryRun) {
    ctx.log(`[plan] Ensure R2 bucket ${target.bucket}${jurisdiction ? ` (jurisdiction ${jurisdiction})` : ''}${target.locationHint ? ` (location ${target.locationHint} when created)` : ''}`)
    if (target.cors) ctx.log(`[plan] Ensure ${target.cors.length} R2 CORS rule(s)`)
    if (target.lifecycle) ctx.log(`[plan] Ensure ${target.lifecycle.length} R2 lifecycle rule(s)`)
    if (target.credentials) ctx.log(`[plan] Create a bucket-scoped ${target.credentials.access ?? 'read-write'} token and write its S3 credentials to ${target.credentials.file} unless it has them`)
    ctx.log('[plan] No provider requests')
    return
  }
  const secrets = await providerCredentials(ctx, ctx.config.cloudflare?.credentialsFile)
  const token = secrets.CLOUDFLARE_API_TOKEN, account = target.accountId ?? secrets.CLOUDFLARE_ACCOUNT_ID
  requireValue(token && account && /^[a-fA-F0-9]{32}$/u.test(account), 'Set CLOUDFLARE_API_TOKEN and a valid target accountId or CLOUDFLARE_ACCOUNT_ID')
  const buckets = `${api}/accounts/${account}/r2/buckets`, bucketPath = `${buckets}/${encodeURIComponent(target.bucket)}`
  const found = await request(fetcher, bucketPath, token, { jurisdiction, accept: [404] })
  if (found.status === 404) {
    await request(fetcher, buckets, token, { method: 'POST', jurisdiction, body: { name: target.bucket, ...(target.locationHint ? { locationHint: target.locationHint } : {}) } })
    ctx.log(`[rds] R2 bucket ${target.bucket}: created`)
  } else {
    const details = record(payload(found.value))
    // Location and jurisdiction are fixed when a bucket is created; a difference is reported, never "fixed" by recreating it.
    if (jurisdiction && typeof details.jurisdiction === 'string' && details.jurisdiction !== jurisdiction) ctx.log(`[rds] Warning: R2 bucket ${target.bucket} is in jurisdiction ${details.jurisdiction}, not ${jurisdiction}; it was not changed`)
    if (target.locationHint && typeof details.location === 'string' && details.location.toLowerCase() !== target.locationHint) ctx.log(`[rds] Warning: R2 bucket ${target.bucket} is located in ${details.location.toLowerCase()}, not ${target.locationHint}; it was not changed`)
    ctx.log(`[rds] R2 bucket ${target.bucket}: current`)
  }
  if (target.cors) {
    // A bucket without a CORS policy answers 404.
    const current = await request(fetcher, `${bucketPath}/cors`, token, { jurisdiction, accept: [404] })
    const rules = corsBody(target.cors)
    if (corsKey(remoteRules(current.value)) === corsKey(rules)) ctx.log('[rds] R2 CORS rules: current')
    else { await request(fetcher, `${bucketPath}/cors`, token, { method: 'PUT', jurisdiction, body: { rules } }); ctx.log('[rds] R2 CORS rules: updated') }
  }
  if (target.lifecycle) {
    const current = await request(fetcher, `${bucketPath}/lifecycle`, token, { jurisdiction, accept: [404] })
    const rules = lifecycleBody(target.lifecycle)
    if (lifecycleKey(remoteRules(current.value)) === lifecycleKey(rules)) ctx.log('[rds] R2 lifecycle rules: current')
    else { await request(fetcher, `${bucketPath}/lifecycle`, token, { method: 'PUT', jurisdiction, body: { rules } }); ctx.log('[rds] R2 lifecycle rules: updated') }
  }
  if (target.credentials) {
    const result = await ensureCredentials(ctx, target, fetcher, token, account)
    ctx.log(result === 'present' ? `[rds] R2 S3 credentials: already in ${target.credentials.file}, left unchanged` : `[rds] R2 S3 credentials: written to ${target.credentials.file}`)
  }
  ctx.log(`[rds] R2 bucket ready: ${target.bucket}`)
}

/** Read-only comparison uses the same canonical rule representations as setupR2. */
export async function statusR2(ctx: Context, target: CloudflareSettings, fetcher: typeof fetch = fetch): Promise<void> {
  requireValue(target.kind === 'r2' && target.bucket, 'Select an R2 target with a bucket')
  for (const [key, value] of Object.entries({ bucket: target.bucket, jurisdiction: target.jurisdiction, locationHint: target.locationHint, cors: target.cors, lifecycle: target.lifecycle })) if (value !== undefined) validateR2Setting(key, value)
  if (ctx.dryRun) { ctx.log('[plan] Read R2 bucket, CORS and lifecycle; no provider requests'); return }
  const secrets = await providerCredentials(ctx, ctx.config.cloudflare?.credentialsFile)
  const token = secrets.CLOUDFLARE_API_TOKEN, account = target.accountId ?? secrets.CLOUDFLARE_ACCOUNT_ID
  requireValue(token && account && /^[a-fA-F0-9]{32}$/u.test(account), 'Set CLOUDFLARE_API_TOKEN and a valid target accountId or CLOUDFLARE_ACCOUNT_ID')
  const path = `${api}/accounts/${account}/r2/buckets/${encodeURIComponent(target.bucket)}`, jurisdiction = target.jurisdiction
  const found = await request(fetcher, path, token, { jurisdiction })
  const details = record(payload(found.value)), differences = []
  if (jurisdiction && details.jurisdiction !== jurisdiction) differences.push('jurisdiction')
  if (target.locationHint && String(details.location).toLowerCase() !== target.locationHint) differences.push('location')
  if (target.cors) {
    const current = await request(fetcher, `${path}/cors`, token, { jurisdiction, accept: [404] })
    if (corsKey(remoteRules(current.value)) !== corsKey(corsBody(target.cors))) differences.push('CORS')
  }
  if (target.lifecycle) {
    const current = await request(fetcher, `${path}/lifecycle`, token, { jurisdiction, accept: [404] })
    if (lifecycleKey(remoteRules(current.value)) !== lifecycleKey(lifecycleBody(target.lifecycle))) differences.push('lifecycle')
  }
  requireValue(!differences.length, `R2 bucket differs from configuration: ${differences.join(', ')}`)
  ctx.log('[rds] R2 bucket and configured rules match')
}