import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture } from './helpers.mjs'
import { credentials } from '../dist/remote.js'
import { writeOperatorFile } from '../dist/operator-file.js'

test('provider credentials support environment-specific file names without changing literal paths', async () => {
  const { ctx, file } = await fixture({ version: 1 }, { env: 'staging' })
  await file('.secrets/staging.env', 'RDS_TEST_OPERATOR_VALUE=staging\n')
  await file('.secrets/production.env', 'RDS_TEST_OPERATOR_VALUE=production\n')
  assert.equal((await credentials(ctx, '.secrets/{env}.env')).RDS_TEST_OPERATOR_VALUE, 'staging')
  assert.equal((await credentials(ctx, '.secrets/production.env')).RDS_TEST_OPERATOR_VALUE, 'production')
})

test('operator file writes only ignored, untracked, unchanged regular files', async () => {
  const { root, ctx, file } = await fixture({ version: 1 }, { env: 'staging' })
  execFileSync('git', ['init', '-q'], { cwd: root })
  await file('.gitignore', '.secrets/\n')
  const secret = await file('.secrets/operator.json', 'old')
  await file('public.json', 'old')
  await writeOperatorFile(ctx, '.secrets/operator.json', 'old', 'new')
  assert.equal(await readFile(secret, 'utf8'), 'new')
  await assert.rejects(writeOperatorFile(ctx, '.secrets/operator.json', 'old', 'changed'), /changed/)
  await assert.rejects(writeOperatorFile(ctx, 'public.json', 'old', 'changed'), /ignored/)
  execFileSync('git', ['add', '-f', '.secrets/operator.json'], { cwd: root })
  await assert.rejects(writeOperatorFile(ctx, '.secrets/operator.json', 'new', 'changed'), /ignored/)
})
test('operator writer refuses linked directories that might alias tracked files', async t => {
  const { root, ctx, file } = await fixture({ version: 1 }, { env: 'staging' })
  execFileSync('git', ['init', '-q'], { cwd: root })
  await file('.gitignore', '.secrets/\n')
  const real = await file('real/operator.json', 'old')
  try { await symlink(join(root, 'real'), join(root, '.secrets'), process.platform === 'win32' ? 'junction' : 'dir') } catch { t.skip('Link creation is unavailable'); return }
  await assert.rejects(writeOperatorFile(ctx, '.secrets/operator.json', 'old', 'new'))
  assert.equal(await readFile(real, 'utf8'), 'old')
})