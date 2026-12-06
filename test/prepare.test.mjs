import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../dist/cli.js'
import { validateConfig } from '../dist/config.js'
import { Failure } from '../dist/runtime.js'
import { fingerprint } from '../dist/prepare.js'
import { rebuildStaleBuild, staleBuildWarning } from '../dist/stale.js'
import { fixture } from './helpers.mjs'

// A CI runner sets CI=true, which would make every run unattended.
for (const key of ['CI', 'RDS_NON_INTERACTIVE']) delete process.env[key]

async function project(config) {
  const f = await fixture(config)
  await f.file('reusable-dev-scripts.config.json', JSON.stringify(config))
  const run = (args, runner) => { const logs = []; return main([...args, '--cwd', f.root], runner, line => logs.push(line)).then(() => logs) }
  return { ...f, run }
}
const ok = calls => async call => { calls.push(call); return { stdout: '', stderr: '' } }
const names = calls => calls.map(call => call.label)

const config = {
  version: 1,
  prepare: {
    steps: {
      install: { command: ['pnpm', 'install'], inputs: ['package.json', 'apps/*/package.json'], creates: ['node_modules'] },
      env: { command: ['rds', 'env', 'generate', '--env', '{env}'], environment: { MODE: '{env}' } },
      a: { command: ['node', 'a.mjs'], label: 'Step A' },
      b: { command: ['node', 'b.mjs'], label: 'Step B' },
      c: { command: ['node', 'c.mjs'], label: 'Step C', verbose: true, root: 'sub' },
    },
    profiles: { dev: ['env', ['a', 'b'], 'c'], full: ['install', 'env'] },
  },
  dev: { processes: [{ name: 'api', command: ['node', '-e', ''] }], prepare: 'dev' },
}

test('prepare validates steps, profiles and the dev profile reference', () => {
  assert.equal(validateConfig(config).prepare.profiles.dev.length, 3)
  const bad = patch => ({ ...config, prepare: { ...config.prepare, ...patch } })
  assert.throws(() => validateConfig(bad({ profiles: { dev: ['missing'] } })), /unknown step: missing/)
  assert.throws(() => validateConfig(bad({ profiles: { dev: [['a', 'nope']] } })), /unknown step: nope/)
  assert.throws(() => validateConfig(bad({ profiles: {} })), /non-empty object/)
  assert.throws(() => validateConfig(bad({ steps: { x: { command: 'node x' } } })), /argv/)
  assert.throws(() => validateConfig(bad({ steps: { x: { command: ['x'], inputs: 'package.json' } } })), /inputs must be an array/)
  assert.throws(() => validateConfig(bad({ steps: { x: { command: ['x'], surprise: 1 } } })), /Unknown prepare step field/)
  assert.throws(() => validateConfig({ ...config, dev: { ...config.dev, prepare: 'missing' } }), /dev.prepare must name a prepare profile/)
  assert.throws(() => validateConfig({ version: 1, wait: { targets: { db: { port: 1, host: 'h', start: 'docker up' } } } }), /argv/)
})

test('a profile runs its steps in order with expanded environment values and quiet output unless verbose', async () => {
  const p = await project(config)
  await p.file('sub/.keep')
  const calls = []
  const logs = await p.run(['prepare', '--profile', 'dev', '--env', 'staging'], ok(calls))
  assert.deepEqual(names(calls), ['env', 'Step A', 'Step B', 'Step C'])
  assert.equal(calls[0].env.MODE, 'staging'); assert.deepEqual(calls[0].args, ['env', 'generate', '--env', 'staging'])
  assert.equal(calls[0].capture, true); assert.equal(calls[3].capture, false); assert.ok(calls[3].cwd.endsWith('sub'))
  assert.match(logs.join(' '), /Prepared dev in/)
})

test('the two steps of a group are both running before either finishes', async () => {
  const p = await project(config)
  await p.file('sub/.keep')
  const running = new Set(); let overlap = false
  await p.run(['prepare', '--profile', 'dev'], async call => {
    if (call.label === 'Step A' || call.label === 'Step B') {
      running.add(call.label); await new Promise(resolve => setTimeout(resolve, 30)); overlap ||= running.size === 2; running.delete(call.label)
    }
    return { stdout: '', stderr: '' }
  })
  assert.ok(overlap)
})

test('a failing quiet step prints its captured output and stops the profile', async () => {
  const p = await project(config)
  const calls = []
  const logs = []
  await assert.rejects(main(['prepare', '--profile', 'dev', '--cwd', p.root], async call => {
    calls.push(call)
    if (call.label === 'Step B') throw new Failure('Step B failed', 3, 'boom: details')
    return { stdout: '', stderr: '' }
  }, line => logs.push(line)), /Step B failed/)
  assert.ok(logs.includes('boom: details'))
  assert.ok(!names(calls).includes('Step C'))
})

test('an unknown or missing profile is refused, and dry-run plans without running or stamping', async () => {
  const p = await project(config)
  await assert.rejects(p.run(['prepare', '--profile', 'nope'], ok([])), /Unknown prepare profile "nope"/)
  await assert.rejects(p.run(['prepare'], ok([])), /Name a profile/)
  const calls = []
  const logs = await p.run(['prepare', '--profile', 'full', '--dry-run'], ok(calls))
  assert.match(logs.join('\n'), /\[plan\] Prepare full/)
  assert.equal(existsSync(join(p.root, '.rds/state')), false)
})

test('a step with inputs and creates is skipped until its inputs change or its output is missing', async () => {
  const p = await project(config)
  await p.file('package.json', '{"name":"root"}'); await p.file('apps/api/package.json', '{"name":"api"}'); await p.file('node_modules/.keep')
  const calls = []
  await p.run(['prepare', '--profile', 'full'], ok(calls))
  assert.deepEqual(names(calls), ['install', 'env'])
  calls.length = 0
  const logs = await p.run(['prepare', '--profile', 'full'], ok(calls))
  assert.deepEqual(names(calls), ['env'])
  assert.match(logs.join('\n'), /install is up to date/)
  calls.length = 0
  await p.file('apps/api/package.json', '{"name":"api","dependencies":{"x":"1"}}')
  await p.run(['prepare', '--profile', 'full'], ok(calls))
  assert.deepEqual(names(calls), ['install', 'env'])
  calls.length = 0
  await rm(join(p.root, 'node_modules'), { recursive: true })
  await p.run(['prepare', '--profile', 'full'], ok(calls))
  assert.deepEqual(names(calls), ['install', 'env'])
})

test('a failed step leaves no stamp, so it runs again', async () => {
  const p = await project(config)
  await p.file('package.json', '{}'); await p.file('node_modules/.keep')
  await assert.rejects(p.run(['prepare', '--profile', 'full'], async () => { throw new Failure('install failed') }), /install failed/)
  const calls = []
  await p.run(['prepare', '--profile', 'full'], ok(calls))
  assert.deepEqual(names(calls), ['install', 'env'])
})

test('fingerprints follow content, support one-segment wildcards and ignore node_modules', async () => {
  const f = await fixture()
  await f.file('apps/a/package.json', '1'); await f.file('apps/b/package.json', '2'); await f.file('apps/b/node_modules/x/package.json', 'ignored')
  const before = fingerprint(f.root, ['apps/*/package.json'])
  assert.equal(before, fingerprint(f.root, ['apps/*/package.json']))
  await f.file('apps/b/node_modules/x/package.json', 'still ignored')
  assert.equal(before, fingerprint(f.root, ['apps']))
  await f.file('apps/b/package.json', '3')
  assert.notEqual(before, fingerprint(f.root, ['apps/*/package.json']))
  assert.notEqual(fingerprint(f.root, ['missing']), fingerprint(f.root, ['missing'], 'extra'))
  assert.throws(() => fingerprint(f.root, ['../outside']), /inside the project/)
  assert.equal(fingerprint(f.root, [join(f.root, 'apps', '*', 'package.json')]), fingerprint(f.root, ['apps/*/package.json']))
})

test('prepare and Expo fingerprints refuse links outside the config root; dry-run does not fingerprint', async t => {
  const outside = await fixture()
  await outside.file('input.json', '{}')
  const p = await project({ version: 1, expo: { prebuildInputs: ['linked/input.json'] }, prepare: { steps: { generate: { command: ['node', 'generate.mjs'], inputs: ['*/input.json'] } }, profiles: { dev: ['generate'] } } })
  assert.throws(() => fingerprint(p.root, [join(outside.root, 'input.json')]), /must stay inside the project/)
  try { await symlink(outside.root, join(p.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir') } catch (error) {
    if (!['EACCES', 'EPERM', 'ENOSYS'].includes(error.code)) throw error
    return t.skip('directory links unavailable')
  }
  const prepare = ['prepare', '--profile', 'dev'], prebuild = ['expo', 'prebuild', '--platform', 'android', '--if-changed']
  const calls = []
  for (const command of [prepare, prebuild]) {
    await assert.rejects(p.run(command, ok(calls)), /escapes project through a symlink/)
    await p.run([...command, '--dry-run'], ok(calls))
  }
  assert.deepEqual(calls, [])
  assert.equal(existsSync(join(p.root, '.rds/state')), false)
})

test('dev start runs the dev.prepare profile before the processes, unless --skip-prepare', async () => {
  const p = await project(config)
  await p.file('sub/.keep')
  const calls = []
  await p.run(['dev', 'start'], ok(calls))
  assert.deepEqual(names(calls), ['env', 'Step A', 'Step B', 'Step C', 'Dev process api'])
  calls.length = 0
  await p.run(['dev', 'start', '--skip-prepare'], ok(calls))
  assert.deepEqual(names(calls), ['Dev process api'])
})

test('wait tcp starts a local target only when nothing answers, and never a remote one', async () => {
  const closed = await new Promise(resolve => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) }) })
  const start = ['docker', 'compose', 'up', '-d']
  const p = await project({ version: 1, production: { verify: [['node', 'verify.mjs']] }, wait: { targets: {
    local: { host: '127.0.0.1', port: closed, timeout: 1, start, hint: 'start it' },
    remote: { host: '127.remote.invalid', port: 5432, timeout: 1, start },
  } } })
  const calls = []
  await assert.rejects(p.run(['wait', 'tcp', '--target', 'local'], ok(calls)), /not reachable\. start it/)
  assert.deepEqual(calls.map(call => [call.command, call.args, call.label]), [['docker', ['compose', 'up', '-d'], 'Start local']])
  calls.length = 0
  await assert.rejects(p.run(['wait', 'tcp', '--target', 'remote'], ok(calls)), /not reachable/)
  assert.deepEqual(calls, [])
  const protectedWait = ['wait', 'tcp', '--target', 'local', '--env', 'production']
  await assert.rejects(p.run(protectedWait, ok(calls)), /requires --allow-production/)
  assert.deepEqual(calls, [])
  await assert.rejects(p.run([...protectedWait, '--allow-production'], ok(calls)), /not reachable/)
  assert.deepEqual(names(calls), ['Project hook', 'Start local'])
  calls.length = 0
  const server = createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const up = await project({ version: 1, wait: { targets: { db: { host: '127.0.0.1', port: server.address().port, timeout: 2, start } } } })
  try {
    await up.run(['wait', 'tcp'], ok(calls))
    assert.deepEqual(calls, [])
  } finally { server.close() }
})

test('a stale linked executable never rebuilds for dry-run, help or version', async () => {
  const f = await fixture()
  await f.file('package.json', JSON.stringify({ type: 'module', scripts: { build: 'node build.cjs' } }))
  await f.file('tsconfig.json', '{}')
  await f.file('build.cjs', "require('node:fs').writeFileSync('dist/ran', 'built')")
  await f.file('bin/.keep'); await f.file('dist/result.js', 'export const runCli = async () => 0')
  for (const file of ['bin/rds.mjs', 'dist/stale.js', 'dist/runtime.js']) await copyFile(new URL(`../${file}`, import.meta.url), join(f.root, file))
  const old = new Date(Date.now() - 60_000)
  for (const file of ['dist', 'dist/result.js', 'dist/stale.js', 'dist/runtime.js', 'package.json']) await utimes(join(f.root, file), old, old)
  await f.file('src/example.ts', '')
  const env = { ...process.env }
  for (const key of ['RDS_AUTO_BUILD', 'RDS_REBUILT', 'RDS_STALE_BUILD_CHECK']) delete env[key]
  for (const args of [['prepare', '--dry-run'], ['--help'], ['--version']]) {
    const result = spawnSync(process.execPath, [join(f.root, 'bin/rds.mjs'), ...args], { cwd: f.root, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /older than its sources/)
    assert.equal(existsSync(join(f.root, 'dist/ran')), false)
  }
  const live = spawnSync(process.execPath, [join(f.root, 'bin/rds.mjs'), 'exec', '--', 'tool', '--dry-run'], { cwd: f.root, env, encoding: 'utf8' })
  assert.equal(live.status, 0, live.stderr)
  assert.equal(existsSync(join(f.root, 'dist/ran')), true, 'a forwarded flag does not make rds itself dry-run')
})

test('prebuild --if-changed regenerates only when the app config, package.json, plugins or extra inputs changed', async () => {
  const p = await project({ version: 1, expo: { root: 'app', prebuildInputs: ['app/.env.{env}.local'] } })
  await p.file('app/app.config.ts', 'export default {}'); await p.file('app/package.json', '{}'); await p.file('app/.env.development.local', 'A=1')
  const calls = [], expo = () => calls.filter(call => call.command === 'expo')
  const prebuild = (...extra) => p.run(['expo', 'prebuild', '--platform', 'android', '--if-changed', ...extra], ok(calls))
  await prebuild(); assert.equal(expo().length, 1, 'no android folder yet, so it runs')
  await prebuild(); assert.equal(expo().length, 2, 'still no android folder, so it runs again')
  await p.file('app/android/build.gradle', '')
  await prebuild(); assert.equal(expo().length, 2, 'the folder exists and the inputs are unchanged since the last run, so it is skipped')
  calls.length = 0
  const logs = await prebuild(); assert.equal(expo().length, 0); assert.match(logs.join(' '), /android is up to date/)
  await p.file('app/.env.development.local', 'A=2'); await prebuild(); assert.equal(expo().length, 1)
  calls.length = 0
  await p.file('app/plugins/with-thing.js', 'x'); await prebuild(); assert.equal(expo().length, 1)
  calls.length = 0
  await p.run(['expo', 'prebuild', '--platform', 'android', '--clean'], ok(calls)); assert.equal(expo().length, 1, 'without --if-changed it always runs')
  calls.length = 0
  await prebuild(); assert.equal(expo().length, 0)
})

test('a linked source checkout with an older build is reported; an installed package or a current build is not', async () => {
  const root = await mkdtemp(join(tmpdir(), 'reusable-dev-scripts-stale-'))
  try {
    await mkdir(join(root, 'src'), { recursive: true }); await mkdir(join(root, 'dist'), { recursive: true })
    await writeFile(join(root, 'src/a.ts'), ''); await writeFile(join(root, 'dist/a.js'), ''); await writeFile(join(root, 'package.json'), '{}'); await writeFile(join(root, 'tsconfig.json'), '{}')
    const old = new Date(Date.now() - 60_000), recent = new Date()
    await utimes(join(root, 'dist/a.js'), old, old); await utimes(join(root, 'dist'), old, old)
    await utimes(join(root, 'src/a.ts'), recent, recent); await utimes(join(root, 'package.json'), old, old); await utimes(join(root, 'src'), old, old)
    assert.match(staleBuildWarning(root, {}), /older than its sources\. Run "npm run build"/)
    assert.equal(staleBuildWarning(root, { RDS_STALE_BUILD_CHECK: '0' }), undefined)
    await utimes(join(root, 'dist/a.js'), recent, new Date(Date.now() + 1000))
    assert.equal(staleBuildWarning(root, {}), undefined)
    const installed = join(root, 'node_modules', 'reusable-dev-scripts')
    await mkdir(join(installed, 'src'), { recursive: true }); await mkdir(join(installed, 'dist'), { recursive: true })
    await writeFile(join(installed, 'src/a.ts'), ''); await writeFile(join(installed, 'dist/a.js'), '')
    await utimes(join(installed, 'dist/a.js'), old, old)
    assert.equal(staleBuildWarning(installed, {}), undefined, 'a package without tsconfig.json is not a source checkout')
    // The rebuild runs the checkout's own build script; afterwards the build is current.
    await writeFile(join(root, 'build.cjs'), "require('node:fs').writeFileSync('dist/b.js', 'built')")
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { build: 'node build.cjs' } }))
    await utimes(join(root, 'dist/a.js'), old, old); await utimes(join(root, 'dist'), old, old)
    const recentSource = new Date(); await utimes(join(root, 'package.json'), recentSource, recentSource)
    assert.ok(staleBuildWarning(root, {}))
    assert.equal(rebuildStaleBuild(root), true)
    assert.equal(staleBuildWarning(root, {}), undefined)
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { build: 'node -e "process.exit(3)"' } }))
    assert.equal(rebuildStaleBuild(root), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})
