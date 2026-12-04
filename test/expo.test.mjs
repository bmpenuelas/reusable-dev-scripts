import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { validateConfig } from '../dist/config.js'
import { commands, main } from '../dist/cli.js'
import { expoBuild, expoCheck, expoExport, expoPrebuild, expoRun, expoStart, expoSubmit, expoUpdate, expoVersions, syncAppJson } from '../dist/expo.js'
import { Context } from '../dist/context.js'
import { fixture } from './helpers.mjs'

// A CI runner sets CI=true, which would make every run unattended.
for (const key of ['CI', 'RDS_NON_INTERACTIVE']) delete process.env[key]

const base = (expo = {}, extra = {}) => ({ version: 1, expo: { root: 'app', environment: { APP_ENV: '{env}' }, ...expo }, ...extra })
const tool = (f, name) => f.ctx.plan.filter(step => step.command === name)
const args = (f, name) => tool(f, name).map(step => step.args)

test('the expo section is validated strictly', () => {
  const full = base({
    platforms: ['android', 'ios', 'web'], environmentByPlatform: { web: { APP_TARGET: 'web' } }, prepare: [['node', 'prepare.mjs']], prepareByEnv: { production: [['node', 'gate.mjs']] },
    workflow: 'managed', packageJson: 'app/package.json', start: { port: 8081, host: 'lan', devClient: true }, export: { output: 'dist', afterExport: [['node', 'headers.mjs', '{output}']] },
    build: { provider: 'eas' }, eas: { buildProfiles: { production: 'store' }, submitProfiles: { production: 'store' }, channels: { staging: 'preview' } }, assets: { source: 'icon.svg', outputs: [{ path: 'assets/icon.png', width: 1024 }] },
  })
  assert.equal(validateConfig(full).expo.workflow, 'managed')
  for (const [expo, message] of [
    [{ platforms: ['windows'] }, /expo.platforms/], [{ platforms: ['ios', 'ios'] }, /expo.platforms/], [{ workflow: 'eject' }, /workflow/],
    [{ start: { host: 'everywhere' } }, /expo.start.host/], [{ start: { port: 70000 } }, /expo.start.port/], [{ build: { provider: 'cloud' } }, /provider/],
    [{ eas: { channels: { staging: 'has space' } } }, /expo.eas.channels/], [{ environment: { 'BAD-NAME': 'x' } }, /variable names/], [{ export: { afterExport: 'node x' } }, /argv/],
    [{ surprise: true }, /Unknown expo field/], [{ environmentByPlatform: { desktop: {} } }, /Unknown expo.environmentByPlatform field/],
  ]) assert.throws(() => validateConfig(base(expo)), message)
})

test('export builds the selected platforms with the environment variables, runs afterExport with {output}, and guards protected environments', async () => {
  const config = base({ export: { afterExport: [['node', 'headers.mjs', '{output}']] } }, { production: { verify: [['node', 'gate.mjs']] } })
  const f = await fixture(config, { platform: 'web', env: 'staging', 'dry-run': true })
  await expoExport(f.ctx)
  const [run] = tool(f, 'expo')
  assert.deepEqual(run.args, ['export', '--platform', 'web', '--output-dir', join(f.root, 'app', 'dist')])
  assert.equal(run.env.APP_ENV, 'staging')
  assert.deepEqual(args(f, 'node')[0], ['headers.mjs', join(f.root, 'app', 'dist')])

  await assert.rejects(expoExport((await fixture(config, { env: 'production', 'dry-run': false })).ctx), /--allow-production/)
  const prod = await fixture(config, { env: 'production', 'allow-production': true, 'dry-run': true, platform: 'android,ios', configuration: 'debug', 'source-maps': true })
  await expoExport(prod.ctx)
  assert.deepEqual(args(prod, 'node')[0], ['gate.mjs'], 'the production gate runs first')
  assert.deepEqual(args(prod, 'expo')[0].slice(0, 5), ['export', '--platform', 'android', '--platform', 'ios'])
  assert.ok(args(prod, 'expo')[0].includes('--dev') && args(prod, 'expo')[0].includes('--source-maps'))
})

test('export --check bundles every platform into a scratch folder, removes it and skips the production gate', async () => {
  const f = await fixture(base({}, { production: { verify: [['node', 'gate.mjs']] } }), { env: 'production', check: true })
  await f.file('app/.expo/rds-export-check/old.js', 'x')
  await expoExport(f.ctx)
  const [run] = tool(f, 'expo')
  assert.deepEqual(run.args.filter(arg => ['android', 'ios', 'web'].includes(arg)), ['android', 'ios', 'web'])
  assert.equal(run.args[run.args.indexOf('--output-dir') + 1], join(f.root, 'app', '.expo', 'rds-export-check'))
  assert.equal(tool(f, 'node').length, 0)
  await assert.rejects(readFile(join(f.root, 'app/.expo/rds-export-check/old.js')), /ENOENT/)
  await assert.rejects(expoExport((await fixture(base(), { check: true, output: 'x' })).ctx), /--check writes no output/)
  await assert.rejects(expoExport((await fixture(base({ platforms: ['android', 'ios'] }), { platform: 'web', 'dry-run': true })).ctx), /--platform must be android, ios, all/)
})

test('per-platform variables need a single platform', async () => {
  const config = base({ environmentByPlatform: { web: { APP_TARGET: 'web-{env}' } } })
  await assert.rejects(expoExport((await fixture(config, { 'dry-run': true })).ctx), /one --platform per command/)
  const f = await fixture(config, { platform: 'web', env: 'staging', 'dry-run': true })
  await expoExport(f.ctx)
  assert.equal(tool(f, 'expo')[0].env.APP_TARGET, 'web-staging')
})

test('start runs Metro with the chosen options and never for a protected environment', async () => {
  const f = await fixture(base({ start: { port: 8082, devClient: true } }), { platform: 'android', host: 'lan', clear: true, 'dry-run': true })
  await expoStart(f.ctx)
  assert.deepEqual(args(f, 'expo')[0], ['start', '--android', '--host', 'lan', '--port', '8082', '--dev-client', '--clear'])
  await assert.rejects(expoStart((await fixture(base(), { env: 'production', 'dry-run': true })).ctx), /not permitted for a protected environment/)
  await assert.rejects(expoStart((await fixture(base(), { host: 'public', 'dry-run': true })).ctx), /--host must be/)
})

test('prebuild generates native projects without installing pods off macOS, and refuses the bare workflow', async () => {
  const f = await fixture(base(), { clean: true, 'dry-run': true })
  await expoPrebuild(f.ctx)
  const runs = args(f, 'expo')
  assert.deepEqual(runs.map(run => run[2]), ['android', 'ios'])
  assert.ok(runs[0].includes('--no-install') && runs[0].includes('--clean'))
  assert.equal(runs[1].includes('--no-install'), process.platform !== 'darwin')
  await assert.rejects(expoPrebuild((await fixture(base({ workflow: 'bare' }), { 'dry-run': true })).ctx), /workflow is bare/)
})

test('run targets one device and maps the release configuration per platform', async () => {
  const f = await fixture(base(), { platform: 'android', device: 'Pixel_9', configuration: 'release', 'dry-run': true })
  await expoRun(f.ctx)
  assert.deepEqual(args(f, 'expo')[0], ['run:android', '--device', 'Pixel_9', '--variant', 'release'])
  assert.ok(tool(f, 'expo')[0].env.ANDROID_HOME !== undefined || tool(f, 'expo')[0].env.PATH, 'the Android toolchain environment is passed')
  const ios = await fixture(base(), { platform: 'ios', device: 'iPhone 17', configuration: 'release', 'dry-run': true })
  await expoRun(ios.ctx)
  assert.deepEqual(args(ios, 'expo')[0], ['run:ios', '--device', 'iPhone 17', '--configuration', 'Release'])
  await assert.rejects(expoRun((await fixture(base(), { 'dry-run': true })).ctx), /needs one --platform/)
  await assert.rejects(expoRun((await fixture(base(), { platform: 'web', 'dry-run': true })).ctx), /--platform must be android, ios/)
  await assert.rejects(expoRun((await fixture(base(), { platform: 'android', 'non-interactive': true, 'dry-run': true })).ctx), /--device <name> with --non-interactive/)
})

test('build uses EAS profiles per environment, or prebuild + Gradle locally', async () => {
  const config = base({ eas: { buildProfiles: { production: 'store' } } })
  const eas = await fixture(config, { platform: 'ios', provider: 'eas', env: 'production', 'allow-production': true, 'non-interactive': true, local: true, 'dry-run': true })
  await expoBuild(eas.ctx)
  assert.deepEqual(args(eas, 'eas')[0], ['build', '--platform', 'ios', '--profile', 'store', '--non-interactive', '--local'])
  const named = await fixture(config, { platform: 'android', provider: 'eas', env: 'staging', 'dry-run': true })
  await expoBuild(named.ctx)
  assert.deepEqual(args(named, 'eas')[0], ['build', '--platform', 'android', '--profile', 'staging'], 'the profile defaults to the environment name')

  const local = await fixture(config, { platform: 'android', env: 'staging', format: 'apk', configuration: 'release', 'dry-run': true })
  await expoBuild(local.ctx)
  assert.deepEqual(args(local, 'expo')[0].slice(0, 3), ['prebuild', '--platform', 'android'])
  const gradle = local.ctx.plan.find(step => /gradlew/u.test(step.command))
  assert.equal(gradle.cwd, join(local.root, 'app', 'android'))
  assert.ok(gradle.args.includes(':app:assembleRelease'))
  assert.equal(gradle.env.APP_ENV, 'staging', 'Gradle evaluates the app config with the same variant variables')

  await assert.rejects(expoBuild((await fixture(config, { platform: 'ios', 'dry-run': true })).ctx), /Local iOS release builds go through Xcode/)
  await assert.rejects(expoBuild((await fixture(config, { platform: 'android', provider: 'eas', format: 'apk', 'dry-run': true })).ctx), /belong to local builds/)
  await assert.rejects(expoBuild((await fixture(config, { platform: 'android', profile: 'x', 'dry-run': true })).ctx), /belong to --provider eas/)
  await assert.rejects(expoBuild((await fixture(config, { platform: 'android', env: 'production', 'dry-run': false })).ctx), /--allow-production/)
})

test('submit needs exactly one build source, and update needs a message and maps the channel', async () => {
  await assert.rejects(expoSubmit((await fixture(base(), { platform: 'android', 'dry-run': true })).ctx), /exactly one of --artifact/)
  const f = await fixture(base({ eas: { submitProfiles: { staging: 'internal' } } }), { platform: 'android', latest: true, env: 'staging', 'dry-run': true })
  await expoSubmit(f.ctx)
  assert.deepEqual(args(f, 'eas')[0], ['submit', '--platform', 'android', '--profile', 'internal', '--latest'])

  await assert.rejects(expoUpdate((await fixture(base(), { 'dry-run': true })).ctx), /--message/)
  const update = await fixture(base({ eas: { channels: { staging: 'preview' } } }), { env: 'staging', message: 'Fix the cart', 'non-interactive': true, 'dry-run': true })
  await expoUpdate(update.ctx)
  assert.deepEqual(args(update, 'eas')[0], ['update', '--channel', 'preview', '--message', 'Fix the cart', '--platform', 'all', '--non-interactive'])
})

test('versions copy the package version and derived build numbers into app.json and check them', async () => {
  assert.equal(JSON.parse(syncAppJson('{"expo":{"name":"x","ios":{"buildNumber":"1002004"}}}', '1.2.3', 1002003)).expo.ios.buildNumber, '1002004', 'an iOS build number never goes down')
  const synced = JSON.parse(syncAppJson('{"expo":{"name":"x"}}', '1.2.3', 1002003, true)).expo
  assert.deepEqual([synced.name, synced.version, synced.ios.buildNumber, synced.android.versionCode], ['x', '1.2.3', '1002004', 1002003])

  const f = await fixture(base(), {})
  await f.file('app/package.json', '{ "name": "app", "version": "2.1.0" }\n')
  await f.file('app/app.json', '{\n  "expo": {\n    "name": "App"\n  }\n}\n')
  await expoVersions(f.ctx)
  const app = JSON.parse(await readFile(join(f.root, 'app/app.json'), 'utf8')).expo
  assert.deepEqual([app.name, app.version, app.ios.buildNumber, app.android.versionCode], ['App', '2.1.0', '2001000', 2001000])
  const checking = () => new Context(f.root, base(), { check: true }, async () => ({ stdout: '', stderr: '' }), () => undefined)
  await expoVersions(checking())
  await f.file('app/package.json', '{ "name": "app", "version": "2.2.0" }\n')
  await assert.rejects(expoVersions(checking()), /stale/)
  await assert.rejects(expoVersions((await fixture(base(), { check: true, bump: 'patch' })).ctx), /--check cannot bump/)
  await assert.rejects(expoVersions((await fixture(base(), { 'bump-build': true })).ctx), /--bump-build requires --platform ios/)
})

test('check runs the read-only Expo checks and skips expo-doctor when it is not installed', async () => {
  const f = await fixture(base(), { 'dry-run': true })
  await expoCheck(f.ctx)
  assert.deepEqual(args(f, 'expo'), [['install', '--check'], ['config', '--type', 'public', '--json']])
  assert.ok(f.messages.some(line => /expo-doctor is not installed/u.test(line)))
})

test('the CLI registers every expo command and rejects options another command owns', async () => {
  for (const name of ['start', 'export', 'prebuild', 'run', 'build', 'submit', 'update', 'versions', 'assets', 'check']) assert.ok(commands[`expo ${name}`], name)
  const f = await fixture(base())
  await assert.rejects(main(['expo', 'start', '--latest', '--cwd', f.root]), /--latest is not supported by expo start/)
  await assert.rejects(main(['expo', 'deploy', '--cwd', f.root]), /Unknown command: expo deploy/)
})
