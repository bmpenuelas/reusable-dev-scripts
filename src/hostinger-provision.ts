import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { credentials, payload, record, remoteJson, rows } from './remote.js'
import { approve } from './interaction.js'
import { requireValue } from './runtime.js'
import type { Context } from './context.js'

const root = 'https://developers.hostinger.com/api/hosting/v1'
const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/u
const idPattern = /^[A-Za-z0-9_-]+$/u
async function client(ctx: Context, file: string | undefined, fetcher: typeof fetch) {
  const token = (await credentials(ctx, file)).HOSTINGER_API_TOKEN
  requireValue(token, 'Set HOSTINGER_API_TOKEN in the shell or credentialsFile')
  return { token, api: (url: string, method = 'GET', body?: unknown) => remoteJson(fetcher, url, token, method, body) }
}
async function approved(ctx: Context, label: string) {
  ctx.requireEnvironment('Hostinger provisioning')
  await approve(ctx, label, 'Hostinger provisioning requires --yes')
  await ctx.guard()
}
/** Exact-domain inventory only. Returned provider fields are not safe to log wholesale. */
export async function discoverHostinger(ctx: Context, domain: string, credentialsFile?: string, fetcher: typeof fetch = fetch): Promise<Record<string, unknown> | undefined> {
  ctx.requireEnvironment('Hostinger discovery')
  requireValue(domainPattern.test(domain), 'Configure a valid Hostinger domain')
  if (ctx.dryRun) { ctx.log('[plan] Discover exact Hostinger website identity'); return }
  const { api } = await client(ctx, credentialsFile, fetcher)
  const matches = rows(await api(`${root}/websites?domain=${encodeURIComponent(domain)}&per_page=100`)).filter(row => row.domain === domain)
  requireValue(matches.length <= 1, 'Ambiguous Hostinger website identity')
  return matches[0]
}
export interface HostingerProvisionOptions { domain: string; orderId: string; username?: string; nodeVersion?: number; credentialsFile?: string }
/** Non-destructive create/adopt: existing websites must already be Node apps. Never uploads over an adopted website. */
export async function provisionHostinger(ctx: Context, options: HostingerProvisionOptions, fetcher: typeof fetch = fetch): Promise<{ domain: string; username?: string; created: boolean; website?: Record<string, unknown> }> {
  const { domain, orderId } = options
  requireValue(domainPattern.test(domain) && idPattern.test(orderId), 'Hostinger provisioning needs a domain and explicit hosting order ID')
  requireValue(options.nodeVersion === undefined || [20, 22, 24].includes(options.nodeVersion), 'Unsupported Hostinger Node version')
  await approved(ctx, `Create or adopt Node website ${domain} on the selected hosting order?`)
  if (ctx.dryRun) { ctx.log('[plan] Discover website; create missing website and secret-free Node placeholder; never overwrite existing websites'); return { domain, created: false } }
  const { api, token } = await client(ctx, options.credentialsFile, fetcher)
  const existing = await discoverHostinger(ctx, domain, options.credentialsFile, fetcher)
  if (existing) {
    requireValue(existing.website_type === 'nodejs' && typeof existing.username === 'string' && (!options.username || existing.username === options.username) && String(existing.order_id) === orderId, 'Existing website is not the selected Node site/account/order; refusing adoption')
    return { domain, username: existing.username as string, created: false, website: existing }
  }
  // Recover an in-progress onboarding instead of submitting a duplicate creation request.
  let setup = rows(await api(`${root}/onboardings?domain=${encodeURIComponent(domain)}&order_id=${encodeURIComponent(orderId)}`)).find(row => row.domain === domain)
  requireValue(!setup, 'An onboarding already exists without a Node website; inspect it before retrying (no existing files will be overwritten)')
  // Check CLI capability before allocating any provider resource.
  const help = await ctx.run('hostinger', ['up', '--help'], { capture: true, label: 'Check Hostinger CLI before provisioning' })
  requireValue(['--entry-file', '--source', '--output-directory', '--root-directory'].every(flag => help.stdout.includes(flag)), 'Install a current Hostinger CLI before provisioning')
  setup = record(payload(await api(`${root}/orders/${encodeURIComponent(orderId)}/onboardings`, 'POST', { domain })))
  requireValue(setup.domain === domain && typeof setup.username === 'string' && /^[A-Za-z0-9_]+$/u.test(setup.username) && (!options.username || setup.username === options.username), 'Unexpected Hostinger onboarding identity')
  const username = setup.username as string
  let completed = false
  for (let attempt = 0; attempt < 120; attempt++) {
    const state = rows(await api(`${root}/onboardings?domain=${encodeURIComponent(domain)}&order_id=${encodeURIComponent(orderId)}`)).find(row => row.domain === domain)
    requireValue(!state || (state.username === username && state.status !== 'failed'), 'Hostinger onboarding failed or changed identity; inspect provider before retrying')
    if (state?.status === 'completed') { completed = true; break }
    await new Promise(resolve => setTimeout(resolve, 10_000))
  }
  requireValue(completed, 'Hostinger onboarding timed out; inspect provider before retrying')
  await mkdir(ctx.path('.rds'), { recursive: true })
  const directory = await mkdtemp(ctx.path('.rds/node-bootstrap-'))
  try {
    await writeFile(`${directory}/package.json`, JSON.stringify({ name: 'node-bootstrap', private: true, scripts: { build: 'node --check server.js', start: 'node server.js' } }))
    await writeFile(`${directory}/server.js`, "require('node:http').createServer((req,res)=>{res.writeHead(503,{'Content-Type':'text/plain','Cache-Control':'no-store','X-Robots-Tag':'noindex'});res.end('Application deployment pending')}).listen(Number(process.env.PORT||3000),'0.0.0.0')\n")
    const result = await ctx.run('hostinger', ['up', directory, '--domain', domain, '--source', 'upload', '--type', 'nodejs', '--app-type', 'other', '--entry-file', 'server.js', '--build-script', 'build', '--node-version', String(options.nodeVersion ?? 24), '--package-manager', 'npm', '--root-directory', '.', '--output-directory', '.', '--yes', '--no-input', '--format', 'json'], { capture: true, env: { HOSTINGER_API_TOKEN: token, HOSTINGER_NONINTERACTIVE: '1' }, timeout: 20 * 60_000, label: 'Initialize newly created Node website' })
    let outcome: Record<string, unknown>
    try { outcome = record(JSON.parse(result.stdout)) } catch { throw new Error('Hostinger bootstrap returned invalid JSON; inspect hPanel') }
    requireValue(!outcome.error && outcome.success !== false && record(payload(outcome)).buildState === 'completed', 'Hostinger bootstrap did not complete; inspect hPanel before retrying')
  } finally { await rm(directory, { recursive: true, force: true }) }
  return { domain, username, created: true, website: await discoverHostinger(ctx, domain, options.credentialsFile, fetcher) }
}

export interface HostingerSshOptions { username: string; publicKey?: string; keyName?: string; credentialsFile?: string }
/** Account-wide access change, never key replacement/deletion. Keys are public material only. */
export async function setupHostingerSsh(ctx: Context, options: HostingerSshOptions, fetcher: typeof fetch = fetch): Promise<Record<string, unknown> | undefined> {
  requireValue(/^[A-Za-z0-9_]+$/u.test(options.username), 'Invalid hosting account username')
  if (options.publicKey) requireValue(/^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) [A-Za-z0-9+/]+=*(?: [^\r\n]+)?$/u.test(options.publicKey) && options.keyName && idPattern.test(options.keyName), 'SSH registration needs an OpenSSH public key and key name; never a private key')
  await approved(ctx, 'Enable account-wide SSH and authorize the selected public key (grants shell access to all account sites)?')
  if (ctx.dryRun) { ctx.log('[plan] Ensure account SSH access and optional public key; never replace keys'); return }
  const { api } = await client(ctx, options.credentialsFile, fetcher), url = `${root}/accounts/${options.username}/ssh`
  const status = record(payload(await api(`${url}/status`)))
  requireValue(typeof status.is_enabled === 'boolean', 'Unexpected SSH status; refusing access change')
  if (!status.is_enabled) await api(`${url}/enable`, 'POST')
  if (options.publicKey) {
    const keys = rows(await api(`${url}/keys`)), key = keys.find(row => typeof row.name === 'string' && row.name.toLowerCase() === options.keyName?.toLowerCase())
    const normalize = (value: unknown) => typeof value === 'string' ? value.trim().split(/\s+/u).slice(0, 2).join(' ') : ''
    requireValue(!key || normalize(key.public_key) === normalize(options.publicKey), 'Existing SSH key name has different material; refusing replacement')
    if (!key && !keys.some(row => normalize(row.public_key) === normalize(options.publicKey))) await api(`${url}/keys`, 'POST', { name: options.keyName, public_key: options.publicKey })
  }
  return record(payload(await api(`${url}/status`)))
}

export interface HostingerMailboxOptions { orderId: string; domain: string; localPart: string; password: string; credentialsFile?: string }
/** Create missing mailbox on an explicitly selected mail order. Existing passwords never rotate implicitly. */
export async function setupHostingerMailbox(ctx: Context, options: HostingerMailboxOptions, fetcher: typeof fetch = fetch): Promise<Record<string, unknown> | undefined> {
  requireValue(idPattern.test(options.orderId) && domainPattern.test(options.domain) && /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/iu.test(options.localPart), 'Mailbox needs explicit mail order, domain and local part')
  requireValue(options.password.length >= 8 && /[A-Z]/u.test(options.password) && /[a-z]/u.test(options.password) && /[0-9]/u.test(options.password) && /[^A-Za-z0-9]/u.test(options.password), 'Mailbox password must meet provider complexity requirements (value not shown)')
  await approved(ctx, `Create missing mailbox on the selected mail order? Existing mailbox passwords stay unchanged.`)
  if (ctx.dryRun) { ctx.log('[plan] Verify mail order domain and ensure mailbox; never rotate existing password'); return }
  const { api } = await client(ctx, options.credentialsFile, fetcher), mail = 'https://developers.hostinger.com/api/mail/v1'
  const order = rows(await api(`${mail}/orders`)).find(row => String(row.id) === options.orderId)
  requireValue(order && record(order.domain).name === options.domain, 'Selected mail order does not match the mailbox domain')
  const address = `${options.localPart}@${options.domain}`
  const existing = rows(await api(`${mail}/orders/${options.orderId}/mailboxes`)).find(row => row.address === address)
  if (existing) return existing
  return record(payload(await api(`${mail}/orders/${options.orderId}/mailboxes`, 'POST', { local_part: options.localPart, password: options.password })))
}
