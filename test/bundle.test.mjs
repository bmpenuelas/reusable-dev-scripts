import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundleNode, refreshBundleLock } from '../dist/bundle.js'
import { hostinger } from '../dist/hostinger.js'
import { validateConfig } from '../dist/config.js'
import { parseYamlSubset } from '../dist/workspace.js'
import { main } from '../dist/cli.js'
import { fixture } from './helpers.mjs'

for (const key of ['HOSTINGER_API_TOKEN']) delete process.env[key]

const json = value => JSON.stringify(value, null, 2)
const read = (f, path) => readFileSync(join(f.root, path), 'utf8')
const readJson = (f, path) => JSON.parse(read(f, path))

/** app -> lib-a (workspace:*) -> lib-b (workspace:^), pnpm catalogs, a dev dependency to keep and a second app's build output. */
async function workspace(bundle = {}, flags = { env: 'staging' }, extra = {}) {
  const f = await fixture({
    version: 1,
    bundles: { api: { package: 'apps/api', include: [{ from: 'apps/api/.env.{env}', to: '.env' }, { from: 'apps/web/dist', to: 'public' }], require: [{ path: 'apps/api/dist/main.js', hint: 'run pnpm build first' }], keepDevDependencies: ['prisma'], scripts: { start: 'node dist/main.js', postinstall: null }, packageJson: { engines: { node: '>=22' } }, ...bundle } },
    ...extra,
  }, flags)
  await f.file('package.json', json({ name: 'root', private: true, packageManager: 'pnpm@9.0.0' }))
  await f.file('pnpm-workspace.yaml', [
    '# workspace', 'packages:', "  - 'apps/*'", '  - packages/*', "  - '!packages/ignored'", '', 'catalog:', '  zod: ^3.23.0', "  prisma: '^6.0.0'", '', 'catalogs:', '  legacy:', '    left-pad: 1.0.0', '',
  ].join('\n'))
  await f.file('apps/api/package.json', json({
    name: '@acme/api', version: '1.2.3', private: true, main: 'dist/main.js', packageManager: 'pnpm@9.0.0', pnpm: { overrides: {} },
    scripts: { build: 'tsc', start: 'tsx src/main.ts', postinstall: 'prisma generate', dev: 'tsx watch' },
    dependencies: { '@acme/lib-a': 'workspace:*', zod: 'catalog:', express: '^4.0.0' },
    devDependencies: { prisma: 'catalog:', typescript: '^5.0.0' },
  }))
  await f.file('apps/api/dist/main.js', 'console.log("api")')
  await f.file('apps/api/dist/main.js.map', '{}')
  await f.file('apps/api/dist/tsconfig.tsbuildinfo', '{}')
  await f.file('apps/api/src/main.ts', 'secret source')
  await f.file('apps/api/.env.staging', 'DATABASE_URL=fake')
  await f.file('apps/web/dist/index.html', '<html></html>')
  await f.file('packages/lib-a/package.json', json({ name: '@acme/lib-a', version: '0.2.0', main: 'dist/index.js', files: ['dist'], dependencies: { '@acme/lib-b': 'workspace:^', 'left-pad': 'catalog:legacy' }, devDependencies: { vitest: '^1.0.0' } }))
  await f.file('packages/lib-a/dist/index.js', 'module.exports = require("@acme/lib-b")')
  await f.file('packages/lib-b/package.json', json({ name: '@acme/lib-b', version: '0.3.0', main: 'dist/index.js', files: ['dist', '!dist/**/*.test.js'], dependencies: { dayjs: '^1.11.0' }, devDependencies: { vitest: '^1.0.0' } }))
  await f.file('packages/lib-b/dist/index.js', 'module.exports = 1')
  await f.file('packages/lib-b/dist/index.test.js', 'test')
  await f.file('packages/ignored/package.json', json({ name: '@acme/ignored', version: '1.0.0' }))
  return f
}
const tree = async dir => (await readdir(dir, { recursive: true, withFileTypes: true })).filter(item => item.isFile()).map(item => join(item.parentPath, item.name).slice(dir.length + 1).replaceAll('\\', '/')).sort()

test('bundles a workspace package with vendored workspace dependencies, catalogs, kept dev dependencies and includes', async () => {
  const f = await workspace()
  const output = await bundleNode(f.ctx, 'api')
  assert.equal(output, join(f.root, 'deploy', 'api-staging'))
  assert.deepEqual(await tree(output), [
    '.env', 'bundle-manifest.json', 'dist/main.js', 'dist/main.js.map', 'package.json', 'public/index.html',
    'vendor/acme-lib-a/dist/index.js', 'vendor/acme-lib-a/package.json', 'vendor/acme-lib-b/dist/index.js', 'vendor/acme-lib-b/package.json',
  ])
  const pkg = readJson(f, 'deploy/api-staging/package.json')
  assert.deepEqual(pkg.dependencies, { '@acme/lib-a': 'file:./vendor/acme-lib-a', dayjs: '^1.11.0', express: '^4.0.0', 'left-pad': '1.0.0', prisma: '^6.0.0', zod: '^3.23.0' })
  for (const field of ['devDependencies', 'packageManager', 'pnpm', 'workspaces']) assert.equal(pkg[field], undefined)
  assert.deepEqual(pkg.scripts, { build: 'tsc', start: 'node dist/main.js', dev: 'tsx watch' })
  assert.deepEqual(pkg.engines, { node: '>=22' })
  const libA = readJson(f, 'deploy/api-staging/vendor/acme-lib-a/package.json')
  assert.deepEqual(libA.dependencies, { '@acme/lib-b': 'file:../acme-lib-b', 'left-pad': '1.0.0' })
  assert.equal(libA.devDependencies, undefined); assert.equal(libA.private, true); assert.equal(libA.version, '0.2.0')
  assert.deepEqual(readJson(f, 'deploy/api-staging/vendor/acme-lib-b/package.json').dependencies, { dayjs: '^1.11.0' })
  const manifest = readJson(f, 'deploy/api-staging/bundle-manifest.json')
  assert.deepEqual(manifest.source, { name: '@acme/api', version: '1.2.3' })
  assert.deepEqual(manifest.workspaceDependencies.map(item => [item.name, item.version]), [['@acme/lib-a', '0.2.0'], ['@acme/lib-b', '0.3.0']])
  assert.equal(manifest.files.find(file => file.path === 'dist/main.js').sha256.length, 64)
  assert.equal(manifest.files.find(file => file.path === '.env').sha256, null)
  assert.ok(!JSON.stringify(manifest).includes('DATABASE_URL'))
  assert.ok(f.messages.some(line => /@acme\/lib-a workspace:\* -> file:\.\/vendor\/acme-lib-a/.test(line)))
})

test('a second run replaces the previous output and manifest can be turned off', async () => {
  const f = await workspace({ manifest: false })
  await bundleNode(f.ctx, 'api')
  await f.file('deploy/api-staging/stale.txt', 'old')
  await bundleNode(f.ctx, 'api')
  assert.ok(!existsSync(join(f.root, 'deploy/api-staging/stale.txt')))
  assert.ok(!existsSync(join(f.root, 'deploy/api-staging/bundle-manifest.json')))
})

test('a missing required file fails with its hint and writes nothing', async () => {
  const f = await workspace()
  await f.file('deploy/api-staging/keep.txt', 'previous bundle')
  await import('node:fs').then(fs => fs.rmSync(join(f.root, 'apps/api/dist/main.js')))
  await assert.rejects(bundleNode(f.ctx, 'api'), /apps\/api\/dist\/main\.js \(run pnpm build first\)/)
  assert.equal(read(f, 'deploy/api-staging/keep.txt'), 'previous bundle')
})

test('an output outside the project is rejected, through .. and through a symlink', async () => {
  for (const output of ['../escape', 'C:/escape', '/escape']) {
    const f = await workspace({ output })
    await assert.rejects(bundleNode(f.ctx, 'api'), /inside its project/)
  }
  const outside = await mkdtemp(join(tmpdir(), 'rds-outside-'))
  const f = await workspace({ output: 'deploy/link/api' })
  await f.file('deploy/.keep', '')
  symlinkSync(outside, join(f.root, 'deploy', 'link'), 'junction')
  await assert.rejects(bundleNode(f.ctx, 'api'), /symlink/)
  assert.deepEqual(await readdir(outside), [])
  const root = await workspace({ output: '.' })
  await assert.rejects(bundleNode(root.ctx, 'api'), /must not replace the project directory/)
})

test('an output that contains a source is rejected before anything is deleted', async () => {
  const f = await workspace({ output: 'apps' })
  await assert.rejects(bundleNode(f.ctx, 'api'), /contains source/)
  assert.ok(existsSync(join(f.root, 'apps/api/package.json')))
})

test('dry-run prints the plan and writes nothing', async () => {
  const f = await workspace({}, { env: 'staging', 'dry-run': true })
  await f.file('deploy/api-staging/keep.txt', 'previous')
  await bundleNode(f.ctx, 'api')
  assert.equal(read(f, 'deploy/api-staging/keep.txt'), 'previous')
  assert.deepEqual(await tree(join(f.root, 'deploy/api-staging')), ['keep.txt'])
  const log = f.messages.join('\n')
  assert.match(log, /\[plan\] Bundle api \(staging\): @acme\/api@1\.2\.3 -> deploy\/api-staging/)
  assert.match(log, /vendor @acme\/lib-b@0\.3\.0 -> vendor\/acme-lib-b: 1 file/)
  assert.match(log, /zod catalog: -> \^3\.23\.0/)
  assert.match(log, /nothing was written/)
  assert.ok(!log.includes('DATABASE_URL'))
})

test('workspaceDependencies error refuses workspace references, and unresolvable references fail clearly', async () => {
  const f = await workspace({ workspaceDependencies: 'error' })
  await assert.rejects(bundleNode(f.ctx, 'api'), /@acme\/lib-a \(workspace:\*\) is a workspace dependency/)
  const missing = await workspace()
  await missing.file('apps/api/package.json', json({ name: '@acme/api', version: '1', dependencies: { nope: 'catalog:', other: 'catalog:legacy', '@acme/ghost': 'workspace:*', stray: 'link:../../elsewhere' } }))
  await assert.rejects(bundleNode(missing.ctx, 'api'), error => /nope: pnpm-workspace\.yaml has no catalog entry/.test(error.message) && /other: pnpm-workspace\.yaml has no catalogs\.legacy/.test(error.message) && /@acme\/ghost.*not a package of this workspace/.test(error.message) && /not a workspace package/.test(error.message))
  const kept = await workspace({ keepDevDependencies: ['absent'] })
  await assert.rejects(bundleNode(kept.ctx, 'api'), /keepDevDependencies names absent/)
})

test('link: and file: references to sibling packages are vendored, and package.json workspaces are discovered', async () => {
  const f = await workspace({ keepDevDependencies: [] })
  const fs = await import('node:fs')
  fs.rmSync(join(f.root, 'pnpm-workspace.yaml'))
  await f.file('package.json', json({ name: 'root', workspaces: ['apps/*', 'packages/*'] }))
  await f.file('apps/api/package.json', json({ name: '@acme/api', version: '1.0.0', dependencies: { '@acme/lib-a': 'link:../../packages/lib-a', 'lib-b-alias': 'file:../../packages/lib-b' } }))
  await f.file('packages/lib-a/package.json', json({ name: '@acme/lib-a', version: '0.2.0', main: 'dist/index.js', files: ['dist'] }))
  await bundleNode(f.ctx, 'api')
  const pkg = readJson(f, 'deploy/api-staging/package.json')
  assert.equal(pkg.dependencies['@acme/lib-a'], 'file:./vendor/acme-lib-a')
  assert.equal(pkg.dependencies['lib-b-alias'], 'file:./vendor/acme-lib-b')
})

test('files, optional includes, dependency edits and an explicit file list', async () => {
  const f = await workspace({ files: ['dist/main.js'], include: [{ from: 'apps/missing', optional: true }], require: [], dependencies: { add: { pm2: '^5.0.0' }, remove: ['express'] }, scripts: { start: 'node dist/main.js' } })
  await bundleNode(f.ctx, 'api')
  assert.ok(!existsSync(join(f.root, 'deploy/api-staging/dist/main.js.map')))
  const pkg = readJson(f, 'deploy/api-staging/package.json')
  assert.equal(pkg.dependencies.express, undefined); assert.equal(pkg.dependencies.pm2, '^5.0.0')
  const required = await workspace({ include: [{ from: 'apps/missing' }] })
  await assert.rejects(bundleNode(required.ctx, 'api'), /include apps\/missing does not exist/)
  const duplicate = await workspace({ include: [{ from: 'apps/api/dist/main.js', to: 'dist/main.js' }] })
  await assert.rejects(bundleNode(duplicate.ctx, 'api'), /more than one source writes dist\/main\.js/)
  const escape = await workspace({ include: [{ from: 'apps/web/dist', to: '../outside' }] })
  await assert.rejects(bundleNode(escape.ctx, 'api'), /"to" must stay inside the bundle/)
})

test('an environment is required only when the settings use it, and overrides apply per environment', async () => {
  const plain = await fixture({ version: 1, bundles: { api: { package: 'apps/api' } } }, {})
  await plain.file('apps/api/package.json', json({ name: 'api', version: '1.0.0', files: ['dist'] }))
  await plain.file('apps/api/dist/main.js', '')
  assert.equal(await bundleNode(plain.ctx, 'api'), join(plain.root, 'deploy', 'api'))
  const named = await fixture({ version: 1, bundles: { api: { package: 'apps/api' } } }, { env: 'qa' })
  await named.file('apps/api/package.json', json({ name: 'api', version: '1.0.0', files: ['dist'] }))
  await named.file('apps/api/dist/main.js', '')
  assert.equal(await bundleNode(named.ctx, 'api'), join(named.root, 'deploy', 'api-qa'))
  const needs = await workspace({}, {})
  await assert.rejects(bundleNode(needs.ctx, 'api'), /explicit --env/)
  const override = await workspace({ environments: { production: { output: 'out/{name}/{env}', packageJson: { engines: { node: '>=24' } } } } }, { env: 'production' })
  await override.file('apps/api/.env.production', 'X=1')
  await bundleNode(override.ctx, 'api')
  assert.equal(readJson(override, 'out/api/production/package.json').engines.node, '>=24')
})

test('the CLI runs bundle node from a configuration file', async () => {
  const f = await workspace()
  await f.file('reusable-dev-scripts.config.json', json({ version: 1, bundles: { api: { package: 'apps/api', files: ['dist/main.js'], manifest: false } } }))
  const lines = []
  await main(['bundle', 'node', '--cwd', f.root, '--target', 'api', '--dry-run'], undefined, line => lines.push(line))
  assert.ok(lines.some(line => /\[plan\] Bundle api: @acme\/api@1\.2\.3 -> deploy\/api/.test(line)))
  assert.ok(!existsSync(join(f.root, 'deploy')))
  await assert.rejects(main(['bundle', 'node', '--cwd', f.root, '--target', 'unknown'], undefined, () => {}), /Select a configured bundle/)
  await main(['bundle', 'node', '--help'], undefined, line => lines.push(line))
  assert.ok(lines.some(line => /rds bundle node/.test(line) && /--target/.test(line)))
})

test('bundle configuration is validated', () => {
  const bad = bundle => () => validateConfig({ version: 1, bundles: { api: bundle } })
  assert.throws(bad({}), /package must be a non-empty path/)
  assert.throws(bad({ package: 'a', extra: 1 }), /Unknown bundles\.api field: extra/)
  assert.throws(bad({ package: 'a', workspaceDependencies: 'copy' }), /vendor or error/)
  assert.throws(bad({ package: 'a', include: [{ to: 'x' }] }), /include from/)
  assert.throws(bad({ package: 'a', scripts: { start: 1 } }), /command string or null/)
  assert.throws(bad({ package: 'a', dependencies: { add: { x: 1 } } }), /version strings/)
  assert.throws(bad({ package: 'a', environments: { 'bad env': {} } }), /Invalid bundle environment/)
  assert.throws(bad({ package: 'a', environments: { staging: { output: '' } } }), /output must be a non-empty path/)
  assert.throws(() => validateConfig({ version: 1, bundles: { 'bad name': { package: 'a' } } }), /bundle name/)
  assert.doesNotThrow(bad({ package: 'a', environments: { staging: { manifest: false } }, scripts: { start: null }, require: [{ path: 'x', hint: 'build' }] }))
})

test('the YAML subset reads pnpm workspace files and refuses what it cannot read', () => {
  assert.deepEqual(parseYamlSubset("packages:\n- a/*\n- 'b'  # note\ncatalog:\n  '@s/x': \"^1\"\n  y: ~1.0.0\nlist: [p, 'q']\n"), { packages: ['a/*', 'b'], catalog: { '@s/x': '^1', y: '~1.0.0' }, list: ['p', 'q'] })
  for (const source of ['a: &anchor 1', 'a: |\n  text', 'a: {b: 1}', 'a:\n  - b: 1']) assert.throws(() => parseYamlSubset(source), /does not read/)
})

test('hostinger deploy --bundle builds the named bundle first and uploads its output', async () => {
  const config = { version: 1, bundles: { api: { package: 'apps/api' } }, hostinger: { credentialsFile: 'credentials.env', targets: { api: { bundle: 'api', username: 'u123456789', domain: 'api.example.com', envFile: 'backend.env' } } } }
  const make = async flags => {
    const f = await fixture(config, { env: 'staging', yes: true, ...flags })
    await f.file('credentials.env', 'HOSTINGER_API_TOKEN=fake-host-token\n')
    await f.file('backend.env', 'APP_ENV=staging\n')
    await f.file('apps/api/package.json', json({ name: 'api', version: '1.0.0', files: ['dist'], main: 'dist/main.js' }))
    await f.file('apps/api/dist/main.js', '')
    return f
  }
  const dry = await make({ 'dry-run': true, bundle: true })
  await hostinger(dry.ctx, 'deploy', async () => { throw new Error('must not request') })
  assert.ok(dry.messages.some(line => /\[plan\] Bundle api/.test(line)))
  assert.ok(!existsSync(join(dry.root, 'deploy')))
  const f = await make({ bundle: true })
  const calls = []
  f.ctx.runner = async step => {
    calls.push(step)
    return { stdout: step.args[0] === 'up' && step.args[1] === '--help' ? '--entry-file --source --no-wait --output-directory --root-directory' : JSON.stringify({ data: { buildState: 'completed' } }), stderr: '' }
  }
  await hostinger(f.ctx, 'deploy', async () => new Response(JSON.stringify({ success: true, result: {} }), { status: 200, headers: { 'content-type': 'application/json' } }))
  const up = calls.find(step => step.args[0] === 'up' && step.args[1] !== '--help')
  assert.equal(up.args[1], join(f.root, 'deploy', 'api-staging'))
  assert.ok(existsSync(join(f.root, 'deploy', 'api-staging', 'package.json')))
  const other = await make({ bundle: true })
  other.ctx.config.hostinger.targets.api = { ...config.hostinger.targets.api, directory: 'elsewhere' }
  await assert.rejects(hostinger(other.ctx, 'deploy', async () => { throw new Error('must not request') }), /must be the bundle output/)
  const unnamed = await make({ bundle: true })
  unnamed.ctx.config.hostinger.targets.api = { username: 'u123456789', domain: 'api.example.com', envFile: 'backend.env' }
  await assert.rejects(hostinger(unnamed.ctx, 'deploy', async () => {}), /named by the Hostinger target/)
})

test('keepScripts keeps only the listed scripts and skipHostBuild removes build and stops the host build', async () => {
  const config = { version: 1, bundles: { api: { package: 'apps/api', keepScripts: ['start', 'build'], skipHostBuild: true } }, hostinger: { credentialsFile: 'credentials.env', targets: { api: { bundle: 'api', username: 'u123456789', domain: 'api.example.com', envFile: 'backend.env' } } } }
  const f = await fixture(config, { env: 'staging', yes: true, bundle: true })
  await f.file('credentials.env', 'HOSTINGER_API_TOKEN=fake-host-token\n')
  await f.file('backend.env', 'APP_ENV=staging\n')
  await f.file('apps/api/package.json', json({ name: 'api', version: '1.0.0', files: ['dist'], scripts: { start: 'node dist/main.js', build: 'tsc', dev: 'tsx', 'db:reset': 'prisma migrate reset' } }))
  await f.file('apps/api/dist/main.js', '')
  const calls = []
  f.ctx.runner = async step => { calls.push(step); return { stdout: step.args[1] === '--help' ? '--entry-file --source --no-wait --output-directory --root-directory' : JSON.stringify({ data: { buildState: 'completed' } }), stderr: '' } }
  await hostinger(f.ctx, 'deploy', async () => new Response(JSON.stringify({ success: true, result: {} }), { status: 200, headers: { 'content-type': 'application/json' } }))
  const written = JSON.parse(readFileSync(join(f.root, 'deploy', 'api-staging', 'package.json'), 'utf8'))
  assert.deepEqual(written.scripts, { start: 'node dist/main.js' })
  assert.ok(!calls.find(step => step.args[0] === 'up' && step.args[1] !== '--help').args.includes('--build-script'))
  assert.throws(() => validateConfig({ version: 1, bundles: { api: { package: 'a', skipHostBuild: true, scripts: { build: 'tsc' } } } }), /skipHostBuild conflicts/)
  assert.throws(() => validateConfig({ version: 1, bundles: { api: { package: 'a', keepScripts: 'start' } } }), /keepScripts/)
})

test('standalone lock refresh copies only the reviewed lock after audit and rebuilds the manifest', async () => {
  const f = await workspace({ include: [{ from: 'locks/server.json', to: 'package-lock.json' }] }, { env: 'staging', yes: true })
  await f.file('locks/server.json', '{}')
  f.ctx.runner = async step => {
    assert.equal(step.command, 'npm')
    if (step.args[0] === 'install') {
      assert.ok(step.args.includes('--ignore-scripts'))
      const p = JSON.parse(readFileSync(join(step.cwd, 'package.json'), 'utf8'))
      writeFileSync(join(step.cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': p } }))
    } else assert.equal(step.args[0], 'audit')
    return { stdout: '', stderr: '' }
  }
  await refreshBundleLock(f.ctx)
  assert.equal(readJson(f, 'locks/server.json').lockfileVersion, 3)
  const before = read(f, 'locks/server.json')
  f.ctx.runner = async step => { if (step.args[0] === 'audit') throw new Error('audit failed'); return { stdout: '', stderr: '' } }
  await assert.rejects(refreshBundleLock(f.ctx), /audit failed/)
  assert.equal(read(f, 'locks/server.json'), before)
})