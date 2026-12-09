import test from 'node:test'
import assert from 'node:assert/strict'
import { cloudflare } from '../dist/cloudflare.js'
import { validateConfig } from '../dist/config.js'
import { main } from '../dist/cli.js'
import { fixture } from './helpers.mjs'

for (const key of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) delete process.env[key]

const zone = 'b'.repeat(32)
const response = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const phases = { http_request_cache_settings: 'cacheRules', http_request_dynamic_redirect: 'redirectRules', http_response_headers_transform: 'headerRules' }

/** An in-memory zone: DNS records, phase entrypoints and zone settings. */
function provider({ records = [], rulesets = {}, settings = [] } = {}) {
  const state = { records: [...records], rulesets: { ...rulesets }, settings: [...settings], calls: [] }
  let next = 1
  const fetcher = async (url, options) => {
    const u = new URL(url), path = u.pathname.replace(`/client/v4/zones/${zone}`, '') || '/', method = options.method, body = options.body ? JSON.parse(options.body) : undefined
    state.calls.push({ method, path, body, authorization: options.headers.Authorization })
    if (path === '/') return response({ result: { name: 'example.com' } })
    if (path === '/dns_records' && method === 'GET') return response({ result: state.records.filter(item => item.name === u.searchParams.get('name')) })
    if (path === '/dns_records' && method === 'POST') { state.records.push({ id: `r${next++}`, ...body }); return response({ result: body }) }
    if (path.startsWith('/dns_records/') && method === 'PATCH') { Object.assign(state.records.find(item => path.endsWith(item.id)), body); return response({ result: body }) }
    const entry = /^\/rulesets\/phases\/(\w+)\/entrypoint$/u.exec(path)
    if (entry) {
      if (method === 'GET') return state.rulesets[entry[1]] ? response({ result: state.rulesets[entry[1]] }) : response({}, 404)
      state.rulesets[entry[1]] = { id: `set-${entry[1]}`, rules: body.rules.map(rule => ({ id: `n${next++}`, ...rule })) }
      return response({ result: state.rulesets[entry[1]] })
    }
    const rule = /^\/rulesets\/set-(\w+)\/rules(?:\/(\w+))?$/u.exec(path)
    if (rule) {
      const set = state.rulesets[rule[1]]
      if (method === 'POST') set.rules.push({ id: `n${next++}`, ...body })
      else if (method === 'PATCH') Object.assign(set.rules.find(item => item.id === rule[2]), body)
      else if (method === 'DELETE') set.rules = set.rules.filter(item => item.id !== rule[2])
      return response({ result: set })
    }
    if (path === '/settings' && method === 'GET') return response({ result: state.settings })
    if (path.startsWith('/settings/') && method === 'PATCH') { const id = path.slice('/settings/'.length), found = state.settings.find(item => item.id === id); if (found) found.value = body.value; else state.settings.push({ id, value: body.value }); return response({ result: {} }) }
    return response({}, 500)
  }
  return { state, fetcher }
}
const writes = p => p.state.calls.filter(call => call.method !== 'GET')

const target = (overrides = {}) => ({
  kind: 'zone', zoneId: zone,
  records: [{ type: 'CNAME', name: 'app', content: 'origin.example.net', proxied: true }],
  cacheRules: [
    { ref: 'rds_cache_html', description: 'Cache anonymous HTML', expression: 'not http.cookie contains "session="', cache: true, edgeTtl: { mode: 'respect_origin' }, browserTtl: { mode: 'respect_origin' }, cacheKey: { excludeQueryStrings: '*', includeCookies: ['lang'] } },
    { ref: 'bypass_api', expression: 'starts_with(http.request.uri.path, "/api/")', cache: false },
  ],
  redirectRules: [{ ref: 'rds_www', expression: '(http.host eq "www.example.com")', target: 'concat("https://example.com", http.request.uri.path)', status: 301, preserveQueryString: true }],
  headerRules: [{ ref: 'rds_headers', expression: 'true', set: { 'X-Content-Type-Options': 'nosniff' }, remove: ['Server'] }],
  settings: { alwaysUseHttps: true, minTlsVersion: '1.2', crawlerHints: true, securityLevel: 'medium' },
  ...overrides,
})
async function setup(settings = target(), flags = { env: 'staging', yes: true }) {
  const f = await fixture({ version: 1, cloudflare: { credentialsFile: 'credentials.env', targets: { site: settings } } }, flags)
  await f.file('credentials.env', 'CLOUDFLARE_API_TOKEN=fake-cf-token')
  return f
}

test('setup-zone creates records, rules and settings, and a second run only reads', async () => {
  const p = provider({ settings: [{ id: 'always_use_https', value: 'off' }, { id: 'min_tls_version', value: '1.0' }, { id: 'crawler_hints', value: 'off' }, { id: 'security_level', value: 'medium' }] })
  const f = await setup()
  await cloudflare(f.ctx, 'setup-zone', p.fetcher)
  assert.deepEqual(p.state.records.map(item => [item.type, item.name, item.content, item.proxied, item.ttl]), [['CNAME', 'app.example.com', 'origin.example.net', true, 1]])
  const cache = p.state.rulesets.http_request_cache_settings.rules
  assert.deepEqual(cache.map(rule => rule.ref), ['rds_cache_html', 'bypass_api'])
  assert.equal(cache[0].action, 'set_cache_settings')
  assert.deepEqual(cache[0].action_parameters, { cache: true, edge_ttl: { mode: 'respect_origin' }, browser_ttl: { mode: 'respect_origin' }, cache_key: { custom_key: { query_string: { exclude: { all: true } }, cookie: { include: ['lang'] } } } })
  assert.deepEqual(cache[1].action_parameters, { cache: false })
  assert.deepEqual(p.state.rulesets.http_request_dynamic_redirect.rules[0].action_parameters, { from_value: { status_code: 301, target_url: { expression: 'concat("https://example.com", http.request.uri.path)' }, preserve_query_string: true } })
  assert.deepEqual(p.state.rulesets.http_response_headers_transform.rules[0].action_parameters.headers, { 'X-Content-Type-Options': { operation: 'set', value: 'nosniff' }, Server: { operation: 'remove' } })
  assert.deepEqual(p.state.settings.map(item => [item.id, item.value]), [['always_use_https', 'on'], ['min_tls_version', '1.2'], ['crawler_hints', 'on'], ['security_level', 'medium']])
  assert.ok(!p.state.calls.some(call => call.path.includes('security_level') && call.method === 'PATCH'), 'an equal setting is not patched')
  assert.ok(!f.messages.join('\n').includes('fake-cf-token'))
  const before = p.state.calls.length
  await cloudflare((await setup()).ctx, 'setup-zone', p.fetcher)
  assert.equal(p.state.calls.slice(before).filter(call => call.method !== 'GET').length, 0)
  assert.ok(p.state.calls.every(call => call.authorization === 'Bearer fake-cf-token'))
})

test('setup-zone updates only its own changed rule and keeps foreign rules in place', async () => {
  const foreign = { id: 'f1', ref: 'someone_elses', expression: 'true', action: 'set_cache_settings', action_parameters: { cache: true }, enabled: true }
  const p = provider({ rulesets: { http_request_cache_settings: { id: 'set-http_request_cache_settings', rules: [foreign, { id: 'old', ref: 'rds_cache_html', expression: '(old)', action: 'set_cache_settings', action_parameters: { cache: false }, enabled: true, description: '' }, { id: 'f2', expression: 'false', action: 'set_cache_settings', action_parameters: {} }] } } })
  await cloudflare((await setup(target({ records: undefined, redirectRules: undefined, headerRules: undefined, settings: undefined }))).ctx, 'setup-zone', p.fetcher)
  const rules = p.state.rulesets.http_request_cache_settings.rules
  assert.deepEqual(rules.map(rule => rule.ref ?? rule.id), ['someone_elses', 'rds_cache_html', 'f2', 'bypass_api'])
  assert.deepEqual(rules[0], foreign)
  assert.equal(rules[1].expression, 'not http.cookie contains "session="')
  assert.deepEqual(writes(p).map(call => `${call.method} ${call.path}`), ['PATCH /rulesets/set-http_request_cache_settings/rules/old', 'POST /rulesets/set-http_request_cache_settings/rules'])
})

test('prune removes only unconfigured rds_ rules, and only with --prune', async () => {
  const set = () => ({ id: 'set-http_request_cache_settings', rules: [
    { id: 'a', ref: 'rds_gone', expression: 'true', action: 'set_cache_settings', action_parameters: {} },
    { id: 'b', ref: 'hand_made', expression: 'true', action: 'set_cache_settings', action_parameters: {} },
    { id: 'c', expression: 'true', action: 'set_cache_settings', action_parameters: {} },
  ] })
  const only = { records: undefined, redirectRules: undefined, headerRules: undefined, settings: undefined, cacheRules: [{ ref: 'rds_keep', expression: 'true', cache: true }] }
  const kept = provider({ rulesets: { http_request_cache_settings: set() } }), f = await setup(target(only))
  await cloudflare(f.ctx, 'setup-zone', kept.fetcher)
  assert.deepEqual(kept.state.rulesets.http_request_cache_settings.rules.map(rule => rule.ref ?? rule.id), ['rds_gone', 'hand_made', 'c', 'rds_keep'])
  assert.ok(f.messages.some(line => /rds_gone.*no longer configured; kept/.test(line)))
  const pruned = provider({ rulesets: { http_request_cache_settings: set() } })
  await cloudflare((await setup(target(only), { env: 'staging', yes: true, prune: true })).ctx, 'setup-zone', pruned.fetcher)
  assert.deepEqual(pruned.state.rulesets.http_request_cache_settings.rules.map(rule => rule.ref ?? rule.id), ['hand_made', 'c', 'rds_keep'])
  assert.deepEqual(writes(pruned).map(call => call.method), ['POST', 'DELETE'])
  // With nothing configured for a phase, --prune still looks there.
  const stale = provider({ rulesets: { http_request_dynamic_redirect: { id: 'set-http_request_dynamic_redirect', rules: [{ id: 'z', ref: 'rds_old_redirect', expression: 'true', action: 'redirect' }] } } })
  await cloudflare((await setup(target({ ...only, cacheRules: undefined, settings: { http3: true } }), { env: 'staging', yes: true, prune: true })).ctx, 'setup-zone', stale.fetcher)
  assert.deepEqual(stale.state.rulesets.http_request_dynamic_redirect.rules, [])
})

test('--prune skips the redirect rules that setup-pages manages for the zone and says so', async () => {
  const rules = ['rds_www_redirect', 'legacy_www', 'rds_gone'].map((ref, index) => ({ id: `p${index}`, ref, expression: 'true', action: 'redirect' }))
  const p = provider({ rulesets: { http_request_dynamic_redirect: { id: 'set-http_request_dynamic_redirect', rules } } })
  const f = await setup(target({ records: undefined, cacheRules: undefined, headerRules: undefined, settings: undefined, redirectRules: [{ ref: 'rds_other', expression: 'true', target: '/x', status: 302 }] }), { env: 'staging', yes: true, prune: true, target: 'site' })
  f.ctx.config.cloudflare.targets.pages = { kind: 'pages', projectName: 'site', zoneId: zone, redirectRef: 'legacy_www' }
  await cloudflare(f.ctx, 'setup-zone', p.fetcher)
  assert.deepEqual(p.state.rulesets.http_request_dynamic_redirect.rules.map(rule => rule.ref), ['rds_www_redirect', 'legacy_www', 'rds_other'])
  assert.ok(f.messages.some(line => /rds_www_redirect.*--prune skipped it/.test(line)))
})

test('an existing record that differs fails before anything changes unless --update-records', async () => {
  const existing = { id: 'r0', type: 'CNAME', name: 'app.example.com', content: 'old.example.net', proxied: false }
  const blocked = provider({ records: [existing] })
  await assert.rejects(cloudflare((await setup()).ctx, 'setup-zone', blocked.fetcher), /Zone not changed[\s\S]*content old\.example\.net -> origin\.example\.net, proxied false -> true[\s\S]*--update-records/)
  assert.equal(writes(blocked).length, 0)
  const allowed = provider({ records: [{ ...existing }] })
  await cloudflare((await setup(target(), { env: 'staging', yes: true, 'update-records': true })).ctx, 'setup-zone', allowed.fetcher)
  assert.equal(allowed.state.records.length, 1)
  assert.deepEqual([allowed.state.records[0].content, allowed.state.records[0].proxied], ['origin.example.net', true])
  const conflict = provider({ records: [{ id: 'r1', type: 'A', name: 'app.example.com', content: '192.0.2.1' }] })
  await assert.rejects(cloudflare((await setup(target(), { env: 'staging', yes: true, 'update-records': true })).ctx, 'setup-zone', conflict.fetcher), /conflicts with existing A record/)
  assert.equal(writes(conflict).length, 0)
  const many = provider({ records: [{ id: 'a', type: 'A', name: 'example.com', content: '192.0.2.1' }, { id: 'b', type: 'A', name: 'example.com', content: '192.0.2.2' }] })
  await assert.rejects(cloudflare((await setup(target({ records: [{ type: 'A', name: '@', content: '192.0.2.9' }] }), { env: 'staging', yes: true, 'update-records': true })).ctx, 'setup-zone', many.fetcher), /2 records of that type/)
})

test('records are never deleted and TXT content compares without quotes', async () => {
  const p = provider({ records: [{ id: 't', type: 'TXT', name: 'example.com', content: '"v=spf1 -all"' }, { id: 'x', type: 'A', name: 'example.com', content: '192.0.2.1' }] })
  await cloudflare((await setup(target({ records: [{ type: 'TXT', name: '@', content: 'v=spf1 -all' }], cacheRules: undefined, redirectRules: undefined, headerRules: undefined, settings: undefined }))).ctx, 'setup-zone', p.fetcher)
  assert.equal(writes(p).length, 0)
  assert.ok(!p.state.calls.some(call => call.method === 'DELETE'))
})

test('dry-run makes no request and prints the intended changes', async () => {
  const f = await setup(target(), { env: 'staging', 'dry-run': true })
  await cloudflare(f.ctx, 'setup-zone', async () => { throw new Error('must not request') })
  const log = f.messages.join('\n')
  assert.match(log, /\[plan\] DNS CNAME app -> origin\.example\.net \(proxied\): create if missing, fail if it differs/)
  assert.match(log, /Rule rds_cache_html \(http_request_cache_settings\)/)
  assert.match(log, /Setting crawler_hints: on when different/)
  assert.ok(!log.includes('fake-cf-token'))
})

test('approval and the production guard are required', async () => {
  const p = provider()
  await assert.rejects(cloudflare((await setup(target(), { env: 'staging' })).ctx, 'setup-zone', p.fetcher), /require --yes/)
  await assert.rejects(cloudflare((await setup(target(), { env: 'production', yes: true })).ctx, 'setup-zone', p.fetcher), /--allow-production/)
  assert.equal(p.state.calls.length, 0)
  await cloudflare((await setup(target(), { env: 'production', yes: true, 'allow-production': true })).ctx, 'setup-zone', p.fetcher)
  assert.ok(p.state.calls.length > 0)
  await assert.rejects(cloudflare((await setup(target({ zoneId: undefined }))).ctx, 'setup-zone', p.fetcher), /zoneId/)
})

test('zone-status reports differences read-only and passes when the zone matches', async () => {
  const p = provider()
  const f = await setup(target(), { env: 'staging' })
  await assert.rejects(cloudflare(f.ctx, 'zone-status', p.fetcher), /differs from the configuration/)
  assert.ok(f.messages.some(line => /DNS CNAME app\.example\.com .*create/.test(line)))
  assert.equal(writes(p).length, 0)
  await cloudflare((await setup()).ctx, 'setup-zone', p.fetcher)
  const synced = await setup(target({ settings: undefined }), { env: 'staging' })
  await cloudflare(synced.ctx, 'zone-status', p.fetcher)
  assert.ok(synced.messages.some(line => /matches the configuration/.test(line)))
  await assert.rejects(cloudflare((await setup(target(), { env: 'staging', yes: true })).ctx, 'zone-status', p.fetcher), /--yes is not used/)
  await assert.rejects(cloudflare((await setup({ kind: 'worker', config: 'wrangler.toml' })).ctx, 'setup-zone', p.fetcher), /zoneId/)
  await assert.rejects(cloudflare((await setup()).ctx, 'status', p.fetcher), /supports only setup-zone/)
})

test('zone configuration is validated', () => {
  const bad = (patch, pattern) => assert.throws(() => validateConfig({ version: 1, cloudflare: { targets: { z: { kind: 'zone', zoneId: zone, ...patch } } } }), pattern)
  const rule = { ref: 'a_b', expression: 'true', cache: true }
  bad({ cacheRules: [{ ...rule, ref: 'Bad Ref' }] }, /ref must be/)
  bad({ cacheRules: [{ ...rule, expression: '' }] }, /expression must be/)
  bad({ cacheRules: [{ ...rule, expression: 'x'.repeat(4097) }] }, /expression must be/)
  bad({ cacheRules: [rule, rule] }, /refs must be distinct/)
  bad({ cacheRules: [{ ...rule, edgeTtl: { mode: 'override_origin' } }] }, /needs default/)
  bad({ cacheRules: [{ ...rule, edgeTtl: { mode: 'override_origin', default: 99_999_999 } }] }, /edgeTtl\.default/)
  bad({ cacheRules: [{ ...rule, browserTtl: { mode: 'forever' } }] }, /browserTtl\.mode/)
  bad({ cacheRules: [{ ...rule, edgeTtl: { mode: 'respect_origin', statusCodeTtl: [{ code: 99, ttl: 1 }] } }] }, /status/)
  bad({ cacheRules: [{ ...rule, cache: 'yes' }] }, /cache must be a boolean/)
  bad({ redirectRules: [{ ref: 'r', expression: 'true', target: 'nonsense', status: 301 }] }, /target must be/)
  bad({ redirectRules: [{ ref: 'r', expression: 'true', target: 'https://example.com/', status: 200 }] }, /status must be/)
  bad({ headerRules: [{ ref: 'h', expression: 'true' }] }, /needs set or remove/)
  bad({ headerRules: [{ ref: 'h', expression: 'true', set: { 'Bad Name': 'x' } }] }, /distinct header names/)
  bad({ headerRules: [{ ref: 'h', expression: 'true', set: { A: 'x' }, remove: ['a'] }] }, /does not also set/)
  bad({ records: [{ type: 'MX', name: 'a', content: 'x' }] }, /type must be/)
  bad({ records: [{ type: 'A', name: 'a', content: 'nope' }] }, /IPv4/)
  bad({ records: [{ type: 'CNAME', name: 'a', content: 'x.example.net', ttl: 5 }] }, /ttl/)
  bad({ records: [{ type: 'TXT', name: 'a', content: 'x', proxied: true }] }, /cannot be proxied/)
  bad({ settings: { minTlsVersion: '2.0' } }, /minTlsVersion/)
  bad({ settings: { unknown: true } }, /Unknown zone settings field/)
  bad({ settings: { brotli: 'on' } }, /boolean/)
  assert.doesNotThrow(() => validateConfig({ version: 1, cloudflare: { targets: { z: target() } } }))
})

test('the CLI exposes setup-zone and zone-status with their flags', async () => {
  const lines = []
  await main(['cloudflare', 'setup-zone', '--help'], undefined, line => lines.push(line))
  assert.match(lines.join('\n'), /--prune/); assert.match(lines.join('\n'), /--update-records/)
  await assert.rejects(main(['cloudflare', 'zone-status', '--prune'], undefined, () => {}), /not supported by cloudflare zone-status/)
})

const waf = [{ ref: 'rds_block_bots', description: 'Block a path', expression: 'starts_with(http.request.uri.path, "/wp-login")', action: 'block', response: { status: 403, contentType: 'text/plain', content: 'Blocked' } }, { ref: 'rds_challenge', expression: 'ip.geoip.asnum eq 1', action: 'managed_challenge' }]
const limit = [{ ref: 'rds_login_limit', description: 'Login', expression: 'http.request.uri.path eq "/api/login"', action: 'block', requests: 10, period: 10, mitigationTimeout: 10 }]
const only = overrides => target({ records: undefined, cacheRules: undefined, redirectRules: undefined, headerRules: undefined, settings: undefined, ...overrides })

test('setup-zone manages WAF custom rules and rate limiting rules by ref, idempotently, and prunes only its own', async () => {
  const p = provider()
  await cloudflare((await setup(only({ wafCustomRules: waf, rateLimitRules: limit }))).ctx, 'setup-zone', p.fetcher)
  const custom = p.state.rulesets.http_request_firewall_custom.rules
  assert.deepEqual(custom.map(rule => [rule.ref, rule.action]), [['rds_block_bots', 'block'], ['rds_challenge', 'managed_challenge']])
  assert.deepEqual(custom[0].action_parameters, { response: { status_code: 403, content_type: 'text/plain', content: 'Blocked' } })
  const rate = p.state.rulesets.http_ratelimit.rules[0]
  assert.deepEqual(rate.ratelimit, { characteristics: ['cf.colo.id', 'ip.src'], period: 10, requests_per_period: 10, mitigation_timeout: 10 })
  const before = p.state.calls.length
  await cloudflare((await setup(only({ wafCustomRules: waf, rateLimitRules: limit }))).ctx, 'setup-zone', p.fetcher)
  assert.equal(p.state.calls.slice(before).filter(call => call.method !== 'GET').length, 0)
  p.state.rulesets.http_request_firewall_custom.rules.push({ id: 'h', ref: 'hand_made', expression: 'true', action: 'log' })
  await cloudflare((await setup(only({ wafCustomRules: [waf[0]] }), { env: 'staging', yes: true, prune: true })).ctx, 'setup-zone', p.fetcher)
  assert.deepEqual(p.state.rulesets.http_request_firewall_custom.rules.map(rule => rule.ref), ['rds_block_bots', 'hand_made'])
  assert.equal(p.state.rulesets.http_ratelimit.rules.length, 0, 'an unconfigured managed rate limit rule is pruned')
})

test('Free plan limits fail, unknown plans only warn, and the plan is configurable', async () => {
  const six = Array.from({ length: 6 }, (_, index) => ({ ref: `rds_r${index}`, expression: 'true', action: 'log' }))
  const p = provider()
  await assert.rejects(cloudflare((await setup(only({ wafCustomRules: six }))).ctx, 'setup-zone', p.fetcher), /6 WAF custom rules exceed the free plan limit of 5/)
  await assert.rejects(cloudflare((await setup(only({ rateLimitRules: [{ ...limit[0], period: 60 }] }))).ctx, 'setup-zone', p.fetcher), /period 60s/)
  await assert.rejects(cloudflare((await setup(only({ rateLimitRules: [limit[0], { ...limit[0], ref: 'rds_two' }] }))).ctx, 'setup-zone', p.fetcher), /exceed the free plan limit of 1/)
  const unknown = await setup(only({ wafCustomRules: six, plan: 'mystery' }))
  await cloudflare(unknown.ctx, 'setup-zone', p.fetcher)
  assert.ok(unknown.messages.some(line => /Unknown Cloudflare plan "mystery"/.test(line)))
  assert.equal(p.state.rulesets.http_request_firewall_custom.rules.length, 6)
  const dup = await setup(only({ wafCustomRules: [waf[0]], rateLimitRules: [{ ...limit[0], ref: 'rds_block_bots' }] }))
  await assert.rejects(cloudflare(dup.ctx, 'setup-zone', p.fetcher), /refs must be distinct/)
  assert.throws(() => validateConfig({ version: 1, cloudflare: { targets: { site: { kind: 'zone', zoneId: zone, wafCustomRules: [{ ref: 'x', expression: 'true', action: 'allow' }] } } } }), /action must be/)
})
