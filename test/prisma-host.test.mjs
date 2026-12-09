import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { prisma } from '../dist/prisma.js'
import { validateConfig } from '../dist/config.js'
import { EventEmitter } from 'node:events'
import { fixture } from './helpers.mjs'

const ssh = { host: 'ssh.example.com', port: 65002, user: 'u123456789', appDir: 'domains/api.example.com/nodejs', envFile: '.env.production', nodeBinDir: '/opt/node24/bin' }
const config = (extra = {}) => ({ version: 1, prisma: { root: '.', envFile: '.env.{env}', hostingerTarget: 'api', ...extra }, hostinger: { targets: { api: { username: 'u123456789', domain: 'api.example.com', ssh } } } })

test('a Hostinger-backed prisma config migrates on the host over SSH by default, without sending the database URL', async () => {
  const f = await fixture(config(), { env: 'staging' })
  await prisma(f.ctx, 'migrate')
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].command, 'ssh')
  assert.deepEqual(f.calls[0].args.slice(0, 3), ['-p', '65002', 'u123456789@ssh.example.com'])
  assert.match(f.calls[0].args.at(-1), /^cd 'domains\/api\.example\.com\/nodejs' && PATH='\/opt\/node24\/bin':"\$PATH" NODE_OPTIONS=--env-file='\.env\.production' npx --no-install prisma migrate deploy$/)
  const status = await fixture(config(), { env: 'staging' })
  await prisma(status.ctx, 'status')
  assert.match(status.calls[0].args.at(-1), /migrate status$/)
})

test('production over SSH needs the confirmation and the guard; --local keeps the local URL path; modes are exclusive', async () => {
  const f = await fixture({ ...config(), production: { environments: ['production'] } }, { env: 'production', 'allow-production': true })
  await assert.rejects(prisma(f.ctx, 'migrate'), /--confirm-host ssh\.example\.com/)
  f.ctx.flags['confirm-host'] = 'ssh.example.com'
  await prisma(f.ctx, 'migrate')
  assert.equal(f.calls[0].command, 'ssh')
  const local = await fixture(config(), { env: 'staging', local: true })
  await local.file('.env.staging', 'DATABASE_URL=mysql://u:p@db.example.com:3306/app\n')
  await prisma(local.ctx, 'status')
  assert.equal(local.calls[0].command, 'prisma')
  const both = await fixture(config(), { env: 'staging', local: true, tunnel: true })
  await assert.rejects(prisma(both.ctx, 'status'), /only one of/)
  const none = await fixture({ version: 1, prisma: { envFile: '.env' } }, { env: 'staging', 'via-ssh': true })
  await assert.rejects(prisma(none.ctx, 'status'), /needs a Hostinger target/)
  assert.throws(() => validateConfig({ version: 1, prisma: { envFile: '.env', hostingerTarget: 'missing' } }), /hostingerTarget/)
  assert.throws(() => validateConfig({ version: 1, hostinger: { targets: { api: { ssh: { host: 'a b' } } } } }), /ssh\.host/)
})

test('--tunnel forwards a local port to the server-local database, rewrites the URL for the run and closes the tunnel', async () => {
  const f = await fixture(config(), { env: 'staging', tunnel: true })
  await f.file('.env.staging', 'DATABASE_URL=mysql://app:secret@127.0.0.1:3306/app\n')
  let listener, killed = false, forward
  const spawn = (command, args) => {
    forward = { command, args }
    const port = Number(/127\.0\.0\.1:(\d+):/.exec(args[args.indexOf('-L') + 1])[1])
    listener = createServer(socket => socket.destroy()).listen(port, '127.0.0.1')
    return Object.assign(new EventEmitter(), { kill() { killed = true; listener.close() } })
  }
  await prisma(f.ctx, 'migrate', { spawn })
  assert.equal(forward.command, 'ssh')
  assert.match(forward.args[forward.args.indexOf('-L') + 1], /^127\.0\.0\.1:\d+:127\.0\.0\.1:3306$/)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].command, 'prisma')
  const url = new URL(f.calls[0].env.DATABASE_URL)
  assert.equal(url.hostname, '127.0.0.1'); assert.notEqual(url.port, '3306'); assert.equal(url.username, 'app')
  assert.equal(killed, true)
  assert.ok(!f.messages.join('\n').includes('secret'))
})
