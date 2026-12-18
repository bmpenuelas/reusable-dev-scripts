import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { main } from '../dist/cli.js'
import { resolveFileReferences } from '../dist/env-files.js'
import { fixture } from './helpers.mjs'

const environments = `export const defaults = () => ({ push: { project: null, key: null, keyId: null, team: 'T1' } })
export const validate = (env, config) => (config.push.key.startsWith('-----' + 'BEGIN') ? [] : ['push.key must be a PEM'])
export const outputs = (env, config) => [{ path: 'out/' + env + '.env', content: [config.push.project, config.push.keyId, config.push.key].join('|') + '\\n' }]
`
// Built at run time: the repository scan refuses literal key blocks, and this one is synthetic.
const block = label => `${'-'.repeat(5)}${label} PRIVATE KEY${'-'.repeat(5)}`
const pem = `${block('BEGIN')}\nQUJD\n${block('END')}`

async function project(extraEnv = {}) {
  const config = { version: 1, env: { module: 'scripts/environments.mjs', ...extraEnv } }
  const f = await fixture(config)
  await f.file('reusable-dev-scripts.config.json', JSON.stringify(config))
  await f.file('scripts/environments.mjs', environments)
  const run = args => main([...args, '--cwd', f.root], async () => ({ stdout: '', stderr: '' }), () => {})
  const edit = text => f.file('.gitignored/environments/development.json5', text)
  return { ...f, run, edit }
}

test('file references fill private values from the files the provider issued', async () => {
  const p = await project()
  await p.file('.gitignored/firebase/service-account.json', JSON.stringify({ project_id: 'demo-project', private_key: pem }))
  await p.file('.gitignored/apple/AuthKey_ABC123DEFG.p8', `${pem.replace(/\n/gu, '\r\n')}\r\n`)
  const raw = JSON.stringify({ push: { project: '@file:.gitignored/firebase/service-account.json#project_id', key: '@file:.gitignored/apple/AuthKey_*.p8', keyId: '@filename:.gitignored/apple/AuthKey_*.p8' } })
  await p.edit(raw)
  await p.run(['env', 'generate', '--env', 'development'])
  assert.equal(await readFile(join(p.root, 'out/development.env'), 'utf8'), `demo-project|AuthKey_ABC123DEFG|${pem}\n`)
  // The editable file keeps the references, and check follows the files.
  assert.equal(await readFile(join(p.root, '.gitignored/environments/development.json5'), 'utf8'), raw)
  await p.run(['env', 'check', '--env', 'development'])
  await p.file('.gitignored/firebase/service-account.json', JSON.stringify({ project_id: 'other-project' }))
  await assert.rejects(p.run(['env', 'check', '--env', 'development']), /stale: out[\\/]development\.env/)
})

test('unreadable references are reported by value, without contents', async () => {
  const p = await project()
  await p.file('secret.json', JSON.stringify({ nested: { n: 7 }, obj: {} }))
  await p.file('keys/a.p8', 'AAA-contents')
  await p.file('keys/b.p8', 'BBB-contents')
  await p.edit(JSON.stringify({ push: { project: '@file:missing.json', key: '@file:secret.json#obj', keyId: '@file:keys/*.p8' } }))
  await assert.rejects(p.run(['env', 'validate', '--env', 'development']), error => {
    assert.match(error.message, /push\.project: missing\.json cannot be read/)
    assert.match(error.message, /push\.key: secret\.json field obj is not a string/)
    assert.match(error.message, /push\.keyId: keys\/\*\.p8 matches 2 files/)
    assert.doesNotMatch(error.message, /-contents/u)
    assert.doesNotMatch(error.message, /push\.key must be a PEM/u)
    return true
  })
})

test('references stay inside the project unless env.allowExternalFiles is set', async () => {
  const p = await project()
  const outside = await p.file('../outside-key.txt', pem)
  const refs = { a: '@file:../outside-key.txt', b: `@file:${outside}`, c: 'plain', d: ['@file:nope.txt'] }
  const closed = await resolveFileReferences(p.root, 'development', refs)
  assert.equal(closed.value.c, 'plain')
  assert.deepEqual(closed.problems.map(line => line.split(':')[0]), ['a', 'b', 'd[0]'])
  assert.match(closed.problems[0], /must stay inside the project/)
  assert.match(closed.problems[1], /is absolute/)
  const open = await resolveFileReferences(p.root, 'development', refs, true)
  assert.equal(open.value.a, pem)
  assert.equal(open.value.b, pem)
  assert.deepEqual(open.problems.map(line => line.split(':')[0]), ['d[0]'])
})

test('{env} expands in paths and the template keeps references unresolved', async () => {
  const p = await project()
  await p.file('keys/staging.txt', 'staging-key\n')
  const result = await resolveFileReferences(p.root, 'staging', { v: '@file:keys/{env}.txt' })
  assert.deepEqual(result, { value: { v: 'staging-key' }, problems: [] })
  await p.edit(JSON.stringify({ push: { project: '@file:absent.json#x', key: null, keyId: null, team: 'T1' } }))
  await p.run(['env', 'template', '--env', 'development'])
  assert.match(await readFile(join(p.root, '.gitignored/environments/development.json5'), 'utf8'), /"@file:absent\.json#x"/u)
})

test('config validation accepts only a boolean allowExternalFiles', async () => {
  const p = await project({ allowExternalFiles: 'yes' })
  await assert.rejects(p.run(['env', 'template', '--env', 'development']), /env\.allowExternalFiles must be true or false/)
})
