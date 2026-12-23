import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { cloudflare } from '../dist/cloudflare.js'
import { statusR2, setupR2 } from '../dist/cloudflare-r2.js'
import { validateConfig } from '../dist/config.js'
import { fixture } from './helpers.mjs'

// Node runs test files in isolated processes. Never let an operator's real tokens enter fixtures/assertions.
for (const key of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) delete process.env[key]

const account = 'a'.repeat(32), tokenValue = 'fake-minted-token-value', tokenId = 'fake-token-id'
const response = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const r2 = (overrides = {}) => ({
  kind: 'r2', bucket: 'media-bucket', accountId: account, locationHint: 'weur',
  cors: [{ origins: ['https://app.example.com'], methods: ['GET', 'PUT'], headers: ['content-type'], exposeHeaders: ['ETag'], maxAgeSeconds: 3600 }],
  lifecycle: [{ id: 'expire-tmp', prefix: 'tmp/', deleteAfterDays: 1 }, { id: 'abort-uploads', abortMultipartAfterDays: 2 }],
  credentials: { file: '.secrets/r2.env', tokenName: 'media-bucket-s3' },
  ...overrides,
})
const mutating = call => call.method !== 'GET'

/** An in-memory R2 account: buckets per jurisdiction with CORS and lifecycle rules, permission groups and account tokens. */
function provider({ buckets = {}, groupsStatus = 200, tokenStatus = 200 } = {}) {
  const state = { buckets: structuredClone(buckets), tokens: [], calls: [] }
  const fetcher = async (url, options) => {
    const { pathname, searchParams } = new URL(url), method = options.method, body = options.body ? JSON.parse(options.body) : undefined
    const jurisdiction = options.headers['cf-r2-jurisdiction'] ?? 'default'
    state.calls.push({ method, path: pathname, body, jurisdiction, auth: options.headers.Authorization })
    const base = `/client/v4/accounts/${account}`
    if (pathname === `${base}/tokens/permission_groups`) {
      if (groupsStatus !== 200) return response({ success: false }, groupsStatus)
      const all = [{ id: 'group-write', name: 'Workers R2 Storage Bucket Item Write', scopes: ['com.cloudflare.edge.r2.bucket'] }, { id: 'group-read', name: 'Workers R2 Storage Bucket Item Read', scopes: ['com.cloudflare.edge.r2.bucket'] }]
      return response({ success: true, result: all.filter(group => group.name === searchParams.get('name')) })
    }
    if (pathname === `${base}/tokens` && method === 'POST') {
      if (tokenStatus !== 200) return response({ success: false }, tokenStatus)
      state.tokens.push(body); return response({ success: true, result: { id: tokenId, value: tokenValue, name: body.name } })
    }
    if (pathname === `${base}/r2/buckets` && method === 'POST') {
      state.buckets[`${jurisdiction}:${body.name}`] = { location: (body.locationHint ?? 'enam').toUpperCase(), jurisdiction, cors: undefined, lifecycle: [{ id: 'Default Multipart Abort Rule', enabled: true, conditions: { prefix: '' }, abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: 7 * 86400 } } }] }
      return response({ success: true, result: { name: body.name } })
    }
    const match = pathname.match(new RegExp(`^${base}/r2/buckets/([^/]+)(?:/(cors|lifecycle))?$`))
    if (match) {
      const bucket = state.buckets[`${jurisdiction}:${decodeURIComponent(match[1])}`]
      if (!bucket) return response({ success: false }, 404)
      const part = match[2]
      if (!part) return response({ success: true, result: { name: match[1], location: bucket.location, jurisdiction: bucket.jurisdiction } })
      if (method === 'GET') return bucket[part] === undefined ? response({ success: false }, 404) : response({ success: true, result: { rules: bucket[part] } })
      if (method === 'PUT') { bucket[part] = body.rules; return response({ success: true, result: {} }) }
    }
    return response({ success: false }, 500)
  }
  return { state, fetcher }
}
async function setup(target, flags = { env: 'staging', yes: true }) {
  const f = await fixture({ version: 1, cloudflare: { credentialsFile: 'credentials.env', targets: { media: target } } }, flags)
  await f.file('credentials.env', 'CLOUDFLARE_API_TOKEN=fake-cf-token')
  return f
}
const ignored = () => 'ignored'

test('R2 setup creates the bucket, its rules and bucket-scoped S3 credentials, then a second run changes nothing', async () => {
  const f = await setup(r2()), p = provider()
  await setupR2(f.ctx, { ...r2() }, f.root, p.fetcher, ignored)
  const bucket = p.state.buckets['default:media-bucket']
  assert.equal(bucket.location, 'WEUR')
  assert.deepEqual(p.state.calls.find(call => call.method === 'POST' && call.path.endsWith('/r2/buckets')).body, { name: 'media-bucket', locationHint: 'weur' })
  assert.deepEqual(bucket.cors, [{ allowed: { origins: ['https://app.example.com'], methods: ['GET', 'PUT'], headers: ['content-type'] }, exposeHeaders: ['ETag'], maxAgeSeconds: 3600 }])
  assert.deepEqual(bucket.lifecycle, [
    { id: 'expire-tmp', enabled: true, conditions: { prefix: 'tmp/' }, deleteObjectsTransition: { condition: { type: 'Age', maxAge: 86400 } } },
    { id: 'abort-uploads', enabled: true, conditions: { prefix: '' }, abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: 2 * 86400 } } },
  ])
  assert.deepEqual(p.state.tokens, [{ name: 'media-bucket-s3', policies: [{ effect: 'allow', permission_groups: [{ id: 'group-write' }], resources: { [`com.cloudflare.edge.r2.bucket.${account}_default_media-bucket`]: '*' } }] }])
  const file = join(f.root, '.secrets/r2.env'), content = await readFile(file, 'utf8')
  assert.equal(content, `R2_ACCESS_KEY_ID=${tokenId}\nR2_SECRET_ACCESS_KEY=${createHash('sha256').update(tokenValue).digest('hex')}\nR2_TOKEN_ID=${tokenId}\n`)
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
  const log = f.messages.join('\n')
  for (const secret of [tokenValue, 'fake-cf-token', createHash('sha256').update(tokenValue).digest('hex')]) assert.ok(!log.includes(secret))
  assert.ok(f.messages.includes('[rds] R2 bucket media-bucket: created') && f.messages.includes('[rds] R2 S3 credentials: written to .secrets/r2.env'))

  const before = p.state.calls.length
  await setupR2(f.ctx, { ...r2() }, f.root, p.fetcher, ignored)
  assert.deepEqual(p.state.calls.slice(before).filter(mutating), [])
  assert.equal(p.state.calls.slice(before).some(call => call.path.includes('/tokens')), false)
  assert.equal(await readFile(file, 'utf8'), content)
  assert.ok(f.messages.includes('[rds] R2 CORS rules: current') && f.messages.includes('[rds] R2 lifecycle rules: current') && f.messages.includes('[rds] R2 S3 credentials: already in .secrets/r2.env, left unchanged'))
})

test('R2 setup corrects CORS and lifecycle drift but ignores rule order, ids and header case', async () => {
  const f = await setup(r2({ credentials: undefined })), p = provider()
  await cloudflare(f.ctx, 'setup-r2', p.fetcher)
  const bucket = p.state.buckets['default:media-bucket']
  bucket.cors = [{ id: 'remote-id', allowed: { origins: ['https://app.example.com'], methods: ['PUT', 'GET'], headers: ['Content-Type'] }, exposeHeaders: ['etag'], maxAgeSeconds: 3600 }]
  bucket.lifecycle = [...bucket.lifecycle].reverse()
  let before = p.state.calls.length
  await cloudflare(f.ctx, 'setup-r2', p.fetcher)
  assert.deepEqual(p.state.calls.slice(before).filter(mutating), [])
  bucket.cors[0].allowed.origins = ['https://other.example.com']
  bucket.lifecycle[0] = { ...bucket.lifecycle[0], enabled: false }
  before = p.state.calls.length
  await cloudflare(f.ctx, 'setup-r2', p.fetcher)
  assert.deepEqual(p.state.calls.slice(before).filter(mutating).map(call => [call.method, call.path.split('/').pop()]), [['PUT', 'cors'], ['PUT', 'lifecycle']])
  assert.deepEqual(bucket.cors[0].allowed.origins, ['https://app.example.com'])
  assert.ok(bucket.lifecycle.every(rule => rule.enabled))
})

test('R2 setup sends the jurisdiction, and only warns about an existing bucket elsewhere', async () => {
  const f = await setup(r2({ jurisdiction: 'eu', locationHint: 'weur', credentials: undefined }))
  const p = provider({ buckets: { 'eu:media-bucket': { location: 'EEUR', jurisdiction: 'eu', cors: undefined, lifecycle: [] } } })
  await cloudflare(f.ctx, 'setup-r2', p.fetcher)
  assert.ok(p.state.calls.every(call => call.jurisdiction === 'eu'))
  assert.equal(p.state.calls.some(call => call.method === 'POST'), false)
  assert.ok(f.messages.some(line => /Warning: R2 bucket media-bucket is located in eeur, not weur; it was not changed/.test(line)))
  const token = provider(), g = await setup(r2({ jurisdiction: 'eu', credentials: { file: '.secrets/r2.env', tokenName: 'ro', access: 'read' } }))
  await setupR2(g.ctx, r2({ jurisdiction: 'eu', credentials: { file: '.secrets/r2.env', tokenName: 'ro', access: 'read' } }), g.root, token.fetcher, ignored)
  assert.deepEqual(token.state.tokens[0].policies[0], { effect: 'allow', permission_groups: [{ id: 'group-read' }], resources: { [`com.cloudflare.edge.r2.bucket.${account}_eu_media-bucket`]: '*' } })
})

test('R2 dry-run makes no provider request and writes nothing; production needs --allow-production', async () => {
  const dry = await setup(r2(), { env: 'staging', 'dry-run': true })
  await setupR2(dry.ctx, r2(), dry.root, async () => { throw new Error('must not request') }, ignored)
  assert.equal(existsSync(join(dry.root, '.secrets/r2.env')), false)
  assert.ok(dry.messages.includes('[plan] No provider requests'))
  const production = await setup(r2(), { env: 'production', yes: true }), p = provider()
  await assert.rejects(setupR2(production.ctx, r2(), production.root, p.fetcher, ignored), /--allow-production/)
  assert.deepEqual(p.state.calls, [])
  const allowed = await setup(r2({ credentials: undefined }), { env: 'production', yes: true, 'allow-production': true })
  await cloudflare(allowed.ctx, 'setup-r2', p.fetcher)
  assert.ok(p.state.buckets['default:media-bucket'])
  const unapproved = await setup(r2(), { env: 'staging', 'non-interactive': true })
  await assert.rejects(cloudflare(unapproved.ctx, 'setup-r2', p.fetcher), /requires --yes/)
})

test('R2 credentials are only written by a successful token creation', async () => {
  for (const status of [{ tokenStatus: 403 }, { groupsStatus: 403 }]) {
    const f = await setup(r2()), p = provider(status)
    await assert.rejects(setupR2(f.ctx, r2(), f.root, p.fetcher, ignored), error => /Account API Tokens Write/.test(error.message) && /R2_ACCESS_KEY_ID/.test(error.message) && /\.secrets\/r2\.env/.test(error.message))
    assert.equal(existsSync(join(f.root, '.secrets/r2.env')), false)
    assert.equal(existsSync(join(f.root, '.secrets')), false)
  }
  const kept = await setup(r2()), p = provider()
  await kept.file('.secrets/r2.env', 'OTHER=1\nR2_ACCESS_KEY_ID=existing\nR2_SECRET_ACCESS_KEY=existing\n')
  await setupR2(kept.ctx, r2(), kept.root, p.fetcher, ignored)
  assert.equal(p.state.tokens.length, 0)
  assert.equal(await readFile(join(kept.root, '.secrets/r2.env'), 'utf8'), 'OTHER=1\nR2_ACCESS_KEY_ID=existing\nR2_SECRET_ACCESS_KEY=existing\n')
  const appended = await setup(r2())
  await appended.file('.secrets/r2.env', 'OTHER=1')
  await setupR2(appended.ctx, r2(), appended.root, provider().fetcher, ignored)
  assert.match(await readFile(join(appended.root, '.secrets/r2.env'), 'utf8'), /^OTHER=1\nR2_ACCESS_KEY_ID=fake-token-id\nR2_SECRET_ACCESS_KEY=[a-f0-9]{64}\nR2_TOKEN_ID=fake-token-id\n$/)
  const partial = await setup(r2())
  await partial.file('.secrets/r2.env', 'R2_ACCESS_KEY_ID=only-half\n')
  await assert.rejects(setupR2(partial.ctx, r2(), partial.root, provider().fetcher, ignored), /only part of the R2 credentials/)
})

test('R2 credentials must go to a contained, Git-ignored file', async () => {
  for (const state of ['not-ignored', 'tracked']) {
    const f = await setup(r2()), p = provider()
    await assert.rejects(setupR2(f.ctx, r2(), f.root, p.fetcher, () => state), /must be Git-ignored and untracked/)
    assert.deepEqual(p.state.calls, [])
  }
  const seen = [], f = await setup(r2())
  await setupR2(f.ctx, r2({ credentials: { file: './.secrets/../.secrets/r2.env', tokenName: 't' } }), f.root, provider().fetcher, (ctx, path) => { seen.push(path); return 'unavailable' })
  assert.deepEqual(seen, ['.secrets/r2.env'])
  assert.ok(f.messages.some(line => /Warning: Git is not available here/.test(line)))
  const outside = await setup(r2())
  await assert.rejects(setupR2(outside.ctx, r2({ credentials: { file: '../r2.env', tokenName: 't' } }), outside.root, provider().fetcher, ignored), /inside its project/)
})

test('R2 settings are validated, and localhost origins are development-only', async () => {
  const invalid = [
    [{ bucket: 'Bad_Bucket' }, /R2 bucket must be/], [{ bucket: '-ab' }, /R2 bucket must be/], [{ bucket: 'ab' }, /R2 bucket must be/],
    [{ jurisdiction: 'us-east' }, /R2 jurisdiction must be/], [{ locationHint: 'mars' }, /R2 locationHint must be/],
    [{ cors: [] }, /non-empty array/], [{ cors: [{ origins: ['http://app.example.com'], methods: ['GET'] }] }, /https origins/],
    [{ cors: [{ origins: ['https://app.example.com/path'], methods: ['GET'] }] }, /https origins/],
    [{ cors: [{ origins: ['https://app.example.com'], methods: ['PATCH'] }] }, /cors methods/],
    [{ cors: [{ origins: ['https://app.example.com'], methods: ['GET'], maxAgeSeconds: -1 }] }, /maxAgeSeconds/],
    [{ cors: [{ origins: ['https://app.example.com'], methods: ['GET'], extra: true }] }, /Unknown R2 cors rule field: extra/],
    [{ lifecycle: [{ id: 'a' }] }, /needs deleteAfterDays or abortMultipartAfterDays/], [{ lifecycle: [{ id: 'a', deleteAfterDays: 0.5 }] }, /whole numbers/],
    [{ lifecycle: [{ id: 'a', deleteAfterDays: 1 }, { id: 'a', deleteAfterDays: 2 }] }, /distinct/],
    [{ credentials: { file: 'r2.env' } }, /tokenName/], [{ credentials: { file: 'r2.env', tokenName: 't', access: 'admin' } }, /read-write or read/],
    [{ kind: 'bucket' }, /worker, pages, r2 or zone/],
  ]
  for (const [override, message] of invalid) assert.throws(() => validateConfig({ version: 1, cloudflare: { targets: { media: r2(override) } } }), message)
  assert.throws(() => validateConfig({ version: 1, cloudflare: { targets: { media: { ...r2(), environments: { staging: { cors: [{ origins: ['ftp://x'], methods: ['GET'] }] } } } } } }), /https origins/)
  validateConfig({ version: 1, cloudflare: { targets: { media: r2({ cors: [{ origins: ['http://localhost:8081', 'https://app.example.com'], methods: ['GET'] }], lifecycle: [] }) } } })
  const local = r2({ credentials: undefined, cors: [{ origins: ['http://localhost:8081'], methods: ['GET'] }] })
  const staging = await setup(local), p = provider()
  await assert.rejects(cloudflare(staging.ctx, 'setup-r2', p.fetcher), /only in the development environment/)
  assert.deepEqual(p.state.calls, [])
  await cloudflare((await setup(local, { env: 'development', yes: true })).ctx, 'setup-r2', p.fetcher)
  assert.deepEqual(p.state.buckets['default:media-bucket'].cors[0].allowed.origins, ['http://localhost:8081'])
  await assert.rejects(cloudflare((await setup(r2())).ctx, 'deploy-worker'), /only setup-r2/)
  await assert.rejects(cloudflare((await setup({ kind: 'pages', projectName: 'site' })).ctx, 'setup-r2', p.fetcher), /R2 target with a bucket/)
})

test('R2 status checks actual bucket policies and rejects drift without writes', async () => {
  const target = r2({ credentials: undefined }), f = await setup(target), p = provider()
  await setupR2(f.ctx, target, f.root, p.fetcher, ignored)
  const before = p.state.calls.length
  await statusR2(f.ctx, target, p.fetcher)
  p.state.buckets['default:media-bucket'].cors = []
  await assert.rejects(statusR2(f.ctx, target, p.fetcher), /CORS/)
  assert.deepEqual(p.state.calls.slice(before).filter(mutating), [])
})