// Required and forbidden content of a build output (a folder, or a ZIP container: AAB, APK, IPA, VSIX). Rules are the project's.
import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { extractArchive, globToRegExp } from './archive.js'
import { Failure, requireValue } from './runtime.js'
import type { Context } from './context.js'
import type { ArtifactRule, Config } from './types.js'

const LIMIT = 2 ** 30

export function validateArtifactChecks(value: Config['artifactChecks']): void {
  if (value === undefined) return
  for (const [name, profile] of Object.entries(value)) {
    requireValue(/^[\w.-]+$/u.test(name) && profile && typeof profile === 'object' && !Array.isArray(profile), 'artifactChecks maps profile names to { require, forbid }')
    for (const key of Object.keys(profile)) requireValue(key === 'require' || key === 'forbid', `Unknown artifactChecks.${name} field: ${key}`)
    const rules = [...(profile.require ?? []), ...(profile.forbid ?? [])]
    requireValue(rules.length > 0, `artifactChecks.${name} needs at least one rule`)
    for (const rule of rules) {
      for (const key of Object.keys(rule)) requireValue(key === 'files' || key === 'contains', `Unknown artifactChecks.${name} rule field: ${key}`)
      requireValue(rule.files !== undefined || rule.contains !== undefined, `Each artifactChecks.${name} rule needs files or contains`)
      if (rule.files !== undefined) requireValue(typeof rule.files === 'string' && rule.files.length > 0, `artifactChecks.${name} files must be a pattern`)
      if (rule.contains !== undefined) requireValue(Array.isArray(rule.contains) && rule.contains.length > 0 && rule.contains.every(text => typeof text === 'string' && text.length > 0), `artifactChecks.${name} contains must be non-empty strings`)
    }
  }
}

async function contents(path: string): Promise<{ path: string; bytes: Uint8Array }[]> {
  if (!(await stat(path)).isDirectory()) {
    try { return extractArchive(await readFile(path), 'zip', LIMIT) }
    catch { throw new Failure('The artifact is not a readable ZIP container (AAB, APK, IPA, VSIX, ZIP) of at most 1 GiB') }
  }
  const files: { path: string; bytes: Uint8Array }[] = []
  let total = 0
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const child = join(directory, entry.name)
      if (entry.isDirectory()) await walk(child)
      else if (entry.isFile()) {
        const bytes = await readFile(child); total += bytes.length
        requireValue(total <= LIMIT, 'The artifact folder is larger than 1 GiB')
        files.push({ path: relative(path, child).replaceAll('\\', '/'), bytes })
      }
    }
  }
  await walk(path)
  return files
}

/** Problems found. Messages name rules and files, never the searched strings or file content. */
export function checkContents(files: { path: string; bytes: Uint8Array }[], profile: { require?: ArtifactRule[]; forbid?: ArtifactRule[] }, environment: string): string[] {
  const problems: string[] = []
  const matching = (rule: ArtifactRule) => { const pattern = globToRegExp(rule.files ?? '**'); return files.filter(file => pattern.test(file.path)) }
  const wanted = (rule: ArtifactRule) => (rule.contains ?? []).map(text => Buffer.from(text.replaceAll('{env}', environment)))
  const has = (bytes: Uint8Array, text: Buffer) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes(text)
  for (const [index, rule] of (profile.require ?? []).entries()) {
    const found = matching(rule), label = `require rule ${index + 1} (${rule.files ?? 'any file'})`
    if (!found.length) problems.push(`${label}: no such file`)
    else for (const [number, text] of wanted(rule).entries()) if (!found.some(file => has(file.bytes, text))) problems.push(`${label}: string ${number + 1} is missing`)
  }
  for (const [index, rule] of (profile.forbid ?? []).entries()) {
    const found = matching(rule), label = `forbid rule ${index + 1} (${rule.files ?? 'any file'})`
    if (!rule.contains) { for (const file of found) problems.push(`${label}: ${file.path} must not be there`); continue }
    // A rule that searches nothing would pass forever after the layout changes.
    if (!found.length) problems.push(`${label}: no file to search`)
    for (const [number, text] of wanted(rule).entries()) for (const file of found) if (has(file.bytes, text)) problems.push(`${label}: string ${number + 1} found in ${file.path}`)
  }
  return problems
}

export async function artifactCheck(ctx: Context) {
  const profiles = ctx.section('artifactChecks')
  const name = ctx.string('profile').replaceAll('{env}', ctx.environment)
  requireValue(Object.hasOwn(profiles, name), `Name a profile with --profile (${Object.keys(profiles).join(', ')})`)
  const given = ctx.string('artifact')
  requireValue(given, 'Name the build output with --artifact')
  if (ctx.dryRun) { ctx.log(`[plan] Check ${given} against ${name}`); return }
  const path = ctx.path(given)
  requireValue(existsSync(path), `No artifact at ${given}`)
  const files = await contents(path), problems = checkContents(files, profiles[name]!, ctx.environment)
  for (const problem of problems.slice(0, 20)) ctx.log(`[rds] ${problem}`)
  requireValue(!problems.length, `Artifact check ${name} failed with ${problems.length} problem(s)`)
  ctx.log(`[rds] Artifact check ${name} passed (${files.length} files)`)
}
