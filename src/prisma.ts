import { spawn as spawnProcess, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { setTimeout as pause } from 'node:timers/promises'
import { createInterface } from 'node:readline/promises'
import { parseEnv } from 'node:util'
import { requireValue } from './runtime.js'
import type { Context } from './context.js'
import type { HostingerSettings, HostingerSsh } from './types.js'

export interface PrismaDeps { spawn?: (command: string, args: string[]) => Pick<ChildProcess, 'kill' | 'once'> }
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/** The Hostinger target's SSH settings with defaults, for the target named by --hostinger-target or prisma.hostingerTarget. */
function sshTarget(ctx: Context, name: string) {
  const targets = ctx.config.hostinger?.targets ?? {}
  requireValue(Object.hasOwn(targets, name), `prisma: Hostinger target ${name} is not configured`)
  const base = targets[name]!, merged: HostingerSettings = { ...base, ...base.environments?.[ctx.environment] }
  const ssh: HostingerSsh | undefined = merged.ssh
  requireValue(ssh, `Hostinger target ${name} needs an ssh block (host, optional port, user, identityFile, appDir, envFile) for --via-ssh or --tunnel`)
  const user = ssh.user ?? merged.username
  requireValue(user, `Hostinger target ${name} needs ssh.user or username`)
  const args = ['-p', String(ssh.port ?? 65002), ...(ssh.identityFile ? ['-i', ctx.path(ssh.identityFile)] : [])]
  return { ssh, destination: `${user}@${ssh.host}`, args, merged }
}

/** Applies or inspects Prisma migrations using a database URL from a generated environment file, or on the host over SSH. */
export async function prisma(ctx: Context, action: string, deps: PrismaDeps = {}) {
  const config = ctx.section('prisma'), root = ctx.moduleRoot('prisma')
  ctx.requireEnvironment('prisma commands')
  const hostName = ctx.string('hostinger-target', config.hostingerTarget ?? '')
  const flags = ['via-ssh', 'tunnel', 'local'].filter(flag => ctx.boolean(flag))
  requireValue(flags.length <= 1, 'Use only one of --via-ssh, --tunnel and --local')
  // A Hostinger target's database URL is server-local (127.0.0.1), so running on the host is the default for it.
  const mode = flags[0] ?? (hostName ? 'via-ssh' : 'local')
  requireValue(mode === 'local' || hostName, `--${mode} needs a Hostinger target: set prisma.hostingerTarget or pass --hostinger-target`)
  const migrate = action === 'migrate'
  const sub = migrate ? 'deploy' : 'status'
  if (mode === 'via-ssh') {
    const { ssh, destination, args, merged } = sshTarget(ctx, hostName)
    if (migrate) {
      await ctx.guard(root)
      if (isProtected(ctx) && !ctx.dryRun) await confirmHost(ctx, ssh.host)
    }
    const appDir = ssh.appDir ?? `domains/${merged.domain}/nodejs`
    requireValue(merged.domain || ssh.appDir, `Hostinger target ${hostName} needs a domain or ssh.appDir`)
    const envFile = ssh.envFile ?? '.env'
    const path = ssh.nodeBinDir ? `PATH=${quote(ssh.nodeBinDir)}:"$PATH" ` : ''
    // The database URL never leaves the host: node reads the host's own env file.
    const remote = `cd ${quote(appDir)} && ${path}NODE_OPTIONS=--env-file=${quote(envFile)} npx --no-install prisma migrate ${sub}`
    await ctx.run('ssh', [...args, destination, '--', remote], { cwd: root, label: `Prisma migrate ${sub} on the host over SSH (${ctx.environment}, ${ssh.host}, ${appDir})` })
    return
  }
  requireValue(typeof config.envFile === 'string' && config.envFile.length > 0, 'Configure prisma.envFile first')
  const variable = config.variable ?? 'DATABASE_URL', envFile = ctx.path(config.envFile.replaceAll('{env}', ctx.environment))
  requireValue(existsSync(envFile), `Missing ${config.envFile.replaceAll('{env}', ctx.environment)}; generate the environment files first`)
  const url = parseEnv(readFileSync(envFile, 'utf8'))[variable]
  requireValue(url, `${variable} is not set in the environment file`)
  const parsed = URL.canParse(url) ? new URL(url) : undefined
  requireValue(parsed?.hostname, `${variable} is not a valid URL`)
  const host = parsed.hostname
  if (migrate) {
    await ctx.guard(root)
    if (isProtected(ctx) && !ctx.dryRun) await confirmHost(ctx, host)
  }
  const label = `Prisma migrate ${sub} (${ctx.environment}, host ${host})`
  if (mode !== 'tunnel') { await ctx.run('prisma', ['migrate', sub], { cwd: root, env: { [variable]: url }, label }); return }
  const { destination, args } = sshTarget(ctx, hostName)
  const remotePort = parsed.port || '3306'
  if (ctx.dryRun) { ctx.log(`[plan] Open an SSH port forward to ${host}:${remotePort} through ${destination} and run ${label} against it`); await ctx.run('prisma', ['migrate', sub], { cwd: root, env: { [variable]: url }, label }); return }
  const port = await freePort()
  const child = (deps.spawn ?? ((command, argv) => spawnProcess(command, argv, { stdio: 'ignore' })))('ssh', ['-N', '-o', 'ExitOnForwardFailure=yes', '-L', `127.0.0.1:${port}:${host}:${remotePort}`, ...args, destination])
  let failed = false
  child.once('error', () => { failed = true }); child.once('exit', () => { failed = true })
  try {
    ctx.log(`[rds] SSH port forward 127.0.0.1:${port} -> ${host}:${remotePort} through ${destination}`)
    for (let attempt = 0; attempt < 60 && !(await reachable(port)); attempt++) { requireValue(!failed, 'The SSH tunnel exited; check the ssh settings and key'); await pause(500) }
    requireValue(await reachable(port), 'The SSH tunnel did not open within 30 seconds')
    const tunneled = new URL(url); tunneled.hostname = '127.0.0.1'; tunneled.port = String(port)
    await ctx.run('prisma', ['migrate', sub], { cwd: root, env: { [variable]: tunneled.toString() }, label: `${label} through the SSH tunnel` })
  } finally { child.kill() }
}

const isProtected = (ctx: Context) => (ctx.config.production?.environments ?? ['production']).includes(ctx.environment)
const freePort = () => new Promise<number>((done, fail) => { const server = createServer(); server.once('error', fail); server.listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => done(port)) }) })
const reachable = (port: number) => new Promise<boolean>(done => { const socket = connect({ host: '127.0.0.1', port }); socket.setTimeout(1000); socket.once('connect', () => { socket.destroy(); done(true) }); socket.once('timeout', () => { socket.destroy(); done(false) }); socket.once('error', () => done(false)) })

// A protected database is only changed after the operator types its host, so the wrong environment file cannot slip through.
async function confirmHost(ctx: Context, host: string) {
  const given = ctx.string('confirm-host')
  if (given) { requireValue(given === host, `--confirm-host does not match the database host ${host}`); return }
  requireValue(ctx.interaction !== 'never' && process.stdin.isTTY, `Confirm by passing --confirm-host ${host} when there is no terminal or with --non-interactive`)
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await terminal.question(`Apply migrations to the ${ctx.environment} database at ${host}? Type the host to confirm: `)
  terminal.close()
  requireValue(answer.trim() === host, 'Not confirmed; nothing was changed')
}
