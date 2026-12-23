import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { credentials, environmentFile, isUuid, payload, record, remoteJson, rows } from './remote.js'
import { approve } from './interaction.js'
import { bundleNode, bundleSettings } from './bundle.js'
import { requireValue } from './runtime.js'
import type { Context } from './context.js'
import type { HostingerCron, HostingerSettings, HostingerSsh } from './types.js'

const CRON_NAME = /^[A-Za-z0-9][\w.-]{0,39}$/u
const plainObject = (value: unknown, label: string) => requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), `${label} must be an object`)

/** Validates a target's `cron` (one object, or a list of named jobs) and returns it as a list. Without a `name` a single job keeps the legacy behavior: matched by command, never removed. */
export function hostingerCrons(cron: unknown): HostingerCron[] {
  const list = Array.isArray(cron) ? cron : [cron]
  requireValue(list.length > 0, 'Hostinger cron must not be an empty list')
  const names = new Set<string>()
  for (const item of list) {
    plainObject(item, 'Hostinger cron')
    for (const key of Object.keys(item as object)) requireValue(['name', 'command', 'schedule'].includes(key), `Unknown Hostinger cron field: ${key}`)
    const job = item as { name?: unknown; command?: unknown; schedule?: unknown }
    requireValue(typeof job.command === 'string' && job.command.length > 0 && typeof job.schedule === 'string' && job.schedule.length > 0, 'Hostinger cron needs command and schedule')
    requireValue(!/[\r\n%]/u.test(job.command as string), 'Hostinger cron commands must have no percent or newline characters')
    requireValue((job.schedule as string).trim().split(/\s+/u).length === 5 && !/[\r\n]/u.test(job.schedule as string), 'Cron schedule must have five fields')
    if (Array.isArray(cron)) requireValue(typeof job.name === 'string', 'Every job in a Hostinger cron list needs a name')
    if (job.name !== undefined) {
      requireValue(typeof job.name === 'string' && CRON_NAME.test(job.name), 'A Hostinger cron name is 1-40 letters, digits, dots, dashes or underscores')
      requireValue(!names.has(job.name as string), `Hostinger cron name ${job.name as string} is used twice`)
      names.add(job.name as string)
    }
  }
  return list as HostingerCron[]
}

/** Format checks for a target's `ssh` block. */
export function validateHostingerSsh(value: unknown) {
  plainObject(value, 'Hostinger ssh')
  const ssh = value as Record<string, unknown>
  for (const key of Object.keys(ssh)) requireValue(['host', 'port', 'user', 'identityFile', 'appDir', 'envFile', 'nodeBinDir'].includes(key), `Unknown Hostinger ssh field: ${key}`)
  requireValue(typeof ssh.host === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9.:-]*[A-Za-z0-9])?$/u.test(ssh.host), 'Hostinger ssh.host must be a host name or address')
  if (ssh.port !== undefined) requireValue(Number.isInteger(ssh.port) && (ssh.port as number) > 0 && (ssh.port as number) < 65536, 'Hostinger ssh.port must be a TCP port')
  if (ssh.user !== undefined) requireValue(typeof ssh.user === 'string' && /^[A-Za-z0-9_][\w.-]*$/u.test(ssh.user), 'Hostinger ssh.user must be a user name')
  for (const key of ['identityFile', 'appDir', 'envFile', 'nodeBinDir']) if (ssh[key] !== undefined) requireValue(typeof ssh[key] === 'string' && (ssh[key] as string).length > 0 && !/[\0\r\n]/u.test(ssh[key] as string), `Hostinger ssh.${key} must be a non-empty path`)
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

/** Hostinger Web/Cloud hosting. Website/plan selection is explicit; never buys a plan or deletes data. */
export async function hostinger(ctx: Context, action: string, fetcher: typeof fetch = fetch) {
  ctx.requireEnvironment('Hostinger commands', { implicit: true })
  const config = ctx.section('hostinger'), names = Object.keys(config.targets)
  const name = ctx.string('target', names.length === 1 ? names[0]! : '')
  const base = Object.hasOwn(config.targets, name) ? config.targets[name] : undefined
  requireValue(base, 'Select a configured Hostinger target with --target')
  const target = { ...base, ...base.environments?.[ctx.environment] }
  requireValue(target.domain && /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/u.test(target.domain), 'Configure a valid Hostinger target domain')
  requireValue(target.username && /^[a-zA-Z0-9_]+$/u.test(target.username), 'Configure the Hostinger account username')
  const account = `https://developers.hostinger.com/api/hosting/v1/accounts/${encodeURIComponent(target.username)}`
  const website = `${account}/websites/${encodeURIComponent(target.domain)}`
  if (action === 'status') {
    const requested = ctx.string('build-id')
    requireValue(!requested || isUuid(requested), '--build-id must be a build UUID')
    if (ctx.dryRun) { ctx.log(`[plan] Read ${requested ? `build ${requested}` : 'latest Node.js build'} for ${target.domain}; no provider requests`); return }
    const token = (await credentials(ctx, config.credentialsFile)).HOSTINGER_API_TOKEN
    requireValue(token, 'Set HOSTINGER_API_TOKEN in the shell or credentialsFile')
    const builds = `${website}/nodejs/builds`
    const response = await remoteJson(fetcher, requested ? `${builds}/${requested}` : `${builds}?page=1&per_page=1`, token)
    const build = requested ? record(payload(response)) : rows(response)[0]
    if (!build) { ctx.log(`[rds] No Node.js builds found for ${target.domain}`); return }
    requireValue(isUuid(build.uuid) && (!requested || build.uuid.toLowerCase() === requested.toLowerCase()) &&
      typeof build.state === 'string' && ['pending', 'running', 'completed', 'failed'].includes(build.state), 'Hostinger returned an unexpected build status')
    ctx.log(`[rds] Hostinger ${target.domain}: build ${build.uuid} is ${build.state} (application health not checked)`)
    return
  }
  requireValue(target.envFile, 'Configure the complete backend envFile')
  const envFile = target.envFile.replaceAll('{env}', ctx.environment)
  const bundling = ctx.boolean('bundle')
  requireValue(!bundling || (action === 'deploy' && target.bundle), '--bundle needs the deploy command and a bundle named by the Hostinger target')
  const bundleOutput = bundling ? bundleSettings(ctx, target.bundle).output : undefined
  const directory = bundleOutput ?? ctx.path((target.directory ?? '.').replaceAll('{env}', ctx.environment))
  requireValue(!bundleOutput || !target.directory || ctx.path(target.directory.replaceAll('{env}', ctx.environment)) === bundleOutput, 'With --bundle the Hostinger directory must be the bundle output; remove directory or point it at the output')
  if (action === 'deploy' && !ctx.dryRun && !bundling) {
    requireValue((await stat(directory)).isDirectory(), 'Hostinger directory must be a directory')
    requireValue((await stat(ctx.path(`${target.directory ?? '.'}/package.json`.replaceAll('{env}', ctx.environment)))).isFile(), 'Hostinger directory needs package.json')
  }
  const effect = action === 'setup' ? 'create the database and cron job if missing' : action === 'apply-env' ? 'replace all runtime variables and restart without rebuilding' : 'replace the website contents and backend variables'
  await approve(ctx, `Hostinger ${action} on ${target.domain} (${ctx.environment}): ${effect}?`, 'Hostinger operations require --yes (deployment replaces website contents)')
  await ctx.guard()
  ctx.log(`${ctx.dryRun ? '[plan]' : '[rds]'} Hostinger ${action}: ${target.domain}`)
  // Bundling only writes inside the project, so it runs after approval and the production guard, before any provider request.
  if (bundling) await bundleNode(ctx, target.bundle)
  if (action === 'deploy' && bundling && !ctx.dryRun) requireValue((await stat(join(directory, 'package.json'))).isFile(), 'Hostinger directory needs package.json')
  if (ctx.dryRun) {
    if (action === 'setup' && target.cron) {
      const jobs = hostingerCrons(target.cron), managed = Array.isArray(target.cron) || jobs[0]!.name !== undefined
      for (const job of jobs) ctx.log(`[plan] Cron ${job.name ?? '(unnamed)'}: ${job.schedule} ${job.command}${managed ? ` # rds:${job.name}@${target.domain}` : ''}`)
      ctx.log(managed ? '[plan] Cron: add or update the jobs above by name, remove managed jobs of this site that are no longer configured; jobs without an rds marker are never touched' : '[plan] Cron: create the job if no job has this command; a different schedule is reported, not changed')
    }
    ctx.log(action === 'setup' ? '[plan] Ensure named database and cron; never delete existing resources' : action === 'apply-env' ? '[plan] Replace backend variables from envFile and restart; no upload or build' : '[plan] Replace backend variables from envFile; upload and wait for the Node build')
    return
  }
  const secrets = await credentials(ctx, config.credentialsFile)
  const token = secrets.HOSTINGER_API_TOKEN
  requireValue(token, 'Set HOSTINGER_API_TOKEN in the shell or credentialsFile')
  const values = await environmentFile(ctx, envFile, target.excludeEnv ?? [])
  const api = (path: string, method = 'GET', body?: unknown) => remoteJson(fetcher, path, token, method, body)
  if (action === 'setup') {
    if (target.databaseVariable) {
      const value = values[target.databaseVariable]
      requireValue(value && URL.canParse(value), 'Database variable must contain a valid MySQL URL')
      const url = new URL(value), dbName = url.pathname.slice(1), user = decodeURIComponent(url.username)
      requireValue(['mysql:', 'mariadb:'].includes(url.protocol) && url.hostname === '127.0.0.1' && ['3306', ''].includes(url.port), 'Hostinger database setup needs its server-local MySQL URL (127.0.0.1:3306)')
      requireValue([dbName, user].every(x => /^[a-zA-Z0-9_]+$/u.test(x) && x.startsWith(`${target.username}_`)) && url.password, 'Use full account-prefixed database/user names and a password')
      // Hostinger rejects longer names with HTTP 422 (full name includes the account prefix).
      requireValue(dbName.length <= 25 && user.length <= 25, 'Hostinger database name and user must be at most 25 characters including the account prefix')
      const databases = rows(await api(`${account}/databases?search=${encodeURIComponent(dbName)}&per_page=100`))
      const existing = databases.find(row => row.name === dbName)
      if (existing) {
        requireValue(existing.user === undefined || existing.user === user, 'Existing database belongs to another user; reconcile it manually')
        ctx.log('[rds] Database exists; password and data left unchanged')
      } else {
        await api(`${account}/databases`, 'POST', { name: dbName, user, password: decodeURIComponent(url.password), website_domain: target.domain })
        ctx.log('[rds] Database created')
      }
    }
    if (target.cron) await setupCron(ctx, api, account, target, hostingerCrons(target.cron))
    return
  }
  requireValue(action === 'deploy' || action === 'apply-env', 'Unknown Hostinger operation')
  // Hostinger rejects empty strings. Full replacement removes omitted keys instead of retaining stale values.
  const envVars = Object.entries(values).filter(([, value]) => value !== '').map(([key, value]) => ({ key, value }))
  requireValue(envVars.length > 0 && envVars.length <= 1000, 'Hostinger environment needs 1-1000 nonempty variables; refusing an empty replacement')
  requireValue(envVars.every(({ key }) => key.length <= 255 && /^[A-Z_][A-Z0-9_]*$/u.test(key)), 'Hostinger environment keys must be uppercase variable names of at most 255 characters')
  requireValue(envVars.every(({ value }) => [...value].length <= 8192), 'Hostinger environment values must be at most 8192 characters (values not shown)')
  if (action === 'apply-env') {
    await api(`${website}/nodejs/builds/settings/env`, 'PUT', { env_vars: envVars })
    ctx.log('[rds] Hostinger runtime environment replaced; process restarted, no build or upload')
    return
  }
  // Fail before restarting the live app if the external upload CLI is absent or too old.
  const help = await ctx.run('hostinger', ['up', '--help'], { capture: true, label: 'Check Hostinger CLI installation' })
  requireValue(['--entry-file', '--source', '--no-wait', '--output-directory', '--root-directory'].every(flag => help.stdout.includes(flag)), 'Install a current Hostinger CLI with the up command before deploying')
  // The official CLI omits .env from its archive. Replace with the complete desired set before building.
  ctx.log('[rds] Replace Hostinger backend environment (empty values omitted)')
  try {
    await api(`${website}/nodejs/builds/settings/env`, 'PUT', { env_vars: envVars })
  } catch (error) {
    // remoteJson errors are sanitized; never include the provider body or environment values.
    throw new Error(`Hostinger environment sync failed: ${(error as Error).message}`)
  }
  // A bundle that says skipHostBuild (or buildScript: false) is uploaded as built: the CLI gets no --build-script, so the host runs no build.
  const skipBuild = target.buildScript === false || (bundling && bundleSettings(ctx, target.bundle).settings.skipHostBuild === true)
  const hostBuild = skipBuild ? undefined : target.buildScript ?? 'build'
  if (skipBuild) ctx.log('[rds] The host is told to run no build script')
  const result = await ctx.run('hostinger', [
    'up', directory, '--domain', target.domain, '--source', 'upload', '--type', 'nodejs',
    '--app-type', 'other', '--entry-file', target.entryFile ?? 'dist/main.js',
    ...(hostBuild ? ['--build-script', hostBuild] : []), '--node-version', String(target.nodeVersion ?? 24),
    '--package-manager', 'npm', '--root-directory', '.', '--output-directory', '.',
    '--yes', '--no-input', '--format', 'json',
  ], { cwd: ctx.root, env: { HOSTINGER_API_TOKEN: token, HOSTINGER_NONINTERACTIVE: '1' }, capture: true, timeout: 20 * 60_000, label: 'Upload Hostinger app and wait for build' })
  // Do not echo CLI output: provider diagnostics may contain environment values or signed upload URLs.
  let outcome: Record<string, unknown>
  try { outcome = record(JSON.parse(result.stdout)) } catch { throw new Error('Hostinger CLI did not return a valid deployment result') }
  requireValue(!outcome.error && outcome.success !== false, 'Hostinger deployment failed; inspect build logs in hPanel')
  const data = record(outcome.data ?? payload(outcome))
  requireValue(data.buildState === 'completed', 'Hostinger build did not report completion; inspect build logs in hPanel')
  ctx.log('[rds] Hostinger build completed; run application smoke checks')
}

const marker = (job: HostingerCron, domain: string) => ` # rds:${job.name}@${domain}`

async function setupCron(ctx: Context, api: (path: string, method?: string, body?: unknown) => Promise<unknown>, account: string, target: HostingerSettings, jobs: HostingerCron[]) {
  const domain = target.domain!, managed = Array.isArray(target.cron) || jobs[0]!.name !== undefined
  const existing = rows(await api(`${account}/cron-jobs`))
  if (!managed) {
    const { command, schedule } = jobs[0]!
    requireValue(command.length <= 255, 'Hostinger cron commands must be <=255 characters')
    const found = existing.find(row => row.command === command)
    if (found) {
      requireValue(found.time === schedule, 'Existing cron has a different schedule; reconcile it manually')
      ctx.log('[rds] Cron already configured')
    } else {
      await api(`${account}/cron-jobs`, 'POST', { command, time: schedule })
      ctx.log('[rds] Cron created')
    }
    return
  }
  const own = new RegExp(` # rds:([A-Za-z0-9][\\w.-]*)@${escapeRegExp(domain)}$`, 'u')
  const owned = new Map<string, Record<string, unknown>>()
  for (const row of existing) { const name = typeof row.command === 'string' ? own.exec(row.command)?.[1] : undefined; if (name) owned.set(name, row) }
  const uid = (row: Record<string, unknown>) => { requireValue(typeof row.uid === 'string' && row.uid.length > 0, 'Cron inventory has no deletable uid'); return row.uid }
  const wanted = jobs.map(job => ({ job, full: `${job.command}${marker(job, domain)}` }))
  for (const { full } of wanted) requireValue(full.length <= 255, `Hostinger cron command plus its rds marker must be <=255 characters (${full.length})`)
  // Every uid is checked before anything changes.
  for (const { job } of wanted) { const row = owned.get(job.name!); if (row) uid(row) }
  const configured = new Set(jobs.map(job => job.name))
  for (const [name, row] of owned) if (!configured.has(name)) uid(row)
  for (const { job, full } of wanted) {
    const row = owned.get(job.name!)
    if (row?.command === full && row.time === job.schedule) { ctx.log(`[rds] Cron ${job.name}: current`); continue }
    if (!row && existing.some(other => other.command === job.command)) ctx.log(`[rds] Cron ${job.name}: a job with the same command but no rds marker exists; it is not touched, so both will run (remove the old one in hPanel)`)
    // Create first: a failed create leaves the old job in place.
    await api(`${account}/cron-jobs`, 'POST', { command: full, time: job.schedule })
    if (row) await api(`${account}/cron-jobs/${encodeURIComponent(uid(row))}`, 'DELETE')
    ctx.log(`[rds] Cron ${job.name}: ${row ? 'updated' : 'created'}`)
  }
  for (const [name, row] of owned) if (!configured.has(name)) {
    await api(`${account}/cron-jobs/${encodeURIComponent(uid(row))}`, 'DELETE')
    ctx.log(`[rds] Cron ${name}: removed (no longer configured)`)
  }
}
