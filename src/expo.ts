import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { inside, outputPath, requireValue, writeChanged } from './runtime.js'
import { device, androidBuild, androidEnvironment, androidInstall } from './android.js'
import { lanAddress } from './network.js'
import { METRO_DEFAULT_PORT, describeMetro, probeMetro, sameProject, type MetroProbe } from './metro.js'
import { nativeVersion } from './versions.js'
import { withLock } from './lock.js'
import { bumpNpmVersion } from './npm-version.js'
import { images, assetCopyPlan, assetCopies } from './images.js'
import { fingerprint, stampMatches, writeStamp } from './prepare.js'
import type { Context } from './context.js'
import type { Command, ExpoConfig, ExpoPlatform } from './types.js'

const ALL: ExpoPlatform[] = ['android', 'ios', 'web']
const NATIVE: ExpoPlatform[] = ['android', 'ios']

function expo(ctx: Context): ExpoConfig { return ctx.section('expo') }
function isProtected(ctx: Context): boolean { return (ctx.config.production?.environments ?? ['production']).includes(ctx.environment) }

/** `--platform` accepts one platform, a comma-separated list, or `all` (the default): the configured platforms among `allowed`. */
export function expoPlatforms(ctx: Context, allowed: ExpoPlatform[] = ALL): ExpoPlatform[] {
  const available = (expo(ctx).platforms ?? ALL).filter(platform => allowed.includes(platform))
  const raw = ctx.string('platform', 'all')
  const selected = raw === 'all' ? available : [...new Set(raw.split(',').map(value => value.trim()))]
  requireValue(selected.length > 0 && selected.every(platform => available.includes(platform as ExpoPlatform)), `--platform must be ${[...available, 'all'].join(', ')} (see expo.platforms)`)
  return selected as ExpoPlatform[]
}
function onePlatform(ctx: Context, allowed: ExpoPlatform[]): ExpoPlatform {
  const selected = ctx.flags.platform === undefined || ctx.flags.platform === 'all' ? [] : expoPlatforms(ctx, allowed)
  requireValue(selected.length === 1, `This command needs one --platform: ${allowed.join(' or ')}`)
  return selected[0]!
}
/** Variables for Expo and EAS: `expo.environment`, then the platform's own, and the Android SDK/JDK for Android work. */
function variables(ctx: Context, platforms: ExpoPlatform[]): NodeJS.ProcessEnv {
  const config = expo(ctx), platform = platforms.length === 1 ? platforms[0]! : ''
  const byPlatform = platforms.map(p => config.environmentByPlatform?.[p]).filter(Boolean)
  requireValue(platform || byPlatform.length === 0, 'expo.environmentByPlatform needs one --platform per command')
  return { ...(platforms.includes('android') ? androidEnvironment(ctx) : {}), ...ctx.environmentValues({ ...config.environment, ...(platform ? config.environmentByPlatform?.[platform] : {}) }, platform) }
}
async function prepare(ctx: Context) {
  const config = expo(ctx)
  await ctx.hooks(config.prepare, ctx.root)
  await ctx.hooks(config.prepareByEnv?.[ctx.environment], ctx.root)
}
function easProfile(ctx: Context, kind: 'buildProfiles' | 'submitProfiles' | 'channels', flag: string): string {
  const value = ctx.string(flag, expo(ctx).eas?.[kind]?.[ctx.environment] ?? ctx.environment)
  requireValue(/^[\w.-]+$/u.test(value), `Invalid EAS ${flag}`)
  return value
}
function easArgs(ctx: Context): string[] { return ctx.interaction === 'never' ? ['--non-interactive'] : [] }

/** Metro dev server. Never for a protected environment: a dev server exposes unminified sources and dev tooling. */
export async function expoStart(ctx: Context) {
  requireValue(!isProtected(ctx), 'The Expo dev server is not permitted for a protected environment')
  const config = expo(ctx), defaults = config.start ?? {}
  const platform = ctx.flags.platform === undefined ? undefined : onePlatform(ctx, ALL)
  const args = ['start', ...(platform ? [`--${platform}`] : [])]
  const host = ctx.string('host', defaults.host ?? '')
  if (host) { requireValue(['lan', 'tunnel', 'localhost'].includes(host), '--host must be lan, tunnel or localhost'); args.push('--host', host) }
  const port = ctx.string('port', defaults.port === undefined ? '' : String(defaults.port))
  if (port) { requireValue(/^\d+$/u.test(port) && Number(port) > 0 && Number(port) < 65536, 'Invalid --port'); args.push('--port', port) }
  if (ctx.boolean('dev-client') || defaults.devClient) args.push('--dev-client')
  if (ctx.boolean('clear')) args.push('--clear')
  // With several adapters (Wi-Fi, WSL, Docker, VPN) Expo can advertise one a phone cannot reach: name the LAN address explicitly.
  const advertised = ['', 'lan'].includes(host) && !process.env.REACT_NATIVE_PACKAGER_HOSTNAME ? lanAddress() : undefined
  await ctx.run('expo', args, { cwd: ctx.moduleRoot('expo'), env: { ...variables(ctx, platform ? [platform] : []), ...(advertised ? { REACT_NATIVE_PACKAGER_HOSTNAME: advertised } : {}) }, label: 'Expo dev server' })
}

/**
 * Static web site and/or native bundles. `--check` bundles every selected platform into a scratch folder and deletes it:
 * a fast proof that the app resolves and compiles, without a device and without touching the real output.
 */
export async function expoExport(ctx: Context) {
  const config = expo(ctx), root = ctx.moduleRoot('expo'), platforms = expoPlatforms(ctx), check = ctx.boolean('check')
  requireValue(!check || ctx.flags.output === undefined, '--check writes no output; do not combine it with --output')
  if (!check) { await ctx.guard(root); await prepare(ctx) }
  const configuration = ctx.choice('configuration', ['debug', 'release'], 'release')
  const env = variables(ctx, platforms)
  const prefix = outputPath(root, check ? join('.expo', 'rds-export-check-') : ctx.string('output', config.export?.output ?? 'dist'))
  let scratch: string | undefined
  if (check && !ctx.dryRun) {
    await mkdir(dirname(prefix), { recursive: true })
    scratch = await mkdtemp(prefix)
  }
  const target = scratch ?? prefix
  const args = ['export', ...platforms.flatMap(platform => ['--platform', platform]), '--output-dir', target, ...(configuration === 'debug' ? ['--dev'] : []), ...(ctx.boolean('source-maps') ? ['--source-maps'] : []), ...(ctx.boolean('clear') ? ['--clear'] : [])]
  try {
    await ctx.run('expo', args, { cwd: root, env, label: check ? `Expo bundle check (${platforms.join(', ')})` : `Expo export (${platforms.join(', ')})` })
  } finally {
    if (scratch) await rm(outputPath(root, scratch), { recursive: true, force: true })
  }
  if (check) return
  const hooks: Command[] = (config.export?.afterExport ?? []).map(command => command.map(value => value.replaceAll('{output}', target)) as unknown as Command)
  await ctx.hooks(hooks, root, platforms.length === 1 ? platforms[0] : '')
  ctx.log(`${ctx.dryRun ? '[plan]' : '[rds]'} Output: ${target}`)
}

/** Generate ios/ and android/ from the app config (Continuous Native Generation). Pods are installed only on macOS. */
export async function expoPrebuild(ctx: Context, selected?: ExpoPlatform[], prepared = false) {
  return withLock(ctx, 'expo prebuild', () => prebuild(ctx, selected, prepared))
}
async function prebuild(ctx: Context, selected: ExpoPlatform[] | undefined, prepared: boolean) {
  const config = expo(ctx), root = ctx.moduleRoot('expo')
  requireValue((config.workflow ?? 'managed') === 'managed', 'expo.workflow is bare: the native projects are committed and rds does not regenerate them')
  const platforms = selected ?? expoPlatforms(ctx, NATIVE)
  if (!prepared) { await ctx.guard(root); await prepare(ctx) }
  for (const platform of platforms) {
    const install = platform === 'ios' && process.platform === 'darwin'
    // --if-changed: the generated native folder is current while the app config, package.json, plugins and extra inputs are as the last prebuild saw them.
    const inputs = !ctx.dryRun && ctx.boolean('if-changed') ? prebuildInputs(ctx, config, root) : undefined
    const stamp = `prebuild-${platform}-${ctx.environment}`
    if (inputs !== undefined && !ctx.dryRun && existsSync(join(root, platform)) && stampMatches(ctx, stamp, inputs)) { ctx.log(`[rds] Expo prebuild ${platform} is up to date`); continue }
    await ctx.run('expo', ['prebuild', '--platform', platform, ...(install ? [] : ['--no-install']), ...(ctx.boolean('clean') ? ['--clean'] : [])], { cwd: root, env: variables(ctx, [platform]), label: `Expo prebuild ${platform}` })
    if (inputs !== undefined && !ctx.dryRun) await writeStamp(ctx, stamp, inputs)
  }
}

/** Fingerprint of everything that shapes the generated native projects, for `prebuild --if-changed`. */
function prebuildInputs(ctx: Context, config: ReturnType<typeof expo>, root: string): string {
  const fromRoot = ['app.config.ts', 'app.config.js', 'app.config.mjs', 'app.config.cjs', 'app.config.json', 'app.json', 'package.json', 'plugins'].map(path => relative(ctx.root, join(root, path)).split(sep).join('/'))
  const extra = (config.prebuildInputs ?? []).map(path => path.replaceAll('{env}', ctx.environment))
  return fingerprint(ctx.root, [...fromRoot, ...extra], `${ctx.environment}
${ctx.boolean('clean')}`)
}

/** The Metro port: `--port`, else `expo.start.port`, else 8081. */
function metroPort(ctx: Context): number {
  const raw = ctx.string('port', String(expo(ctx).start?.port ?? METRO_DEFAULT_PORT))
  requireValue(/^\d+$/u.test(raw) && Number(raw) > 0 && Number(raw) < 65536, 'Invalid --port')
  return Number(raw)
}

/**
 * Whether `expo run` should attach to a Metro server that is already running (`--no-bundler`) instead of starting its own.
 * Expo decides this by looking up the process on the port with `lsof`, which Windows does not have, so there it always starts a
 * second server and stops with "Port 8081 is being used by another process". rds asks the server itself: `/status` answers for
 * Metro and names the project it serves. A server for another project is left alone. Expo can attach to port 8081 only.
 */
async function attachToMetro(ctx: Context, root: string, port: number, probe: MetroProbe | undefined): Promise<boolean> {
  if (ctx.boolean('no-bundler')) {
    requireValue(port === METRO_DEFAULT_PORT, `--no-bundler attaches to the Metro server on port ${METRO_DEFAULT_PORT}, and Expo cannot attach to port ${port}`)
    return true
  }
  if (!probe) return false
  const status = await probe(port)
  if (!status.running) return false
  const message = describeMetro(status, port, root)
  if (!sameProject(status.projectRoot, root)) { ctx.log(`[rds] ${message}; Expo will offer another port for its own server`); return false }
  requireValue(port === METRO_DEFAULT_PORT, `${message}, but Expo can attach to Metro only on port ${METRO_DEFAULT_PORT}: stop it and start it on ${METRO_DEFAULT_PORT} (rds expo start --port ${METRO_DEFAULT_PORT})`)
  ctx.log(`[rds] ${message}; using it instead of starting another (expo run --no-bundler)`)
  return true
}

/**
 * Build, install and launch on one device or simulator with the local toolchain (`expo run:<platform>`). A Metro server of this app
 * that is already running (for example from `rds dev start`) is used instead of starting a second one on the same port.
 * `probe` answers whether Metro runs on a port; it is not asked in a dry run.
 */
export async function expoRun(ctx: Context, probe: MetroProbe | undefined = ctx.dryRun ? undefined : probeMetro) {
  const root = ctx.moduleRoot('expo'), platform = onePlatform(ctx, NATIVE)
  requireValue(platform !== 'ios' || process.platform === 'darwin' || ctx.dryRun, 'Running an iOS app requires macOS')
  const physical = ctx.boolean('physical')
  requireValue(!physical || platform === 'android', '--physical only selects Android devices; name an iOS device with --device')
  // Without a device Expo asks which one to use, which nobody can answer unattended.
  requireValue(ctx.interaction !== 'never' || ctx.flags.device || physical, 'Pass --device <name> with --non-interactive, or --physical on Android')
  const configuration = ctx.choice('configuration', ['debug', 'release'], 'debug')
  if (configuration === 'release') await ctx.guard(root, platform)
  // Chosen by rds before anything is built: the only connected phone (or the --device serial, checked), never an emulator.
  const target = physical ? await device(ctx) : ctx.flags.device ? ctx.string('device') : undefined
  await prepare(ctx)
  const port = metroPort(ctx), attach = await attachToMetro(ctx, root, port, probe)
  const args = [`run:${platform}`, ...(target ? ['--device', target] : [])]
  if (configuration === 'release') args.push(...(platform === 'android' ? ['--variant', 'release'] : ['--configuration', 'Release']))
  if (ctx.boolean('clean')) args.push('--no-build-cache')
  // Expo rejects --port together with --no-bundler. Without a server to attach to, run and start agree on the configured port.
  if (attach) args.push('--no-bundler')
  else if (ctx.flags.port !== undefined || expo(ctx).start?.port !== undefined) args.push('--port', String(port))
  await ctx.run('expo', args, { cwd: root, env: variables(ctx, [platform]), label: `Run ${platform} (${configuration})` })
}

/** Reports whether a Metro server answers on the Metro port and which project it serves; `--check` fails unless it is this app's. */
export async function expoStatus(ctx: Context, probe: MetroProbe | undefined = ctx.dryRun ? undefined : probeMetro) {
  const root = ctx.moduleRoot('expo'), port = metroPort(ctx)
  if (!probe) { ctx.log(`[plan] Would ask whether a Metro dev server answers on port ${port}`); return }
  const status = await probe(port), message = describeMetro(status, port, root)
  requireValue(!ctx.boolean('check') || status.running && sameProject(status.projectRoot, root), message)
  ctx.log(`[rds] ${message}`)
}

/**
 * Build an APK with the local toolchain and install it on a connected Android device: prebuild (managed workflow), the Gradle
 * assemble task, then `android install` (device selection, verification and `--launch` as there). `--configuration debug` (default) loads
 * its JavaScript from Metro; `release` embeds the bundle, so the app runs without the computer.
 */
export async function expoInstall(ctx: Context, probe: MetroProbe | undefined = ctx.dryRun ? undefined : probeMetro) {
  const config = expo(ctx), root = ctx.moduleRoot('expo')
  // Android only, so --platform may be left out; iOS devices go through `expo run`.
  requireValue((config.platforms ?? ALL).includes('android') && (ctx.flags.platform === undefined || ctx.string('platform') === 'android'), 'expo install installs an APK on Android (check expo.platforms); run iOS with "rds expo run --platform ios"')
  const configuration = ctx.choice('configuration', ['debug', 'release'], 'debug') as 'debug' | 'release'
  requireValue(!ctx.flags.format, '--format does not apply: an install always builds an APK')
  await ctx.guard(root, 'android')
  await prepare(ctx)
  if ((config.workflow ?? 'managed') === 'managed') await expoPrebuild(ctx, ['android'], true)
  await androidBuild(ctx, [], false, variables(ctx, ['android']), { configuration, format: 'apk' })
  await androidInstall(ctx, configuration)
  // A debug build fetches its JavaScript from Metro; with none running the app opens to a red screen.
  if (configuration === 'debug' && probe) {
    const port = metroPort(ctx), status = await probe(port)
    if (!status.running || !sameProject(status.projectRoot, root)) ctx.log(`[rds] Warning: ${describeMetro(status, port, root)}. This debug build loads its JavaScript from Metro: start it with "rds expo start", or install with --configuration release.`)
  }
}

/**
 * Release build. `eas`: EAS Build with the environment's build profile (`--local` builds on this machine with the EAS
 * toolchain). `local`: prebuild (managed workflow), then the Android module's Gradle build in `<root>/android`.
 */
export async function expoBuild(ctx: Context) {
  const config = expo(ctx), root = ctx.moduleRoot('expo'), platform = onePlatform(ctx, NATIVE)
  const provider = ctx.choice('provider', ['local', 'eas'], config.build?.provider ?? 'local')
  await ctx.guard(root, platform)
  await prepare(ctx)
  if (provider === 'eas') {
    requireValue(!ctx.flags.format && !ctx.flags.configuration, '--format and --configuration belong to local builds; EAS takes them from the build profile')
    const args = ['build', '--platform', platform, '--profile', easProfile(ctx, 'buildProfiles', 'profile'), ...easArgs(ctx), ...(ctx.boolean('local') ? ['--local'] : [])]
    if (ctx.flags.output) args.push('--output', outputPath(ctx.root, ctx.string('output')))
    await ctx.run('eas', args, { tool: 'eas', cwd: root, env: variables(ctx, [platform]), label: `EAS build ${platform}${ctx.boolean('local') ? ' (local)' : ''}` })
    return
  }
  requireValue(!ctx.boolean('local') && !ctx.flags.profile && !ctx.flags.output, '--local, --profile and --output belong to --provider eas')
  requireValue(platform === 'android', 'Local iOS release builds go through Xcode: run "rds expo prebuild --platform ios" and then "rds store upload-build --platform ios", or use --provider eas')
  if ((config.workflow ?? 'managed') === 'managed') await expoPrebuild(ctx, ['android'], true)
  // Gradle evaluates app.config.* again while bundling, so it needs the same app variant variables.
  return androidBuild(ctx, [], false, variables(ctx, ['android']))
}

/** Upload a store build with EAS Submit: `--artifact <file>`, or `--latest` for the newest EAS build of the profile. */
export async function expoSubmit(ctx: Context) {
  const root = ctx.moduleRoot('expo'), platform = onePlatform(ctx, NATIVE)
  requireValue(!!ctx.flags.artifact !== ctx.boolean('latest'), 'Choose the build with exactly one of --artifact <file> or --latest')
  await ctx.guard(root, platform)
  await prepare(ctx)
  const source = ctx.flags.artifact ? ['--path', inside(ctx.root, ctx.string('artifact'))] : ['--latest']
  if (ctx.flags.artifact) requireValue(ctx.dryRun || existsSync(source[1]!), 'The --artifact file does not exist')
  await ctx.run('eas', ['submit', '--platform', platform, '--profile', easProfile(ctx, 'submitProfiles', 'profile'), ...source, ...easArgs(ctx)], { tool: 'eas', cwd: root, env: variables(ctx, [platform]), label: `EAS submit ${platform}` })
}

/** Publish an over-the-air update (EAS Update) to the environment's channel. */
export async function expoUpdate(ctx: Context) {
  const root = ctx.moduleRoot('expo'), platforms = ctx.flags.platform === undefined ? expoPlatforms(ctx, NATIVE) : [onePlatform(ctx, NATIVE)]
  const message = ctx.string('message')
  requireValue(message.trim().length > 0, 'Describe the update with --message <text>')
  await ctx.guard(root)
  await prepare(ctx)
  const args = ['update', '--channel', easProfile(ctx, 'channels', 'channel'), '--message', message, '--platform', platforms.length === 1 ? platforms[0]! : 'all', ...easArgs(ctx)]
  await ctx.run('eas', args, { tool: 'eas', cwd: root, env: variables(ctx, platforms), label: `EAS update (${platforms.join(', ')})` })
}

/** The app.json fields rds owns. Dynamic `app.config.*` receives them as its `config` argument. */
export function syncAppJson(source: string, version: string, build: number, iosBump = false): string {
  const data = JSON.parse(source) as { expo?: Record<string, unknown> }
  requireValue(data && typeof data === 'object' && !Array.isArray(data), 'app.json must be an object')
  const app = (data.expo ??= {}) as { version?: unknown; ios?: { buildNumber?: unknown }; android?: { versionCode?: unknown } }
  requireValue(typeof app === 'object' && !Array.isArray(app), 'app.json expo must be an object')
  const ios = (app.ios ??= {}), android = (app.android ??= {})
  const current = ios.buildNumber === undefined ? 0 : Number(ios.buildNumber)
  requireValue(Number.isSafeInteger(current) && current >= 0, 'app.json expo.ios.buildNumber must be an integer string')
  app.version = version
  ios.buildNumber = String(Math.max(build, current) + (iosBump ? 1 : 0))
  android.versionCode = build
  const indent = /\r?\n([ \t]+)"/u.exec(source)?.[1] ?? '  '
  return `${JSON.stringify(data, null, indent)}\n`
}

/** Copy the package version and its derived build number into app.json; `--check` verifies, `--bump` raises the version first. */
export async function expoVersions(ctx: Context) {
  return ctx.boolean('check') ? writeExpoVersions(ctx) : withLock(ctx, 'expo versions', () => writeExpoVersions(ctx))
}
async function writeExpoVersions(ctx: Context) {
  const config = expo(ctx), root = ctx.moduleRoot('expo')
  const manifest = config.packageJson ?? join(config.root ?? '.', 'package.json'), bump = ctx.string('bump'), check = ctx.boolean('check')
  const platform = ctx.choice('platform', ['android', 'ios', 'all'], 'all'), iosBump = ctx.boolean('bump-build')
  requireValue(!check || (!bump && !iosBump), '--check cannot bump versions')
  requireValue(!iosBump || platform === 'ios', '--bump-build requires --platform ios (Android version codes always derive from the version)')
  if (!check) await ctx.guard(root)
  if (bump) {
    requireValue(['patch', 'minor', 'major'].includes(bump), '--bump must be patch, minor, or major')
    await bumpNpmVersion(ctx, manifest, bump, 'Bump app version')
  }
  if (ctx.dryRun) { ctx.log('[plan] Sync app.json version and build numbers'); return }
  const data = JSON.parse(await readFile(ctx.path(manifest), 'utf8')) as { version?: unknown }
  requireValue(typeof data.version === 'string', 'The version package.json needs a version')
  const { version, build } = nativeVersion(data.version)
  const appJson = inside(root, 'app.json')
  const source = existsSync(appJson) ? await readFile(appJson, 'utf8') : '{\n  "expo": {}\n}\n'
  await writeChanged(appJson, syncAppJson(source, version, build, iosBump), check, { text: true })
  ctx.log(`[rds] Version ${version}, build ${build}`)
}

/** Icons and splash images from one master (see `capacitor assets`), plus explicit copies. */
export async function expoAssets(ctx: Context) {
  const config = expo(ctx), root = ctx.moduleRoot('expo')
  requireValue(config.assets, 'Configure expo.assets first')
  await images(ctx, root, config.assets)
  await assetCopies(ctx, assetCopyPlan(root, config.assets, [], ctx.root))
}

/** Read-only health checks: SDK-compatible dependency versions, that the app config evaluates, and expo-doctor when installed. */
export async function expoCheck(ctx: Context) {
  const root = ctx.moduleRoot('expo'), env = variables(ctx, [])
  await ctx.run('expo', ['install', '--check'], { cwd: root, env, label: 'Expo dependency versions' })
  await ctx.run('expo', ['config', '--type', 'public', '--json'], { cwd: root, env, capture: true, label: 'Evaluate the app config' })
  if (installed(root, 'expo-doctor')) await ctx.run('expo-doctor', [], { cwd: root, env, label: 'Expo doctor' })
  else ctx.log(`${ctx.dryRun ? '[plan]' : '[rds]'} expo-doctor is not installed in the project; skipped`)
}

function installed(from: string, name: string): boolean {
  for (let directory = from; ; directory = dirname(directory)) {
    if (existsSync(join(directory, 'node_modules', name, 'package.json'))) return true
    if (dirname(directory) === directory) return false
  }
}

export async function expoCommand(ctx: Context, action: string) {
  switch (action) {
    case 'start': return expoStart(ctx)
    case 'export': return expoExport(ctx)
    case 'prebuild': return expoPrebuild(ctx)
    case 'run': return expoRun(ctx)
    case 'status': return expoStatus(ctx)
    case 'build': return expoBuild(ctx)
    case 'install': return expoInstall(ctx)
    case 'submit': return expoSubmit(ctx)
    case 'update': return expoUpdate(ctx)
    case 'versions': return expoVersions(ctx)
    case 'assets': return expoAssets(ctx)
    default: return expoCheck(ctx)
  }
}
