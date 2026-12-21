import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { requireValue } from './runtime.js'
import { validateMedia } from './media-catalog.js'
import { validateBuildSettings } from './build-settings.js'
import { validateAppLinks } from './app-links.js'
import { validateVendor } from './vendor.js'
import { validateLocaleRegistration } from './locale-registration.js'
import { validateRelease } from './release.js'
import { validateArtifactChecks } from './artifact-check.js'
import { validateSeo } from './seo-rules.js'
import { validateR2Setting } from './cloudflare-r2.js'
import { validateZoneSetting } from './cloudflare-zone.js'
import { validateBundles } from './bundle.js'
import { hostingerCrons, validateHostingerSsh } from './hostinger.js'
import { SECRET_PATTERN, SECRET_TOOLS } from './secret-scope.js'
import { SIGNING_FIELDS } from './signing-inputs.js'
import type { Config, Command } from './types.js'

export function defineConfig(config: Config): Config { return validateConfig(config) }
export function validateConfig(value: unknown): Config {
  requireValue(value && typeof value === 'object' && !Array.isArray(value), 'Configuration must be an object')
  const data = value as Record<string, unknown>
  requireValue(data.version === 1, 'Configuration version must be 1')
  const allowed = ['version', 'output', 'production', 'vue', 'expo', 'capacitor', 'android', 'store', 'electron', 'swift', 'vscode', 'cloudflare', 'browser', 'dev', 'wait', 'prepare', 'env', 'prisma', 'bunny', 'platformio', 'buildSettings', 'media', 'hostinger', 'defaultEnvironment', 'appLinks', 'vendor', 'protectedEnv', 'release', 'artifactChecks', 'bundles', 'seo']
  for (const [key, section] of Object.entries(data)) {
    requireValue(allowed.includes(key), `Unknown configuration section: ${key}`)
    if (key !== 'version' && key !== 'defaultEnvironment') requireValue(section && typeof section === 'object' && !Array.isArray(section), `Invalid ${key} configuration`)
  }
  const fields: Record<string, string[]> = {
    output: ['banners'],
    production: ['environments', 'verify'], vue: ['root', 'typecheck', 'modes'],
    expo: ['root', 'platforms', 'environment', 'environmentByPlatform', 'prepare', 'prepareByEnv', 'prebuildInputs', 'workflow', 'packageJson', 'start', 'export', 'build', 'eas', 'assets'],
    capacitor: ['root', 'packageJson', 'platforms', 'androidProject', 'iosProject', 'assets', 'locales', 'live', 'screenshots', 'prepare', 'prepareByEnv', 'build', 'buildByPlatform', 'environment', 'environmentByPlatform', 'afterBuild', 'afterSync', 'verify', 'androidModules', 'localeRegistration'],
    android: ['root', 'appId', 'appIdByEnv', 'module', 'apk', 'aab', 'mapping', 'javaHome', 'sdkRoot', 'signing'],
    store: ['root', 'locales', 'appLocales', 'defaultLocale', 'defaultLocales', 'iosDevices', 'androidId', 'iosId', 'appleKey', 'playKey', 'allowExternalCredentials', 'iosProject', 'iosScheme', 'hooks', 'versionPackage', 'requireExternalCredentials', 'ipa', 'msstoreId', 'msstoreLocales', 'msstorePackage', 'msstoreRoute', 'msstorePwa', 'msstoreIdentity'],
    electron: ['root', 'artifactName', 'url', 'start', 'assets', 'output', 'builderConfig', 'notaryProfile', 'prepare'],
    swift: ['root', 'executable', 'plist', 'resources', 'entitlements', 'output', 'identity', 'icon', 'iconOutput'],
    vscode: ['root', 'prepare', 'noDependencies', 'output'], cloudflare: ['targets', 'credentialsFile'], hostinger: ['targets', 'credentialsFile'], browser: ['root', 'directory', 'output', 'prepare'],
    dev: ['root', 'processes', 'prepare'], prepare: ['steps', 'profiles'], wait: ['targets'], env: ['directory', 'module', 'environments', 'autoCreate', 'hints', 'allowExternalFiles'], prisma: ['root', 'envFile', 'variable', 'hostingerTarget'], bunny: ['update'], platformio: ['root', 'coreDir'], buildSettings: ['android', 'ios'], vendor: ['root', 'lockFile', 'maxBytes', 'maxExtractedBytes', 'files']
  }
  if (data.defaultEnvironment !== undefined) requireValue(typeof data.defaultEnvironment === 'string' && /^[a-zA-Z][\w-]*$/u.test(data.defaultEnvironment), 'defaultEnvironment must be an environment name')
  const keys = (entry: unknown, allowed: string[], label: string) => {
    if (entry === undefined) return
    requireValue(entry !== null && typeof entry === 'object' && !Array.isArray(entry), `${label} must be an object`)
    for (const key of Object.keys(entry)) requireValue(allowed.includes(key), `Unknown ${label} field: ${key}`)
  }
  for (const [key, allowed] of Object.entries(fields)) keys(data[key], allowed, key)
  const hookList = (value: unknown) => { if (value === undefined) return; requireValue(Array.isArray(value), 'Hooks must be arrays of argv commands'); value.forEach(validateCommand) }
  for (const section of Object.values(data)) if (section && typeof section === 'object' && 'root' in section) requireValue(typeof section.root === 'string' && !!section.root, 'Module root must be a non-empty string')
  const config = data as unknown as Config
  if (config.capacitor?.packageJson !== undefined) requireValue(typeof config.capacitor.packageJson === 'string' && config.capacitor.packageJson.length > 0 && !config.capacitor.packageJson.includes('\0'), 'capacitor.packageJson must be a non-empty path')
  if (config.store?.allowExternalCredentials !== undefined) requireValue(typeof config.store.allowExternalCredentials === 'boolean', 'store.allowExternalCredentials must be a boolean')
  for (const name of ['playKey', 'appleKey'] as const) {
    const value = config.store?.[name]
    if (value !== undefined) requireValue(typeof value === 'string' && value.length > 0 && !value.includes('\0'), `store.${name} must be a non-empty filename`)
  }
  if (config.output?.banners !== undefined) requireValue(typeof config.output.banners === 'boolean', 'output.banners must be a boolean')
  validateExpo(config.expo, keys, hookList)
  keys(config.capacitor?.buildByPlatform, ['android', 'ios'], 'buildByPlatform')
  keys(config.capacitor?.environmentByPlatform, ['android', 'ios'], 'environmentByPlatform')
  keys(config.capacitor?.live, ['host', 'port', 'https', 'ca', 'timeout', 'reuseServer'], 'capacitor.live')
  if (config.capacitor?.live?.reuseServer !== undefined) requireValue(typeof config.capacitor.live.reuseServer === 'boolean', 'capacitor.live.reuseServer must be a boolean')
  keys(config.capacitor?.screenshots, ['output', 'sizes'], 'capacitor.screenshots')
  if (config.capacitor?.androidModules !== undefined) {
    requireValue(Array.isArray(config.capacitor.androidModules) && config.capacitor.androidModules.length > 0, 'capacitor.androidModules must be a non-empty array')
    for (const module of config.capacitor.androidModules) {
      keys(module, ['project', 'versionCodeOffset'], 'capacitor.androidModules entry')
      requireValue(typeof module.project === 'string' && module.project.length > 0 && !module.project.includes('\0'), 'capacitor.androidModules project must be a non-empty build.gradle path')
      if (module.versionCodeOffset !== undefined) requireValue(Number.isSafeInteger(module.versionCodeOffset) && module.versionCodeOffset >= 0, 'capacitor.androidModules versionCodeOffset must be a non-negative integer')
    }
  }
  keys(config.store?.hooks, ['beforeUpload', 'verifyArtifact', 'afterBuildUpload'], 'store.hooks')
  hookList(config.store?.hooks?.verifyArtifact)
  if (config.store?.requireExternalCredentials !== undefined) requireValue(typeof config.store.requireExternalCredentials === 'boolean', 'store.requireExternalCredentials must be a boolean')
  if (config.store?.ipa !== undefined) requireValue(typeof config.store.ipa === 'string' && /\.ipa$/u.test(config.store.ipa) && !config.store.ipa.includes('\0'), 'store.ipa must be a path ending in .ipa')
  if (config.store?.msstoreId !== undefined) requireValue(typeof config.store.msstoreId === 'string' && /^[0-9A-Za-z]{12}$/u.test(config.store.msstoreId), 'store.msstoreId must be the 12-character Microsoft Store product ID of a packaged (MSIX) app')
  if (config.store?.msstoreLocales !== undefined) requireValue(Array.isArray(config.store.msstoreLocales) && config.store.msstoreLocales.length > 0 && config.store.msstoreLocales.every(code => typeof code === 'string' && code.length > 0) && new Set(config.store.msstoreLocales).size === config.store.msstoreLocales.length, 'store.msstoreLocales must be a list of distinct app language codes from store.locales')
  if (config.store?.msstorePackage !== undefined) requireValue(typeof config.store.msstorePackage === 'string' && /\.(?:msix|msixbundle|msixupload|appx)$/iu.test(config.store.msstorePackage) && !config.store.msstorePackage.includes('\0'), 'store.msstorePackage must be a path ending in .msix, .msixbundle, .msixupload or .appx (the msstore CLI accepts no other package)')
  if (config.store?.msstoreRoute !== undefined) requireValue(['electron-appx', 'electron-msix', 'pwa'].includes(config.store.msstoreRoute), 'store.msstoreRoute must be electron-appx, electron-msix or pwa')
  if (config.store?.msstorePwa !== undefined) {
    keys(config.store.msstorePwa, ['url', 'publisherDisplayName', 'output'], 'store.msstorePwa')
    const pwa = config.store.msstorePwa
    let url: URL | undefined
    try { url = new URL(pwa.url) } catch { url = undefined }
    requireValue(url && url.protocol === 'https:' && !url.username && !url.password && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'store.msstorePwa.url must be the public HTTPS URL of the deployed PWA (PWABuilder fetches it; it cannot reach localhost)')
    for (const field of ['publisherDisplayName', 'output'] as const) if (pwa[field] !== undefined) requireValue(typeof pwa[field] === 'string' && pwa[field]!.length > 0 && !pwa[field]!.includes('\0'), `store.msstorePwa.${field} must be a non-empty string`)
  }
  if (config.store?.msstoreRoute === 'pwa') requireValue(config.store.msstorePwa, 'store.msstoreRoute pwa needs store.msstorePwa.url')
  if (config.store?.msstoreIdentity !== undefined) {
    keys(config.store.msstoreIdentity, ['name', 'publisher'], 'store.msstoreIdentity')
    requireValue(typeof config.store.msstoreIdentity.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9.-]{2,49}$/u.test(config.store.msstoreIdentity.name), 'store.msstoreIdentity.name must be the package identity name from Partner Center')
    requireValue(typeof config.store.msstoreIdentity.publisher === 'string' && /^CN=\S.*$/u.test(config.store.msstoreIdentity.publisher), 'store.msstoreIdentity.publisher must be the publisher from Partner Center, starting with CN=')
  }
  for (const [pattern, tools] of Object.entries(config.protectedEnv ?? {})) {
    requireValue(SECRET_PATTERN.test(pattern), 'protectedEnv keys are variable names or prefixes ending in *')
    requireValue(Array.isArray(tools) && tools.every(tool => (SECRET_TOOLS as readonly string[]).includes(tool)), `protectedEnv.${pattern} lists the tools that may receive it: ${SECRET_TOOLS.join(', ')}`)
  }
  if (config.android?.signing !== undefined) {
    const signing = config.android.signing
    keys(signing, ['variables', 'propertiesFile', 'requireExternal'], 'android.signing')
    keys(signing.variables, [...SIGNING_FIELDS], 'android.signing.variables')
    requireValue(signing.variables && SIGNING_FIELDS.every(field => /^[A-Za-z_]\w*$/u.test(signing.variables[field] ?? '')), `android.signing.variables needs ${SIGNING_FIELDS.join(', ')}`)
    if (signing.propertiesFile !== undefined) requireValue(typeof signing.propertiesFile === 'string' && signing.propertiesFile.length > 0 && !signing.propertiesFile.includes('\0'), 'android.signing.propertiesFile must be a path')
    if (signing.requireExternal !== undefined) requireValue(typeof signing.requireExternal === 'boolean', 'android.signing.requireExternal must be a boolean')
  }
  validateRelease(config.release)
  validateArtifactChecks(config.artifactChecks)
  if (config.seo !== undefined) validateSeo(config.seo)
  if (config.appLinks !== undefined) validateAppLinks(config.appLinks)
  if (config.capacitor?.localeRegistration !== undefined) validateLocaleRegistration(config.capacitor.localeRegistration)
  for (const assets of [config.capacitor?.assets, config.electron?.assets, config.expo?.assets]) {
    if (assets?.copies === undefined) continue
    requireValue(Array.isArray(assets.copies), 'assets.copies must be an array')
    for (const copy of assets.copies) {
      keys(copy, ['source', 'path', 'normalize'], 'asset copy')
      requireValue([copy?.source, copy?.path].every(value => typeof value === 'string' && value.length > 0 && !value.includes('\0')), 'Each asset copy needs a source and a destination path')
      requireValue(copy.normalize === undefined || copy.normalize === 'png', 'Asset copy normalize must be png')
    }
  }
  validateBuildSettings(config.buildSettings)
  keys(config.store?.iosDevices, ['iphone', 'ipad', 'watch'], 'store.iosDevices')
  if (config.production?.environments) requireValue(Array.isArray(config.production.environments) && config.production.environments.length > 0 && config.production.environments.every(x => typeof x === 'string' && x.length), 'production.environments must be a non-empty string array')
  const cloudflareFields = ['kind', 'root', 'config', 'directory', 'projectName', 'accountId', 'domains', 'secretsFile', 'secretNames', 'secretGroups', 'commitDirty', 'branch', 'wranglerEnv', 'prepare', 'zoneId', 'wwwRedirect', 'redirectRef', 'd1Database', 'd1Seed', 'typesFile', 'secretsModule', 'bucket', 'jurisdiction', 'locationHint', 'cors', 'lifecycle', 'credentials', 'records', 'cacheRules', 'redirectRules', 'headerRules', 'wafCustomRules', 'rateLimitRules', 'plan', 'settings']
  const hostingerFields = ['bundle', 'domain', 'username', 'directory', 'envFile', 'excludeEnv', 'databaseVariable', 'nodeVersion', 'entryFile', 'buildScript', 'ssh', 'cron']
  for (const [provider, fields] of [[config.cloudflare, cloudflareFields], [config.hostinger, hostingerFields]] as const) {
    if (!provider) continue
    requireValue(provider.targets && typeof provider.targets === 'object' && !Array.isArray(provider.targets), 'Provider targets must be an object')
    if (provider.credentialsFile !== undefined) requireValue(typeof provider.credentialsFile === 'string' && provider.credentialsFile.length > 0, 'credentialsFile must be a non-empty filename')
    for (const target of Object.values(provider.targets)) {
      keys(target, [...fields, 'environments'], 'provider target')
      if (target.environments !== undefined) requireValue(target.environments && typeof target.environments === 'object' && !Array.isArray(target.environments), 'Target environments must be an object')
      for (const [environment, override] of Object.entries(target.environments ?? {})) {
        requireValue(/^[a-zA-Z][\w-]*$/u.test(environment), 'Invalid target environment')
        keys(override, [...fields], 'provider environment')
      }
      for (const settings of [target, ...Object.values(target.environments ?? {})]) {
        for (const [key, value] of Object.entries(settings)) {
          if (key === 'environments') continue
          if (key === 'prepare') { hookList(value); continue }
          if (provider === config.cloudflare && key === 'kind') { requireValue(['worker', 'pages', 'r2', 'zone'].includes(value as string), 'Cloudflare target kind must be worker, pages, r2 or zone'); continue }
          if (provider === config.cloudflare && validateR2Setting(key, value)) continue
          if (provider === config.cloudflare && validateZoneSetting(key, value)) continue
          if (key === 'branch') { requireValue(typeof value === 'string' && /^[\w][\w./-]*$/u.test(value), 'Pages branch must be a branch name'); continue }
          if (key === 'wranglerEnv') { requireValue(value === false || (typeof value === 'string' && /^[a-zA-Z][\w-]*$/u.test(value)), 'wranglerEnv must be an environment name or false'); continue }
          if (key === 'commitDirty') { requireValue(typeof value === 'boolean', 'commitDirty must be a boolean'); continue }
          if (key === 'wwwRedirect') { requireValue(typeof value === 'boolean', 'wwwRedirect must be a boolean'); continue }
          if (key === 'zoneId') { requireValue(typeof value === 'string' && /^[a-fA-F0-9]{32}$/u.test(value), 'zoneId must be a 32-character hexadecimal zone ID'); continue }
          if (key === 'redirectRef') { requireValue(typeof value === 'string' && /^[A-Za-z0-9_]{1,50}$/u.test(value), 'redirectRef must be letters, digits and underscores'); continue }
          if (key === 'd1Database') { requireValue(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(value), 'd1Database must be a database name'); continue }
          if (key === 'secretGroups') {
            requireValue(value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0, 'secretGroups must map group names to secret names')
            for (const [group, names] of Object.entries(value as Record<string, unknown>)) {
              requireValue(/^[a-z][a-z0-9-]*$/u.test(group), 'A secret group name is lowercase letters, digits and hyphens')
              requireValue(Array.isArray(names) && names.length > 0 && names.every(x => typeof x === 'string' && /^[A-Z][A-Z0-9_]*$/u.test(x)), 'secretGroups.' + group + ' must be a list of secret names')
            }
            continue
          }
          if (['domains', 'excludeEnv', 'secretNames'].includes(key)) { requireValue(Array.isArray(value) && value.every(x => typeof x === 'string' && x.length), key + ' must be a string array'); continue }
          if (key === 'nodeVersion') { requireValue([22, 24].includes(value as number), 'Hostinger nodeVersion must be 22 or 24'); continue }
          if (key === 'cron') { hostingerCrons(value); continue }
          if (key === 'ssh') { validateHostingerSsh(value); continue }
          if (key === 'buildScript' && provider === config.hostinger) { requireValue(value === false || (typeof value === 'string' && value.length > 0), 'Hostinger buildScript must be a script name or false'); continue }
          requireValue(typeof value === 'string' && value.length > 0 && !value.includes('\0'), key + ' must be a non-empty string')
        }
      }
    }
  }
  validateVendor(config.vendor)
  validateBundles(config.bundles)
  if (config.electron?.artifactName !== undefined) {
    const name = config.electron.artifactName
    const template = (value: unknown) => requireValue(typeof value === 'string' && value.length > 0 && !/[\\/\0\r\n]/u.test(value), 'electron.artifactName must be a file name template without slashes')
    const each = (value: unknown, label: string) => {
      if (typeof value === 'string') { template(value); return }
      keys(value, ['arm64', 'x64'], label)
      requireValue(Object.keys(value as object).length > 0, label + ' needs a template per architecture')
      Object.values(value as object).forEach(template)
    }
    const scoped = typeof name === 'object' && name !== null && ['mac', 'windows', 'linux'].some(platform => platform in name)
    if (scoped) {
      keys(name, ['mac', 'windows', 'linux'], 'electron.artifactName')
      for (const [platform, value] of Object.entries(name)) each(value, 'electron.artifactName.' + platform)
    } else each(name, 'electron.artifactName')
  }
  keys(config.env?.hints, ['template', 'generate'], 'env.hints')
  if (config.dev) {
    requireValue(Array.isArray(config.dev.processes) && config.dev.processes.length > 0, 'dev.processes must be a non-empty array')
    const names = new Set<string>()
    for (const entry of config.dev.processes) {
      keys(entry, ['name', 'command', 'root', 'environment', 'optional'], 'dev process')
      requireValue(typeof entry.name === 'string' && /^[\w.-]+$/u.test(entry.name) && !names.has(entry.name), 'dev process names must be unique and use letters, digits, dot, dash or underscore')
      names.add(entry.name); validateCommand(entry.command)
      if (entry.root !== undefined) requireValue(typeof entry.root === 'string' && entry.root.length > 0, 'dev process root must be a non-empty string')
      if (entry.optional !== undefined) requireValue(typeof entry.optional === 'boolean', 'dev process optional must be a boolean')
    }
  }
  if (config.prepare) {
    requireValue(config.prepare.steps && typeof config.prepare.steps === 'object' && !Array.isArray(config.prepare.steps), 'prepare.steps must be an object')
    requireValue(config.prepare.profiles && typeof config.prepare.profiles === 'object' && !Array.isArray(config.prepare.profiles) && Object.keys(config.prepare.profiles).length > 0, 'prepare.profiles must be a non-empty object')
    for (const [name, step] of Object.entries(config.prepare.steps)) {
      requireValue(/^[\w.-]+$/u.test(name), 'prepare step names use letters, digits, dot, dash or underscore')
      keys(step, ['command', 'root', 'environment', 'label', 'inputs', 'creates', 'verbose'], 'prepare step')
      validateCommand(step.command)
      if (step.root !== undefined) requireValue(typeof step.root === 'string' && step.root.length > 0, 'prepare step root must be a non-empty string')
      if (step.label !== undefined) requireValue(typeof step.label === 'string' && step.label.length > 0, 'prepare step label must be a non-empty string')
      if (step.verbose !== undefined) requireValue(typeof step.verbose === 'boolean', 'prepare step verbose must be a boolean')
      for (const field of ['inputs', 'creates'] as const) if (step[field] !== undefined) requireValue(Array.isArray(step[field]) && step[field].every(path => typeof path === 'string' && path.length > 0), `prepare step ${field} must be an array of non-empty strings`)
    }
    for (const [name, profile] of Object.entries(config.prepare.profiles)) {
      requireValue(/^[\w.-]+$/u.test(name) && Array.isArray(profile) && profile.length > 0, `prepare profile ${name} must be a non-empty array of step names`)
      for (const entry of profile) for (const stepName of typeof entry === 'string' ? [entry] : Array.isArray(entry) && entry.length > 0 ? entry : [undefined]) requireValue(typeof stepName === 'string' && Object.hasOwn(config.prepare.steps, stepName), `prepare profile ${name} names an unknown step: ${String(stepName)}`)
    }
  }
  if (config.dev?.prepare !== undefined) requireValue(typeof config.dev.prepare === 'string' && config.prepare && Object.hasOwn(config.prepare.profiles, config.dev.prepare), 'dev.prepare must name a prepare profile')
  if (config.wait) requireValue(config.wait.targets && typeof config.wait.targets === 'object' && !Array.isArray(config.wait.targets), 'wait.targets must be an object')
  for (const target of Object.values(config.wait?.targets ?? {})) {
    keys(target, ['host', 'port', 'url', 'variable', 'envFile', 'timeout', 'hint', 'status', 'marker', 'start'], 'wait target')
    if (target.start !== undefined) validateCommand(target.start)
    requireValue(!!(target.url || target.variable || (target.host && target.port)), 'A wait target needs host and port, a url, or a variable')
    for (const field of ['port', 'timeout'] as const) if (target[field] !== undefined) requireValue(typeof target[field] === 'number' && target[field] > 0, `wait target ${field} must be a positive number`)
    for (const field of ['host', 'url', 'variable', 'envFile', 'hint'] as const) if (target[field] !== undefined) requireValue(typeof target[field] === 'string' && target[field].length > 0, `wait target ${field} must be a non-empty string`)
    if (target.status !== undefined || target.marker !== undefined) requireValue(target.url || target.variable, 'An HTTP status or marker needs a URL or URL variable')
    if (target.status !== undefined) requireValue(Number.isInteger(target.status) && target.status >= 200 && target.status <= 599, 'wait target status must be an integer from 200 to 599')
    if (target.marker !== undefined) {
      keys(target.marker, ['header', 'value'], 'wait target marker')
      requireValue(typeof target.marker.header === 'string' && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(target.marker.header), 'wait target marker needs a valid response header name')
      requireValue(typeof target.marker.value === 'string' && /^[\x20-\x7e]+$/u.test(target.marker.value) && target.marker.value.trim() === target.marker.value, 'wait target marker needs a non-empty printable ASCII value without surrounding whitespace')
    }
  }
  if (config.env) {
    requireValue(typeof config.env.module === 'string' && config.env.module.length > 0, 'env.module must be a non-empty string')
    for (const field of ['environments', 'autoCreate'] as const) if (config.env[field] !== undefined) requireValue(Array.isArray(config.env[field]) && config.env[field].every(x => typeof x === 'string' && /^[a-zA-Z][\w-]*$/u.test(x)), `env.${field} must be an array of environment names`)
    if (config.env.allowExternalFiles !== undefined) requireValue(typeof config.env.allowExternalFiles === 'boolean', 'env.allowExternalFiles must be true or false')
  }
  if (config.bunny?.update !== undefined) {
    requireValue(config.bunny.update && typeof config.bunny.update === 'object' && !Array.isArray(config.bunny.update), 'bunny.update must map environment names to steps')
    for (const [environment, steps] of Object.entries(config.bunny.update)) {
      requireValue(/^[a-zA-Z][\w-]*$/u.test(environment), 'bunny.update environment names must be plain identifiers')
      requireValue(steps && typeof steps === 'object' && !Array.isArray(steps), `bunny.update.${environment} must be an object`)
      for (const step of ['inspect', 'publish', 'connect', 'verify'] as const) validateCommand((steps as unknown as Record<string, unknown>)[step])
    }
  }
  if (config.prisma) requireValue(typeof config.prisma.envFile === 'string' && config.prisma.envFile.length > 0, 'prisma.envFile must be a non-empty string')
  if (config.prisma?.hostingerTarget !== undefined) requireValue(typeof config.prisma.hostingerTarget === 'string' && config.hostinger !== undefined && Object.hasOwn(config.hostinger.targets, config.prisma.hostingerTarget), 'prisma.hostingerTarget must name a configured hostinger target')
  if (config.prisma?.variable !== undefined) requireValue(typeof config.prisma.variable === 'string' && /^[A-Za-z_]\w*$/u.test(config.prisma.variable), 'prisma.variable must be an environment variable name')
  if (config.platformio?.coreDir !== undefined) requireValue(typeof config.platformio.coreDir === 'string' && config.platformio.coreDir.length > 0 && !config.platformio.coreDir.includes('\0'), 'platformio.coreDir must be a non-empty path')
  validateMedia(config); hookList(config.media?.hooks?.beforeRender); hookList(config.media?.hooks?.afterRender)
  hookList(config.production?.verify)
  for (const section of [config.capacitor, config.electron, config.vscode, config.browser]) hookList(section?.prepare)
  hookList(config.capacitor?.afterBuild); hookList(config.capacitor?.afterSync); hookList(config.capacitor?.verify); hookList(config.store?.hooks?.beforeUpload); hookList(config.store?.hooks?.afterBuildUpload)
  if (config.capacitor?.build) validateCommand(config.capacitor.build)
  for (const command of Object.values(config.capacitor?.buildByPlatform ?? {})) validateCommand(command)
  for (const commands of Object.values(config.capacitor?.prepareByEnv ?? {})) hookList(commands)
  for (const target of Object.values(config.cloudflare?.targets ?? {})) hookList(target.prepare)
  if (config.electron?.start) validateCommand(config.electron.start)
  if (config.vue?.typecheck !== undefined) requireValue([false, 'build', 'noEmit'].includes(config.vue.typecheck), 'vue.typecheck must be build, noEmit, or false')
  if (config.capacitor?.platforms) requireValue(config.capacitor.platforms.length > 0 && config.capacitor.platforms.every(p => ['android', 'ios'].includes(p)), 'Invalid Capacitor platforms')
  return config
}
function validateExpo(expo: Config['expo'], keys: (entry: unknown, allowed: string[], label: string) => void, hookList: (value: unknown) => void) {
  if (!expo) return
  const platforms = ['android', 'ios', 'web']
  if (expo.platforms !== undefined) requireValue(Array.isArray(expo.platforms) && expo.platforms.length > 0 && expo.platforms.every(p => platforms.includes(p)) && new Set(expo.platforms).size === expo.platforms.length, 'expo.platforms must list android, ios and/or web once each')
  keys(expo.environmentByPlatform, platforms, 'expo.environmentByPlatform')
  for (const values of [expo.environment, ...Object.values(expo.environmentByPlatform ?? {})]) if (values !== undefined) requireValue(values && typeof values === 'object' && !Array.isArray(values) && Object.entries(values).every(([key, value]) => /^[A-Za-z_]\w*$/u.test(key) && typeof value === 'string'), 'Expo environment mappings must map variable names to strings')
  hookList(expo.prepare)
  if (expo.prepareByEnv !== undefined) { requireValue(expo.prepareByEnv && typeof expo.prepareByEnv === 'object' && !Array.isArray(expo.prepareByEnv), 'expo.prepareByEnv must map environments to hooks'); Object.values(expo.prepareByEnv).forEach(hookList) }
  if (expo.prebuildInputs !== undefined) requireValue(Array.isArray(expo.prebuildInputs) && expo.prebuildInputs.every(path => typeof path === 'string' && path.length > 0 && !path.includes('\0')), 'expo.prebuildInputs must be an array of non-empty paths')
  if (expo.workflow !== undefined) requireValue(['managed', 'bare'].includes(expo.workflow), 'expo.workflow must be managed or bare')
  if (expo.packageJson !== undefined) requireValue(typeof expo.packageJson === 'string' && expo.packageJson.length > 0 && !expo.packageJson.includes('\0'), 'expo.packageJson must be a non-empty path')
  keys(expo.start, ['port', 'host', 'devClient'], 'expo.start')
  if (expo.start?.port !== undefined) requireValue(Number.isInteger(expo.start.port) && expo.start.port > 0 && expo.start.port < 65536, 'expo.start.port must be a port number')
  if (expo.start?.host !== undefined) requireValue(['lan', 'tunnel', 'localhost'].includes(expo.start.host), 'expo.start.host must be lan, tunnel or localhost')
  if (expo.start?.devClient !== undefined) requireValue(typeof expo.start.devClient === 'boolean', 'expo.start.devClient must be a boolean')
  keys(expo.export, ['output', 'afterExport'], 'expo.export')
  if (expo.export?.output !== undefined) requireValue(typeof expo.export.output === 'string' && expo.export.output.length > 0 && !expo.export.output.includes('\0'), 'expo.export.output must be a non-empty path')
  hookList(expo.export?.afterExport)
  keys(expo.build, ['provider'], 'expo.build')
  if (expo.build?.provider !== undefined) requireValue(['local', 'eas'].includes(expo.build.provider), 'expo.build.provider must be local or eas')
  keys(expo.eas, ['buildProfiles', 'submitProfiles', 'channels'], 'expo.eas')
  for (const [field, names] of Object.entries(expo.eas ?? {})) {
    requireValue(names && typeof names === 'object' && !Array.isArray(names), `expo.eas.${field} must map environments to names`)
    for (const [environment, name] of Object.entries(names)) requireValue(/^[a-zA-Z][\w-]*$/u.test(environment) && typeof name === 'string' && /^[\w.-]+$/u.test(name), `expo.eas.${field} must map environment names to profile or channel names`)
  }
  keys(expo.assets, ['source', 'background', 'outputs', 'copies'], 'expo.assets')
}
export function validateCommand(value: unknown): asserts value is Command { requireValue(Array.isArray(value) && value.length > 0 && value.every(x => typeof x === 'string' && !x.includes('\0')), 'A hook must be a non-empty argv array, not a shell string') }
export async function loadConfig(cwd: string, explicit?: string): Promise<{ root: string; config: Config }> {
  let directory = resolve(cwd)
  while (true) {
    for (const name of explicit ? [resolve(cwd, explicit)] : ['reusable-dev-scripts.config.mjs', 'reusable-dev-scripts.config.json'].map(name => join(directory, name))) {
      if (existsSync(name)) {
        const value = name.endsWith('.json') ? JSON.parse(await readFile(name, 'utf8')) : (await import(pathToFileURL(name).href)).default
        return { root: dirname(name), config: validateConfig(value) }
      }
    }
    if (explicit) throw new Error('Specified configuration was not found')
    const parent = dirname(directory); if (parent === directory) break; directory = parent
  }
  return { root: resolve(cwd), config: { version: 1 } }
}
