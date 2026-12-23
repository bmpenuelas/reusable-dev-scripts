import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync, verify } from 'node:crypto'
import { inspectAppleClientSecret, mintAppleClientSecret } from '../dist/apple-secret.js'
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const input = { privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), teamId: 'TEAM', keyId: 'KEY', serviceId: 'com.example.web', now: Date.parse('2026-01-01T00:00:00Z') }
test('minted secret is interoperable ES256 with expected Apple claims and expiry', () => {
  const { secret, expiresAt } = mintAppleClientSecret(input)
  const [header, payload, signature] = secret.split('.')
  assert.equal(verify('sha256', Buffer.from(`${header}.${payload}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')), true)
  assert.equal(JSON.parse(Buffer.from(payload, 'base64url')).iss, 'TEAM')
  assert.deepEqual(inspectAppleClientSecret(secret, { serviceId: input.serviceId, now: input.now }), { expiresAt, daysRemaining: 180, ok: true })
  assert.equal(inspectAppleClientSecret(secret, { serviceId: input.serviceId, now: input.now + 170 * 86400_000 }).ok, false)
  assert.equal(inspectAppleClientSecret(secret, { serviceId: input.serviceId, now: input.now + 181 * 86400_000 }).ok, false)
})
test('invalid inputs fail without exposing secrets or key contents', () => {
  for (const change of [{ privateKey: 'sensitive-key' }, { days: 0 }, { days: 183 }, { serviceId: '' }, { now: NaN }]) assert.throws(() => mintAppleClientSecret({ ...input, ...change }), error => !error.message.includes('sensitive-key'))
  const secret = mintAppleClientSecret(input).secret
  for (const [value, options] of [['secret', { serviceId: input.serviceId }], [secret, { serviceId: 'other' }], [secret, { serviceId: input.serviceId, now: input.now - 600000 }], [secret, { serviceId: input.serviceId, minimumDays: -1 }]]) assert.throws(() => inspectAppleClientSecret(value, options))
  const other = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey.export({ type: 'pkcs8', format: 'pem' })
  assert.throws(() => mintAppleClientSecret({ ...input, privateKey: other }))
})
