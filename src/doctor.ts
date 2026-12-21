// Read-only: are the tools and credential files the configured modules need present on this machine?
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { androidEnvironment, androidRoot } from './android.js'
import { androidSigningInputs } from './signing-inputs.js'
import { resolveExecutable, requireValue } from './runtime.js'
import { resolvePlatformio } from './platformio.js'
import { storeKeyFile } from './store.js'
import type { Context } from './context.js'

type Check = [string, () => Promise<string | void> | string | void]

export async function doctor(ctx: Context) {
  const config = ctx.config, checks: Check[] = []
  const output = async (command: string, args: string[], env?: NodeJS.ProcessEnv) => {
    const { stdout, stderr } = await ctx.run(command, args, { capture: true, label: `Run ${command}`, ...(env ? { env } : {}) })
    return `${stdout}\n${stderr}`.trim().split(/\r?\n/u)[0]
  }
  const local = (command: string, root: string) => checks.push([command, () => { resolveExecutable(command, [], root) }])
  checks.push(['node', () => { const [major, minor] = process.versions.node.split('.').map(Number); requireValue(major! > 22 || (major === 22 && minor! >= 18), 'Node 22.18 or newer is required'); return process.version }])
  checks.push(['git', () => output('git', ['--version'])])
  const platforms = config.capacitor?.platforms ?? config.expo?.platforms ?? []
  const android = config.android !== undefined || platforms.includes('android'), ios = platforms.includes('ios') || config.store?.iosId !== undefined
  if (config.vue) local('vite', ctx.moduleRoot('vue'))
  if (config.capacitor) local('cap', ctx.moduleRoot('capacitor'))
  if (config.expo) local('expo', ctx.moduleRoot('expo'))
  if (android) {
    checks.push(['JDK', () => { const env = androidEnvironment(ctx); return output(env.JAVA_HOME ? join(env.JAVA_HOME, 'bin', 'java') : 'java', ['-version'], env) }])
    checks.push(['Android SDK', () => { const env = androidEnvironment(ctx), sdk = env.ANDROID_SDK_ROOT ?? env.ANDROID_HOME; requireValue(sdk && existsSync(sdk), 'Set ANDROID_HOME or android.sdkRoot'); return sdk }])
    checks.push(['Gradle wrapper', () => { requireValue(existsSync(join(androidRoot(ctx), 'gradlew')), 'No gradlew in the Android project (run the native sync or prebuild first)') }])
    if (config.android?.signing) checks.push(['Android signing inputs', async () => { await androidSigningInputs(ctx) }])
  }
  if (ios && process.platform === 'darwin') checks.push(['Xcode', () => output('xcodebuild', ['-version'])])
  if (config.store) {
    // Ruby runs the Google Play and App Store lanes; a project that only has the Microsoft Store does not need it.
    if (config.store.androidId || config.store.iosId || !config.store.msstoreId) checks.push(['Ruby', async () => { const version = await output(process.env.STORE_RUBY ?? 'ruby', ['-e', 'print RUBY_VERSION']); requireValue(/^(?:3\.(?:[3-9]|\d{2,})\.|[4-9]\.)/u.test(version ?? ''), 'Ruby 3.3 or newer is required; configure STORE_RUBY'); return version }])
    for (const [platform, id] of [['android', config.store.androidId], ['ios', config.store.iosId]] as const) if (id) checks.push([`${platform === 'android' ? 'Google Play' : 'App Store Connect'} key`, async () => { await storeKeyFile(ctx, platform) }])
    // Only that the CLI runs: rds never signs in to Partner Center (rds store doctor --platform msstore reads the app).
    if (config.store.msstoreId) checks.push(['msstore CLI', () => output(process.env.STORE_MSSTORE || 'msstore', ['--version'])])
  }
  if (config.cloudflare) local('wrangler', ctx.path(Object.values(config.cloudflare.targets)[0]?.root ?? '.'))
  if (config.vscode) { local('vsce', ctx.moduleRoot('vscode')); local('ovsx', ctx.moduleRoot('vscode')) }
  if (config.electron) local('electron-builder', ctx.moduleRoot('electron'))
  if (config.platformio) checks.push(['PlatformIO', () => { const pio = resolvePlatformio(undefined, config.platformio?.coreDir); requireValue(pio, 'PlatformIO CLI was not found'); return output(pio, ['--version']) }])
  // A plan only names what would be checked.
  if (ctx.dryRun) { for (const [name] of checks) ctx.log(`[plan] Check ${name}`); return }
  let missing = 0
  for (const [name, check] of checks) {
    try { const detail = await check(); ctx.log(`ok      ${name}${detail ? `: ${detail}` : ''}`) }
    catch (error) { missing++; ctx.log(`missing ${name}: ${error instanceof Error ? error.message : 'unavailable'}`) }
  }
  requireValue(!missing, `${missing} of ${checks.length} checks failed`)
}
