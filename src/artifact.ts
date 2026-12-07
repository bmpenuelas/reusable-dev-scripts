// A build writes a record beside its artifact; whatever publishes it later must find the same bytes, built for the same environment.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requireValue } from './runtime.js'
import type { Context } from './context.js'

export interface ArtifactRecord {
  version: 1; sha256: string; bytes: number; platform: string; environment: string; appVersion: string | null
  gitCommit: string | null; dirty: boolean | null; createdAt: string
  configuration?: string; kind?: string; testflightOnly?: boolean
}
export const recordPath = (artifact: string) => `${artifact}.rds.json`

export async function fileDigest(path: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(path)) { hash.update(chunk as Buffer); bytes += (chunk as Buffer).length }
  return { sha256: hash.digest('hex'), bytes }
}

function git(ctx: Context, args: string[]): string | null {
  try { return execFileSync('git', args, { cwd: ctx.root, env: ctx.childEnvironment(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim() }
  catch { return null }
}
/** The version the native projects were built from, when a version source can be found. */
function appVersion(ctx: Context): string | null {
  const { capacitor, expo, store } = ctx.config
  const candidates = [capacitor?.packageJson, store?.versionPackage, capacitor && join(capacitor.root ?? '.', 'package.json'), expo && (expo.packageJson ?? join(expo.root ?? '.', 'package.json')), 'package.json']
  for (const candidate of candidates) {
    if (!candidate || !existsSync(ctx.path(candidate))) continue
    try { const value = JSON.parse(readFileSync(ctx.path(candidate), 'utf8')).version; if (typeof value === 'string') return value } catch { return null }
  }
  return null
}

/** Removes an older record before a build, so a failed build leaves nothing that looks publishable. */
export async function forgetArtifact(ctx: Context, artifact: string): Promise<void> {
  if (!ctx.dryRun) await rm(recordPath(artifact), { force: true })
}
export async function recordArtifact(ctx: Context, artifact: string, details: Pick<ArtifactRecord, 'platform' | 'configuration' | 'kind' | 'testflightOnly'>): Promise<void> {
  if (ctx.dryRun) return
  const status = git(ctx, ['status', '--porcelain'])
  const record: ArtifactRecord = { version: 1, ...await fileDigest(artifact), ...details, environment: ctx.environment, appVersion: appVersion(ctx), gitCommit: git(ctx, ['rev-parse', 'HEAD']), dirty: status === null ? null : status !== '', createdAt: new Date().toISOString() }
  await writeFile(recordPath(artifact), `${JSON.stringify(record, null, 2)}\n`)
  await announceArtifact(artifact)
}
/** `rds release` runs builds as separate processes and learns the artifact's path this way. */
export async function announceArtifact(artifact: string): Promise<void> {
  const file = process.env.RDS_ARTIFACT_OUT
  if (file) await writeFile(file, artifact)
}

export interface ArtifactExpectation { platform: string; testflightOnly?: boolean; sha256?: string }
export async function verifyArtifact(ctx: Context, artifact: string, expected: ArtifactExpectation): Promise<ArtifactRecord> {
  requireValue(existsSync(artifact), `No artifact to publish at ${artifact}: build it first`)
  requireValue(existsSync(recordPath(artifact)), `No build record beside ${artifact}: build it with rds, which records what was built and for which environment`)
  let record: ArtifactRecord
  try { record = JSON.parse(readFileSync(recordPath(artifact), 'utf8')) as ArtifactRecord } catch { throw new Error(`The build record beside ${artifact} is not readable; build again`) }
  requireValue(record.version === 1 && record.platform === expected.platform, `The build record is not for ${expected.platform}; build again`)
  requireValue(record.environment === ctx.environment, `This artifact was built for --env ${record.environment}, not ${ctx.environment}`)
  requireValue(!expected.testflightOnly || record.testflightOnly === true, 'This archive was not exported for TestFlight internal testing only; archive it with --testflight-only')
  const { sha256 } = await fileDigest(artifact)
  requireValue(sha256 === record.sha256 && (!expected.sha256 || sha256 === expected.sha256), 'The artifact changed after it was built and recorded; build again')
  return record
}
