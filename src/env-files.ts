import { access, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path'
import { inside } from './runtime.js'
import { isObject, parseJson5 } from './json5.js'

const FILE = '@file:'
const NAME = '@filename:'

export interface FileReferences { value: Record<string, unknown>; problems: string[] }

/**
 * Replaces file references in the values of an environment file, so secrets such as a service-account JSON or an Apple `.p8` key
 * stay in the files the provider issued instead of being copied into the editable configuration.
 *
 * - `@file:<path>` is the file's text, with line endings normalized to LF and trailing whitespace removed.
 * - `@file:<path>#<field.path>` is a string, number or boolean field of a JSON or JSON5 file (dots walk into objects).
 * - `@filename:<path>` is the matched file's name without its extension (for example the key id in `AuthKey_<id>.p8`).
 *
 * The last segment of `<path>` may contain `*`; it must then match exactly one file. `{env}` expands to the environment. A path is
 * relative to the config root and must stay inside the project, also through symlinks, unless `allowExternal` is set. A problem
 * names the value and the path, never file contents. Anything that is not a string starting with `@file:` or `@filename:` is kept.
 */
export async function resolveFileReferences(root: string, environment: string, config: Record<string, unknown>, allowExternal = false): Promise<FileReferences> {
  const problems: string[] = []
  const walk = async (value: unknown, path: string): Promise<unknown> => {
    if (typeof value === 'string' && (value.startsWith(FILE) || value.startsWith(NAME))) {
      try { return await resolveOne(root, environment, value, allowExternal) } catch (error) { problems.push(`${path}: ${error instanceof Error ? error.message : String(error)}`); return value }
    }
    if (Array.isArray(value)) return Promise.all(value.map((child, index) => walk(child, `${path}[${index}]`)))
    if (isObject(value)) return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([key, child]) => [key, await walk(child, path ? `${path}.${key}` : key)] as const)))
    return value
  }
  return { value: await walk(config, '') as Record<string, unknown>, problems }
}

async function resolveOne(root: string, environment: string, reference: string, allowExternal: boolean): Promise<string> {
  const nameOnly = reference.startsWith(NAME)
  const body = reference.slice((nameOnly ? NAME : FILE).length).replaceAll('{env}', environment)
  const hash = body.indexOf('#'), spec = hash < 0 ? body : body.slice(0, hash), field = hash < 0 ? undefined : body.slice(hash + 1)
  if (!spec || spec.includes('\0')) throw new Error(`${nameOnly ? NAME : FILE} needs a file path`)
  if (nameOnly && field !== undefined) throw new Error(`${NAME} takes no #field`)
  if (field !== undefined && !field) throw new Error(`${FILE}${spec}# needs a field name after #`)
  const target = allowExternal ? resolve(root, spec) : isAbsolute(spec) ? failure('is absolute; keep it inside the project or set env.allowExternalFiles') : insideProject(root, spec)
  const file = await match(target, spec)
  if (nameOnly) return basename(file, extname(file))
  const text = await readFile(file, 'utf8')
  if (field === undefined) return text.replace(/\r\n?/gu, '\n').trimEnd()
  let data: unknown
  try { data = parseJson5(text) } catch { throw new Error(`${spec} is not JSON`) }
  for (const key of field.split('.')) {
    if (!isObject(data) || !Object.hasOwn(data, key)) throw new Error(`${spec} has no field ${field}`)
    data = data[key]
  }
  if (typeof data === 'string') return data
  if (typeof data === 'number' || typeof data === 'boolean') return String(data)
  throw new Error(`${spec} field ${field} is not a string, number or boolean`)
}

function failure(message: string): never { throw new Error(message) }
function insideProject(root: string, spec: string): string {
  try { return inside(root, spec) } catch { return failure(`${spec} must stay inside the project (or set env.allowExternalFiles)`) }
}

/** The file at `target`, or the single file matched by a `*` in its last segment. */
async function match(target: string, spec: string): Promise<string> {
  const name = basename(target)
  if (!name.includes('*')) {
    try { await access(target) } catch (error) { throw new Error(`${spec} cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`) }
    return target
  }
  const directory = dirname(target)
  if (directory.includes('*')) throw new Error(`${spec} may use * only in the file name`)
  const pattern = new RegExp(`^${name.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&')).join('[^/\\\\]*')}$`, 'u')
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => undefined)
  if (!entries) throw new Error(`${spec} points into a missing directory`)
  const found = entries.filter(entry => entry.isFile() && pattern.test(entry.name)).map(entry => entry.name).sort()
  if (found.length !== 1) throw new Error(found.length ? `${spec} matches ${found.length} files; keep exactly one` : `${spec} matches no file`)
  return resolve(directory, found[0]!)
}
