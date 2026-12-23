import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { gunzipSync } from 'node:zlib'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { outputPath } from '../dist/runtime.js'
import { assertPortableText } from './public-content.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const cache = outputPath(root, '.rds')
await mkdir(cache, { recursive: true })
const temporary = await mkdtemp(join(cache, 'package-smoke-'))
const run = (command, args, cwd) => {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', shell: false, windowsHide: true })
  if (result.error || result.status !== 0) throw new Error(`Package smoke command failed: ${result.stderr || result.error?.message}`)
  return result.stdout
}
try {
  const npm = process.env.npm_execpath ?? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
  // Some npm 10/pacote versions still run prepare despite --ignore-scripts.
  // Packing the live checkout would race parallel tests reading dist/*.js.
  // Preserve the real manifest and isolate any such build in this snapshot.
  const source = outputPath(temporary, 'source')
  const sourceManifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  await mkdir(source)
  for (const name of [...sourceManifest.files, 'package.json', 'LICENSE', 'tsconfig.json']) {
    await cp(outputPath(root, name), outputPath(source, name), { recursive: true })
  }
  // Publication dry-runs inherit npm_config_dry_run=true into lifecycle scripts.
  // Only this disposable local fixture needs a real tarball; never change the
  // outer publish mode or deliberately enable lifecycle scripts on the nested pack.
  const result = JSON.parse(run(process.execPath, [npm, 'pack', '--ignore-scripts', '--dry-run=false', '--json', '--pack-destination', temporary], source))[0]
  assert.equal(result.name, 'reusable-dev-scripts')
  assert.equal(result.filename, `reusable-dev-scripts-${result.version}.tgz`)
  const files = result.files.map(file => file.path)
  assert.ok(files.includes('skills/reusable-dev-scripts/SKILL.md'), 'Missing bundled adoption skill')
  assert.ok(files.includes('dist/skill.js'), 'Missing skill installer')
  assert.ok(files.includes('dist/result.js'), 'Missing result banner runtime')
  assert.ok(files.includes('dist/interaction.js'), 'Missing interaction mode runtime')
  assert.ok(files.includes('dist/npm-version.js'), 'Missing npm version bump runtime')
  for (const name of ['locale-registration', 'pbxproj', 'app-links', 'apk', 'signing', 'firmware-size', 'vendor', 'archive', 'expo', 'metro', 'network', 'prepare', 'serial-ports', 'stale', 'release', 'artifact', 'artifact-check', 'lock', 'secret-scope', 'signing-inputs', 'doctor', 'bundle', 'workspace', 'cloudflare-r2', 'cloudflare-zone', 'cloudflare-provision', 'hostinger-provision', 'operator-file', 'apple-secret', 'seo', 'seo-fetch', 'seo-html', 'seo-rules', 'seo-site']) assert.ok(files.includes(`dist/${name}.js`), `Missing ${name} runtime`)
  assert.ok(files.includes('dist/bunny.js') && files.includes('dist/bunny.d.ts'), 'Missing Bunny runtime or declarations')
  for (const name of ['apple-secret', 'cloudflare-provision', 'hostinger-provision', 'operator-file']) assert.ok(files.includes(`dist/${name}.d.ts`), `Missing ${name} declarations`)
  for (const expected of ['bin/rds.mjs', 'dist/cli.js', 'dist/index.js', 'dist/index.d.ts', 'src/types.ts', 'src/cli.ts', 'support/store/Fastfile', 'support/store/Gemfile.lock', 'support/store/metadata.mjs', 'README.md', 'AGENTS.md', 'CHANGELOG.md', 'LICENSE']) assert.ok(files.includes(expected), `Missing packed file: ${expected}`)
  assert.ok(!files.some(path => /^(test|node_modules|\.rds)\//u.test(path)), 'Packed private or generated development files')
  for (const name of files) if (/\.(?:md|mjs|js|json|ts)$/u.test(name)) assertPortableText(await readFile(join(source, name), 'utf8'), name)
  const tar = gunzipSync(await readFile(join(temporary, result.filename)))
  for (let position = 0; position + 512 <= tar.length;) {
    const header = tar.subarray(position, position + 512)
    if (header.every(byte => byte === 0)) break
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/su, '')
    const size = Number.parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/su, '').trim() || '0', 8)
    const type = String.fromCharCode(header[156])
    assert.ok(Number.isSafeInteger(size) && size >= 0 && position + 512 + size <= tar.length, 'Invalid package tar size')
    if (type === '0' || type === '\0') {
      assert.ok(name.startsWith('package/') && !name.split('/').includes('..'), 'Unsafe package path')
      const output = outputPath(temporary, name)
      await mkdir(dirname(output), { recursive: true }); await writeFile(output, tar.subarray(position + 512, position + 512 + size))
    }
    position += 512 + Math.ceil(size / 512) * 512
  }
  for (const name of files.filter(name => name.endsWith('.md'))) {
    const document = join(temporary, 'package', name)
    for (const [, href] of (await readFile(document, 'utf8')).matchAll(/\[[^\]]*\]\(([^\s)]+)\)/gu)) {
      if (/^[a-z][a-z\d+.-]*:/iu.test(href)) continue
      const file = href.split('#')[0]
      if (file) assert.ok(existsSync(resolve(dirname(document), decodeURIComponent(file))), `Broken packed documentation link: ${name} -> ${href}`)
    }
  }
  const entry = join(temporary, 'package/bin/rds.mjs')
  const manifest = JSON.parse(await readFile(join(temporary, 'package/package.json'), 'utf8'))
  assert.equal(manifest.name, 'reusable-dev-scripts')
  assert.equal(run(process.execPath, [entry, '--version'], temporary).trim(), manifest.version)
  assert.deepEqual(manifest.bin, { rds: 'bin/rds.mjs' })
  assert.deepEqual(manifest.publishConfig, { registry: 'https://registry.npmjs.org/', access: 'public' })
  const help = run(process.execPath, [entry, '--help'], temporary)
  assert.match(help, /^rds /)
  assert.match(help, /rds capacitor sync/)
  const expoCommands = ['start', 'export', 'prebuild', 'run', 'status', 'install', 'build', 'submit', 'update', 'versions', 'assets', 'check'].map(command => `expo ${command}`)
  for (const command of ['capacitor check-locales', 'capacitor register-locales', 'android inspect', 'electron check-signing-identity', 'esp32 check-size', 'esp32 ports', 'app-links check', 'vendor check', 'vendor lock', 'capacitor run', 'cloudflare types', 'cloudflare seed-d1', 'cloudflare setup-r2', 'cloudflare r2-status', 'cloudflare setup-zone', 'cloudflare zone-status', 'hostinger apply-env', 'bundle node', 'bundle node-lock', 'prepare', 'net address', 'release', 'artifact check', 'doctor', 'store archive', 'store preflight', 'store submit', 'store rollout', 'store manual', 'store install-help', ...expoCommands]) assert.ok(help.split(/\r?\n/u).includes(`  rds ${command}`), `Missing packed command: ${command}`)
  const invalid = spawnSync(process.execPath, [entry, 'unknown'], { cwd: temporary, encoding: 'utf8', windowsHide: true })
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /^rds: Unknown command:/)
  const bannerEnv = { ...process.env, RDS_BANNERS: '1', NO_COLOR: '1' }
  delete bannerEnv.RDS_BANNER_OWNER
  const failed = spawnSync(process.execPath, [entry, 'exec', '--', 'node', '-e', 'process.exit(7)'], { cwd: temporary, env: bannerEnv, encoding: 'utf8', windowsHide: true })
  assert.equal(failed.status, 7)
  assert.match(failed.stderr, /❌  FAILED/)
  assert.ok(!failed.stderr.includes('\u001b'))
  const api = await import(pathToFileURL(join(temporary, 'package/dist/index.js')).href)
  assert.equal(api.defineConfig({ version: 1 }).version, 1)
  assert.equal(typeof api.runCli, 'function')
  assert.equal(typeof api.runSteps, 'function')
  assert.equal(typeof api.syncAppJson, 'function')
  assert.equal(typeof api.expoPlatforms, 'function')
  for (const name of ['createCloudflareProvisioner', 'discoverHostinger', 'provisionHostinger', 'setupHostingerSsh', 'setupHostingerMailbox', 'providerCredentials', 'writeOperatorFile', 'cloudflare', 'hostinger']) assert.equal(typeof api[name], 'function', `Missing public export ${name}`)
  const stepOutput = run(process.execPath, ['--input-type=module', '-e', `
    import { runSteps } from ${JSON.stringify(pathToFileURL(join(temporary, 'package/dist/index.js')).href)};
    process.exitCode = await runSteps([['exec', '--no-banner', '--', 'node', '-e', "console.log('PACKED_STEPS_OK')"]], { cwd: ${JSON.stringify(temporary)} });
  `], temporary)
  assert.match(stepOutput, /PACKED_STEPS_OK/)
  const consumer = join(temporary, 'consumer')
  await mkdir(join(consumer, 'node_modules/vite/bin'), { recursive: true })
  // Import by public package specifier from outside the extracted package to exercise its real export map.
  await cp(join(temporary, 'package'), join(consumer, 'node_modules/reusable-dev-scripts'), { recursive: true })
  run(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { bunnyClient, assertEdgeScript, deployEdgeScript, edgeScriptMatches, hasEdgeSecrets } from 'reusable-dev-scripts/bunny';
    import { mintAppleClientSecret, inspectAppleClientSecret } from 'reusable-dev-scripts/apple-secret';
    for (const fn of [bunnyClient, assertEdgeScript, deployEdgeScript, edgeScriptMatches, hasEdgeSecrets, mintAppleClientSecret, inspectAppleClientSecret]) assert.equal(typeof fn, 'function');
  `], consumer)
  await writeFile(join(consumer, 'reusable-dev-scripts.config.json'), JSON.stringify({ version: 1, vue: { typecheck: false } }))
  await writeFile(join(consumer, 'node_modules/vite/package.json'), JSON.stringify({ bin: { vite: 'bin/vite.mjs' } }))
  await writeFile(join(consumer, 'node_modules/vite/bin/vite.mjs'), "console.log('PACKED_CONSUMER_OK:' + process.argv.slice(2).join(','))")
  const output = run(process.execPath, [entry, 'vue', 'build', '--env', 'staging'], consumer)
  assert.match(output, /PACKED_CONSUMER_OK:build,--mode,staging/)
  run(process.execPath, [entry, 'skill', 'install', '--dry-run'], consumer)
  assert.equal(existsSync(join(consumer, '.agents')), false)
  run(process.execPath, [entry, 'skill', 'install'], consumer)
  assert.equal(await readFile(join(consumer, '.agents/skills/reusable-dev-scripts/SKILL.md'), 'utf8'), await readFile(join(temporary, 'package/skills/reusable-dev-scripts/SKILL.md'), 'utf8'))
  console.log(`Package smoke passed: ${files.length} files, executable CLI, exported types/API, consumer-local tool resolution`)
} finally {
  // Verify the final absolute target is still inside the intended smoke workspace before removal.
  const target = outputPath(root, temporary)
  assert.equal(dirname(target), resolve(cache))
  await rm(target, { recursive: true, force: true })
}
