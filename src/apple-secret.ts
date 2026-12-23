import { createPrivateKey, sign } from 'node:crypto'

export interface AppleClientSecretInput {
  /** PEM PKCS#8 private key. Never written or logged by this helper. */
  privateKey: string | Buffer
  teamId: string
  keyId: string
  serviceId: string
  /** Apple permits at most 15,777,000 seconds; default is a conservative 180 days. */
  days?: number
  /** Epoch milliseconds, injectable for deterministic testing. */
  now?: number
}
export interface AppleSecretMetadata { expiresAt: string; daysRemaining: number; ok: boolean }
const audience = 'https://appleid.apple.com'
const maxSeconds = 15_777_000
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** Mint an Apple OAuth client-secret JWT using an operator-supplied P-256 key; no file/provider operations. */
export function mintAppleClientSecret(input: AppleClientSecretInput): { secret: string; expiresAt: string } {
  const days = input.days ?? 180
  const now = Math.floor((input.now ?? Date.now()) / 1000)
  if (![input.teamId, input.keyId, input.serviceId].every(value => typeof value === 'string' && value.trim().length > 0) || !Number.isSafeInteger(now) || now < 0 || !Number.isFinite(days) || days <= 0 || days * 86400 > maxSeconds) throw new Error('Invalid Apple client secret parameters')
  try {
    const key = createPrivateKey(input.privateKey)
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error()
    const exp = now + Math.floor(days * 86400)
    if (exp <= now) throw new Error()
    const unsigned = `${encode({ alg: 'ES256', kid: input.keyId, typ: 'JWT' })}.${encode({ iss: input.teamId, iat: now, exp, aud: audience, sub: input.serviceId })}`
    const signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' })
    return { secret: `${unsigned}.${signature.toString('base64url')}`, expiresAt: new Date(exp * 1000).toISOString() }
  } catch { throw new Error('Could not mint Apple client secret; provide a valid P-256 private key') }
}

/** Decode expiration metadata for reminders only; this deliberately does not verify signature/authenticity. */
export function inspectAppleClientSecret(secret: string, options: { serviceId: string; now?: number; minimumDays?: number }): AppleSecretMetadata {
  try {
    const now = options.now ?? Date.now(), minimumDays = options.minimumDays ?? 14
    if (!Number.isFinite(now) || !Number.isFinite(minimumDays) || minimumDays < 0 || !options.serviceId || secret.length > 16384) throw new Error()
    const parts = secret.split('.')
    if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) throw new Error()
    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'))
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'))
    if (header.alg !== 'ES256' || payload.sub !== options.serviceId || payload.aud !== audience || !Number.isSafeInteger(payload.exp) || !Number.isSafeInteger(payload.iat) || payload.exp <= payload.iat || payload.exp - payload.iat > maxSeconds || payload.iat * 1000 > now + 300_000) throw new Error()
    const daysRemaining = Math.floor((payload.exp * 1000 - now) / 86400_000)
    return { expiresAt: new Date(payload.exp * 1000).toISOString(), daysRemaining, ok: daysRemaining >= minimumDays }
  } catch { throw new Error('Invalid Apple client secret metadata') }
}
