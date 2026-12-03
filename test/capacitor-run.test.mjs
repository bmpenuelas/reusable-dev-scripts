import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { validateConfig } from '../dist/config.js'
import { capacitorLive, capacitorRun } from '../dist/capacitor.js'
import { fixture } from './helpers.mjs'

// A CI runner sets CI=true, which would make every run unattended.
for (const key of ['CI', 'RDS_NON_INTERACTIVE']) delete process.env[key]

const config = (live = {}) => ({ version: 1, capacitor: { platforms: ['android', 'ios'], live } })
const cap = f => f.ctx.plan.filter(step => step.command === 'cap')

test('run builds, syncs and runs on exactly one named device, and never lets Capacitor ask unattended', async () => {
  const f = await fixture(config(), { platform: 'android', device: 'R5CT', 'dry-run': true })
  await capacitorRun(f.ctx)
  assert.deepEqual(cap(f).map(step => step.args), [['sync', 'android'], ['run', 'android', '--no-sync', '--target', 'R5CT']])
  assert.ok(f.ctx.plan.some(step => step.command === 'vite'), 'the web app is built first')

  const physical = await fixture(config(), { platform: 'android', physical: true, 'dry-run': true })
  await capacitorRun(physical.ctx)
  assert.ok(cap(physical).at(-1).args.includes('--target'), '--physical resolves a device (a placeholder in a dry run)')

  const ios = await fixture(config(), { platform: 'ios', device: 'UDID-1', 'dry-run': true })
  await capacitorRun(ios.ctx)
  assert.deepEqual(cap(ios).at(-1).args, ['run', 'ios', '--no-sync', '--target', 'UDID-1'])

  const nobody = await fixture(config(), { platform: 'android', 'non-interactive': true, 'dry-run': true })
  await assert.rejects(capacitorRun(nobody.ctx), /Pass --device or --physical with --non-interactive/)
  await assert.rejects(capacitorRun((await fixture(config(), { 'dry-run': true, device: 'x' })).ctx), /one --platform/)
  await assert.rejects(capacitorRun((await fixture(config(), { platform: 'ios', physical: true, 'dry-run': true })).ctx), /--physical only selects Android/)
  const withoutTarget = await fixture(config(), { platform: 'android', 'dry-run': true })
  await capacitorRun(withoutTarget.ctx)
  assert.deepEqual(cap(withoutTarget).at(-1).args, ['run', 'android', '--no-sync'], 'interactively Capacitor may ask')
})

test('--skip-build reaches the sync that run performs', async () => {
  const f = await fixture(config(), { platform: 'android', device: 'x', 'skip-build': true, 'dry-run': true })
  await capacitorRun(f.ctx)
  assert.ok(!f.ctx.plan.some(step => step.command === 'vite'))
})

test('live reload can use a dev server that already answers, and then neither starts nor stops one', async () => {
  const server = createServer((request, response) => response.end('ok'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = String(server.address().port)
  try {
    const f = await fixture(config(), { platform: 'android', device: 'serial', port, 'skip-sync': true, 'reuse-server': true })
    await capacitorLive(f.ctx)
    assert.ok(!f.calls.some(step => step.command === 'vite'), 'no second server on the busy port')
    const run = f.calls.find(step => step.command === 'cap')
    assert.ok(run.args.includes('--live-reload') && run.args[run.args.indexOf('--port') + 1] === port)
    assert.ok(f.messages.some(line => /already answers at http:\/\/127\.0\.0\.1:/.test(line)))

    const configured = await fixture(config({ reuseServer: true }), { platform: 'android', device: 'serial', port, 'skip-sync': true })
    await capacitorLive(configured.ctx)
    assert.ok(!configured.calls.some(step => step.command === 'vite'), 'live.reuseServer does the same')
  } finally { await new Promise(resolve => server.close(resolve)) }

  // Nothing answers any more, so a server is started as usual (the stub runner returns at once, which counts as it exiting).
  const none = await fixture(config(), { platform: 'android', device: 'serial', port, 'skip-sync': true, 'reuse-server': true })
  await assert.rejects(capacitorLive(none.ctx), /server exited/)
  assert.ok(none.calls.some(step => step.command === 'vite'))
})

test('--host auto picks a private IPv4 address of this machine, or fails clearly', async () => {
  const privateAddress = Object.values(networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(a.address))
  const f = await fixture(config(), { platform: 'android', device: 'x', host: 'auto', 'skip-sync': true, 'dry-run': true })
  if (!privateAddress) { await assert.rejects(capacitorLive(f.ctx), /No private IPv4 address/); return }
  await capacitorLive(f.ctx)
  const vite = f.ctx.plan.find(step => step.command === 'vite'), run = cap(f).at(-1)
  assert.equal(vite.args[vite.args.indexOf('--host') + 1], f.ctx.plan.find(step => step.command === 'vite').args[1])
  assert.match(vite.args[1], /^(10\.|192\.168\.|172\.)/u)
  assert.ok(!run.args.includes('--forwardPorts'), 'a LAN address needs no port forwarding')
})

test('live.reuseServer is validated', () => {
  assert.doesNotThrow(() => validateConfig(config({ host: 'auto', reuseServer: true })))
  assert.throws(() => validateConfig(config({ reuseServer: 'yes' })), /reuseServer must be a boolean/)
})
