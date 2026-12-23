import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './helpers.mjs'
import { provisionHostinger, discoverHostinger, setupHostingerSsh, setupHostingerMailbox } from '../dist/hostinger-provision.js'
import { hostinger } from '../dist/hostinger.js'

const options = { domain: 'app.example.com', orderId: '123', credentialsFile: 'tokens.env' }
async function setup(flags = {}) {
  const f = await fixture({ version: 1 }, { env: 'staging', yes: true, ...flags })
  await f.file('tokens.env', 'HOSTINGER_API_TOKEN=synthetic-token')
  return f
}
const response = data => new Response(JSON.stringify({ data }))
test('provision dry run never reads credentials, creates files or invokes provider', async () => {
  const f = await fixture({ version: 1 }, { env: 'staging', 'dry-run': true })
  const result = await provisionHostinger(f.ctx, options, () => { throw Error('provider called') })
  assert.equal(result.domain, options.domain)
  assert.equal(f.calls.length, 0)
})
test('discovery and adoption restrict exact domain, account, order and Node website type', async () => {
  const site = { domain: options.domain, username: 'u123', order_id: 123, website_type: 'nodejs' }
  const f = await setup()
  for (const bad of [{ ...site, order_id: 456 }, { ...site, website_type: 'wordpress' }, { ...site, username: 'u456' }]) {
    await assert.rejects(provisionHostinger(f.ctx, { ...options, username: 'u123' }, async () => response([bad])), /refusing adoption/)
  }
  const got = await provisionHostinger(f.ctx, options, async (_url, init) => { assert.equal(init.method, 'GET'); return response([site]) })
  assert.equal(got.created, false)
  assert.equal(f.calls.length, 0)
  assert.equal(await discoverHostinger(f.ctx, options.domain, 'tokens.env', async () => response([{ ...site, domain: 'other.example.com' }])), undefined)
})
test('provision rejects missing approval and missing production authorization before HTTP', async () => {
  for (const flags of [{ env: 'staging' }, { env: 'production', yes: true }]) {
    const f = await fixture({ version: 1 }, flags)
    await assert.rejects(provisionHostinger(f.ctx, options, () => { throw Error('provider called') }), /requires --yes|requires --allow-production/)
  }
})
test('SSH second run is read-only and conflicting key material is not replaced', async () => {
  const f = await setup(), key = 'ssh-ed25519 YWJjZA=='
  const opts = { username: 'u123', credentialsFile: 'tokens.env', keyName: 'deploy', publicKey: key }
  const fetcher = async (url, init) => { assert.equal(init.method, 'GET'); return response(url.endsWith('/keys') ? [{ name: 'deploy', public_key: key }] : { is_enabled: true }) }
  await setupHostingerSsh(f.ctx, opts, fetcher)
  await setupHostingerSsh(f.ctx, opts, fetcher)
  await assert.rejects(setupHostingerSsh(f.ctx, { ...opts, publicKey: 'ssh-ed25519 Zm9v' }, fetcher), /refusing replacement/)
})
test('mailbox adopts without password rotation and rejects a different order domain', async () => {
  const f = await setup(), opts = { orderId: 'mail123', domain: 'example.com', localPart: 'sender', password: 'Synthetic-123', credentialsFile: 'tokens.env' }
  const fetcher = async (url, init) => { assert.equal(init.method, 'GET'); return response(url.endsWith('/orders') ? [{ id: 'mail123', domain: { name: 'example.com' } }] : [{ address: 'sender@example.com' }]) }
  await setupHostingerMailbox(f.ctx, opts, fetcher)
  await setupHostingerMailbox(f.ctx, opts, fetcher)
  await assert.rejects(setupHostingerMailbox(f.ctx, { ...opts, domain: 'other.example.com' }, fetcher), /does not match/)
})
test('runtime-only env applies validated full set without CLI, build or upload', async () => {
  const f = await fixture({ version: 1, hostinger: { credentialsFile: 'tokens.env', targets: { api: { domain: 'app.example.com', username: 'u123', envFile: 'backend.env' } } } }, { env: 'staging', yes: true })
  await f.file('tokens.env', 'HOSTINGER_API_TOKEN=synthetic-token')
  await f.file('backend.env', 'FEATURE_ENABLED=false\nSECRET=synthetic-private\n')
  let count = 0
  await hostinger(f.ctx, 'apply-env', async (_url, init) => { count++; assert.equal(init.method, 'PUT'); assert.equal(JSON.parse(init.body).env_vars.length, 2); return response({}) })
  assert.equal(count, 1)
  assert.equal(f.calls.length, 0)
  assert.ok(!f.messages.join('\n').includes('synthetic-private'))
})
test('new site provisions once, waits, uploads only the secret-free placeholder, then adopts', async () => {
  const f = await setup(), calls = []
  let created = false, uploaded = false
  f.ctx.runner = async invocation => {
    f.calls.push(invocation)
    if (invocation.args.includes('--help')) return { stdout: '--entry-file --source --output-directory --root-directory', stderr: '' }
    uploaded = true
    assert.ok(invocation.args.includes('server.js'))
    return { stdout: '{"data":{"buildState":"completed"}}', stderr: '' }
  }
  const fetcher = async (url, init) => {
    calls.push(init.method)
    if (url.includes('/websites?')) return response(uploaded ? [{ domain: options.domain, username: 'u123', order_id: 123, website_type: 'nodejs' }] : [])
    if (init.method === 'POST') { created = true; return response({ domain: options.domain, username: 'u123', status: 'pending' }) }
    return response(created ? [{ domain: options.domain, username: 'u123', status: 'completed' }] : [])
  }
  assert.equal((await provisionHostinger(f.ctx, options, fetcher)).created, true)
  assert.equal((await provisionHostinger(f.ctx, options, fetcher)).created, false)
  assert.equal(calls.filter(method => method === 'POST').length, 1)
  assert.equal(f.calls.length, 2)
})
test('mailbox creates once on matching order, never sends credentials in logs', async () => {
  const f = await setup(), opts = { orderId: 'mail123', domain: 'example.com', localPart: 'sender', password: 'Synthetic-123', credentialsFile: 'tokens.env' }
  let created = false
  const fetcher = async (url, init) => {
    if (url.endsWith('/orders')) return response([{ id: 'mail123', domain: { name: 'example.com' } }])
    if (init.method === 'POST') { assert.equal(created, false); created = true; assert.deepEqual(JSON.parse(init.body), { local_part: 'sender', password: opts.password }); return response({ address: 'sender@example.com' }) }
    return response(created ? [{ address: 'sender@example.com' }] : [])
  }
  await setupHostingerMailbox(f.ctx, opts, fetcher)
  await setupHostingerMailbox(f.ctx, opts, fetcher)
  assert.ok(!f.messages.join('\n').includes(opts.password))
})
