import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { capacitorSync } from '../dist/capacitor.js'
import { fixture } from './helpers.mjs'

const manifest = 'ios/App/CapApp-SPM/Package.swift'
const swift = separator => [
  '    dependencies: [',
  '        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", exact: "8.0.0"),',
  `        .package(name: "CapacitorApp", path: "${['..', '..', '..', 'node_modules', '@capacitor', 'app'].join(separator)}"),`,
  `        .package(name: "ExamplePlugin", path: "${['..', '..', '..', 'node_modules', 'example-plugin'].join(separator)}", traits: ["Example"])`,
  '    ],',
  '    // a \\ outside a path value stays',
  '',
].join('\r\n')
/** A project whose stand-in for Capacitor writes the Swift package the way the CLI does on Windows. */
async function project(flags = {}, { fail = false } = {}) {
  const f = await fixture({ version: 1, capacitor: { platforms: ['android', 'ios'], verify: [['node', 'verify.mjs']] } }, { 'skip-build': true, ...flags })
  const seen = []
  const read = () => readFile(join(f.root, manifest), 'utf8')
  f.ctx.runner = async step => {
    if (step.command !== 'cap') seen.push(await read())
    else {
      await f.file(manifest, swift('\\'))
      if (fail) throw new Error('cap failed')
    }
    return { stdout: '', stderr: '' }
  }
  return { ...f, seen, read }
}

test('an iOS sync or copy leaves forward slashes in the Swift package paths before verification, and changes nothing else', async () => {
  for (const action of ['sync', 'copy']) {
    const f = await project({ platform: 'ios' })
    await capacitorSync(f.ctx, action)
    assert.equal(await f.read(), swift('/'))
    assert.deepEqual(f.seen, [swift('/')], 'the verify hook already sees the portable file')
  }
})

test('the paths are also repaired when Capacitor fails after writing them', async () => {
  const f = await project({ platform: 'ios' }, { fail: true })
  await assert.rejects(capacitorSync(f.ctx), /cap failed/)
  assert.equal(await f.read(), swift('/'))
})

test('an Android sync and a dry run leave the Swift package alone', async () => {
  for (const flags of [{ platform: 'android' }, { platform: 'ios', 'dry-run': true }]) {
    const f = await project(flags)
    await f.file(manifest, swift('\\'))
    f.ctx.runner = async () => ({ stdout: '', stderr: '' })
    await capacitorSync(f.ctx)
    assert.equal(await f.read(), swift('\\'))
  }
})

test('a project without a Swift package (CocoaPods) syncs as before', async () => {
  const f = await fixture({ version: 1, capacitor: { platforms: ['ios'] } }, { 'skip-build': true })
  await capacitorSync(f.ctx)
  assert.deepEqual(f.calls.map(step => step.args), [['sync', 'ios']])
})
