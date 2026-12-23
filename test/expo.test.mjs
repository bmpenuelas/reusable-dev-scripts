import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { validateConfig } from '../dist/config.js'
import { commands, main } from '../dist/cli.js'
import { expoBuild, expoCheck, expoExport, expoPrebuild, expoRun, expoStart, expoStatus, expoSubmit, expoUpdate, expoVersions, syncAppJson } from '../dist/expo.js'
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
    workflow: 'managed', prebuildInputs: ['app/.env.{env}'], packageJson: 'app/package.json', start: { port: 8081, host: 'lan', devClient: true }, export: { output: 'dist', afterExport: [['node', 'headers.mjs', '{output}']] },
    build: { provider: 'eas' }, eas: { buildProfiles: { production: 'store' }, submitProfiles: { production: 'store' }, channels: { staging: 'preview' } }, assets: { source: 'icon.svg', outputs: [{ path: 'assets/icon.png', width: 1024 }] },
  })
  assert.equal(validateConfig(full).expo.workflow, 'managed')
  for (const [expo, message] of [
    [{ platforms: ['windows'] }, /expo.platforms/], [{ platforms: ['ios', 'ios'] }, /expo.platforms/], [{ workflow: 'eject' }, /workflow/],
    [{ start: { host: 'everywhere' } }, /expo.start.host/], [{ start: { port: 70000 } }, /expo.start.port/], [{ build: { provider: 'cloud' } }, /provider/],
    [{ eas: { channels: { staging: 'has space' } } }, /expo.eas.channels/], [{ environment: { 'BAD-NAME': 'x' } }, /variable names/], [{ export: { afterExport: 'node x' } }, /argv/],
    [{ surprise: true }, /Unknown expo field/], [{ environmentByPlatform: { desktop: {} } }, /Unknown expo.environmentByPlatform field/],
    [{ prebuildInputs: 'app.json' }, /expo.prebuildInputs must be an array of non-empty paths/], [{ prebuildInputs: [''] }, /expo.prebuildInputs/],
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
  const scratch = run.args[run.args.indexOf('--output-dir') + 1]
  assert.equal(dirname(scratch), join(f.root, 'app', '.expo'))
  assert.match(basename(scratch), /^rds-export-check-.+/u)
  assert.equal(tool(f, 'node').length, 0)
  await assert.rejects(stat(scratch), /ENOENT/)
  assert.equal(await readFile(join(f.root, 'app/.expo/rds-export-check/old.js'), 'utf8'), 'x')
  f.ctx.runner = async () => { throw new Error('simulated tool failure') }
  await assert.rejects(expoExport(f.ctx), /simulated tool failure/)
  assert.deepEqual(await readdir(dirname(scratch)), ['rds-export-check'], 'failure only removes its own scratch directory')
  const plan = await fixture(base(), { check: true, 'dry-run': true })
  await expoExport(plan.ctx)
  await assert.rejects(stat(join(plan.root, 'app/.expo')), /ENOENT/)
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

test('run --physical chooses the only connected phone and never an emulator', async () => {
  const listing = 'List of devices attached\nemulator-5554\tdevice\nPHONE1\tdevice\n'
  const live = async (flags, output = listing) => {
    const f = await fixture(base(), { platform: 'android', physical: true, ...flags })
    const calls = []
    f.ctx.run = async (command, args) => { calls.push([command.split(/[\\/]/u).at(-1).replace(/\.exe$/u, ''), ...args]); return { stdout: command.includes('adb') ? output : '', stderr: '' } }
    return { f, calls, run: () => expoRun(f.ctx, async () => ({ running: false })) }
  }
  const one = await live({ 'non-interactive': true })
  await one.run()
  assert.deepEqual(one.calls.filter(call => call[0] === 'expo'), [['expo', 'run:android', '--device', 'PHONE1']])
  const emulator = await live({ device: 'emulator-5554' })
  await assert.rejects(emulator.run(), /unavailable or unauthorized/u)
  assert.ok(!emulator.calls.some(call => call[0] === 'expo'), 'nothing was built')
  await assert.rejects((await live({}, 'List of devices attached\nemulator-5554\tdevice\n')).run(), /No authorized Android device/u)
  await assert.rejects((await live({}, 'PHONE1\tdevice\nPHONE2\tdevice\n')).run(), /Multiple Android devices/u)
  await assert.rejects(expoRun((await fixture(base(), { platform: 'ios', physical: true, 'dry-run': true })).ctx), /--physical only selects Android devices/u)
})

test('run attaches to a Metro server of this app that already runs, and leaves any other alone', async () => {
  const flags = { platform: 'android', device: 'Pixel_9', 'dry-run': true }
  const f = await fixture(base(), flags)
  const asked = []
  await expoRun(f.ctx, async port => { asked.push(port); return { running: true, projectRoot: join(f.root, 'app') } })
  assert.deepEqual(asked, [8081])
  assert.deepEqual(args(f, 'expo')[0], ['run:android', '--device', 'Pixel_9', '--no-bundler'])
  assert.ok(f.messages.some(line => /Metro for this app is running on port 8081; using it/u.test(line)))

  const foreign = await fixture(base(), flags)
  await expoRun(foreign.ctx, async () => ({ running: true, projectRoot: join(foreign.root, 'another-app') }))
  assert.deepEqual(args(foreign, 'expo')[0], ['run:android', '--device', 'Pixel_9'], 'another app\'s server is not attached to')
  assert.ok(foreign.messages.some(line => /not for this app; Expo will offer another port/u.test(line)))

  const unnamed = await fixture(base(), flags)
  await expoRun(unnamed.ctx, async () => ({ running: true }))
  assert.ok(!args(unnamed, 'expo')[0].includes('--no-bundler'), 'a server that names no project is not assumed to be this app')

  const idle = await fixture(base(), flags)
  await expoRun(idle.ctx, async () => ({ running: false }))
  assert.deepEqual(args(idle, 'expo')[0], ['run:android', '--device', 'Pixel_9'])
})

test('run asks no server in a dry run and passes the Metro port only when it starts the server', async () => {
  const flags = { platform: 'android', device: 'Pixel_9', 'dry-run': true }
  const quiet = await fixture(base({ start: { port: 8082 } }), flags)
  await expoRun(quiet.ctx)
  assert.deepEqual(args(quiet, 'expo')[0], ['run:android', '--device', 'Pixel_9', '--port', '8082'], 'run and start agree on the configured port')
  const flagged = await fixture(base(), { ...flags, port: '8090' })
  await expoRun(flagged.ctx)
  assert.deepEqual(args(flagged, 'expo')[0].slice(-2), ['--port', '8090'])
  await assert.rejects(expoRun((await fixture(base(), { ...flags, port: '99999' })).ctx), /Invalid --port/)
})

test('run --no-bundler attaches without asking, only to port 8081', async () => {
  const f = await fixture(base(), { platform: 'android', device: 'Pixel_9', 'no-bundler': true, 'dry-run': true })
  await expoRun(f.ctx, async () => { throw new Error('the server must not be asked when --no-bundler says so') })
  assert.deepEqual(args(f, 'expo')[0], ['run:android', '--device', 'Pixel_9', '--no-bundler'])
  await assert.rejects(expoRun((await fixture(base(), { platform: 'android', device: 'x', 'no-bundler': true, port: '8082', 'dry-run': true })).ctx), /cannot attach to port 8082/)
  await assert.rejects(expoRun((await fixture(base({ start: { port: 8082 } }), { platform: 'android', device: 'x', 'no-bundler': true, 'dry-run': true })).ctx), /cannot attach to port 8082/)
})

test('run explains a Metro server of this app on a port Expo cannot attach to', async () => {
  const f = await fixture(base({ start: { port: 8082 } }), { platform: 'android', device: 'Pixel_9', 'dry-run': true })
  await assert.rejects(expoRun(f.ctx, async () => ({ running: true, projectRoot: join(f.root, 'app') })), /only on port 8081: stop it and start it on 8081/)
  assert.equal(f.ctx.plan.length, 0, 'nothing was started')
})

test('status reports the Metro server and --check fails unless it is this app\'s', async () => {
  const f = await fixture(base(), { 'dry-run': true })
  await expoStatus(f.ctx)
  assert.ok(f.messages.some(line => /Would ask whether a Metro dev server answers on port 8081/u.test(line)))

  const mine = await fixture(base(), { check: true })
  await expoStatus(mine.ctx, async () => ({ running: true, projectRoot: join(mine.root, 'app') }))
  assert.ok(mine.messages.some(line => /Metro for this app is running on port 8081/u.test(line)))
  await assert.rejects(expoStatus((await fixture(base(), { check: true })).ctx, async () => ({ running: false })), /No Metro dev server answers on port 8081/)
  const other = await fixture(base(), { check: true, port: '8082' })
  await assert.rejects(expoStatus(other.ctx, async () => ({ running: true, projectRoot: join(other.root, 'elsewhere') })), /Port 8082 is held by a Metro dev server for .*elsewhere/)

  const plain = await fixture(base(), {})
  await expoStatus(plain.ctx, async () => ({ running: false }))
  assert.ok(plain.messages.some(line => /No Metro dev server answers/u.test(line)), 'without --check the answer is information, not a failure')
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
