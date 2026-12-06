import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'

/** The port Metro uses unless told otherwise, and the only port `expo run --no-bundler` can attach to. */
export const METRO_DEFAULT_PORT = 8081

export interface MetroStatus {
  /** Something on the port answers like a Metro dev server (`/status` says `packager-status:running`). */
  running: boolean
  /** The project root the Metro server reports (Expo's and React Native's Metro send it in `X-React-Native-Project-Root`). */
  projectRoot?: string
}
export type MetroProbe = (port: number) => Promise<MetroStatus>

/** Loopback addresses a dev server may listen on. Metro binds all interfaces by default, but `--host localhost` can leave one family out. */
const LOOPBACK = ['127.0.0.1', '[::1]']

/**
 * Asks the dev server on `port` of this machine whether it is Metro, and which project it serves. Read-only and quick: a closed
 * port answers at once, a stuck one is given up on after `timeout` milliseconds (it counts as not running). Never throws.
 */
export async function probeMetro(port: number, fetcher: typeof fetch = fetch, timeout = 2000): Promise<MetroStatus> {
  for (const host of LOOPBACK) {
    try {
      const response = await fetcher(`http://${host}:${port}/status`, { redirect: 'manual', signal: AbortSignal.timeout(timeout) })
      const body = (await response.text()).trim()
      if (response.status !== 200 || body !== 'packager-status:running') continue
      const header = response.headers.get('x-react-native-project-root')
      return { running: true, ...(header ? { projectRoot: decode(header) } : {}) }
    } catch { /* nothing listens here, or it did not answer in time */ }
  }
  return { running: false }
}

function decode(value: string): string {
  try { return decodeURI(value) } catch { return value }
}

/** A path as it is compared: resolved, symlinks followed when the folder exists, no trailing separator, case-folded where the file system is. */
function comparable(path: string): string {
  let full = resolve(path)
  try { full = realpathSync.native(full) } catch { /* a folder that does not exist is compared as written */ }
  while (full.length > 1 && full.endsWith(sep)) full = full.slice(0, -1)
  return process.platform === 'win32' || process.platform === 'darwin' ? full.toLowerCase() : full
}

/** Whether the project root a Metro server reported is `root`. A server that reports none is not assumed to be the same project. */
export function sameProject(reported: string | undefined, root: string): boolean {
  return reported !== undefined && comparable(reported) === comparable(root)
}

/** One line describing a probe result for people and logs. */
export function describeMetro(status: MetroStatus, port: number, root: string): string {
  if (!status.running) return `No Metro dev server answers on port ${port}`
  if (sameProject(status.projectRoot, root)) return `Metro for this app is running on port ${port}`
  return `Port ${port} is held by a Metro dev server for ${status.projectRoot ? status.projectRoot : 'another project'}, not for this app`
}
