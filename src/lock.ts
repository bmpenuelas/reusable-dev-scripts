// One project at a time: commands that change versions, native files or build outputs hold `.rds/lock`.
// A nested rds started by the holder inherits the lock through RDS_LOCK_TOKEN instead of waiting for itself.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { constants, hostname } from 'node:os'
import { dirname } from 'node:path'
import { Failure } from './runtime.js'
import type { Context } from './context.js'

export const LOCK_FILE = '.rds/lock'
interface Owner { pid: number; host: string; token: string; command: string; startedAt: string }
const held = new Set<string>()

function owner(path: string): Owner | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as Owner } catch { return undefined }
}
/** Only a process on this machine can be checked; anything else counts as alive. */
function abandoned(current: Owner | undefined): current is Owner {
  if (!current || current.host !== hostname() || !Number.isInteger(current.pid)) return false
  try { process.kill(current.pid, 0); return false } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
}

function acquire(path: string, mine: Owner): void {
  mkdirSync(dirname(path), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try { writeFileSync(path, JSON.stringify(mine), { flag: 'wx' }); return }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    const current = owner(path)
    if (!abandoned(current)) break
    // Move it aside first, so that of two commands finding the same dead owner only one removes it.
    const aside = `${path}.${mine.token}`
    try { renameSync(path, aside) } catch { continue }
    if (owner(aside)?.token === current.token) unlinkSync(aside)
    else renameSync(aside, path)
  }
  const current = owner(path)
  throw new Failure(`Another rds command is changing this project${current ? ` (${current.command}, process ${current.pid} on ${current.host})` : ''}. Wait for it to finish, or delete ${LOCK_FILE} if it is not running.`)
}

/** Runs `action` while holding the project lock. Re-entrant, released on SIGINT/SIGTERM and on exit; a dry run takes no lock. */
export async function withLock<T>(ctx: Context, command: string, action: () => Promise<T>): Promise<T> {
  if (ctx.dryRun) return action()
  const path = ctx.path(LOCK_FILE)
  if (held.has(path)) return action()
  const inherited = process.env.RDS_LOCK_TOKEN
  if (inherited && owner(path)?.token === inherited) return action()
  const mine: Owner = { pid: process.pid, host: hostname(), token: randomUUID(), command, startedAt: new Date().toISOString() }
  acquire(path, mine)
  held.add(path)
  ctx.lockToken = mine.token
  const release = () => {
    if (!held.delete(path)) return
    ctx.lockToken = undefined
    if (owner(path)?.token === mine.token) try { unlinkSync(path) } catch { /* Already gone. */ }
  }
  const signalled = (signal: 'SIGINT' | 'SIGTERM') => {
    // No further step starts. A running child has its own listener, which stops it and lets the finally below release.
    ctx.interrupted = true
    if (process.listenerCount(signal) === 1) { release(); process.exit(128 + constants.signals[signal]) }
  }
  const interrupt = () => signalled('SIGINT'), terminate = () => signalled('SIGTERM')
  process.on('SIGINT', interrupt); process.on('SIGTERM', terminate); process.on('exit', release)
  try { return await action() }
  finally { process.off('SIGINT', interrupt); process.off('SIGTERM', terminate); process.off('exit', release); release() }
}
