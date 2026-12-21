import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir } from 'node:fs/promises'
import { dirname, join, relative, delimiter, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStoreMetadata } from '../support/store/metadata.mjs'
import { msstoreCommand, MSSTORE_ONLY_ACTIONS } from './store-msstore.js'
import { msstoreLocale } from './store-locales.js'
import { artifacts, androidMapping } from './android.js'
import { nativeVersion, plannedVersion } from './versions.js'
import { announceArtifact, forgetArtifact, recordArtifact, verifyArtifact } from './artifact.js'
import { withLock } from './lock.js'
import { androidSigningInputs, credentialFile } from './signing-inputs.js'
import { resolveBuildSettings } from './build-settings.js'
import { inside, outputPath, requireValue, writeChanged } from './runtime.js'
import type { Context } from './context.js'

const support = fileURLToPath(new URL('../support/store/', import.meta.url))
const cli = fileURLToPath(new URL('../bin/rds.mjs', import.meta.url))
export function storeCredentialPath(ctx: Context, filename: string): string {
  // Explicit exception for references passed to Fastlane, never output paths.
  // No key content is opened, copied or logged by configuration/dry-run.
  if ((ctx.config.store?.allowExternalCredentials || ctx.config.store?.requireExternalCredentials) && isAbsolute(filename)) return resolve(filename)
  return ctx.path(filename)
}
// The variables and default files (under the store root) that support/store/Fastfile also reads.
const storeKeys = {
  android: { name: 'playKey', variable: 'SUPPLY_JSON_KEY', file: 'fastlane/play-service-account.json', label: 'Google Play service account key' },
  ios: { name: 'appleKey', variable: 'APP_STORE_CONNECT_API_KEY_PATH', file: 'fastlane/app-store-connect-api-key.json', label: 'App Store Connect API key' },
} as const
type StorePlatform = keyof typeof storeKeys
const defaultKeyFile = (ctx: Context, platform: StorePlatform) => relative(ctx.root, join(ctx.moduleRoot('store'), storeKeys[platform].file)).replaceAll('\\', '/')
// store.<name>, else the environment variable, else the default file if it exists. All three obey the same containment rule.
function storeKey(ctx: Context, platform: StorePlatform): string | undefined {
  const { name, variable } = storeKeys[platform]
  const filename = ctx.config.store?.[name] || process.env[variable]
  if (filename) return storeCredentialPath(ctx, filename)
  const fallback = defaultKeyFile(ctx, platform)
  return existsSync(join(ctx.root, fallback)) ? storeCredentialPath(ctx, fallback) : undefined
}
const missingKey = (ctx: Context, platform: StorePlatform) => {
  const { name, variable, label } = storeKeys[platform]
  return `No ${label}: set store.${name} or ${variable}, or put the file at ${defaultKeyFile(ctx, platform)}`
}
export function storeSettings(ctx: Context) {
  const config = ctx.section('store'), root = ctx.moduleRoot('store')
  requireValue(config.locales?.length, 'Configure store.locales explicitly')
  const locales = config.locales.map(locale => typeof locale === 'string' ? { app: locale, play: locale, apple: locale, msstore: msstoreLocale({ ios: locale }) } : { app: locale.app, play: locale.android, apple: locale.ios, msstore: msstoreLocale(locale) })
  for (const locale of locales) for (const code of Object.values(locale)) requireValue(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/u.test(code), 'Invalid store locale')
  const picked = config.defaultLocales ?? { android: config.defaultLocale ?? locales[0]!.play, ios: config.defaultLocale ?? locales[0]!.apple }
  requireValue(locales.some(x => x.play === picked.android) && locales.some(x => x.apple === picked.ios), 'Store defaults must be configured locales')
  requireValue(new Set(locales.map(x => x.play)).size === locales.length && new Set(locales.map(x => x.apple)).size === locales.length && new Set(locales.map(x => x.msstore)).size === locales.length, 'Duplicate store locale folder')
  // The Microsoft Store default is the language whose App Store folder is the default, unless defaultLocales names one.
  const defaults = { ...picked, msstore: config.defaultLocales?.msstore ?? locales.find(x => x.apple === picked.ios)!.msstore }
  requireValue(locales.some(x => x.msstore === defaults.msstore), 'Store defaults must be configured locales')
  // The Store listing can cover fewer languages than the apps (store.msstoreLocales, app codes).
  const msstoreLocales = config.msstoreLocales ? config.msstoreLocales.map(code => { const found = locales.find(x => x.app === code); requireValue(found, `store.msstoreLocales names ${code}, which is not an app language of store.locales`); return found }) : locales
  requireValue(msstoreLocales.some(x => x.msstore === defaults.msstore), 'The Microsoft Store default language must be in store.msstoreLocales')
  const metadata = createStoreMetadata({ root: ctx.root, locales, msstoreLocales, defaults, msstore: Boolean(config.msstoreId), devices: config.iosDevices ?? { iphone: true, ipad: false, watch: false }, appLocales: config.appLocales, versionPackage: ctx.path(config.versionPackage ?? 'package.json'), log: ctx.log, safePath: (path: string) => outputPath(ctx.root, relative(ctx.root, path)) })
  return { config, root, locales, msstoreLocales, metadata, paths: metadata.createPaths(root) }
}
/** The configured store key as an existing file; with `store.requireExternalCredentials`, one outside the project. */
export async function storeKeyFile(ctx: Context, platform: StorePlatform): Promise<string> {
  const key = storeKey(ctx, platform)
  requireValue(key, missingKey(ctx, platform))
  return credentialFile(ctx, storeKeys[platform].label, key, ctx.config.store?.requireExternalCredentials === true)
}
async function checkStore(ctx: Context, platform: string, scope = ctx.string('scope', 'all'), strict = ctx.boolean('strict')) {
  const settings = storeSettings(ctx)
  const result = await settings.metadata.runCheck({ platform, scope, strict, 'all-locales': ctx.boolean('all-locales') }, settings.paths)
  result.print(); requireValue(!result.count('error'), 'Store metadata checks failed')
}
function rubyBinary(): string {
  if (process.env.STORE_RUBY) return process.env.STORE_RUBY
  if (process.platform === 'darwin') for (const prefix of ['/opt/homebrew', '/usr/local']) for (const formula of ['ruby@3.3', 'ruby']) {
    const path = join(prefix, 'opt', formula, 'bin/ruby'); if (existsSync(path)) return path
  }
  return 'ruby'
}
/** The archived .ipa: `--artifact`, else `store.ipa`, else release/ios/App.ipa. */
export function ipaPath(ctx: Context): string {
  return ctx.path(ctx.string('artifact') || (ctx.config.store?.ipa ?? 'release/ios/App.ipa').replaceAll('{env}', ctx.environment))
}
const CHANGING = ['archive', 'upload-build', 'run', 'submit', 'rollout', 'package']
export async function store(ctx: Context, action: string, forwarded: string[]) {
  // `manual` only writes a local file when it marks steps; reading and detecting need no lock.
  const changing = CHANGING.includes(action) || (action === 'manual' && Boolean(ctx.string('mark') || ctx.string('unmark')))
  return changing ? withLock(ctx, `store ${action}`, () => storeCommand(ctx, action, forwarded)) : storeCommand(ctx, action, forwarded)
}
async function storeCommand(ctx: Context, action: string, forwarded: string[], withMsstore = true) {
  const settings = storeSettings(ctx), { config, root, metadata, paths } = settings
  const platform = ctx.choice('platform', ['android', 'ios', 'msstore', 'all'], MSSTORE_ONLY_ACTIONS.includes(action) ? 'msstore' : action === 'check' || action === 'scaffold' || action === 'changelog' || action === 'verify' ? 'all' : 'android')
  // The Microsoft Store has no Fastlane lane: msstore runs here, with no Ruby, and only reads or changes what this action names.
  const msstore = () => msstoreCommand(ctx, action, settings)
  if (MSSTORE_ONLY_ACTIONS.includes(action) || (platform === 'msstore' && !['check', 'scaffold', 'changelog', 'export'].includes(action))) {
    requireValue(platform === 'msstore', `store ${action} works on the Microsoft Store only: use --platform msstore`)
    return msstore()
  }
  if (action === 'check') { if (!ctx.dryRun) await checkStore(ctx, platform); return }
  if (action === 'scaffold' || action === 'changelog') {
    if (!ctx.dryRun) {
      if (action === 'scaffold') await metadata.scaffold({ platform }, paths)
      else {
        const version = nativeVersion(JSON.parse(await readFile(ctx.path(config.versionPackage ?? 'package.json'), 'utf8')).version)
        await metadata.changelog({ 'version-code': ctx.string('version-code', String(version.build)), text: ctx.flags.text, force: ctx.boolean('force'), platform }, paths)
      }
    }
    return
  }
  if (action === 'export') {
    requireValue(platform !== 'all', 'CSV export needs one --platform')
    const columns = platform === 'android' ? ['title', 'short_description', 'full_description'] : platform === 'msstore' ? ['title', 'short_description', 'description', 'features', 'keywords', 'release_notes'] : ['name', 'subtitle', 'description', 'keywords', 'promotional_text']
    const required = platform === 'msstore' ? ['description'] : columns
    const extras = new Set<string>(), content: { code: string; fields: Record<string, string> }[] = []
    for (const locale of settings.locales) {
      const code = platform === 'android' ? locale.play : platform === 'msstore' ? locale.msstore : locale.apple
      if (!ctx.dryRun) {
        const directory = inside(root, `fastlane/metadata/${platform}/${code}`), fields: Record<string, string> = Object.create(null)
        for (const entry of await readdir(directory, { withFileTypes: true })) if (entry.isFile() && entry.name.endsWith('.txt')) {
          const key = entry.name.slice(0, -4); fields[key] = (await readFile(inside(directory, entry.name), 'utf8')).replace(/^\uFEFF/u, '').replace(/\r?\n$/u, '')
          if (!columns.includes(key)) extras.add(key)
        }
        requireValue(required.every(key => Object.hasOwn(fields, key)), 'Missing required CSV listing fields')
        content.push({ code, fields })
      }
    }
    columns.push(...[...extras].sort())
    const rows = [['locale', ...columns], ...content.map(({ code, fields }) => [code, ...columns.map(key => fields[key] ?? '')])]
    const csv = '\uFEFF' + rows.map(row => row.map(cell => `"${cell.replaceAll('"', '""')}"`).join(',')).join('\r\n') + '\r\n'
    if (!ctx.dryRun) await writeChanged(outputPath(root, ctx.string('output', `exports/${platform}.csv`)), csv)
    return
  }
  let args: string[], lanes: string[][] | undefined
  let scope = 'all', uploading = false
  if (action === 'archive') {
    requireValue(platform === 'ios', 'store archive builds the iOS .ipa; use --platform ios (Android bundles come from rds android build)')
    args = [platform, 'archive', ...(ctx.boolean('testflight-only') ? ['testflight_only:true'] : [])]
  } else if (action === 'preflight') {
    requireValue(platform !== 'all', 'Select one store platform')
    const bump = ctx.string('bump'), given = ctx.string('version-code')
    requireValue(!(bump && given), 'Use --bump or --version-code, not both')
    requireValue(!given || /^[1-9]\d{0,9}$/u.test(given), '--version-code must be a positive integer')
    requireValue(platform !== 'ios' || process.platform === 'darwin' || ctx.dryRun, 'Building a TestFlight IPA requires macOS/Xcode')
    if (platform === 'android' && ctx.config.android?.signing && !ctx.dryRun) await androidSigningInputs(ctx)
    if (!ctx.dryRun) await storeKeyFile(ctx, platform as StorePlatform)
    const planned = ctx.dryRun ? { version: '<version>', build: 0 } : await plannedVersion(ctx, platform as StorePlatform, bump)
    args = [platform, 'preflight', `version_code:${given || planned.build}`, `version:${planned.version}`]
  } else if (action === 'run') {
    requireValue(forwarded.length > 0, 'Use store run -- lanes or store run -- <android|ios> <lane>')
    if (forwarded[0] === 'lanes') requireValue(forwarded.length === 1, 'lanes takes no arguments')
    else {
      const lanes = forwarded[0] === 'android' ? ['listing', 'images', 'listing_with_images', 'internal', 'pull', 'doctor', 'verify'] : ['listing', 'screenshots', 'previews', 'listing_with_images', 'internal', 'pull', 'doctor', 'verify']
      requireValue(['android', 'ios'].includes(forwarded[0]!) && lanes.includes(forwarded[1]!), 'Unsupported shared Fastlane lane')
      for (const option of forwarded.slice(2)) requireValue(/^(track|version|version_code|status|groups|notes|age_rating|changelogs|validate|confirm|scope|commit|testflight_only):[^\r\n]+$/u.test(option), 'Unsupported Fastlane option; checks and Git safety cannot be bypassed')
      // Play releases are either a draft or rolled out completely to the internal track; partial rollouts and halts are not offered.
      for (const option of forwarded.slice(2)) requireValue(!option.startsWith('status:') || ['status:draft', 'status:completed'].includes(option), 'status must be draft or completed')
      requireValue(!forwarded.slice(2).some(x => x.startsWith('commit:')) || forwarded.slice(2).includes('commit:false') || forwarded.slice(2).includes('commit:true'), 'commit must be true or false')
      requireValue(forwarded[1] === 'verify' || !forwarded.slice(2).some(x => x.startsWith('scope:')), 'Only the verify lane takes scope')
      requireValue(forwarded.slice(2).filter(x => x.startsWith('testflight_only:')).every(x => x === 'testflight_only:true' || x === 'testflight_only:false'), 'testflight_only must be true or false')
      requireValue(!forwarded.slice(2).some(x => x.startsWith('testflight_only:')) || (forwarded[0] === 'ios' && forwarded[1] === 'internal'), 'testflight_only applies only to the iOS internal lane')
      requireValue(!(forwarded[0] === 'ios' && forwarded[1] === 'internal' && forwarded.slice(2).some(x => x.startsWith('validate:'))), 'TestFlight has no validation-only upload; use --dry-run')
      requireValue(ctx.interaction !== 'never' || !forwarded.slice(2).some(x => x.startsWith('confirm:') && !['confirm:false', 'confirm:no'].includes(x)), 'confirm:true waits for an answer; omit it with --non-interactive')
      uploading = !['pull', 'doctor', 'verify'].includes(forwarded[1]!)
      scope = forwarded[1] === 'listing' ? 'text' : ['images', 'screenshots', 'previews'].includes(forwarded[1]!) ? 'media' : 'all'
    }
    args = forwarded
  } else if (action === 'verify') {
    // Read-only comparison with the store drafts. The default (--platform all) covers every configured store.
    const only = ctx.choice('scope', ['text', 'media', 'all'], 'all')
    const configured = (name: StorePlatform) => Boolean((name === 'android' ? config.androidId : config.iosId) && storeKey(ctx, name))
    const platforms = platform === 'all' ? (['android', 'ios'] as const).filter(configured) : [platform]
    // A project with a Microsoft Store listing has it verified too (read-only). msstore runs first; a failure of either fails the command.
    if (platform === 'all' && withMsstore && config.msstoreId) {
      let failure: unknown
      try { await msstore() } catch (error) { failure = error }
      if (platforms.length) await storeCommand(ctx, action, forwarded, false).catch(error => { failure ??= error })
      if (failure) throw failure
      return
    }
    requireValue(platforms.length > 0, 'Configure store.androidId with a Google Play key, or store.iosId with an App Store Connect key (store.playKey / store.appleKey, their environment variables or default files)')
    if (platform === 'all') for (const name of ['android', 'ios'] as const) if (!platforms.includes(name)) ctx.log(`[rds] Skipping ${name}: not configured`)
    // Android release notes are compared for one version code: --version-code, else the one derived from the package version.
    let versionCode = ctx.string('version-code')
    requireValue(!versionCode || /^[1-9]\d{0,9}$/u.test(versionCode), '--version-code must be a positive integer')
    if (!versionCode && platforms.includes('android')) {
      try { versionCode = String(nativeVersion(JSON.parse(await readFile(ctx.path(config.versionPackage ?? 'package.json'), 'utf8')).version).build) } catch { versionCode = '' }
    }
    lanes = platforms.map(name => [name, 'verify', `scope:${only}`, ...(name === 'android' && versionCode ? [`version_code:${versionCode}`] : [])])
    args = lanes[0]!
  } else {
    requireValue(platform !== 'all', 'Select one store platform')
    if (action === 'upload-listing') {
      const only = ctx.choice('only', platform === 'android' ? ['text', 'images', 'all'] : ['text', 'screenshots', 'previews', 'all'], 'text')
      scope = only === 'text' ? 'text' : only === 'all' ? 'all' : 'media'
      const lane = only === 'text' ? 'listing' : only === 'all' ? 'listing_with_images' : only
      args = [platform, lane, ...(ctx.boolean('include-changelogs') ? ['changelogs:true'] : [])]; uploading = true
    } else if (action === 'upload-build') {
      requireValue(ctx.string('track', 'internal') === 'internal', 'Only internal testing uploads are implemented')
      requireValue(platform !== 'ios' || process.platform === 'darwin' || ctx.dryRun, 'Building a TestFlight IPA requires macOS/Xcode')
      args = [platform, 'internal', `status:${ctx.choice('status', ['draft', 'completed'], 'completed')}`]
      if (ctx.flags.groups) args.push(`groups:${ctx.string('groups')}`)
      // Opt in: the build is exported for internal TestFlight testing only, so it can never be chosen for an App Store release.
      if (ctx.boolean('testflight-only')) { requireValue(platform === 'ios', '--testflight-only applies only to --platform ios'); args.push('testflight_only:true') }
      uploading = true
    } else args = [platform, action]
  }
  const chosen = args[0] === 'lanes' ? platform : args[0]!
  // Only a platform this run works on looks beyond the config, so another store's variable cannot block it.
  const active = lanes ? lanes.map(lane => lane[0]) : args[0] === 'lanes' ? [] : [chosen]
  const keyFor = (name: StorePlatform) => {
    const configured = config[storeKeys[name].name]
    return active.includes(name) ? storeKey(ctx, name) : configured ? storeCredentialPath(ctx, configured) : undefined
  }
  const playKey = keyFor('android'), appleKey = keyFor('ios')
  const build = args[1] === 'internal', testflightOnly = args.includes('testflight_only:true')
  const artifact = !(build || args[1] === 'archive') ? undefined : chosen === 'ios' ? ipaPath(ctx) : ctx.string('artifact') ? ctx.path(ctx.string('artifact')) : artifacts(ctx, 'release', 'aab')
  // An iOS upload without --artifact archives first, then uploads exactly what that produced.
  const archiving = chosen === 'ios' && (args[1] === 'archive' || (build && !ctx.string('artifact')))
  if (build && chosen === 'ios') requireValue(process.platform === 'darwin' || ctx.dryRun, 'Uploading to TestFlight requires macOS')
  if (archiving) requireValue(process.platform === 'darwin' || ctx.dryRun, 'Building a TestFlight IPA requires macOS/Xcode')
  if (args[1] === 'archive') await ctx.guard(root)
  if (uploading) { await ctx.guard(root); if (!ctx.dryRun && args[1] !== 'internal') await checkStore(ctx, chosen, scope, true); await ctx.hooks(config.hooks?.beforeUpload, ctx.root, chosen) }
  if (chosen === 'ios' && args[0] !== 'lanes') { requireValue(config.iosId, 'Configure store.iosId'); requireValue(appleKey || args[1] === 'archive', missingKey(ctx, 'ios')) }
  if (chosen === 'android' && args[0] !== 'lanes') { requireValue(config.androidId, 'Configure store.androidId'); requireValue(playKey, missingKey(ctx, 'android')) }
  if (config.requireExternalCredentials && !ctx.dryRun && args[0] !== 'lanes') for (const lane of lanes ?? [args]) {
    const name = lane[0] as StorePlatform, key = name === 'android' ? playKey : appleKey
    if (key) await credentialFile(ctx, storeKeys[name].label, key, true)
  }
  const cache = outputPath(ctx.root, '.rds/store'), wrapper = outputPath(ctx.root, '.rds/store/fastlane/Fastfile')
  if (!ctx.dryRun) { await mkdir(dirname(wrapper), { recursive: true }); await writeChanged(wrapper, `import ${JSON.stringify(join(support, 'Fastfile'))}\n`) }
  const ruby = rubyBinary(), selected = ruby === 'ruby' ? undefined : dirname(ruby)
  const env: NodeJS.ProcessEnv = {
    BUNDLE_GEMFILE: join(support, 'Gemfile'), BUNDLE_PATH: outputPath(ctx.root, '.rds/gems'), BUNDLE_FROZEN: 'true',
    FASTLANE_SKIP_UPDATE_CHECK: '1', FASTLANE_OPT_OUT_USAGE: '1', FASTLANE_OPT_OUT_CRASH_REPORTING: '1',
    LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8',
    RDS_STORE_ROOT: root, RDS_STORE_SUPPORT: support, RDS_PROJECT_ROOT: ctx.root, RDS_CLI_ENTRY: cli, RDS_NODE: process.execPath,
    RDS_CHECK_ARGS: JSON.stringify(['--cwd', ctx.root, ...(ctx.flags.config ? ['--config', ctx.path(ctx.string('config'))] : [])]),
    RDS_IOS_ID: config.iosId, RDS_IOS_SCHEME: config.iosScheme ?? 'App',
    // Project-chosen Xcode settings for this kind of build: the `all` list, then `testflight-only` or `release`.
    RDS_IOS_BUILD_SETTINGS: JSON.stringify(resolveBuildSettings(ctx.config, 'ios', [args.includes('testflight_only:true') ? 'testflight-only' : 'release'])),
    RDS_DEFAULT_IOS_LOCALE: config.defaultLocales?.ios ?? config.defaultLocale ?? settings.locales[0]!.apple,
    RDS_IOS_PROJECT: ctx.path(config.iosProject ?? join(ctx.config.capacitor?.root ?? '.', 'ios/App/App.xcodeproj')),
    RDS_ANDROID_AAB: chosen === 'android' && artifact ? artifact : artifacts(ctx, 'release', 'aab'), RDS_ANDROID_MAPPING: androidMapping(ctx), RDS_IOS_IPA: ipaPath(ctx),
    ...(playKey ? { SUPPLY_JSON_KEY: playKey } : {}), ...(appleKey ? { APP_STORE_CONNECT_API_KEY_PATH: appleKey } : {}),
    ...(config.androidId ? { SUPPLY_PACKAGE_NAME: config.androidId } : {}), ...(selected ? { PATH: selected + delimiter + (process.env.PATH ?? '') } : {})
  }
  const version = await ctx.run(ruby, ['-e', 'print RUBY_VERSION'], { cwd: ctx.root, capture: true, env, label: 'Ruby version preflight' })
  if (!ctx.dryRun) requireValue(/^(?:3\.(?:[3-9]|\d{2,})\.|[4-9]\.)/u.test(version.stdout), 'Fastlane requires Ruby 3.3 or newer; configure STORE_RUBY')
  try { await ctx.run(ruby, ['-S', 'bundle', 'check'], { cwd: cache, env, capture: true, label: 'Check pinned Fastlane gems' }) }
  catch { await ctx.run(ruby, ['-S', 'bundle', 'install'], { cwd: cache, env, label: 'Install pinned Fastlane gems' }) }
  // Several lanes (verify on every store) all run so that one store's difference does not hide the other's.
  const fastlane = (lane: string[], label = 'Run shared Fastlane lane') => ctx.run(ruby, ['-S', 'bundle', 'exec', 'fastlane', ...lane], { cwd: cache, env, label, tool: 'fastlane' })
  if (archiving) {
    await forgetArtifact(ctx, artifact!)
    await fastlane([chosen, 'archive', ...args.slice(2).filter(option => option.startsWith('testflight_only:'))], 'Archive the iOS app')
    requireValue(ctx.dryRun || existsSync(artifact!), 'Xcode completed without producing the configured .ipa')
    await recordArtifact(ctx, artifact!, { platform: 'ios', configuration: 'release', testflightOnly })
    if (args[1] === 'archive') { await announceArtifact(artifact!); ctx.log(`${ctx.dryRun ? '[plan]' : '[rds]'} Artifact: ${artifact}`); return }
  }
  if (build) {
    await ctx.hooks(config.hooks?.verifyArtifact, ctx.root, chosen, {}, { artifact: artifact! })
    // Last, so a hook cannot swap the file between its check and the upload.
    if (!ctx.dryRun) await verifyArtifact(ctx, artifact!, { platform: chosen, testflightOnly })
  }
  const failed: string[] = []
  for (const lane of lanes ?? [args]) {
    try { await fastlane(lane) }
    catch (error) { if (!lanes || lanes.length === 1) throw error; failed.push(lane[0]!) }
  }
  requireValue(!failed.length, `Store verification failed for: ${failed.join(', ')}`)
  // Runs only once the store accepted a build; `commit:false` and a validation-only run opt out. rds itself never touches Git.
  if (args[1] === 'internal' && !args.includes('commit:false') && !args.includes('validate:true')) await ctx.hooks(config.hooks?.afterBuildUpload, ctx.root, chosen)
}

