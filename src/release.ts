// One release target at a time, through a fixed backbone that projects extend:
//   lock → preflight → bump → prepare → build → verify → publish → finalize
// Built-in kinds fill the stages with rds commands, each in its own process (so it loads the configuration with the
// target's environment and applies its own guards). Projects add steps before or after a stage and may replace
// bump, prepare, build and publish. The lock, the production guard and the artifact record check are not steps.
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileDigest, recordArtifact, recordPath, verifyArtifact, type ArtifactRecord } from './artifact.js'
import { published } from './extensions.js'
import { withLock } from './lock.js'
import { bumpNpmVersion } from './npm-version.js'
import { Failure, requireValue } from './runtime.js'
import { SECRET_PATTERN, type SecretTool } from './secret-scope.js'
import { validateCommand } from './config.js'
import type { Context } from './context.js'
import type { Config, ReleaseSettings, ReleaseStage, ReleaseStep } from './types.js'

export const RELEASE_STAGES: readonly ReleaseStage[] = ['preflight', 'bump', 'prepare', 'build', 'verify', 'publish', 'finalize']
export const RELEASE_KINDS = ['android-internal', 'ios-testflight', 'msstore', 'vscode', 'custom'] as const
const PLATFORM = { 'android-internal': 'android', 'ios-testflight': 'ios', msstore: 'msstore', vscode: 'vscode', custom: 'custom' } as const
const FIELDS = ['kind', 'warning', 'acknowledge', 'environment', 'packageJson', 'bump', 'prepare', 'build', 'publish', 'before', 'after']
const KIND_FIELDS: Record<string, string[]> = { 'android-internal': ['buildKind', 'clean', 'status'], 'ios-testflight': ['testflightOnly', 'groups'], vscode: ['registries'], msstore: ['submit', 'flight', 'rollout', 'arch', 'listing'], custom: [] }
/** A custom publish `check` exits 0 when the destination has the release, 3 when it does not; anything else is unknown. */
export const CHECK_NOT_ACCEPTED = 3

export function validateRelease(release: Config['release']): void {
  if (release === undefined) return
  requireValue(release && typeof release.targets === 'object' && !Array.isArray(release.targets), 'release.targets must be an object')
  const keys = (value: unknown, allowed: readonly string[], label: string) => {
    requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), `${label} must be an object`)
    for (const key of Object.keys(value as object)) requireValue(allowed.includes(key), `Unknown ${label} field: ${key}`)
  }
  const step = (value: unknown, label: string, extra: string[] = []) => {
    keys(value, ['command', 'root', 'environment', 'label', 'secrets', ...extra], label)
    const { command, root, label: name, secrets } = value as ReleaseStep
    validateCommand(command)
    for (const text of [root, name]) if (text !== undefined) requireValue(typeof text === 'string' && text.length > 0, `${label} root and label must be non-empty strings`)
    if (secrets !== undefined) requireValue(Array.isArray(secrets) && secrets.every(x => typeof x === 'string' && SECRET_PATTERN.test(x) && x !== '*'), `${label} secrets must be variable names or prefixes ending in *`)
  }
  for (const [name, target] of Object.entries(release.targets)) {
    const label = `release.targets.${name}`
    requireValue(/^[\w.-]+$/u.test(name), 'Release target names use letters, digits, dot, dash or underscore')
    requireValue(target && (RELEASE_KINDS as readonly string[]).includes(target.kind), `${label}.kind must be ${RELEASE_KINDS.join(', ')}`)
    const allowed = [...FIELDS, ...KIND_FIELDS[target.kind]!]
    keys(target, [...allowed, 'environments'], label)
    for (const [environment, override] of Object.entries(target.environments ?? {})) {
      requireValue(/^[a-zA-Z][\w-]*$/u.test(environment), `${label}.environments must be keyed by environment names`)
      keys(override, allowed.filter(field => field !== 'kind'), `${label}.environments.${environment}`)
    }
    for (const settings of [target, ...Object.values(target.environments ?? {}).map(override => ({ ...target, ...override }))] as ReleaseSettings[]) {
      if (settings.bump !== undefined && settings.bump !== false && typeof settings.bump !== 'string') step(settings.bump, `${label}.bump`)
      else if (typeof settings.bump === 'string') requireValue(['patch', 'minor', 'major'].includes(settings.bump), `${label}.bump must be patch, minor, major, false or a step`)
      if (settings.prepare !== undefined && settings.prepare !== false) step(settings.prepare, `${label}.prepare`)
      if (settings.build !== undefined) { step(settings.build, `${label}.build`, ['artifact']); requireValue(typeof settings.build.artifact === 'string' && settings.build.artifact.length > 0, `${label}.build needs the artifact it produces`) }
      if (settings.publish !== undefined) { step(settings.publish, `${label}.publish`, ['check']); if (settings.publish.check !== undefined) validateCommand(settings.publish.check) }
      if (settings.kind === 'custom') requireValue(settings.build && settings.publish, `${label} is custom: it needs build and publish`)
      for (const side of ['before', 'after'] as const) if (settings[side] !== undefined) {
        keys(settings[side], RELEASE_STAGES, `${label}.${side}`)
        for (const [stage, steps] of Object.entries(settings[side]!)) {
          requireValue(Array.isArray(steps), `${label}.${side}.${stage} must be a list of steps`)
          steps.forEach(entry => step(entry, `${label}.${side}.${stage}`))
        }
      }
      for (const field of ['warning', 'acknowledge', 'packageJson', 'buildKind', 'groups'] as const) if (settings[field] !== undefined) requireValue(typeof settings[field] === 'string' && settings[field]!.length > 0, `${label}.${field} must be a non-empty string`)
      for (const field of ['clean', 'testflightOnly'] as const) if (settings[field] !== undefined) requireValue(typeof settings[field] === 'boolean', `${label}.${field} must be a boolean`)
      if (settings.status !== undefined) requireValue(['completed', 'draft'].includes(settings.status), `${label}.status must be completed or draft`)
      if (settings.submit !== undefined) requireValue(settings.submit === 'draft' || settings.submit === 'commit', `${label}.submit must be draft or commit`)
      if (settings.flight !== undefined) requireValue(typeof settings.flight === 'string' && /^[\w-]+$/u.test(settings.flight), `${label}.flight must be a package flight ID from Partner Center`)
      if (settings.rollout !== undefined) requireValue(Number.isInteger(settings.rollout) && settings.rollout >= 0 && settings.rollout <= 100, `${label}.rollout must be a whole percentage from 0 to 100`)
      if (settings.arch !== undefined) requireValue(settings.arch === 'x64' || settings.arch === 'arm64', `${label}.arch must be x64 or arm64`)
      if (settings.listing !== undefined) requireValue(typeof settings.listing === 'boolean', `${label}.listing must be a boolean`)
      // The public listing is changed for everyone: that needs the target's own acknowledgement, like any other irreversible release.
      if (settings.kind === 'msstore' && settings.submit === 'commit' && !settings.flight) requireValue(typeof settings.acknowledge === 'string' && settings.acknowledge.length > 0, `${label} submits to the public Microsoft Store listing: set acknowledge (or a flight)`)
      if (settings.kind === 'msstore' && settings.flight) requireValue(settings.listing !== true, `${label}.listing cannot be used with a flight: a flight has no listing of its own`)
      if (settings.registries !== undefined) requireValue(Array.isArray(settings.registries) && settings.registries.length > 0 && settings.registries.every(x => x === 'marketplace' || x === 'openvsx') && new Set(settings.registries).size === settings.registries.length, `${label}.registries must list marketplace and/or openvsx once each`)
      if (settings.environment !== undefined) requireValue(settings.environment && typeof settings.environment === 'object' && Object.entries(settings.environment).every(([key, value]) => /^[A-Za-z_]\w*$/u.test(key) && typeof value === 'string'), `${label}.environment must map variable names to strings`)
    }
  }
}

type Outcome = 'accepted' | 'failed' | 'unknown'
interface State { version: 1; target: string; environment: string; appVersion: string; bumped: boolean; artifact?: string; sha256?: string; destinations: Record<string, Outcome>; complete: boolean; startedAt: string; finishedAt?: string }

/** Releases change things elsewhere, so a project with environments must name one. */
function chooseEnvironment(ctx: Context) {
  if (ctx.flags.env !== undefined) return
  if (ctx.config.defaultEnvironment) { ctx.environment = ctx.config.defaultEnvironment; return }
  requireValue(!ctx.config.production && !Object.values(ctx.config.release?.targets ?? {}).some(target => target.environments), 'Releases need an explicit --env, or defaultEnvironment in the configuration')
}

export async function release(ctx: Context, name: string) {
  const targets = ctx.section('release').targets
  requireValue(name && Object.hasOwn(targets, name), `Name a release target: rds release <${Object.keys(targets).join('|')}>`)
  chooseEnvironment(ctx)
  const { environments, ...base } = targets[name]!
  const settings = { ...base, ...environments?.[ctx.environment] } as ReleaseSettings
  const kind = settings.kind
  requireValue(!environments || Object.hasOwn(environments, ctx.environment), `release.targets.${name} has no environment ${ctx.environment} (${Object.keys(environments ?? {}).join(', ')})`)
  requireValue(!(ctx.boolean('resume') && ctx.boolean('discard')), 'Use --resume or --discard, not both')
  requireValue(kind === 'android-internal' || (!ctx.flags.status && !ctx.flags['signing-properties-file']), '--status and --signing-properties-file apply to android-internal releases')
  if (settings.warning) ctx.log(`[rds] Warning: ${settings.warning}`)
  ctx.requireProductionFlag()
  requireValue(ctx.dryRun || !settings.acknowledge || ctx.string('acknowledge') === settings.acknowledge, `This release needs --acknowledge ${settings.acknowledge}`)
  requireValue(!ctx.flags.acknowledge || ctx.string('acknowledge') === settings.acknowledge, `--acknowledge does not match this target`)
  await withLock(ctx, `release ${name}`, () => runRelease(ctx, name, settings))
}

async function runRelease(ctx: Context, name: string, settings: ReleaseSettings) {
  const kind = settings.kind, platform = PLATFORM[kind], store = platform === 'android' || platform === 'ios'
  const msstoreSubmit = settings.submit ?? 'draft'
  const stateFile = ctx.path(`.rds/release/${name}-${ctx.environment}.json`)
  const source = ctx.path(settings.packageJson ?? (kind === 'vscode' ? join(ctx.config.vscode?.root ?? '.', 'package.json')
    : kind === 'msstore' ? ctx.config.store?.versionPackage ?? (ctx.config.electron ? join(ctx.config.electron.root ?? '.', 'package.json') : 'package.json')
    : store ? ctx.config.capacitor ? ctx.config.capacitor.packageJson ?? join(ctx.config.capacitor.root ?? '.', 'package.json') : ctx.config.expo ? ctx.config.expo.packageJson ?? join(ctx.config.expo.root ?? '.', 'package.json') : ctx.config.store?.versionPackage ?? 'package.json'
    : 'package.json'))
  const currentVersion = async () => existsSync(source) ? String(JSON.parse(await readFile(source, 'utf8')).version ?? '') : ''
  const destinations = kind === 'vscode' ? settings.registries ?? ['marketplace', 'openvsx'] : [kind === 'android-internal' ? 'google-play-internal' : kind === 'ios-testflight' ? 'testflight' : kind === 'msstore' ? settings.flight ? 'msstore-flight' : msstoreSubmit === 'commit' ? 'msstore' : 'msstore-draft' : 'publish']

  const previous: State | undefined = existsSync(stateFile) ? JSON.parse(await readFile(stateFile, 'utf8')) : undefined
  const unfinished = previous && !previous.complete ? previous : undefined
  const resume = ctx.boolean('resume')
  requireValue(!resume || unfinished, `There is no unfinished ${name} release for ${ctx.environment} to resume`)
  const reached = Object.values(unfinished?.destinations ?? {}).some(outcome => outcome !== 'failed')
  requireValue(resume || !reached || ctx.boolean('discard') || ctx.dryRun, `The ${name} release of ${unfinished?.appVersion} did not finish and may have reached a destination: pass --resume to finish it, or --discard to start over`)
  if (resume) requireValue(await currentVersion() === unfinished!.appVersion, `The version changed since the unfinished release of ${unfinished!.appVersion}; use --discard to start over`)
  // A release that sent nothing anywhere has not used its number: a new run keeps it, unless --discard starts over.
  const unused = !resume && !ctx.boolean('discard') && !reached && unfinished?.bumped === true && !!unfinished.appVersion && await currentVersion() === unfinished.appVersion
  const state: State = resume ? unfinished! : { version: 1, target: name, environment: ctx.environment, appVersion: await currentVersion(), bumped: false, destinations: {}, complete: false, startedAt: new Date().toISOString() }
  const save = async () => { if (ctx.dryRun) return; await mkdir(join(stateFile, '..'), { recursive: true }); await writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`) }
  const attested = ctx.string('accepted')
  if (attested) {
    requireValue(resume && state.destinations[attested] === 'unknown', '--accepted names a destination whose outcome is unknown, together with --resume')
    state.destinations[attested] = 'accepted'; await save()
  }
  if (unfinished && !resume && !unused) ctx.log(`[rds] The unfinished release of ${unfinished.appVersion} is discarded`)
  const everywhere = destinations.every(destination => state.destinations[destination] === 'accepted')

  let artifact = state.artifact ? ctx.path(state.artifact) : undefined
  const tokens = () => ({ env: ctx.environment, platform, root: ctx.root, version: state.appVersion, ...(artifact ? { artifact } : {}) })
  const expand = (value: string) => value.replace(/\{(env|platform|root|version|artifact)\}/gu, (token, key: string) => {
    const found = (tokens() as Record<string, string>)[key]
    requireValue(found !== undefined || ctx.dryRun, `${token} is used before the release has one`)
    return found ?? token
  })
  const shared = () => Object.fromEntries(Object.entries(settings.environment ?? {}).map(([key, value]) => [key, expand(value)]))

  /** One rds command in its own process, with only the protected variables its tools need. */
  const rds = (label: string, args: string[], tool: SecretTool[] = [], env: NodeJS.ProcessEnv = {}) => {
    // A plan shows the command itself, without the path of a signing file.
    const shown = ctx.dryRun ? `${label}: rds ${args.map((value, index) => args[index - 1] === '--signing-properties-file' ? '<file>' : value).join(' ')}` : label
    const full = [...args, '--env', ctx.environment, '--cwd', ctx.root, ...(ctx.flags.config ? ['--config', ctx.path(ctx.string('config'))] : []), ...(ctx.boolean('allow-production') ? ['--allow-production'] : [])]
    return ctx.run('rds', full, { env: { ...shared(), ...env }, tool, label: shown })
  }
  /** One project step. It gets a protected variable only if it names it. */
  const step = (label: string, entry: ReleaseStep, extra: { capture?: boolean } = {}) => {
    const command = entry.command.map(expand)
    const values = Object.fromEntries(Object.entries(entry.environment ?? {}).map(([key, value]) => [key, expand(value)]))
    return ctx.run(command[0]!, command.slice(1), { cwd: ctx.path(entry.root ?? '.'), env: { ...shared(), ...values }, secrets: entry.secrets, label: entry.label ?? label, ...extra })
  }
  const stage = async (id: ReleaseStage, builtIn?: () => Promise<unknown>) => {
    ctx.log(`${ctx.dryRun ? '[plan]' : '[rds]'} Stage: ${id}`)
    for (const entry of settings.before?.[id] ?? []) await step(`Before ${id}`, entry)
    await builtIn?.()
    for (const entry of settings.after?.[id] ?? []) await step(`After ${id}`, entry)
  }
  const signing = ctx.string('signing-properties-file') ? ['--signing-properties-file', ctx.string('signing-properties-file')] : []

  ctx.log(`${ctx.dryRun ? '[plan]' : '[rds]'} Release ${name} (${kind}, ${ctx.environment})${resume ? ', resumed' : ''}`)
  await ctx.guard(ctx.root, platform)
  const manifest = kind === 'vscode' && existsSync(source) ? JSON.parse(await readFile(source, 'utf8')) : undefined
  /** Asks the destination whether it has this release; `unknown` when nothing can tell. */
  const accepted = async (destination: string): Promise<Outcome> => {
    if (settings.publish) {
      if (!settings.publish.check) return 'unknown'
      try { await step(`Ask whether ${destination} has the release`, { ...settings.publish, command: settings.publish.check, label: undefined }, { capture: true }); return 'accepted' }
      catch (error) { return error instanceof Failure && error.exitCode === CHECK_NOT_ACCEPTED ? 'failed' : 'unknown' }
    }
    if (kind !== 'vscode') return 'unknown'
    const found = await published(ctx, destination as 'marketplace' | 'openvsx', ctx.moduleRoot('vscode'), `${manifest.publisher}.${manifest.name}`, state.appVersion)
    return found === true ? 'accepted' : found === false ? 'failed' : 'unknown'
  }

  // The number may have been published outside this release. Where the destination can say so, it is not used again.
  let taken = false
  if (unused && !ctx.dryRun) for (const destination of destinations) if (await accepted(destination) === 'accepted') { taken = true; break }
  const keep = unused && !taken
  if (taken) ctx.log(`[rds] A destination already has ${state.appVersion}, so the unfinished release of it is discarded`)
  if (keep) {
    ctx.log(`${ctx.dryRun ? '[plan]' : '[rds]'} The unfinished release of ${state.appVersion} reached no destination: this run keeps that version and builds again`)
    // Saved at once, so that a later --resume cannot send the file of the earlier run.
    state.bumped = true
    await save()
  }
  const bump = ctx.boolean('no-bump') || resume || keep ? false : settings.bump ?? false
  // The artifact of a resumed release is reused only while it is exactly what was recorded.
  const intact = async () => !!artifact && !!state.sha256 && existsSync(artifact) && existsSync(recordPath(artifact)) && (await fileDigest(artifact)).sha256 === state.sha256

  if (!everywhere) {
    await stage('preflight', async () => {
      // A resumed release keeps its version, which the store may already have.
      if (kind === 'msstore' && !settings.publish && !resume) await rds('Check the Microsoft Store before changing anything', ['store', 'preflight', '--platform', 'msstore', ...(typeof bump === 'string' ? ['--bump', bump] : [])])
      if (store && !settings.publish && !resume) await rds('Check the store before changing anything', ['store', 'preflight', '--platform', platform, ...(typeof bump === 'string' ? ['--bump', bump] : []), ...signing], platform === 'android' ? ['gradle', 'fastlane'] : ['fastlane'])
    })
    if (bump) await stage('bump', async () => {
      if (typeof bump !== 'string') await step('Bump the version', bump)
      else if (store && ctx.config.capacitor) await rds('Bump the version', ['capacitor', 'versions', '--platform', platform, '--bump', bump])
      else if (store && ctx.config.expo) await rds('Bump the version', ['expo', 'versions', '--bump', bump])
      else await bumpNpmVersion(ctx, source, bump, 'Bump the version')
      state.appVersion = await currentVersion(); state.bumped = true
      await save()
    })
    const reuse = resume && await intact()
    if (!reuse) {
      await stage('prepare', async () => {
        if (settings.prepare) await step('Prepare', settings.prepare)
        else if (settings.prepare !== false && store && ctx.config.capacitor) {
          // Store preflight uses the package version; capacitor sync alone leaves Gradle literals unchanged.
          if (kind === 'android-internal' && !resume && !bump && !settings.build && !settings.publish) {
            await rds('Sync the current Android version', ['capacitor', 'versions', '--platform', platform])
          }
          await rds('Prepare the native project', ['capacitor', 'sync', '--platform', platform])
        }
        else if (settings.prepare !== false && store && ctx.config.expo) await rds('Prepare the native project', ['expo', 'prebuild', '--platform', platform])
      })
      await stage('build', async () => {
        if (settings.build) {
          artifact = ctx.path(expand(settings.build.artifact))
          if (!ctx.dryRun) await rm(recordPath(artifact), { force: true })
          await step('Build', settings.build)
          requireValue(ctx.dryRun || existsSync(artifact), 'The build step did not produce its artifact')
          await recordArtifact(ctx, artifact, { platform })
          return
        }
        const exchange = await mkdtemp(join(tmpdir(), 'rds-release-')), announced = join(exchange, 'artifact')
        try {
          const env = { RDS_ARTIFACT_OUT: announced }
          if (kind === 'android-internal') await rds('Build the app bundle', ['android', 'build', '--configuration', 'release', '--format', 'aab', ...(settings.buildKind ? ['--kind', expand(settings.buildKind)] : []), ...(settings.clean ? ['--clean'] : []), ...signing], ['gradle'], env)
          else if (kind === 'ios-testflight') await rds('Archive the app', ['store', 'archive', '--platform', 'ios', ...(settings.testflightOnly ? ['--testflight-only'] : [])], ['fastlane'], env)
          else if (kind === 'msstore') {
            const route = ctx.config.store?.msstoreRoute ?? 'electron-appx'
            if (route === 'pwa') {
              requireValue(settings.arch === undefined, `release.targets.${name}.arch does not apply to the pwa route (PWABuilder builds the package)`)
              await rds('Package the PWA for the Microsoft Store', ['store', 'package', '--platform', 'msstore'])
            } else {
              requireValue(ctx.config.electron, 'A msstore release without a build step builds with rds electron: configure electron, set store.msstoreRoute to pwa, or give the target a build step that produces the package')
              await rds(`Build the ${route === 'electron-msix' ? 'MSIX' : 'AppX'} package`, ['electron', 'build', '--platform', 'windows', '--format', route === 'electron-msix' ? 'msix' : 'appx', '--arch', settings.arch ?? 'x64'])
            }
            await rds('Check and record the package', ['store', 'archive', '--platform', 'msstore'], [], env)
          }
          else await rds('Package the extension', ['vscode', 'package'], [], env)
          if (ctx.dryRun) return
          requireValue(existsSync(announced), 'The build did not report an artifact')
          artifact = ctx.path((await readFile(announced, 'utf8')).trim())
          if (kind === 'vscode') await recordArtifact(ctx, artifact, { platform })
        } finally { await rm(exchange, { recursive: true, force: true }) }
      })
    }
    await stage('verify', async () => {
      if (ctx.dryRun) return
      requireValue(artifact, 'There is no artifact to verify')
      const record: ArtifactRecord = await verifyArtifact(ctx, artifact, { platform, testflightOnly: settings.testflightOnly })
      state.artifact = relative(ctx.root, artifact).replaceAll('\\', '/'); state.sha256 = record.sha256
      await save()
    })
  }

  // Runs also when every destination already has the release, so that steps after publishing are not lost on a resume.
  await stage('publish', async () => {
    for (const destination of destinations) {
      if (state.destinations[destination] === 'accepted') { ctx.log(`[rds] ${destination} already has this release`); continue }
      if (state.destinations[destination] === 'unknown') {
        const now = await accepted(destination)
        if (now === 'accepted') { state.destinations[destination] = now; await save(); ctx.log(`[rds] ${destination} already has this release`); continue }
        requireValue(now === 'failed' || ctx.boolean('force'), `It is unknown whether ${destination} accepted this release. Check there, then repeat with --resume --accepted ${destination} if it has it, or --resume --force to send it again`)
      }
      if (!ctx.dryRun) await verifyArtifact(ctx, artifact!, { platform, testflightOnly: settings.testflightOnly, sha256: state.sha256 })
      // Recorded before the call: an interrupted upload leaves the outcome unknown, not absent.
      state.destinations[destination] = 'unknown'; await save()
      try {
        if (settings.publish) await step('Publish', settings.publish)
        else if (kind === 'android-internal') await rds('Upload to the Play internal track', ['store', 'upload-build', '--platform', 'android', '--artifact', artifact ?? '<artifact>', '--status', ctx.string('status', settings.status ?? 'completed')], ['fastlane'])
        else if (kind === 'msstore') {
          // The order matters: uploading the package discards a pending draft, so the listing text goes in after it, and the submission last.
          await rds(`Upload the package as a Microsoft Store ${settings.flight ? 'flight' : 'draft'}`, ['store', 'upload-build', '--platform', 'msstore', '--artifact', artifact ?? '<artifact>', ...(settings.flight ? ['--flight', settings.flight] : []), ...(settings.rollout !== undefined ? ['--rollout', String(settings.rollout)] : [])])
          if (!settings.flight && settings.listing !== false) await rds('Upload the Microsoft Store listing text', ['store', 'upload-listing', '--platform', 'msstore'])
          if (msstoreSubmit === 'commit') await rds(`Submit to the Microsoft Store${settings.flight ? ' flight' : ''}`, ['store', 'submit', '--platform', 'msstore', ...(settings.flight ? ['--flight', settings.flight] : ['--yes'])])
        }
        else if (kind === 'ios-testflight') await rds('Upload to TestFlight', ['store', 'upload-build', '--platform', 'ios', '--artifact', artifact ?? '<artifact>', ...(settings.testflightOnly ? ['--testflight-only'] : []), ...(settings.groups ? ['--groups', settings.groups] : [])], ['fastlane'])
        else await rds(`Publish to ${destination}`, ['vscode', 'publish', '--registry', destination, '--artifact', artifact ?? '<artifact>'], [destination === 'marketplace' ? 'vsce' : 'ovsx'])
      } catch (error) {
        state.destinations[destination] = await accepted(destination)
        await save()
        if (state.destinations[destination] === 'accepted') { ctx.log(`[rds] The publish step failed, but ${destination} has the release`); continue }
        ctx.log(`[rds] ${destination}: ${state.destinations[destination] === 'failed' ? 'not accepted' : 'outcome unknown'}. The version stays; ${Object.values(state.destinations).some(outcome => outcome !== 'failed') ? 'finish with --resume' : 'run the release again to build it anew, or --resume to send the same file'}`)
        throw error
      }
      state.destinations[destination] = 'accepted'; await save()
    }
  })

  await stage('finalize', async () => {
    if (ctx.dryRun) return
    state.finishedAt = new Date().toISOString()
    await save()
    const history = ctx.path(`.rds/releases/${name}-${ctx.environment}-${state.finishedAt.replaceAll(':', '-')}.json`)
    const record = state.artifact && existsSync(recordPath(ctx.path(state.artifact))) ? JSON.parse(await readFile(recordPath(ctx.path(state.artifact)), 'utf8')) : undefined
    await mkdir(join(history, '..'), { recursive: true })
    await writeFile(history, `${JSON.stringify({ ...state, build: record }, null, 2)}\n`)
  })
  // Complete only after the steps of finalize, so a failed one can be resumed.
  state.complete = true; await save()
  ctx.log(ctx.dryRun ? `[plan] End of the ${name} plan (${ctx.environment}); nothing was run` : `[rds] Released ${name} ${state.appVersion} (${ctx.environment})`)
}
