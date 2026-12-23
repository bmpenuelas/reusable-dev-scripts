import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { appendFile, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { release } from '../dist/release.js'
import { Context } from '../dist/context.js'
import { plannedVersion, versions } from '../dist/versions.js'
import { store } from '../dist/store.js'
import { withLock } from '../dist/lock.js'
import { recordArtifact, verifyArtifact } from '../dist/artifact.js'
import { artifactCheck } from '../dist/artifact-check.js'
import { androidSigningInputs } from '../dist/signing-inputs.js'
import { validateConfig } from '../dist/config.js'
import { Failure, runProcess } from '../dist/runtime.js'
import { fixture } from './helpers.mjs'

async function withEnvironment(values, action) {
  const before = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  Object.assign(process.env, values)
  try { return await action() }
  finally { for (const [key, value] of Object.entries(before)) value === undefined ? delete process.env[key] : process.env[key] = value }
}

test('protected variables reach only their tool, a step that names them, or the caller\'s own command', async () => {
  const f = await fixture({ version: 1, protectedEnv: { 'RDS_TEST_STORE_*': ['fastlane'] }, android: { signing: { variables: { storeFile: 'RDS_TEST_FILE', storePassword: 'RDS_TEST_PASSWORD', keyAlias: 'RDS_TEST_ALIAS', keyPassword: 'RDS_TEST_KEY' } } } })
  await withEnvironment({ RDS_TEST_STORE_KEY: 'store-secret', RDS_TEST_PASSWORD: 'signing-secret' }, async () => {
    await f.ctx.hooks([['node', 'hook.mjs']], f.root)
    await f.ctx.run('gradle', [], { tool: 'gradle' })
    await f.ctx.run('fastlane', [], { tool: 'fastlane' })
    await f.ctx.run('node', [], { secrets: ['RDS_TEST_PASSWORD'] })
    await f.ctx.run('node', [], { passthrough: true })
  })
  const seen = f.calls.map(step => [step.env.RDS_TEST_STORE_KEY, step.env.RDS_TEST_PASSWORD])
  assert.deepEqual(seen, [[undefined, undefined], [undefined, 'signing-secret'], ['store-secret', undefined], [undefined, 'signing-secret'], ['store-secret', 'signing-secret']])
  assert.throws(() => validateConfig({ version: 1, protectedEnv: { TOKEN: ['bash'] } }), /protectedEnv/)
})

const holder = (root, then) => spawn(process.execPath, ['--input-type=module', '-e', `
  import { Context } from ${JSON.stringify(new URL('../dist/context.js', import.meta.url).href)}
  import { withLock } from ${JSON.stringify(new URL('../dist/lock.js', import.meta.url).href)}
  const ctx = new Context(${JSON.stringify(root)}, { version: 1 }, {})
  await withLock(ctx, 'holder', () => new Promise(() => { console.log('held'); setInterval(() => {}, 1000); ${then} }))
`], { stdio: ['ignore', 'pipe', 'inherit'] })

test('the project lock refuses a second command, is freed by a signal and survives a killed owner', async () => {
  const f = await fixture(), lock = join(f.root, '.rds/lock')
  const child = holder(f.root, '')
  await once(child.stdout, 'data')
  await assert.rejects(withLock(f.ctx, 'second', async () => 'ran'), /Another rds command is changing this project \(holder/)
  const token = JSON.parse(await readFile(lock, 'utf8')).token
  await withEnvironment({ RDS_LOCK_TOKEN: token }, async () => assert.equal(await withLock(f.ctx, 'nested', async () => 'ran'), 'ran'))
  assert.ok(existsSync(lock), 'a nested command does not release its parent\'s lock')
  child.kill('SIGKILL'); await once(child, 'exit')
  assert.equal(await withLock(f.ctx, 'after a crash', async () => 'ran'), 'ran')
  assert.ok(!existsSync(lock))
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    // Emitted inside the child: Windows cannot deliver a real signal to another process.
    const interrupted = holder(f.root, `setTimeout(() => process.emit('${signal}'), 50)`)
    assert.deepEqual((await once(interrupted, 'exit'))[0], code)
    assert.ok(!existsSync(lock), `${signal} frees the lock`)
  }
  f.ctx.flags['dry-run'] = true
  await assert.rejects(withLock(f.ctx, 'throws', async () => { throw new Error('step failed') }), /step failed/)
  assert.ok(!existsSync(lock))
})

test('a build record ties an artifact to its bytes, platform, environment and TestFlight restriction', async () => {
  const f = await fixture({ version: 1 }, { env: 'staging' }), artifact = await f.file('app.aab', 'built bytes')
  await assert.rejects(verifyArtifact(f.ctx, artifact, { platform: 'android' }), /No build record/)
  await recordArtifact(f.ctx, artifact, { platform: 'android' })
  const record = await verifyArtifact(f.ctx, artifact, { platform: 'android' })
  assert.equal(record.environment, 'staging')
  await assert.rejects(verifyArtifact(f.ctx, artifact, { platform: 'ios' }), /not for ios/)
  await assert.rejects(verifyArtifact(f.ctx, artifact, { platform: 'android', testflightOnly: true }), /TestFlight internal testing only/)
  f.ctx.environment = 'production'
  await assert.rejects(verifyArtifact(f.ctx, artifact, { platform: 'android' }), /built for --env staging/)
  f.ctx.environment = 'staging'
  await appendFile(artifact, '!')
  await assert.rejects(verifyArtifact(f.ctx, artifact, { platform: 'android' }), /changed after it was built/)
})

test('store upload refuses an artifact that a verification hook changed, and passes the hook its path', async () => {
  const f = await fixture({ version: 1, store: { root: 'store', locales: ['en-US'], androidId: 'app.fixture', playKey: 'private/play.json', hooks: { verifyArtifact: [['node', 'check.mjs', '{artifact}']] } } }, { platform: 'android', artifact: 'out/app.aab' })
  await f.file('private/play.json', '{}'); await f.file('store/fastlane/.keep')
  const artifact = await f.file('out/app.aab', 'built')
  await recordArtifact(f.ctx, artifact, { platform: 'android' })
  let tamper = false
  f.ctx.runner = async step => { f.calls.push(step); if (tamper && step.args.includes('check.mjs')) await appendFile(artifact, '!'); return { stdout: '3.3.0', stderr: '' } }
  await store(f.ctx, 'upload-build', [])
  assert.deepEqual(f.calls.find(step => step.args.includes('check.mjs')).args, ['check.mjs', artifact])
  assert.equal(f.calls.at(-1).env.RDS_ANDROID_AAB, artifact)
  f.calls.length = 0; tamper = true
  await assert.rejects(store(f.ctx, 'upload-build', []), /changed after it was built/)
  assert.ok(!f.calls.some(step => step.args.includes('fastlane')), 'nothing was uploaded')
})

// A synthetic custom target: the build step writes the artifact, publish and check answer from `state`.
function customTarget(extra = {}) {
  const named = name => ({ command: ['node', `${name}.mjs`], label: name })
  return { kind: 'custom', bump: 'patch', build: { ...named('build'), artifact: 'dist/package.tgz' }, publish: { ...named('publish'), check: ['node', 'check.mjs', '{version}'] }, ...extra }
}
async function customProject(target, flags = {}) {
  const config = { version: 1, release: { targets: { npm: target } }, protectedEnv: { RDS_TEST_TOKEN: [] } }
  validateConfig(config)
  const f = await fixture(config, flags), manifest = await f.file('package.json', '{"name":"fixture","version":"1.0.0"}')
  const state = { publish: 'ok', check: 3, ran: [] }
  f.ctx.runner = async step => {
    f.calls.push(step)
    if (step.command === 'npm') return runProcess(step)
    const script = step.args[0]?.replace('.mjs', '')
    state.ran.push(script)
    if (script === 'build' && state.build === 'fail') throw new Error('build failed')
    if (script === 'build') await f.file('dist/package.tgz', `built ${f.calls.length}`)
    if (script === 'publish' && state.publish !== 'ok') throw new Error('publish failed')
    if (script === 'check' && state.check !== 0) throw new Failure('check', state.check)
    if (script === 'tamper') await appendFile(join(f.root, 'dist/package.tgz'), '!')
    return { stdout: '', stderr: '' }
  }
  const run = extraFlags => { f.ctx.flags = { ...flags, ...extraFlags }; state.ran = []; return release(f.ctx, 'npm') }
  const version = async () => JSON.parse(await readFile(manifest, 'utf8')).version
  return { f, state, run, version }
}
const steps = (...names) => names.map(name => ({ command: ['node', `${name}.mjs`] }))

test('a release runs its stages and project steps in order and records what it published', async () => {
  const stages = ['preflight', 'bump', 'prepare', 'build', 'verify', 'publish', 'finalize']
  const target = customTarget({ prepare: { command: ['node', 'prepare.mjs'] }, before: Object.fromEntries(stages.map(stage => [stage, steps(`before-${stage}`)])), after: { publish: [{ command: ['node', 'after-publish.mjs'], secrets: ['RDS_TEST_TOKEN'] }] } })
  const p = await customProject(target)
  await withEnvironment({ RDS_TEST_TOKEN: 'token-value' }, () => p.run({}))
  assert.deepEqual(p.state.ran.filter(Boolean).filter(name => name !== '--prefix'), ['before-preflight', 'before-bump', 'before-prepare', 'prepare', 'before-build', 'build', 'before-verify', 'before-publish', 'publish', 'after-publish', 'before-finalize'])
  assert.equal(await p.version(), '1.0.1')
  assert.deepEqual(p.f.calls.filter(step => step.env.RDS_TEST_TOKEN).map(step => step.args[0]), ['after-publish.mjs'])
  const [history] = await readdir(join(p.f.root, '.rds/releases'))
  const saved = JSON.parse(await readFile(join(p.f.root, '.rds/releases', history), 'utf8'))
  assert.deepEqual(saved.destinations, { publish: 'accepted' })
  assert.equal(saved.build.sha256, saved.sha256)
  assert.ok(!existsSync(join(p.f.root, '.rds/lock')))
  assert.ok(!p.f.messages.join('\n').includes('token-value'))
})

test('a failed publish keeps the version, and a resume asks the destination before sending again', async () => {
  const p = await customProject(customTarget())
  p.state.publish = 'fail'; p.state.check = 1
  await assert.rejects(p.run({}), /publish failed/)
  assert.equal(await p.version(), '1.0.1')
  assert.ok(!existsSync(join(p.f.root, '.rds/lock')), 'a failed release frees the lock')
  await assert.rejects(p.run({}), /pass --resume to finish it, or --discard/)
  await assert.rejects(p.run({ resume: true }), /unknown whether publish accepted/)
  assert.ok(!p.state.ran.includes('publish'), 'nothing was sent while the outcome is unknown')
  p.state.publish = 'ok'
  await p.run({ resume: true, force: true })
  assert.deepEqual(p.state.ran, ['check', 'publish'], 'the same artifact is sent, without bumping or building')
  assert.equal(await p.version(), '1.0.1')
})

test('a resume skips what the destination already has, whether it says so or the operator does', async () => {
  for (const [check, flags] of [[0, { resume: true }], [1, { resume: true, accepted: 'publish' }]]) {
    const p = await customProject(customTarget({ after: { publish: steps('announce') } }))
    p.state.publish = 'fail'; p.state.check = 1
    await assert.rejects(p.run({}), /publish failed/)
    p.state.check = check
    await p.run(flags)
    assert.ok(!p.state.ran.includes('publish'))
    assert.ok(p.state.ran.includes('announce'), 'steps after publishing still run')
    await assert.rejects(p.run({ resume: true }), /no unfinished/)
  }
})

test('a rerun keeps the bumped version while no destination has received it', async () => {
  const p = await customProject(customTarget())
  p.state.build = 'fail'
  await assert.rejects(p.run({}), /build failed/)
  await assert.rejects(p.run({}), /build failed/)
  assert.equal(await p.version(), '1.0.1', 'a second failed run does not skip a number')
  // The destination refuses: it says it does not have the release, so the number is still free.
  p.state.build = 'ok'; p.state.publish = 'fail'; p.state.check = 3
  await assert.rejects(p.run({}), /publish failed/)
  // --no-bump builds the same number too, and the run after it still knows that rds bumped it.
  p.state.publish = 'ok'; p.state.build = 'fail'
  await assert.rejects(p.run({ 'no-bump': true }), /build failed/)
  // The refused file was built from older code, so a resume builds again.
  p.state.build = 'ok'; p.state.publish = 'fail'
  await assert.rejects(p.run({ resume: true }), /publish failed/)
  assert.ok(p.state.ran.includes('build'), 'the file of an earlier run is not sent')
  p.state.publish = 'ok'
  await p.run({})
  assert.deepEqual(p.state.ran, ['check', 'build', 'publish'], 'asks the destination, then builds again from the current files')
  assert.equal(await p.version(), '1.0.1')
})

test('a rerun bumps again after --discard, or once the destination has that version', async () => {
  for (const [check, flags] of [[3, { discard: true }], [0, {}]]) {
    const p = await customProject(customTarget())
    p.state.build = 'fail'
    await assert.rejects(p.run({}), /build failed/)
    p.state.build = 'ok'; p.state.check = check
    await p.run(flags)
    assert.equal(await p.version(), '1.0.2')
  }
})

test('project steps cannot get past the production guard, the acknowledgement or the artifact record', async () => {
  const guarded = await customProject(customTarget({ acknowledge: 'shared-id', warning: 'Synthetic warning' }), { env: 'production' })
  await assert.rejects(guarded.run({}), /--allow-production/)
  await assert.rejects(guarded.run({ 'allow-production': true }), /--acknowledge shared-id/)
  assert.deepEqual(guarded.state.ran, [], 'nothing ran')
  assert.ok(guarded.f.messages.some(line => line.includes('Synthetic warning')))
  await guarded.run({ 'allow-production': true, acknowledge: 'shared-id' })
  const tampered = await customProject(customTarget({ before: { publish: steps('tamper') } }))
  await assert.rejects(tampered.run({}), /changed after it was built/)
  assert.ok(!tampered.state.ran.includes('publish'))
  const planned = await customProject(customTarget(), { 'dry-run': true })
  await planned.run({})
  assert.equal(planned.f.calls.length, 0, 'a dry run runs nothing')
  assert.equal(await planned.version(), '1.0.0')
  assert.ok(!existsSync(join(planned.f.root, '.rds')))
})

test('a release names its environment when the target has environments', async () => {
  const target = { ...customTarget(), environments: { staging: {}, production: { bump: false } } }
  await assert.rejects((await customProject(target)).run({}), /explicit --env/)
  await assert.rejects((await customProject(target, { env: 'qa' })).run({}), /no environment qa/)
})

test('an extension release finishes the registry that failed without publishing the other again', async () => {
  const f = await fixture({ version: 1, vscode: {}, release: { targets: { editor: { kind: 'vscode' } } } })
  await f.file('package.json', '{"name":"ext","publisher":"fixture","version":"1.2.3"}')
  let fail = true
  const sent = []
  f.ctx.runner = async step => {
    f.calls.push(step)
    if (step.command === 'rds' && step.args[1] === 'package') {
      const artifact = await f.file('ext-1.2.3.vsix', 'synthetic')
      await writeFile(step.env.RDS_ARTIFACT_OUT, artifact)
    }
    if (step.command === 'rds' && step.args[1] === 'publish') {
      const registry = step.args[3]
      sent.push(registry)
      if (registry === 'openvsx' && fail) throw new Error('registry unavailable')
    }
    if (step.command === 'ovsx') throw new Error('cannot ask')
    return { stdout: '', stderr: '' }
  }
  await assert.rejects(release(f.ctx, 'editor'), /registry unavailable/)
  fail = false
  f.ctx.flags = { resume: true, force: true }
  await release(f.ctx, 'editor')
  assert.deepEqual(sent, ['marketplace', 'openvsx', 'openvsx'])
})

test('an extension release that the Marketplace refused is run again with the same version', async () => {
  const f = await fixture({ version: 1, vscode: {}, release: { targets: { editor: { kind: 'vscode', bump: 'minor' } } } })
  const manifest = await f.file('package.json', '{"name":"ext","publisher":"fixture","version":"1.2.3"}')
  const version = async () => JSON.parse(await readFile(manifest, 'utf8')).version
  let fail = true
  const sent = []
  f.ctx.runner = async step => {
    f.calls.push(step)
    if (step.command === 'npm') return runProcess(step)
    if (step.command === 'rds' && step.args[1] === 'package') await writeFile(step.env.RDS_ARTIFACT_OUT, await f.file(`ext-${await version()}.vsix`, 'synthetic'))
    if (step.command === 'rds' && step.args[1] === 'publish') {
      sent.push(step.args[3])
      if (fail) throw new Error('token expired')
    }
    // Neither registry has the new version.
    if (step.command === 'vsce') return { stdout: '{"versions":[{"version":"1.2.3"}]}', stderr: '' }
    if (step.command === 'ovsx') throw Object.assign(new Error('not found'), { output: 'Extension fixture.ext has no published version matching 1.3.0' })
    return { stdout: '', stderr: '' }
  }
  await assert.rejects(release(f.ctx, 'editor'), /token expired/)
  fail = false
  await release(f.ctx, 'editor')
  assert.equal(await version(), '1.3.0')
  assert.deepEqual(sent, ['marketplace', 'marketplace', 'openvsx'])
})

test('an Android release hands signing to the build only and uploads exactly the built bundle', async () => {
  const signing = { variables: { storeFile: 'RDS_TEST_FILE', storePassword: 'RDS_TEST_PASSWORD', keyAlias: 'RDS_TEST_ALIAS', keyPassword: 'RDS_TEST_KEY' } }
  const config = { version: 1, capacitor: { platforms: ['android'] }, android: { appId: 'app.fixture', signing }, protectedEnv: { RDS_TEST_PLAY: ['fastlane'] }, release: { targets: { play: { kind: 'android-internal', bump: 'patch', buildKind: '{env}-store', clean: true, environment: { RDS_TEST_STORE_ENV: '{env}' }, after: { prepare: steps('verify-sources'), build: steps('verify-output') } } } } }
  validateConfig(config)
  const f = await fixture(config, { env: 'staging' })
  await f.file('package.json', '{"name":"fixture","version":"1.0.0"}')
  let artifact
  f.ctx.runner = async step => {
    f.calls.push(step)
    if (step.command === 'rds' && step.args[0] === 'android') {
      artifact = await f.file('out/app.aab', 'synthetic')
      await recordArtifact(f.ctx, artifact, { platform: 'android' })
      await writeFile(step.env.RDS_ARTIFACT_OUT, artifact)
    }
    return { stdout: '', stderr: '' }
  }
  await withEnvironment({ RDS_TEST_PASSWORD: 'signing-secret', RDS_TEST_PLAY: 'play-secret' }, () => release(f.ctx, 'play'))
  const done = f.calls.map(step => step.command === 'rds' ? step.args.slice(0, 2).join(' ') : step.args[0])
  assert.deepEqual(done, ['store preflight', 'capacitor versions', 'capacitor sync', 'verify-sources.mjs', 'android build', 'verify-output.mjs', 'store upload-build'])
  assert.ok(f.calls.every(step => step.env.RDS_TEST_STORE_ENV === 'staging'))
  assert.deepEqual(f.calls.filter(step => step.env.RDS_TEST_PASSWORD).map(step => done[f.calls.indexOf(step)]), ['store preflight', 'android build'])
  assert.deepEqual(f.calls.filter(step => step.env.RDS_TEST_PLAY).map(step => done[f.calls.indexOf(step)]), ['store preflight', 'store upload-build'])
  const upload = f.calls.at(-1).args
  assert.equal(upload[upload.indexOf('--artifact') + 1], artifact)
  const build = f.calls.find(step => step.args[0] === 'android').args
  assert.deepEqual(build.slice(0, 10), ['android', 'build', '--configuration', 'release', '--format', 'aab', '--kind', 'staging-store', '--clean', '--env'])
})


async function androidRefresh({ failure, bump = 'patch', flags = { 'no-bump': true } } = {}) {
  const config = {
    version: 1,
    capacitor: { root: 'app', androidModules: [{ project: 'android/wear/build.gradle', versionCodeOffset: 1_000_000_000 }] },
    release: { targets: { play: { kind: 'android-internal', ...(bump ? { bump } : {}) } } },
  }
  validateConfig(config)
  const f = await fixture(config, { env: 'staging', ...flags })
  const stale = 'versionCode 1001031\nversionName "1.1.31"\n'
  const staleWear = stale.replace('1001031', '1001001031')
  const pkg = '{"name":"fixture","version":"1.1.33"}\n'
  const lock = '{"name":"fixture","version":"1.1.33","lockfileVersion":3}\n'
  const manifest = await f.file('app/package.json', pkg), lockfile = await f.file('app/package-lock.json', lock)
  const phone = await f.file('app/android/app/build.gradle', stale), wear = await f.file('app/android/wear/build.gradle', staleWear)
  const assertUnchanged = async () => {
    assert.equal(await readFile(phone, 'utf8'), stale)
    assert.equal(await readFile(wear, 'utf8'), staleWear)
  }
  const assertSynced = async () => {
    assert.equal(await readFile(phone, 'utf8'), 'versionCode 1001033\nversionName "1.1.33"\n')
    assert.equal(await readFile(wear, 'utf8'), 'versionCode 1001001033\nversionName "1.1.33"\n')
    assert.equal(await readFile(manifest, 'utf8'), pkg)
    assert.equal(await readFile(lockfile, 'utf8'), lock)
  }
  let artifact
  f.ctx.runner = async step => {
    f.calls.push(step)
    const [command, action] = step.args
    if (failure === action) throw new Error('blocked at ' + action)
    if (command === 'store' && action === 'preflight') {
      assert.ok(!step.args.includes('--bump'))
      await assertUnchanged()
      assert.deepEqual(await plannedVersion(f.ctx, 'android'), { version: '1.1.33', build: 1001033 })
    }
    if (command === 'capacitor' && action === 'versions') {
      assert.deepEqual(step.args.slice(0, 4), ['capacitor', 'versions', '--platform', 'android'])
      assert.ok(!step.args.includes('--bump'))
      assert.ok(step.env.RDS_LOCK_TOKEN, 'version sync inherits the release lock')
      await versions(new Context(f.root, config, { platform: 'android' }, undefined, () => {}))
    }
    if (command === 'capacitor' && action === 'sync') await assertSynced()
    if (command === 'android') {
      await assertSynced()
      artifact = await f.file('out/app.aab', 'synthetic')
      await recordArtifact(f.ctx, artifact, { platform: 'android' })
      await writeFile(step.env.RDS_ARTIFACT_OUT, artifact)
    }
    if (command === 'store' && action === 'upload-build') assert.equal(step.args[step.args.indexOf('--artifact') + 1], artifact)
    return { stdout: '', stderr: '' }
  }
  return { ...f, assertUnchanged, assertSynced, failAt: action => { failure = action }, actions: () => f.calls.map(step => step.args.slice(0, 2).join(' ')), run: () => release(f.ctx, 'play') }
}

test('fresh Capacitor Play releases sync Android versions after preflight without bumping the package', async () => {
  for (const options of [{}, { bump: false, flags: {} }]) {
    const f = await androidRefresh(options)
    await f.run()
    assert.deepEqual(f.actions(), ['store preflight', 'capacitor versions', 'capacitor sync', 'android build', 'store upload-build'])
    await f.assertSynced()
  }
})

test('Android refresh leaves files untouched on preflight failure or dry run and stops if version sync fails', async () => {
  for (const [failure, actions] of [['preflight', ['store preflight']], ['versions', ['store preflight', 'capacitor versions']]]) {
    const f = await androidRefresh({ failure })
    await assert.rejects(f.run(), new RegExp('blocked at ' + failure))
    assert.deepEqual(f.actions(), actions)
    await f.assertUnchanged()
  }
  const f = await androidRefresh({ flags: { 'no-bump': true, 'dry-run': true } })
  await f.run()
  assert.deepEqual(f.actions(), [])
  await f.assertUnchanged()
  assert.match(f.messages.join('\n'), /capacitor versions --platform android\b/u)
  assert.ok(!existsSync(join(f.root, '.rds')))
})

test('a resumed Android refresh reuses the recorded artifact without preflight, version sync or rebuild', async () => {
  const f = await androidRefresh({ failure: 'upload-build' })
  await assert.rejects(f.run(), /blocked at upload-build/)
  f.failAt(undefined)
  f.calls.length = 0
  f.ctx.flags = { resume: true, force: true }
  await f.run()
  assert.deepEqual(f.actions(), ['store upload-build'])
  await f.assertSynced()
})

test('artifact check reports forbidden and missing content without repeating the searched strings', async () => {
  const profile = { require: [{ files: 'assets/config.json', contains: ['https://{env}.example.test'] }], forbid: [{ files: 'assets/**', contains: ['synthetic-admin-marker'] }, { files: '**/*.map' }] }
  const f = await fixture({ version: 1, artifactChecks: { 'app-staging': profile } }, { env: 'staging', profile: 'app-{env}', artifact: 'good.zip' })
  validateConfig(f.ctx.config)
  await f.file('good.zip', Buffer.from(zipSync({ 'assets/config.json': strToU8('{"url":"https://staging.example.test"}') })))
  await artifactCheck(f.ctx)
  await f.file('bad.zip', Buffer.from(zipSync({ 'assets/config.json': strToU8('{"url":"https://production.example.test","x":"synthetic-admin-marker"}'), 'assets/app.js.map': strToU8('{}') })))
  f.ctx.flags.artifact = 'bad.zip'
  await assert.rejects(artifactCheck(f.ctx), /failed with 3 problem/)
  assert.ok(!f.messages.join('\n').includes('synthetic-admin-marker'))
  await f.file('empty/readme.txt', 'nothing to search')
  f.ctx.flags.artifact = 'empty'
  await assert.rejects(artifactCheck(f.ctx), /failed/)
  assert.ok(f.messages.some(line => /no file to search/.test(line)))
})

test('Android signing inputs come from one source and external ones stay outside the project', async () => {
  const signing = { variables: { storeFile: 'KS_FILE', storePassword: 'KS_PASSWORD', keyAlias: 'KS_ALIAS', keyPassword: 'KS_KEY' }, requireExternal: true }
  const f = await fixture({ version: 1, android: { signing } })
  const away = await mkdtemp(join(tmpdir(), 'rds-signing-')), keystore = join(away, 'upload.keystore'), properties = join(away, 'signing.properties')
  await writeFile(keystore, 'synthetic'); await writeFile(properties, '# synthetic\nstoreFile=upload.keystore\nstorePassword=one=two\nkeyAlias: alias\nkeyPassword=three\n')
  f.ctx.flags['signing-properties-file'] = properties
  const inputs = await androidSigningInputs(f.ctx, { KS_FILE: 'ignored-when-a-file-is-named' })
  assert.equal(inputs.KS_PASSWORD, 'one=two')
  assert.ok(inputs.KS_FILE.endsWith('upload.keystore'))
  f.ctx.flags = {}
  await assert.rejects(androidSigningInputs(f.ctx, { KS_FILE: keystore }), /KS_PASSWORD is required/)
  const inside = await f.file('upload.keystore', 'synthetic')
  await assert.rejects(androidSigningInputs(f.ctx, { KS_FILE: inside, KS_PASSWORD: 'a', KS_ALIAS: 'b', KS_KEY: 'c' }), /outside the project/)
  await f.file('signing.properties', 'storeFile=x')
  f.ctx.flags['signing-properties-file'] = 'signing.properties'
  await assert.rejects(androidSigningInputs(f.ctx, {}), /outside the project/)
  // Without Git to prove it is ignored, a configured file inside the project is refused.
  f.ctx.flags = {}; signing.propertiesFile = 'signing.properties'
  await assert.rejects(androidSigningInputs(f.ctx, {}), /Git-ignored and untracked/)
  await writeFile(properties, 'storeFile=upload.keystore\nstoreFile=upload.keystore\n')
  f.ctx.flags['signing-properties-file'] = properties
  await assert.rejects(androidSigningInputs(f.ctx, {}), /duplicate signing property on line 2/)
})
