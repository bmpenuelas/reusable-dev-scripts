// Android upload signing inputs from the environment or a properties file. Values reach Gradle only and are never logged.
import { execFileSync } from 'node:child_process'
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { Failure, requireValue } from './runtime.js'
import type { Context } from './context.js'

export const SIGNING_FIELDS = ['storeFile', 'storePassword', 'keyAlias', 'keyPassword'] as const

export function outside(root: string, path: string): boolean {
  const from = relative(root, path)
  return isAbsolute(from) || from === '..' || /^\.\.[/\\]/u.test(from)
}
/** The real path of an existing file; with `external`, one that is not inside the project. */
export async function credentialFile(ctx: Context, label: string, input: string, external: boolean): Promise<string> {
  let path: string
  try {
    path = await realpath(input)
    requireValue((await stat(path)).isFile(), 'not a file')
  } catch { throw new Failure(`${label} must point to an existing file${external ? ' outside the project' : ''}`) }
  requireValue(!external || outside(await realpath(ctx.root), path), `${label} must point outside the project`)
  return path
}
/** A secrets file inside the project is only accepted while Git neither tracks it nor would add it. */
function requireIgnored(ctx: Context, path: string): void {
  // An inherited alternate index or work tree must not hide a tracked credential file.
  const options = { cwd: ctx.root, env: Object.fromEntries(Object.entries(ctx.childEnvironment()).filter(([name]) => !/^GIT_/iu.test(name))), stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'], windowsHide: true }
  try {
    requireValue(!execFileSync('git', ['ls-files', '-z', '--', path], options).length, 'tracked')
    execFileSync('git', ['check-ignore', '-q', '--', path], options)
  } catch { throw new Failure(`${path} must be Git-ignored and untracked before it can hold signing inputs`) }
}

async function propertiesFile(ctx: Context, source: string, label: string, configured: string | undefined, external: boolean): Promise<string> {
  const requested = resolve(ctx.root, source), real = await credentialFile(ctx, label, requested, false), root = await realpath(ctx.root)
  const isConfigured = configured !== undefined && relative(resolve(ctx.root, configured), requested) === ''
  // Check Git even when the configured path is a link that leaves the project.
  if (isConfigured && !outside(ctx.root, requested)) requireIgnored(ctx, relative(ctx.root, requested).replaceAll('\\', '/'))
  if (outside(root, real)) return real
  // Only the configured file itself may stay inside; a link from it to another file in the project does not count.
  const inPlace = isConfigured && relative(resolve(root, configured), real) === ''
  requireValue(inPlace || !external, `${label} must point outside the project`)
  if (!inPlace) requireIgnored(ctx, relative(root, real).replaceAll('\\', '/'))
  return real
}

/**
 * The four variables Gradle needs, from one source only: the environment if any of them is set (and no file was named),
 * else the file of `--signing-properties-file`, else `android.signing.propertiesFile`. Undefined without `android.signing`.
 */
export async function androidSigningInputs(ctx: Context, env: NodeJS.ProcessEnv = process.env): Promise<Record<string, string> | undefined> {
  const signing = ctx.config.android?.signing, flag = ctx.string('signing-properties-file')
  requireValue(!flag || signing, '--signing-properties-file needs android.signing in the configuration')
  if (!signing) return undefined
  const names = signing.variables, external = signing.requireExternal === true, inputs: Record<string, string> = {}
  if (!flag && SIGNING_FIELDS.some(field => env[names[field]])) {
    for (const field of SIGNING_FIELDS) {
      requireValue(env[names[field]]?.trim(), `${names[field]} is required for Android signing`)
      inputs[names[field]] = env[names[field]]!
    }
    requireValue(isAbsolute(inputs[names.storeFile]!), `${names.storeFile} must be an absolute path`)
    inputs[names.storeFile] = await credentialFile(ctx, names.storeFile, inputs[names.storeFile]!, external)
    return inputs
  }
  const source = flag || signing.propertiesFile
  requireValue(source, `Android signing needs ${SIGNING_FIELDS.map(field => names[field]).join(', ')}, or --signing-properties-file`)
  const path = await propertiesFile(ctx, source, flag ? '--signing-properties-file' : signing.propertiesFile!, signing.propertiesFile, external)
  let text: string
  try { text = await readFile(path, 'utf8') } catch { throw new Failure('Could not read the Android signing properties file') }
  // Comments occupy their own line; values are literal.
  for (const [index, raw] of text.split(/\r\n|\n|\r/u).entries()) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith('!')) continue
    const match = /^([^=:]+)[=:](.*)$/u.exec(line), key = match?.[1]!.trim() as typeof SIGNING_FIELDS[number] | undefined
    requireValue(match && key && SIGNING_FIELDS.includes(key) && !Object.hasOwn(inputs, names[key]) && !match[2]!.includes('\0'), `Invalid or duplicate signing property on line ${index + 1}`)
    inputs[names[key]] = match[2]!.trim()
  }
  for (const field of SIGNING_FIELDS) requireValue(inputs[names[field]], `The signing properties file requires ${field}`)
  inputs[names.storeFile] = await credentialFile(ctx, 'The storeFile of the signing properties', resolve(dirname(path), inputs[names.storeFile]!), external)
  return inputs
}
