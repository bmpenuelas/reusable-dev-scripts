import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { cloudflare } from '../dist/cloudflare.js'
import { validateConfig } from '../dist/config.js'
import { fixture } from './helpers.mjs'

// Never let an operator's real tokens, or a CI runner's own CI=true, enter fixtures or assertions.
for (const key of ['CI', 'RDS_NON_INTERACTIVE', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) delete process.env[key]

const worker = (overrides = {}) => ({ kind: 'worker', root: 'api', config: 'wrangler.jsonc', d1Database: 'app-db', d1Seed: 'seed/dev.sql', typesFile: 'worker-configuration.d.ts', accountId: 'a'.repeat(32), ...overrides })
async function setup(target = worker(), flags = { env: 'staging' }, extra = {}) {
  const f = await fixture({ version: 1, production: { environments: ['production'], verify: [['node', 'verify.mjs']] }, cloudflare: { credentialsFile: 'credentials.env', targets: { api: { ...target, environments: { staging: {}, production: {} } } } }, ...extra }, flags)
  await f.file('credentials.env', 'CLOUDFLARE_API_TOKEN=fake-cf-token')
  await f.file('api/wrangler.jsonc', '{}')
  await f.file('api/seed/dev.sql', 'select 1;')
  return f
}
const only = f => f.calls.filter(call => call.command === 'wrangler')

test('types follows --env only when it is given, because Wrangler changes the output per environment', async () => {
  const bare = await setup(worker(), {})
  await cloudflare(bare.ctx, 'types')
  assert.deepEqual(only(bare)[0].args.slice(0, 2), ['types', 'worker-configuration.d.ts'])
  assert.ok(!only(bare)[0].args.includes('--env') && !only(bare)[0].args.includes('--check'))
  assert.equal(only(bare)[0].cwd, join(bare.root, 'api'))
  assert.ok(!only(bare)[0].args.includes('--config'), "Wrangler finds its default config itself, and the generated file's header must not name this machine's paths")
  assert.equal(only(bare)[0].env.CLOUDFLARE_API_TOKEN, undefined, 'types never needs provider credentials')

  const checked = await setup(worker(), { check: true })
  await cloudflare(checked.ctx, 'types')
  assert.ok(only(checked)[0].args.includes('--check'))
  assert.match(only(checked)[0].label, /Check generated/)

  const scoped = await setup(worker(), { env: 'staging' })
  await cloudflare(scoped.ctx, 'types')
  assert.equal(only(scoped)[0].args[only(scoped)[0].args.indexOf('--env') + 1], 'staging')

  const unnamed = await setup(worker({ typesFile: undefined, config: 'wrangler.generated.toml' }), {})
  await cloudflare(unnamed.ctx, 'types')
  assert.deepEqual(only(unnamed)[0].args, ['types', '--config', 'wrangler.generated.toml'], 'without typesFile Wrangler picks its default file; a non-default config is passed relative to the target root')
  await assert.rejects(cloudflare((await setup(worker({ typesFile: '../outside.d.ts' }), {})).ctx, 'types'), /inside its project/)
})

test('check-worker builds without deploying and needs no production approval', async () => {
  const f = await setup(worker(), { env: 'production' })
  await cloudflare(f.ctx, 'check-worker')
  assert.deepEqual(only(f)[0].args.slice(0, 2), ['deploy', '--dry-run'])
  assert.ok(!f.calls.some(call => call.args.includes('verify.mjs')), 'production verification hooks are for mutations')
  await assert.rejects(cloudflare((await setup(worker(), {})).ctx, 'check-worker'), /explicit --env/)
})

test('migrate-d1 --local applies migrations to the local database only', async () => {
  const f = await setup(worker({ prepare: [['node', 'prepare.mjs', '{env}']] }), { env: 'production', local: true })
  await cloudflare(f.ctx, 'migrate-d1')
  assert.deepEqual(f.calls.map(call => call.label), ['Project hook', 'Apply local D1 migrations'])
  const args = f.calls[1].args
  assert.deepEqual(args.slice(0, 5), ['d1', 'migrations', 'apply', 'app-db', '--local'])
  assert.ok(!args.includes('--remote'))
  assert.equal(f.calls[1].env.CLOUDFLARE_API_TOKEN, undefined)
  assert.equal(f.calls[1].env.CI, undefined, '--local needs no --yes, so Wrangler is not preset')
  await assert.rejects(cloudflare((await setup(worker({ d1Database: undefined }), { env: 'staging', local: true })).ctx, 'migrate-d1'), /d1Database/)
  // Without --local nothing changed: remote migration is still guarded.
  const remote = await setup(worker(), { env: 'production' })
  await assert.rejects(cloudflare(remote.ctx, 'migrate-d1'), /--allow-production/)
})

test('seed-d1 can only ever write to the local database', async () => {
  const f = await setup()
  await cloudflare(f.ctx, 'seed-d1')
  const args = only(f)[0].args
  assert.deepEqual(args.slice(0, 4), ['d1', 'execute', 'app-db', '--local'])
  assert.ok(args[args.indexOf('--file') + 1].endsWith('dev.sql') && !args.includes('--remote'))
  await assert.rejects(cloudflare((await setup(worker({ d1Seed: undefined }))).ctx, 'seed-d1'), /d1Seed/)
  await assert.rejects(cloudflare((await setup(worker({ d1Seed: 'seed/missing.sql' }))).ctx, 'seed-d1'), /does not exist/)
  await assert.rejects(cloudflare((await setup(worker({ d1Seed: '../escape.sql' }))).ctx, 'seed-d1'), /inside its project/)
  const planned = await setup(worker({ d1Seed: 'seed/missing.sql' }), { env: 'staging', 'dry-run': true })
  await cloudflare(planned.ctx, 'seed-d1')
})

test('backup-d1 exports the remote database to a new file inside the project', async () => {
  const f = await setup(worker(), { env: 'production', output: 'backups/prod.sql' })
  await cloudflare(f.ctx, 'backup-d1')
  const call = only(f)[0], args = call.args
  assert.deepEqual(args.slice(0, 4), ['d1', 'export', 'app-db', '--remote'])
  assert.equal(args[args.indexOf('--output') + 1], join(f.root, 'backups', 'prod.sql'))
  assert.equal(call.env.CLOUDFLARE_API_TOKEN, 'fake-cf-token')
  assert.ok(existsSync(join(f.root, 'backups')), 'the parent directory is created')
  assert.ok(f.messages.some(line => /keep it out of Git/.test(line)))
  assert.ok(!f.messages.join('\n').includes('fake-cf-token'))
  assert.ok(!f.calls.some(c => c.args.includes('verify.mjs')), 'a read-only export is not a production mutation')

  const stamped = await setup(worker(), { env: 'staging', output: 'backup.{timestamp}.sql' })
  await cloudflare(stamped.ctx, 'backup-d1')
  const written = only(stamped)[0].args[only(stamped)[0].args.indexOf('--output') + 1]
  assert.match(written, /backup\.\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.sql$/, '{timestamp} becomes a file-name-safe UTC time')

  await assert.rejects(cloudflare((await setup()).ctx, 'backup-d1'), /needs --output/)
  await assert.rejects(cloudflare((await setup(worker(), { env: 'staging', output: '../elsewhere.sql' })).ctx, 'backup-d1'), /inside its project/)
  await assert.rejects(cloudflare((await setup(worker(), { env: 'staging', output: '.' })).ctx, 'backup-d1'), /must not replace the project/)
  const existing = await setup(worker(), { env: 'staging', output: 'dump.sql' })
  await existing.file('dump.sql', '-- old')
  await assert.rejects(cloudflare(existing.ctx, 'backup-d1'), /already exists/)
  assert.equal(only(existing).length, 0)
  const forced = await setup(worker(), { env: 'staging', output: 'dump.sql', force: true })
  await forced.file('dump.sql', '-- old')
  await cloudflare(forced.ctx, 'backup-d1')
  assert.equal(only(forced).length, 1)
})

test('the new worker commands plan without touching anything in a dry run', async () => {
  for (const [action, flags] of [['types', {}], ['check-worker', { env: 'staging' }], ['seed-d1', { env: 'staging' }], ['backup-d1', { env: 'staging', output: 'x/dump.sql' }], ['migrate-d1', { env: 'staging', local: true }]]) {
    const f = await setup(worker(), { ...flags, 'dry-run': true })
    await cloudflare(f.ctx, action)
    assert.ok(!existsSync(join(f.root, 'x')), `${action} creates no directory in a dry run`)
    assert.ok(f.messages.every(line => !line.includes('fake-cf-token')))
  }
})

test('push-secrets --group uploads one named subset, and tells the project module which group it is', async () => {
  const target = { kind: 'worker', config: 'wrangler.jsonc', secretsFile: 'secrets.env', secretGroups: { core: ['ADMIN_TOKEN'], stripe: ['STRIPE_SECRET', 'STRIPE_ID'] }, secretsModule: 'rules.mjs' }
  const make = async (flags, overrides = {}) => {
    const f = await fixture({ version: 1, cloudflare: { targets: { api: { ...target, ...overrides } } } }, { env: 'staging', ...flags })
    await f.file('secrets.env', 'ADMIN_TOKEN=admin-value\nSTRIPE_SECRET=stripe-value\nOTHER=never-uploaded\n')
    await f.file('rules.mjs', 'export function secrets({ group, values }) { globalThis.__secretGroup = group; return { ...values, STRIPE_ID: "derived-id" } }')
    return f
  }
  const stripe = await make({ group: 'stripe' })
  await cloudflare(stripe.ctx, 'push-secrets')
  assert.deepEqual(JSON.parse(stripe.calls.find(call => call.args[0] === 'secret').input), { STRIPE_SECRET: 'stripe-value', STRIPE_ID: 'derived-id' })
  assert.equal(globalThis.__secretGroup, 'stripe')
  const core = await make({ group: 'core' })
  await cloudflare(core.ctx, 'push-secrets')
  assert.deepEqual(JSON.parse(core.calls.find(call => call.args[0] === 'secret').input), { ADMIN_TOKEN: 'admin-value' })

  await assert.rejects(cloudflare((await make({ group: 'paypal' })).ctx, 'push-secrets'), /Unknown secret group; this target has: core, stripe/)
  await assert.rejects(cloudflare((await make({})).ctx, 'push-secrets'), /choose a group with --group/)
  await assert.rejects(cloudflare((await make({ group: 'core' }, { secretGroups: undefined, secretNames: ['ADMIN_TOKEN'] })).ctx, 'push-secrets'), /Unknown secret group; this target has: none/)
  const missing = await make({ group: 'core' }); await missing.file('secrets.env', 'STRIPE_SECRET=x\n')
  await missing.file('rules.mjs', 'export function secrets({ values }) { return values }')
  await assert.rejects(cloudflare(missing.ctx, 'push-secrets'), /Required secret is missing or empty: ADMIN_TOKEN/)
  // The plain allowlist is unchanged.
  const plain = await make({}, { secretGroups: undefined, secretNames: ['ADMIN_TOKEN'] })
  await cloudflare(plain.ctx, 'push-secrets')
  assert.deepEqual(JSON.parse(plain.calls.find(call => call.args[0] === 'secret').input), { ADMIN_TOKEN: 'admin-value' })
  delete globalThis.__secretGroup
})

test('secretGroups is validated', () => {
  const ok = groups => validateConfig({ version: 1, cloudflare: { targets: { a: { kind: 'worker', secretGroups: groups } } } })
  assert.doesNotThrow(() => ok({ core: ['A_B'], 'mollie-next': ['C'] }))
  for (const bad of [{}, [], { Core: ['A'] }, { core: [] }, { core: ['lower'] }, { core: 'A' }]) assert.throws(() => ok(bad), /secretGroups|secret group/)
})

test('d1Seed and typesFile are validated as plain strings and unknown fields are still rejected', () => {
  assert.doesNotThrow(() => validateConfig({ version: 1, cloudflare: { targets: { a: worker() } } }))
  assert.throws(() => validateConfig({ version: 1, cloudflare: { targets: { a: worker({ d1Seed: '' }) } } }), /d1Seed/)
  assert.throws(() => validateConfig({ version: 1, cloudflare: { targets: { a: worker({ typesFile: 3 }) } } }), /typesFile/)
  assert.throws(() => validateConfig({ version: 1, cloudflare: { targets: { a: worker({ seedFile: 'x' }) } } }), /Unknown provider target field/)
})

test('check-worker can retain an explicitly requested local bundle without uploading', async () => {
  const f = await setup(worker(), { env: 'production', output: '.wrangler/dry-run' })
  await cloudflare(f.ctx, 'check-worker')
  const [call] = only(f)
  assert.deepEqual(call.args.slice(0, 4), ['deploy', '--dry-run', '--outdir', join(f.root, '.wrangler', 'dry-run')])
  const escape = await setup(worker(), { env: 'staging', output: '../outside' })
  await assert.rejects(cloudflare(escape.ctx, 'check-worker'), /inside its project/)
  assert.equal(escape.calls.length, 0)
  const dry = await setup(worker(), { env: 'staging', output: '.wrangler/dry-run', 'dry-run': true })
  await cloudflare(dry.ctx, 'check-worker')
  assert.equal(dry.calls.length, 0)
  assert.equal(existsSync(join(dry.root, '.wrangler')), false)
})