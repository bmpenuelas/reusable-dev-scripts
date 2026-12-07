import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { unzipSync, strFromU8 } from 'fflate'
import { vscode, browserPackage } from '../dist/extensions.js'
import { validateConfig } from '../dist/config.js'
import { cloudflare } from '../dist/cloudflare.js'
import { electron, electronAssets, swift } from '../dist/desktop.js'
import sharp from 'sharp'
import { ownedDirectory } from '../dist/files.js'
import { store, storeSettings } from '../dist/store.js'
import { runProcess } from '../dist/runtime.js'
import { fixture } from './helpers.mjs'

// A developer's own store keys must not leak into the synthetic projects below.
delete process.env.SUPPLY_JSON_KEY
delete process.env.APP_STORE_CONNECT_API_KEY_PATH

test('VS Code output accepts {name} and {version}, so VSIX files can live in one ignored folder', async () => {
  const f = await fixture({ version: 1, vscode: { output: '.vsix/{name}-{version}.vsix' } }, { 'dry-run': true })
  await f.file('package.json', '{"name":"fixture","version":"2.3.4"}'); await vscode(f.ctx, 'package')
  assert.equal(f.ctx.plan[0].args[2], join(f.root, '.vsix', 'fixture-2.3.4.vsix'))
})

test('VS Code creates the output directory that vsce packages into', async () => {
  const f = await fixture({ version: 1, vscode: {} }, { output: 'artifacts/vsix/example.vsix' })
  await f.file('package.json', '{"name":"fixture","version":"1.0.0","repository":"https://example.test/r","license":"MIT"}'); await f.file('LICENSE', 'MIT')
  f.ctx.runner = async step => { assert.ok(existsSync(join(f.root, 'artifacts', 'vsix')), 'the directory exists before vsce runs'); await writeFile(step.args[2], 'vsix'); return { stdout: '', stderr: '' } }
  await vscode(f.ctx, 'package')
  assert.ok(existsSync(join(f.root, 'artifacts', 'vsix', 'example.vsix')))
  const planned = await fixture({ version: 1, vscode: {} }, { output: 'artifacts/vsix/example.vsix', 'dry-run': true })
  await planned.file('package.json', '{"name":"fixture","version":"1.0.0"}'); await vscode(planned.ctx, 'package')
  assert.ok(!existsSync(join(planned.root, 'artifacts')), 'a dry run creates nothing')
})

test('VS Code publishes exactly the same VSIX to both registries', async () => {
  const f = await fixture({ version: 1, vscode: { prepare: [['node', 'compile.mjs']], noDependencies: true } }, { 'dry-run': true, registry: 'all' })
  await f.file('package.json', '{"name":"fixture","version":"1.0.0"}'); await vscode(f.ctx, 'publish')
  const packageStep = f.ctx.plan.find(x => x.args[0] === 'package'), marketplace = f.ctx.plan.find(x => x.args[0] === 'publish' && x.command === 'vsce'), openvsx = f.ctx.plan.find(x => x.command === 'ovsx')
  assert.equal(packageStep.args[2], marketplace.args[2]); assert.equal(packageStep.args[2], openvsx.args[1]); assert.ok(packageStep.args.includes('--no-dependencies'))
  assert.ok(!f.ctx.plan.some(x => x.command === 'git'))
})
test('VS Code synchronizes the shared npm lock with the bumped prerelease version before packaging', async () => {
  const f = await fixture({ version: 1, vscode: { root: 'packages/editor' } }, { bump: 'patch', registry: 'marketplace' })
  await f.file('package.json', '{"name":"parent","version":"9.0.0","workspaces":["packages/*"]}')
  await f.file('packages/editor/package.json', '{"name":"editor","version":"1.2.3-beta.1"}')
  const lockPath = await f.file('npm-shrinkwrap.json', '{"lockfileVersion":2,"packages":{"packages/editor":{"version":"1.2.3-beta.1"},"node_modules/editor":{"resolved":"packages/editor","link":true}},"dependencies":{"editor":{"version":"file:packages/editor"}}}')
  f.ctx.runner = async step => {
    f.calls.push(step)
    if (step.command === 'npm') return runProcess(step)
    if (step.args[0] === 'package') {
      const lock = JSON.parse(await readFile(lockPath, 'utf8'))
      assert.equal(lock.packages['packages/editor'].version, '1.2.3')
      assert.equal(lock.dependencies.editor.version, 'file:packages/editor')
      await f.file('packages/editor/editor-1.2.3.vsix', 'synthetic')
    }
    return { stdout: '', stderr: '' }
  }
  await vscode(f.ctx, 'publish')
  assert.deepEqual(f.calls.map(step => step.command), ['npm', 'vsce', 'vsce'])
  assert.equal(f.calls[1].args[2], join(f.root, 'packages/editor/editor-1.2.3.vsix'))
})
// `listed` is what the Marketplace answers when asked after a failed publish; empty means it cannot be asked.
async function bumpedProject(fail, listed = '{"versions":[{"version":"1.2.3"}]}') {
  const f = await fixture({ version: 1, vscode: {} }, { bump: 'patch', registry: 'all' })
  const manifest = await f.file('package.json', '{"name":"ext","version":"1.2.3","license":"MIT","repository":"x"}')
  const lock = await f.file('package-lock.json', '{"name":"ext","version":"1.2.3","lockfileVersion":3,"packages":{"":{"name":"ext","version":"1.2.3"}}}')
  await f.file('LICENSE', 'MIT')
  const before = { manifest: await readFile(manifest), lock: await readFile(lock) }
  f.ctx.runner = async step => {
    f.calls.push(step)
    if (step.command === 'npm') return runProcess(step)
    if (step.args[0] === 'package') await f.file('ext-1.2.4.vsix', 'synthetic')
    if (fail(step)) throw new Error('synthetic failure')
    return { stdout: step.args[0] === 'show' ? listed : '', stderr: '' }
  }
  return { f, manifest, lock, before }
}

test('a failed publish restores package.json and the npm lock to the previous version', async () => {
  for (const failing of [step => step.args[0] === 'package', step => step.command === 'vsce' && step.args[0] === 'publish']) {
    const { f, manifest, lock, before } = await bumpedProject(failing)
    await assert.rejects(vscode(f.ctx, 'publish'), /synthetic failure/)
    assert.ok(f.calls.some(step => step.command === 'npm'), 'the version was bumped first')
    assert.deepEqual(await readFile(manifest), before.manifest, 'package.json is byte-identical again')
    assert.deepEqual(await readFile(lock), before.lock, 'the lockfile is byte-identical again')
    assert.ok(f.messages.some(line => /restored to their previous version/.test(line)))
  }
})

test('once the Marketplace accepted the version a later Open VSX failure keeps it, and says how to finish', async () => {
  const { f, manifest } = await bumpedProject(step => step.command === 'ovsx')
  await assert.rejects(vscode(f.ctx, 'publish'), /synthetic failure/)
  assert.equal(JSON.parse(await readFile(manifest, 'utf8')).version, '1.2.4')
  assert.ok(f.messages.some(line => /Marketplace already has this version/.test(line)))
})

test('a failed publish keeps the bumped version when the registry has it or cannot be asked', async () => {
  const failing = step => step.command === 'vsce' && step.args[0] === 'publish'
  for (const [listed, said] of [['{"versions":[{"version":"1.2.4"}]}', /Marketplace already has this version/], ['', /is unknown, so the bumped version stays/]]) {
    const { f, manifest } = await bumpedProject(failing, listed)
    await assert.rejects(vscode(f.ctx, 'publish'), /synthetic failure/)
    assert.equal(JSON.parse(await readFile(manifest, 'utf8')).version, '1.2.4')
    assert.ok(f.messages.some(line => said.test(line)))
    assert.ok(!f.calls.some(step => step.command === 'ovsx'), 'the other registry was not tried')
  }
})

test('a failed publish without --bump leaves the manifest alone, and a dry run bumps and restores nothing', async () => {
  const f = await fixture({ version: 1, vscode: {} }, { registry: 'all' })
  const manifest = await f.file('package.json', '{"name":"ext","version":"1.2.3","license":"MIT","repository":"x"}'); await f.file('LICENSE', 'MIT')
  f.ctx.runner = async () => { throw new Error('synthetic failure') }
  await assert.rejects(vscode(f.ctx, 'publish'), /synthetic failure/)
  assert.equal(JSON.parse(await readFile(manifest, 'utf8')).version, '1.2.3')
  assert.ok(!f.messages.some(line => /restored/.test(line)))
})

test('browser packaging produces a ZIP with a manifest and no filesystem paths', async () => {
  const f = await fixture({ version: 1, browser: { directory: 'dist', output: 'release/extension.zip' } })
  await f.file('dist/manifest.json', '{"manifest_version":3,"name":"fixture","version":"1"}'); await f.file('dist/sub/code.js', 'hello')
  await browserPackage(f.ctx); const archive = unzipSync(await readFile(join(f.root, 'release/extension.zip')))
  assert.equal(strFromU8(archive['sub/code.js']), 'hello'); assert.ok(archive['manifest.json']); assert.ok(!Object.keys(archive).some(x => x.includes('..') || x.includes('\\')))
})
test('browser rejects output inside source directory and dry-run does not write', async () => {
  const f = await fixture({ version: 1, browser: { directory: 'dist', output: 'dist/archive.zip' } }, { 'dry-run': true }); await assert.rejects(browserPackage(f.ctx), /outside/)
  f.ctx.config.browser.output = 'release/extension.zip'; await browserPackage(f.ctx); assert.equal(existsSync(join(f.root, 'release')), false)
})
test('Cloudflare requires a selected kind and explicit environment', async () => {
  const f = await fixture({ version: 1, production: { environments: ['production'] }, cloudflare: { targets: { worker: { kind: 'worker', config: 'wrangler.toml' } } } }, { 'dry-run': true })
  await assert.rejects(cloudflare(f.ctx, 'deploy-worker'), /explicit/)
  f.ctx.flags.env = 'staging'; await assert.rejects(cloudflare(f.ctx, 'deploy-pages'), /Pages/)
})
test('Worker and Pages deployment plans are intentionally different', async () => {
  const f = await fixture({ version: 1, cloudflare: { targets: { app: { kind: 'worker', root: 'backend', config: 'wrangler.toml' }, landing: { kind: 'pages', directory: 'landing/dist', projectName: 'fixture' } } } }, { 'dry-run': true, env: 'staging', target: 'app' })
  await cloudflare(f.ctx, 'deploy-worker'); assert.deepEqual(f.ctx.plan[0].args.slice(0, 2), ['deploy', '--config'])
  f.ctx.flags.target = 'landing'; await cloudflare(f.ctx, 'deploy-pages'); assert.deepEqual(f.ctx.plan[1].args.slice(0, 2), ['pages', 'deploy']); assert.ok(f.ctx.plan[1].args.includes('staging'))
})
test('Worker secrets use stdin and an allowlist without leaking to logs', async () => {
  const f = await fixture({ version: 1, cloudflare: { targets: { app: { kind: 'worker', config: 'wrangler.jsonc', secretsFile: 'secrets.json', secretNames: ['SESSION_SECRET'] } } } }, { env: 'staging' })
  await f.file('secrets.json', '{"SESSION_SECRET":"secret-with-spaces","DO_NOT_UPLOAD":"private"}')
  await cloudflare(f.ctx, 'push-secrets'); assert.deepEqual(JSON.parse(f.calls[0].input), { SESSION_SECRET: 'secret-with-spaces' }); assert.ok(!f.messages.join('').includes('secret-with-spaces')); assert.ok(!f.calls[0].args.includes('secret-with-spaces'))
})
test('cleanup only operates on output directories marked as owned', async () => {
  const f = await fixture(); await f.file('output/irreplaceable.txt', 'important'); await assert.rejects(ownedDirectory(f.ctx, 'output', true), /not created/)
  await ownedDirectory(f.ctx, 'new-output'); await f.file('new-output/old.txt', 'old'); await ownedDirectory(f.ctx, 'new-output', true); assert.ok(!existsSync(join(f.root, 'new-output/old.txt')))
})
test('Electron build passes platform/architecture without implicit publishing', async () => {
  const f = await fixture({ version: 1, electron: {} }, { 'dry-run': true, platform: 'windows', arch: 'arm64', format: 'nsis' }); await electron(f.ctx, 'build')
  assert.ok(f.ctx.plan[0].args.includes('--win')); assert.ok(f.ctx.plan[0].args.includes('--arm64')); assert.deepEqual(f.ctx.plan[0].args.slice(3, 5), ['--publish', 'never']); assert.equal(existsSync(join(f.root, 'release')), false)
})
test('Electron artifact names: one template for every build, or one per architecture with a build each', async () => {
  const names = { arm64: 'App-${version}-mac-Apple-Silicon.${ext}', x64: 'App-${version}-mac-Intel.${ext}' }
  const both = await fixture({ version: 1, electron: { artifactName: names } }, { 'dry-run': true, platform: 'mac', arch: 'all', format: 'dmg' }); await electron(both.ctx, 'build')
  const runs = both.ctx.plan.filter(step => step.command === 'electron-builder')
  assert.equal(runs.length, 2)
  assert.ok(runs[0].args.includes('--arm64') && !runs[0].args.includes('--x64') && runs[0].args.includes('--config.artifactName=App-${version}-mac-Apple-Silicon.${ext}'))
  assert.ok(runs[1].args.includes('--x64') && !runs[1].args.includes('--arm64') && runs[1].args.includes('--config.artifactName=App-${version}-mac-Intel.${ext}'))
  const one = await fixture({ version: 1, electron: { artifactName: names } }, { 'dry-run': true, platform: 'mac', arch: 'x64' }); await electron(one.ctx, 'build')
  assert.equal(one.ctx.plan.filter(step => step.command === 'electron-builder').length, 1)
  const single = await fixture({ version: 1, electron: { artifactName: 'App-${version}.${ext}' } }, { 'dry-run': true, platform: 'windows', arch: 'all' }); await electron(single.ctx, 'build')
  const [only] = single.ctx.plan.filter(step => step.command === 'electron-builder')
  assert.equal(single.ctx.plan.filter(step => step.command === 'electron-builder').length, 1); assert.ok(only.args.includes('--arm64') && only.args.includes('--x64') && only.args.includes('--config.artifactName=App-${version}.${ext}'))
  const plain = await fixture({ version: 1, electron: {} }, { 'dry-run': true, platform: 'linux', arch: 'x64' }); await electron(plain.ctx, 'build')
  assert.ok(!plain.ctx.plan[0].args.some(arg => arg.includes('artifactName')))
  // Scoped to a platform: only that platform's builds are renamed.
  const scoped = { mac: names }
  const win = await fixture({ version: 1, electron: { artifactName: scoped } }, { 'dry-run': true, platform: 'windows', arch: 'x64' }); await electron(win.ctx, 'build')
  assert.ok(!win.ctx.plan[0].args.some(arg => arg.includes('artifactName')), 'Windows builds keep electron-builder\'s own name')
  const mac = await fixture({ version: 1, electron: { artifactName: scoped } }, { 'dry-run': true, platform: 'mac', arch: 'all' }); await electron(mac.ctx, 'build')
  assert.equal(mac.ctx.plan.filter(step => step.command === 'electron-builder').length, 2)
  const whole = await fixture({ version: 1, electron: { artifactName: { windows: 'W-${version}.${ext}' } } }, { 'dry-run': true, platform: 'windows', arch: 'arm64' }); await electron(whole.ctx, 'build')
  assert.ok(whole.ctx.plan[0].args.includes('--config.artifactName=W-${version}.${ext}'))
  assert.doesNotThrow(() => validateConfig({ version: 1, electron: { artifactName: scoped } }))
  for (const bad of [{ mac: 'a/b' }, { mac: {} }, { mac: { arm: 'x' } }, { mac: 'x', arm64: 'y' }, { macos: 'x' }]) assert.throws(() => validateConfig({ version: 1, electron: { artifactName: bad } }), /artifactName|Unknown/)
  for (const bad of ['a/b', '', { arm64: 'x/y' }, {}, { arm: 'x' }, 3]) assert.throws(() => validateConfig({ version: 1, electron: { artifactName: bad } }), /artifactName|Unknown/)
})
test('Electron icons are real multi-resolution ICO/ICNS containers', async () => {
  const f = await fixture({ version: 1, electron: { assets: { source: 'icon.png', ico: 'build/icon.ico', icns: 'build/icon.icns' } } })
  await f.file('icon.png', await sharp({ create: { width: 32, height: 32, channels: 4, background: '#09f' } }).png().toBuffer())
  await electronAssets(f.ctx)
  const ico = await readFile(join(f.root, 'build/icon.ico')), icns = await readFile(join(f.root, 'build/icon.icns'))
  assert.equal(ico.readUInt16LE(2), 1); assert.equal(ico.readUInt16LE(4), 7); assert.equal((await sharp(ico.subarray(ico.readUInt32LE(18), ico.readUInt32LE(18) + ico.readUInt32LE(14))).metadata()).width, 16)
  assert.equal(icns.subarray(0, 4).toString(), 'icns'); assert.equal(icns.readUInt32BE(4), icns.length)
  f.ctx.flags.check = true; await electronAssets(f.ctx)
})
test('Swift bundles use explicit entitlements and launch a bundled app', async () => {
  const f = await fixture({ version: 1, swift: { executable: 'Fixture', plist: 'Info.plist', entitlements: 'app.entitlements' } }, { 'dry-run': true, open: true }); await swift(f.ctx, 'bundle')
  const sign = f.ctx.plan.find(x => x.command === 'codesign' && x.args.includes('--sign')); assert.ok(sign.args.includes('--entitlements'))
  assert.equal(f.ctx.plan.at(-1).command, 'open'); assert.match(f.ctx.plan.at(-1).args[0], /Fixture\.app$/); assert.equal(existsSync(join(f.root, 'build')), false)
})
test('store locale schema is app-owned and defaults must exist', async () => {
  const f = await fixture({ version: 1, store: { root: 'store', locales: [{ app: 'pt', android: 'pt-BR', ios: 'pt-BR' }], defaultLocale: 'en-US' } })
  assert.throws(() => storeSettings(f.ctx), /defaults/)
  f.ctx.config.store.defaultLocale = 'pt-BR'; assert.equal(storeSettings(f.ctx).locales[0].app, 'pt')
  f.ctx.config.store.locales = ['../../escape']; assert.throws(() => storeSettings(f.ctx), /locale/)
})
test('store scaffold creates both stores without overwriting existing text', async () => {
  const f = await fixture({ version: 1, store: { root: 'store', locales: ['en-US'] } }); await f.file('store/fastlane/metadata/android/en-US/title.txt', 'Keep me')
  await store(f.ctx, 'scaffold', []); assert.equal(await readFile(join(f.root, 'store/fastlane/metadata/android/en-US/title.txt'), 'utf8'), 'Keep me')
  assert.ok(existsSync(join(f.root, 'store/fastlane/metadata/android/en-US/full_description.txt'))); assert.ok(existsSync(join(f.root, 'store/fastlane/metadata/ios/en-US/name.txt')))
  f.ctx.flags.strict = true; f.ctx.flags.scope = 'text'; await assert.rejects(store(f.ctx, 'check', []), /checks failed/)
})
test('store CSV preserves commas, quotes, Unicode and newlines', async () => {
  const f = await fixture({ version: 1, store: { root: 'store', locales: ['en-US'] } }, { platform: 'android' })
  for (const field of ['title', 'short_description', 'full_description']) await f.file(`store/fastlane/metadata/android/en-US/${field}.txt`, 'Olá, "world"\nsecond line\n')
  await f.file('store/fastlane/metadata/android/en-US/video.txt', 'https://example.test/video')
  await store(f.ctx, 'export', []); const csv = await readFile(join(f.root, 'store/exports/android.csv'), 'utf8'); assert.ok(csv.startsWith('\uFEFF')); assert.match(csv, /Olá, ""world""\nsecond line/); assert.match(csv, /"video"/); assert.match(csv, /example.test\/video/)
})
test('Fastlane dry-run uses shared lanes and project-local cache, with no writes', async () => {
  const f = await fixture({ version: 1, store: { root: 'store', locales: ['en-US'], androidId: 'app.fixture', playKey: 'private/play.json' } }, { 'dry-run': true, platform: 'android' })
  await store(f.ctx, 'doctor', []); assert.equal(f.calls.length, 0); assert.equal(existsSync(join(f.root, '.rds')), false)
  const lane = f.ctx.plan.at(-1); assert.deepEqual(lane.args.slice(-2), ['android', 'doctor']); assert.equal(lane.env.RDS_STORE_ROOT, join(f.root, 'store')); assert.equal(lane.env.FASTLANE_OPT_OUT_USAGE, '1')
})
test('store verify defaults to every configured store, takes platform and scope, and never uploads', async () => {
  const both = { root: 'store', locales: ['en-US'], androidId: 'app.fixture', playKey: 'private/play.json', iosId: 'app.fixture', appleKey: 'private/apple.json' }
  const verifyLanes = f => f.ctx.plan.filter(x => x.args.at(-2) === 'verify').map(x => x.args.slice(-3))
  let f = await fixture({ version: 1, store: both }, { 'dry-run': true })
  await store(f.ctx, 'verify', []); assert.deepEqual(verifyLanes(f), [['android', 'verify', 'scope:all'], ['ios', 'verify', 'scope:all']])
  assert.equal(f.calls.length, 0); assert.equal(existsSync(join(f.root, '.rds')), false)
  f = await fixture({ version: 1, store: both }, { 'dry-run': true, platform: 'ios', scope: 'text' })
  await store(f.ctx, 'verify', []); assert.deepEqual(verifyLanes(f), [['ios', 'verify', 'scope:text']])
  f = await fixture({ version: 1, store: { root: 'store', locales: ['en-US'], androidId: 'app.fixture', playKey: 'private/play.json' } }, { 'dry-run': true })
  await store(f.ctx, 'verify', []); assert.deepEqual(verifyLanes(f), [['android', 'verify', 'scope:all']])
  f.ctx.flags.platform = 'ios'; await assert.rejects(store(f.ctx, 'verify', []), /Configure store.iosId/)
  f.ctx.flags.platform = 'all'; f.ctx.flags.scope = 'bogus'; await assert.rejects(store(f.ctx, 'verify', []), /scope/)
  f = await fixture({ version: 1, store: both }, { 'dry-run': true })
  await store(f.ctx, 'run', ['ios', 'verify', 'scope:media']); assert.deepEqual(verifyLanes(f), [['ios', 'verify', 'scope:media']])
  await assert.rejects(store(f.ctx, 'run', ['ios', 'listing', 'scope:media']), /only the verify lane/i)
  const ruby = await readFile(new URL('../support/store/verify.rb', import.meta.url), 'utf8')
  assert.ok(ruby.includes('abort_current_edit')); assert.ok(!/upload_to_play_store|deliver\(|\.update!|\.delete!|commit_edit|\.save\b/u.test(ruby))
})
test('store verify compares the release notes of the package version code and accepts an override', async () => {
  const settings = { root: 'store', locales: ['en-US'], androidId: 'app.fixture', playKey: 'private/play.json', iosId: 'app.fixture', appleKey: 'private/apple.json' }
  const lanes = f => f.ctx.plan.filter(x => x.args.includes('verify')).map(x => x.args.slice(x.args.indexOf('verify') - 1))
  let f = await fixture({ version: 1, store: settings }, { 'dry-run': true })
  await f.file('package.json', '{"name":"app","version":"1.0.101"}')
  await store(f.ctx, 'verify', [])
  assert.deepEqual(lanes(f), [['android', 'verify', 'scope:all', 'version_code:1000101'], ['ios', 'verify', 'scope:all']])
  f = await fixture({ version: 1, store: settings }, { 'dry-run': true, platform: 'android', 'version-code': '1000050' })
  await store(f.ctx, 'verify', []); assert.deepEqual(lanes(f), [['android', 'verify', 'scope:all', 'version_code:1000050']])
  f = await fixture({ version: 1, store: settings }, { 'dry-run': true, platform: 'android', 'version-code': 'abc' })
  await assert.rejects(store(f.ctx, 'verify', []), /version-code/)
  const ruby = await readFile(new URL('../support/store/verify.rb', import.meta.url), 'utf8')
  assert.ok(ruby.includes('def self.android_notes') && ruby.includes('release_notes') && ruby.includes('abort_current_edit'))
})
test('only the internal lanes reach testers; every listing lane stays a draft', async () => {
  const f = await fixture({ version: 1, store: { root: 'store', locales: ['en-US'], androidId: 'app.fixture', playKey: 'private/play.json', iosId: 'app.fixture', appleKey: 'private/apple.json' } }, { 'dry-run': true, platform: 'android' })
  const lane = () => f.ctx.plan.at(-1).args.slice(-3)
  await store(f.ctx, 'upload-build', []); assert.deepEqual(lane(), ['android', 'internal', 'status:completed'])
  f.ctx.flags.status = 'draft'; await store(f.ctx, 'upload-build', []); assert.deepEqual(lane(), ['android', 'internal', 'status:draft'])
  f.ctx.flags.status = 'inProgress'; await assert.rejects(store(f.ctx, 'upload-build', []), /status/)
  f.ctx.flags.status = undefined
  await assert.rejects(store(f.ctx, 'run', ['android', 'internal', 'status:halted']), /draft or completed/)
  await assert.rejects(store(f.ctx, 'run', ['android', 'listing', 'track:production', 'rollout:1.0']), /Unsupported/)
  for (const option of ['submit_for_review:true', 'automatic_release:true', 'release_status:completed']) await assert.rejects(store(f.ctx, 'run', ['ios', 'listing', option]), /Unsupported/)
  const content = await readFile(new URL('../support/store/Fastfile', import.meta.url), 'utf8')
  assert.ok(!/submit_for_review: (?!false)/u.test(content)); assert.ok(!content.includes('automatic_release')); assert.ok(!content.includes('rollout'))
  assert.equal(content.match(/release_status:/gu).length, 1); assert.match(content, /track: "internal"/); assert.match(content, /distribute_external: false/)
  assert.match(content, /%w\[draft completed\]\.include\?\(status\)/)
})
test('raw Fastlane cannot bypass checks or run review-submission actions', async () => {
  const f = await fixture({ version: 1, store: { locales: ['en-US'] } }, { 'dry-run': true })
  await assert.rejects(store(f.ctx, 'run', ['ios', 'deliver']), /Unsupported/)
  await assert.rejects(store(f.ctx, 'run', ['ios', 'listing', 'skip_check:true']), /cannot be bypassed/)
  await assert.rejects(store(f.ctx, 'run', ['android', 'previews']), /Unsupported/)
  f.ctx.flags.track = 'production'; await assert.rejects(store(f.ctx, 'upload-build', []), /internal/)
})
test('Ruby support receives application identities and never mutates Git implicitly', async () => {
  const content = await readFile(new URL('../support/store/Fastfile', import.meta.url), 'utf8')
  assert.ok(!content.includes('commit_publish.call')); assert.match(content, /ENV.fetch\("RDS_IOS_ID"\)/); assert.ok(!content.includes('skip_check]'))
  assert.match(content, /RDS_IOS_PROJECT/); assert.match(content, /RDS_DEFAULT_IOS_LOCALE/); assert.match(content, /submit_for_review: false/); assert.match(content, /app_identifier: bundle_id.call/); assert.ok(content.includes('ENV.fetch(\'RDS_STORE_ROOT\').tr("\\\\", "/")'))
})
test('project iOS build settings are resolved per build kind and reach the Fastlane lane, which applies them to any build', async () => {
  const base = { version: 1, store: { root: 'store', locales: ['en-US'], iosId: 'app.fixture', appleKey: 'private/apple.json' }, buildSettings: { ios: { all: ['COMMON=1'], release: ['KIND=release'], 'testflight-only': ['SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) DIAGNOSTICS'] } } }
  const settings = async (config, flags, extra = []) => { const f = await fixture(config, { 'dry-run': true, platform: 'ios', ...flags }); await store(f.ctx, 'upload-build', []); void extra; return JSON.parse(f.ctx.plan.at(-1).env.RDS_IOS_BUILD_SETTINGS) }
  assert.deepEqual(await settings(base, {}), ['COMMON=1', 'KIND=release'], 'a normal build gets all + release only')
  assert.deepEqual(await settings(base, { 'testflight-only': true }), ['COMMON=1', 'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) DIAGNOSTICS'], 'a TestFlight-only build gets all + testflight-only, never the release list')
  assert.deepEqual(await settings({ ...base, buildSettings: undefined }, {}), [], 'nothing is configured by default')
  assert.deepEqual(await settings({ ...base, buildSettings: undefined }, { 'testflight-only': true }), [])
  const direct = await fixture(base, { 'dry-run': true })
  await store(direct.ctx, 'run', ['ios', 'internal', 'testflight_only:true'])
  assert.deepEqual(JSON.parse(direct.ctx.plan.at(-1).env.RDS_IOS_BUILD_SETTINGS), ['COMMON=1', 'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) DIAGNOSTICS'], 'the forwarded lane form resolves the same kind')
  const content = await readFile(new URL('../support/store/Fastfile', import.meta.url), 'utf8')
  assert.match(content, /JSON\.parse\(ENV\.fetch\("RDS_IOS_BUILD_SETTINGS", "\[\]"\)\)/)
  assert.ok(!content.includes('RDS_IOS_TESTFLIGHT_ONLY_SETTINGS'))
  assert.match(content, /value\.shellescape/)
})
test('an iOS build can be made TestFlight-only on request, and nothing else changes by default', async () => {
  const f = await fixture({ version: 1, store: { root: 'store', locales: ['en-US'], androidId: 'app.fixture', playKey: 'private/play.json', iosId: 'app.fixture', appleKey: 'private/apple.json' } }, { 'dry-run': true, platform: 'ios' })
  const lane = () => f.ctx.plan.at(-1).args.slice(f.ctx.plan.at(-1).args.indexOf('ios'))
  await store(f.ctx, 'upload-build', []); assert.deepEqual(lane(), ['ios', 'internal', 'status:completed'], 'the default build stays eligible for a release')
  f.ctx.flags['testflight-only'] = true
  await store(f.ctx, 'upload-build', []); assert.deepEqual(lane(), ['ios', 'internal', 'status:completed', 'testflight_only:true'])
  await store(f.ctx, 'run', ['ios', 'internal', 'testflight_only:true']); assert.deepEqual(lane(), ['ios', 'internal', 'testflight_only:true'])
  await store(f.ctx, 'run', ['ios', 'internal', 'testflight_only:false'])
  await assert.rejects(store(f.ctx, 'run', ['ios', 'internal', 'testflight_only:maybe']), /testflight_only must be true or false/)
  await assert.rejects(store(f.ctx, 'run', ['android', 'internal', 'testflight_only:true']), /only to the iOS internal lane/)
  await assert.rejects(store(f.ctx, 'run', ['ios', 'listing', 'testflight_only:true']), /only to the iOS internal lane/)
  f.ctx.flags.platform = 'android'
  await assert.rejects(store(f.ctx, 'upload-build', []), /--testflight-only applies only to --platform ios/)
  const content = await readFile(new URL('../support/store/Fastfile', import.meta.url), 'utf8')
  assert.match(content, /build_params\[:export_options\] = \{ testFlightInternalTestingOnly: true \} if testflight_only/)
  assert.equal(content.match(/testFlightInternalTestingOnly/gu).length, 2, 'only in the guarded assignment and its comment')
  assert.match(content, /testflight_only = options\[:testflight_only\]\.to_s == "true"/)
})
