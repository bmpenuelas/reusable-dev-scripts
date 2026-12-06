import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Failure, inside, requireValue } from './runtime.js'
import type { Context } from './context.js'
import type { PrepareStep } from './types.js'

const skipped = new Set(['node_modules', '.git'])

/** Files below `directory` in a stable order. Dependency and VCS folders are never read. */
function filesBelow(directory: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (skipped.has(entry.name)) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...filesBelow(path))
    else if (entry.isFile()) found.push(path)
  }
  return found
}

/** A path relative to `root`; a segment may contain `*`, which matches any characters inside that one segment. Missing paths match nothing. */
function expand(root: string, pattern: string): string[] {
  requireValue(!pattern.split(/[\\/]/u).includes('..'), 'A fingerprint path must stay inside the project')
  const path = relative(root, resolve(root, pattern))
  requireValue(path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path), 'A fingerprint path must stay inside the project')
  let current = [root]
  for (const segment of path.split(sep).filter(Boolean)) {
    const next: string[] = []
    const matcher = segment.includes('*') ? new RegExp(`^${segment.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&')).join('.*')}$`, 'u') : undefined
    for (const base of current) {
      if (!matcher) { const candidate = inside(root, join(base, segment)); if (existsSync(candidate)) next.push(candidate); continue }
      if (!existsSync(base) || !statSync(base).isDirectory()) continue
      for (const entry of readdirSync(base)) if (!skipped.has(entry) && matcher.test(entry)) next.push(inside(root, join(base, entry)))
    }
    current = next
  }
  return current
}

/** One hash of the content of every file the patterns name (directories count all their files), plus `extra` text. Missing paths contribute nothing. */
export function fingerprint(root: string, patterns: readonly string[], extra = ''): string {
  const hash = createHash('sha256').update(`${extra}\n`)
  const files = new Set<string>()
  for (const pattern of patterns) for (const path of expand(root, pattern)) {
    const stats = statSync(path)
    if (stats.isDirectory()) for (const file of filesBelow(path)) files.add(file)
    else if (stats.isFile()) files.add(path)
  }
  for (const file of [...files].sort()) hash.update(`${relative(root, file).split(sep).join('/')}\n`).update(readFileSync(file)).update('\n')
  return hash.digest('hex')
}

const stampFile = (ctx: Context, name: string) => ctx.path(`.rds/state/${name}.hash`)
/** True when the last successful run of `name` saw exactly this fingerprint. */
export function stampMatches(ctx: Context, name: string, key: string): boolean {
  const file = stampFile(ctx, name)
  return existsSync(file) && readFileSync(file, 'utf8').trim() === key
}
export async function writeStamp(ctx: Context, name: string, key: string): Promise<void> {
  const file = stampFile(ctx, name)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${key}\n`)
}

const expandValue = (ctx: Context, value: string) => value.replaceAll('{env}', ctx.environment).replaceAll('{root}', ctx.root)

async function runStep(ctx: Context, name: string, step: PrepareStep) {
  const label = step.label ?? name, started = Date.now()
  const inputs = step.inputs?.map(value => expandValue(ctx, value))
  const creates = step.creates?.map(value => expandValue(ctx, value))
  const command = step.command.map(value => expandValue(ctx, value))
  const key = !ctx.dryRun && inputs ? fingerprint(ctx.root, inputs, JSON.stringify(command)) : undefined
  const stamp = `prepare-${name}-${ctx.environment}`
  if (!ctx.dryRun && (inputs || creates)) {
    const present = (creates ?? []).every(path => existsSync(ctx.path(path)))
    if (present && (key === undefined || stampMatches(ctx, stamp, key))) { ctx.log(`[rds] ${label} is up to date`); return }
  }
  try {
    await ctx.run(command[0]!, command.slice(1), { cwd: ctx.path(step.root ?? '.'), env: ctx.environmentValues(step.environment), label, capture: !step.verbose })
  } catch (error) {
    // A quiet step shows its output only when it fails.
    if (error instanceof Failure && error.output) ctx.log(error.output.trimEnd())
    throw error
  }
  if (!ctx.dryRun && key !== undefined) await writeStamp(ctx, stamp, key)
  if (!ctx.dryRun) ctx.log(`[rds] ${label} done (${((Date.now() - started) / 1000).toFixed(1)}s)`)
}

/** Runs the steps of one profile in order; the steps of a nested group run at the same time. The first failure stops the profile. */
export async function prepareRun(ctx: Context, profile = ctx.string('profile')) {
  const config = ctx.section('prepare')
  requireValue(profile, `Name a profile with --profile (${Object.keys(config.profiles).join(', ')})`)
  requireValue(Object.hasOwn(config.profiles, profile), `Unknown prepare profile "${profile}" (${Object.keys(config.profiles).join(', ')})`)
  await ctx.guard()
  const started = Date.now()
  ctx.log(`${ctx.dryRun ? '[plan]' : '[rds]'} Prepare ${profile}`)
  for (const entry of config.profiles[profile]!) {
    const names = typeof entry === 'string' ? [entry] : [...entry]
    const results = await Promise.allSettled(names.map(name => runStep(ctx, name, config.steps[name]!)))
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failed) throw failed.reason
  }
  if (!ctx.dryRun) ctx.log(`[rds] Prepared ${profile} in ${((Date.now() - started) / 1000).toFixed(1)}s`)
}
