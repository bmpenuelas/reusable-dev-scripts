import { readFile, writeFile, rename, unlink, lstat, realpath } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { relative, resolve } from 'node:path'
import { gitIgnoreState } from './cloudflare-r2.js'
import { outputPath, requireValue } from './runtime.js'
import type { Context } from './context.js'

/** Persist a reviewed secret-bearing operator file without following links, overwriting tracked files or losing concurrent edits. */
export async function writeOperatorFile(ctx: Context, path: string, previous: string, content: string): Promise<void> {
  const file = outputPath(ctx.root, path), name = relative(ctx.root, file).replaceAll('\\', '/')
  requireValue(gitIgnoreState(ctx, name) === 'ignored', 'Operator file must be Git-ignored and untracked')
  const expected = resolve(await realpath(ctx.root), name)
  const physical = async () => {
    const actual = await realpath(file), canonical = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
    requireValue((await lstat(file)).isFile() && canonical(actual) === canonical(expected), 'Operator file must be a regular file with no linked path components')
  }
  await physical()
  requireValue((await readFile(file, 'utf8')) === previous, 'Operator file changed; review and retry')
  if (previous === content || ctx.dryRun) return
  const temporary = `${file}.rds-${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: 0o600 })
    await physical()
    requireValue((await readFile(file, 'utf8')) === previous, 'Operator file changed; review and retry')
    await rename(temporary, file)
  } finally { await unlink(temporary).catch(() => undefined) }
}