// Generic API primitives. Callers own persistence, domain policy and credential custody.
import { payload, record, remoteJson, rows } from './remote.js'
import { requireValue } from './runtime.js'

export interface CloudflareProvisionOptions {
  environment: string
  token: () => string | Promise<string>
  yes?: boolean
  allowProduction?: boolean
  protectedEnvironments?: string[]
  dryRun?: boolean
  verify?: () => Promise<void>
  /** Existing Context.guard or a bootstrap-specific verification callback. Runs before any write. */
  guard?: () => Promise<void>
  fetcher?: typeof fetch
  log?: (message: string) => void
}
const id = (v: string) => { requireValue(/^[a-f0-9]{32}$/iu.test(v), 'Expected a Cloudflare account or zone ID'); return v }
const host = (v: string) => { requireValue(v.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/u.test(v), 'Expected a lowercase DNS hostname'); return v }
const segment = (v: string) => encodeURIComponent(v)
const same = (a: unknown, b: string[]) => Array.isArray(a) && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())

/** No credentials or provider requests in dry runs. No delete, takeover or implicit rotation. */
export function createCloudflareProvisioner(options: CloudflareProvisionOptions) {
  requireValue(/^[a-zA-Z][\w-]*$/u.test(options.environment), 'An explicit environment is required')
  const protectedEnvironment = (options.protectedEnvironments ?? ['production']).includes(options.environment)
  let approved = false
  const request = async (path: string, method = 'GET', body?: unknown) => {
    if (method !== 'GET' && !approved) {
      requireValue(options.yes === true, 'Cloudflare changes require explicit yes approval')
      requireValue(!protectedEnvironment || options.allowProduction === true, 'Production changes require allowProduction approval')
      if (protectedEnvironment) await options.verify?.()
      await options.guard?.()
      approved = true
    }
    const token = await options.token()
    requireValue(typeof token === 'string' && token.length > 0, 'Cloudflare API token is required')
    return remoteJson(options.fetcher ?? fetch, `https://api.cloudflare.com/client/v4${path}`, token, method, body)
  }
  const plan = (label: string) => { if (!options.dryRun) return false; options.log?.(`[plan] Cloudflare ${label}`); return true }
  const list = async (path: string) => {
    const all: Record<string, unknown>[] = []
    for (let page = 1; page <= 100; page++) {
      const response = await request(`${path}${path.includes('?') ? '&' : '?'}page=${page}&per_page=50`)
      const values = rows(response); all.push(...values)
      const info = record(response).result_info as { total_pages?: number; total_count?: number } | undefined
      if ((info?.total_pages !== undefined && page >= info.total_pages) || (info?.total_count !== undefined && all.length >= info.total_count) || (info?.total_pages === undefined && info?.total_count === undefined && values.length < 50)) return all
      requireValue(values.length > 0, 'Cloudflare listing pagination did not advance')
    }
    throw new Error('Cloudflare listing exceeded the bounded page limit')
  }
  return {
    /** Reports all public entry points without modifying or hiding unexpected domains. */
    async readR2Exposure(input: { accountId: string; bucket: string }) {
      id(input.accountId); requireValue(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(input.bucket), 'Invalid R2 bucket name')
      if (plan('inspect R2 public entry points')) return undefined
      const path = `/accounts/${input.accountId}/r2/buckets/${input.bucket}/domains`
      const managed = record(payload(await request(`${path}/managed`)))
      const custom = record(payload(await request(`${path}/custom`)))
      requireValue(typeof managed.enabled === 'boolean' && Array.isArray(custom.domains), 'Unexpected R2 exposure response')
      return { managedEnabled: managed.enabled, managedDomain: managed.domain, domains: custom.domains as Record<string, unknown>[] }
    },
    /** Value is returned only on creation; never replaces/revokes a token whose secret was lost. */
    async ensurePurgeToken(input: { zoneId: string; name: string }) {
      id(input.zoneId); requireValue(input.name.length > 0 && input.name.length <= 120, 'A purge token name is required')
      if (plan('create narrowly scoped cache purge token if missing')) return undefined
      const existing = (await list('/user/tokens')).filter(v => v.name === input.name)
      requireValue(existing.length === 0, 'Named cache purge token already exists; recover its secret from operator storage, do not rotate implicitly')
      const permissions = await list('/user/tokens/permission_groups')
      const purge = permissions.filter(p => p.name === 'Cache Purge')
      requireValue(purge.length === 1 && typeof purge[0]!.id === 'string', 'Cache Purge permission group is missing or ambiguous')
      const created = record(payload(await request('/user/tokens', 'POST', { name: input.name, policies: [{ effect: 'allow', permission_groups: [{ id: purge[0]!.id }], resources: { [`com.cloudflare.api.account.zone.${input.zoneId}`]: '*' } }] })))
      requireValue(typeof created.value === 'string' && typeof created.id === 'string', 'Token creation response omitted credentials; recover manually before retrying')
      return { tokenId: created.id, token: created.value }
    },
    async disableR2Dev(input: { accountId: string; bucket: string }) {
      id(input.accountId); requireValue(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(input.bucket), 'Invalid R2 bucket name')
      if (plan('disable R2 public development URL')) return undefined
      const path = `/accounts/${input.accountId}/r2/buckets/${input.bucket}/domains/managed`
      const current = record(payload(await request(path)))
      if (current.enabled === false) return current
      requireValue(typeof current.enabled === 'boolean', 'Unexpected R2 managed domain response')
      return record(payload(await request(path, 'PUT', { enabled: false })))
    },
    async discoverZone(input: { name: string; accountId?: string; create?: boolean }) {
      host(input.name); if (input.accountId) id(input.accountId)
      if (plan('discover or create zone')) return undefined
      const matches = (await list(`/zones?name=${segment(input.name)}${input.accountId ? `&account.id=${id(input.accountId)}` : ''}`)).filter(z => z.name === input.name && (!input.accountId || record(z.account).id === input.accountId))
      requireValue(matches.length <= 1, 'Multiple matching zones; specify the account explicitly')
      let zone = matches[0]
      if (!zone) {
        requireValue(input.create && input.accountId, 'Zone not found; specify accountId and explicit create approval')
        zone = record(payload(await request('/zones', 'POST', { name: input.name, account: { id: input.accountId }, type: 'full' })))
      }
      return { zoneId: id(String(zone.id)), accountId: id(String(record(zone.account).id)), status: zone.status, nameservers: zone.name_servers }
    },
    async ensureTurnstile(input: { accountId: string; name: string; domains: string[]; siteKey?: string }) {
      id(input.accountId); requireValue(input.name.length > 0 && input.name.length <= 254, 'Turnstile name is required')
      requireValue(input.domains.length > 0 && input.domains.length <= 10 && new Set(input.domains).size === input.domains.length, 'Turnstile needs 1-10 distinct domains'); input.domains.forEach(host)
      if (plan('create or adopt Turnstile widget')) return undefined
      const path = `/accounts/${input.accountId}/challenges/widgets`
      const candidates = input.siteKey ? [record(payload(await request(`${path}/${segment(input.siteKey)}`)))] : (await list(path)).filter(v => v.name === input.name)
      requireValue(candidates.length <= 1, 'Ambiguous Turnstile widget; specify its site key')
      let widget = candidates[0]
      if (widget) {
        requireValue(widget.mode === 'managed' && same(widget.domains, input.domains), 'Existing Turnstile widget differs; refusing takeover')
        widget = record(payload(await request(`${path}/${segment(String(widget.sitekey))}`)))
      } else widget = record(payload(await request(path, 'POST', { name: input.name, domains: input.domains, mode: 'managed' })))
      requireValue(typeof widget.sitekey === 'string' && typeof widget.secret === 'string' && widget.secret.length > 0, 'Turnstile response omitted credentials')
      return { siteKey: widget.sitekey, secret: widget.secret }
    },
    async ensureAnalytics(input: { accountId: string; hostname: string }) {
      id(input.accountId); host(input.hostname)
      if (plan('create or adopt Web Analytics site')) return undefined
      const path = `/accounts/${input.accountId}/rum/site_info`
      const candidates = (await list(`${path}/list`)).filter(v => v.host === input.hostname || (Array.isArray(v.rules) && v.rules.some(r => record(r).host === input.hostname)))
      requireValue(candidates.length <= 1, 'Ambiguous Web Analytics site')
      const site = candidates[0] ?? record(payload(await request(path, 'POST', { host: input.hostname, auto_install: false })))
      requireValue(site.auto_install === false, 'Analytics auto-install differs; refusing duplicate beacon injection')
      requireValue(typeof site.site_token === 'string' && site.site_token.length > 0, 'Analytics response omitted beacon token')
      return { siteId: site.site_tag, beaconToken: site.site_token }
    },
    async ensureR2Domain(input: { accountId: string; bucket: string; zoneId: string; domain: string; enabled: boolean; beforeEnable?: () => Promise<void>; jurisdiction?: 'default' }) {
      id(input.accountId); id(input.zoneId); host(input.domain)
      requireValue(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(input.bucket), 'Invalid R2 bucket name')
      requireValue(!input.enabled || typeof input.beforeEnable === 'function', 'Enabling public R2 access requires a beforeEnable policy verification callback')
      if (plan('reconcile R2 custom domain')) return undefined
      const path = `/accounts/${input.accountId}/r2/buckets/${input.bucket}/domains/custom`
      const result = record(payload(await request(path)))
      requireValue(Array.isArray(result.domains), 'Unexpected R2 domain list')
      const existing = (result.domains as Record<string, unknown>[]).find(v => v.domain === input.domain)
      if (existing) requireValue(existing.zoneId === input.zoneId, 'R2 custom domain belongs to another zone')
      // Verification is required even on reruns: existing public access can have drifted.
      if (input.enabled) await input.beforeEnable!()
      if (!existing) return record(payload(await request(path, 'POST', { domain: input.domain, zoneId: input.zoneId, enabled: input.enabled })))
      if (existing.enabled !== input.enabled) return record(payload(await request(`${path}/${segment(input.domain)}`, 'PUT', { enabled: input.enabled })))
      return existing
    },
    async purgeUrls(input: { zoneId: string; urls: string[] }) {
      id(input.zoneId); requireValue(input.urls.length > 0 && input.urls.length <= 100, 'Purge requires 1-100 URLs')
      for (const value of input.urls) { const url = new URL(value); requireValue(url.protocol === 'https:' && !url.username && !url.password && !url.hash, 'Purge URLs must be HTTPS without credentials or fragments') }
      if (plan('purge selected URLs')) return
      await request(`/zones/${input.zoneId}/purge_cache`, 'POST', { files: input.urls })
    },
  }
}
