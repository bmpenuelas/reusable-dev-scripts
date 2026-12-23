import test from 'node:test'
import assert from 'node:assert/strict'
import { createCloudflareProvisioner } from '../dist/cloudflare-provision.js'
const accountId = 'a'.repeat(32), zoneId = 'b'.repeat(32)
function fixture(replies, given = {}) {
  const calls = []
  const api = createCloudflareProvisioner({ environment: 'staging', token: () => 'synthetic', yes: true, fetcher: async (url, init) => {
    calls.push({ url, ...init, body: init.body && JSON.parse(init.body) })
    assert.ok(replies.length, 'Unexpected request')
    const reply = replies.shift()
    return new Response(JSON.stringify({ success: true, result: reply }), { status: 200 })
  }, ...given })
  return { api, calls }
}
test('dry runs make no requests, read no token, execute no guard', async () => {
  const { api, calls } = fixture([], { environment: 'production', dryRun: true, token: () => assert.fail('token'), guard: () => assert.fail('guard') })
  await api.discoverZone({ name: 'example.com' })
  await api.ensureTurnstile({ accountId, name: 'sample-staging', domains: ['stage.example.com'] })
  await api.ensureAnalytics({ accountId, hostname: 'stage.example.com' })
  await api.ensureR2Domain({ accountId, zoneId, bucket: 'sample-media', domain: 'media.example.com', enabled: false })
  await api.disableR2Dev({ accountId, bucket: 'sample-media' })
  assert.equal(calls.length, 0)
})
test('zone discovery adopts exactly one zone and account', async () => {
  const { api, calls } = fixture([[{ id: zoneId, name: 'example.com', account: { id: accountId }, status: 'active' }]])
  assert.equal((await api.discoverZone({ name: 'example.com' })).zoneId, zoneId)
  assert.equal(calls.length, 1)
})
test('ambiguous zones and widgets refuse takeover', async () => {
  const { api } = fixture([[{ name: 'example.com' }, { name: 'example.com' }], [{ name: 'widget' }, { name: 'widget' }]])
  await assert.rejects(api.discoverZone({ name: 'example.com' }), /Multiple matching/)
  await assert.rejects(api.ensureTurnstile({ accountId, name: 'widget', domains: ['example.com'] }), /Ambiguous/)
})
test('Turnstile creates once, adopts by exact name/domain/mode on rerun', async () => {
  const widget = { name: 'widget', domains: ['example.com'], mode: 'managed', sitekey: 'synthetic-key', secret: 'synthetic-secret' }
  const { api, calls } = fixture([[], widget, [widget], widget])
  const input = { accountId, name: 'widget', domains: ['example.com'] }
  assert.deepEqual(await api.ensureTurnstile(input), await api.ensureTurnstile(input))
  assert.equal(calls.filter(c => c.method === 'POST').length, 1)
})
test('production write needs both approvals, and guard runs before write', async () => {
  for (const given of [{ yes: false, allowProduction: true }, { yes: true, allowProduction: false }]) {
    const { api, calls } = fixture([[]], { environment: 'production', ...given })
    await assert.rejects(api.discoverZone({ name: 'example.com', accountId, create: true }), /approval/)
    assert.equal(calls.length, 1)
  }
  let guarded = false
  const { api } = fixture([[], { id: zoneId, account: { id: accountId } }], { environment: 'production', allowProduction: true, guard: async () => { guarded = true } })
  await api.discoverZone({ name: 'example.com', accountId, create: true }); assert.ok(guarded)
})
test('R2 domain requires project verification before enabling, reruns read-only', async () => {
  let checked = 0
  const domain = { domain: 'media.example.com', zoneId, enabled: true }
  const { api, calls } = fixture([{ domains: [] }, domain, { domains: [domain] }])
  const input = { accountId, zoneId, bucket: 'sample-media', domain: domain.domain, enabled: true }
  await assert.rejects(api.ensureR2Domain(input), /beforeEnable/)
  await api.ensureR2Domain({ ...input, beforeEnable: async () => { checked++ } })
  await api.ensureR2Domain({ ...input, beforeEnable: async () => { checked++ } })
  assert.equal(checked, 2); assert.equal(calls.filter(c => c.method === 'POST').length, 1)
  assert.ok(calls.every(c => c.url.includes('/domains/custom')))
})
test('failed edge verification never exposes the bucket', async () => {
  const { api, calls } = fixture([{ domains: [] }])
  await assert.rejects(api.ensureR2Domain({ accountId, zoneId, bucket: 'sample-media', domain: 'media.example.com', enabled: true, beforeEnable: async () => { throw Error('drift') } }), /drift/)
  assert.equal(calls.length, 1)
})
test('analytics adopts exact host, disables auto injection on creation', async () => {
  const site = { auto_install: false, site_token: 'beacon', site_tag: 'site', rules: [{ host: 'example.com' }] }
  const { api, calls } = fixture([[], site, [site]])
  await api.ensureAnalytics({ accountId, hostname: 'example.com' })
  await api.ensureAnalytics({ accountId, hostname: 'example.com' })
  assert.equal(calls.filter(c => c.method === 'POST').length, 1)
  assert.equal(calls[1].body.auto_install, false)
})
test('r2.dev disabling is idempotent and never enables it', async () => {
  const { api, calls } = fixture([{ enabled: true }, { enabled: false }, { enabled: false }])
  await api.disableR2Dev({ accountId, bucket: 'sample-media' }); await api.disableR2Dev({ accountId, bucket: 'sample-media' })
  assert.equal(calls.filter(c => c.method === 'PUT').length, 1)
  assert.deepEqual(calls[1].body, { enabled: false })
})
test('provider error bodies and tokens are never surfaced', async () => {
  const api = createCloudflareProvisioner({ environment: 'staging', token: () => 'secret', fetcher: async () => new Response('sensitive provider error', { status: 403 }) })
  await assert.rejects(api.discoverZone({ name: 'example.com' }), error => !/secret|sensitive/.test(error.message) && /403/.test(error.message))
})
test('cache purge token grants only one zone permission and never replaces an existing secret', async () => {
  const { api, calls } = fixture([[], [{ id: 'permission', name: 'Cache Purge' }], { id: 'token-id', value: 'new-secret' }, [{ name: 'sample-staging-purge' }]])
  const input = { zoneId, name: 'sample-staging-purge' }
  assert.deepEqual(await api.ensurePurgeToken(input), { tokenId: 'token-id', token: 'new-secret' })
  assert.deepEqual(calls[2].body.policies, [{ effect: 'allow', permission_groups: [{ id: 'permission' }], resources: { [`com.cloudflare.api.account.zone.${zoneId}`]: '*' } }])
  await assert.rejects(api.ensurePurgeToken(input), /already exists/)
  assert.equal(calls.filter(c => c.method === 'POST').length, 1)
})
test('R2 exposure inspection reports unexpected domains without mutation', async () => {
  const { api, calls } = fixture([{ enabled: true, domain: 'sample.r2.dev' }, { domains: [{ domain: 'unexpected.example.com', enabled: true, zoneId }] }], { yes: false })
  const exposure = await api.readR2Exposure({ accountId, bucket: 'sample-media' })
  assert.equal(exposure.managedEnabled, true); assert.equal(exposure.domains.length, 1)
  assert.ok(calls.every(c => c.method === 'GET'))
})
