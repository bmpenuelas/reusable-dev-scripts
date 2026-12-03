import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '../dist/context.js'
import { bunnyUpdate, parseBunnyRouteState } from '../dist/bunny-update.js'
import { validateConfig } from '../dist/config.js'

const steps = {
  inspect: ['npm', 'run', '{env}:bunny', '--', 'update-state'],
  publish: ['npm', 'run', '{env}:bunny', '--', 'deploy', '--confirm', 'zone-a'],
  connect: ['npm', 'run', '{env}:bunny', '--', 'apply', '--confirm', 'zone-a', '--approve-proxy'],
  verify: ['npm', 'run', '{env}:bunny', '--', 'test', '--live'],
}
const config = (overrides = {}) => ({ version: 1, bunny: { update: { staging: steps, production: steps } }, ...overrides })

/** A fake runner: answers the read-only inspect step with `state`, records every invocation by its project step name. */
function harness({ state = { state: 'live', settings: false, rules: false }, flags = {}, cfg = config() } = {}) {
  const calls = []
  const runner = async invocation => {
    const step = invocation.args[3]
    calls.push(step)
    return { stdout: `> banner line\n${JSON.stringify(state)}\n`, stderr: '' }
  }
  const messages = []
  const ctx = new Context(process.cwd(), cfg, { env: 'staging', ...flags }, runner, line => messages.push(line))
  return { ctx, calls, messages }
}

test('the route state is read from the last JSON line, and anything else is refused', () => {
  assert.deepEqual(parseBunnyRouteState('npm banner\n{"state":"live","settings":true,"rules":false}\n'), { state: 'live', settings: true, rules: false })
  assert.throws(() => parseBunnyRouteState('no json here'), /did not print its state as JSON/)
  assert.throws(() => parseBunnyRouteState('{"state":"open","settings":false,"rules":false}'), /unknown route state/)
  assert.throws(() => parseBunnyRouteState('{"state":"live","settings":"yes","rules":false}'), /booleans/)
})

test('a live route without drift is published and verified, never connected', async () => {
  const { ctx, calls } = harness()
  await bunnyUpdate(ctx)
  assert.deepEqual(calls, ['update-state', 'deploy', 'test'])
})

test('settings drift connects after publishing, and only then', async () => {
  const { ctx, calls } = harness({ state: { state: 'live', settings: true, rules: false } })
  await bunnyUpdate(ctx)
  assert.deepEqual(calls, ['update-state', 'deploy', 'apply', 'test'])
})

test('a parked, missing or rule-drifted route is refused before anything is published', async () => {
  for (const [state, pattern] of [
    [{ state: 'parked', settings: false, rules: false }, /parked/],
    [{ state: 'missing', settings: false, rules: false }, /not provisioned/],
    [{ state: 'live', settings: false, rules: true }, /rules have drifted/],
  ]) {
    const { ctx, calls } = harness({ state })
    await assert.rejects(bunnyUpdate(ctx), pattern)
    assert.deepEqual(calls, ['update-state'], 'only the read-only inspect ran')
  }
})

test('a protected environment needs --allow-production before anything runs', async () => {
  const { ctx, calls } = harness({ flags: { env: 'production' } })
  ctx.environment = 'production'
  await assert.rejects(bunnyUpdate(ctx), /--allow-production/)
  assert.deepEqual(calls, [])
  const allowed = harness({ flags: { env: 'production', 'allow-production': true } })
  allowed.ctx.environment = 'production'
  await bunnyUpdate(allowed.ctx)
  assert.deepEqual(allowed.calls, ['update-state', 'deploy', 'test'])
})

test('dry-run plans every step and runs none of them', async () => {
  const { ctx, calls, messages } = harness({ flags: { 'dry-run': true } })
  await bunnyUpdate(ctx)
  assert.deepEqual(calls, [], 'the runner is never called in a dry run')
  assert.deepEqual(ctx.plan.map(invocation => invocation.args[3]), ['update-state', 'deploy', 'apply', 'test'])
  assert.ok(messages.some(line => /connect only if/.test(line)))
})

test('a missing environment or missing steps is refused with the configuration to set', async () => {
  const unset = harness({ cfg: config({ bunny: { update: { production: steps } } }) })
  await assert.rejects(bunnyUpdate(unset.ctx), /Configure bunny\.update\.staging/)
  const none = harness({ cfg: { version: 1 } })
  await assert.rejects(bunnyUpdate(none.ctx), /Configure bunny in/)
})

test('configuration accepts reviewed argv steps and refuses shell strings', () => {
  assert.doesNotThrow(() => validateConfig(config()))
  assert.throws(() => validateConfig(config({ bunny: { update: { staging: { ...steps, publish: 'npm run deploy' } } } })), /argv array/)
  assert.throws(() => validateConfig(config({ bunny: { update: { staging: { ...steps, connect: undefined } } } })), /argv array/)
  assert.throws(() => validateConfig(config({ bunny: { update: { 'bad name': steps } } })), /plain identifiers/)
  assert.throws(() => validateConfig({ version: 1, bunny: { other: {} } }), /Unknown|bunny/)
})
