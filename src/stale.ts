import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveExecutable } from './runtime.js'

function newest(path: string): number {
  if (!existsSync(path)) return 0
  const stats = statSync(path)
  if (!stats.isDirectory()) return stats.mtimeMs
  let latest = stats.mtimeMs
  for (const entry of readdirSync(path)) if (entry !== 'node_modules') latest = Math.max(latest, newest(join(path, entry)))
  return latest
}

/**
 * A warning when this copy of rds is a source checkout (it has the `tsconfig.json` that the published package leaves out, as a `link:` dependency does)
 * whose build is older than its sources, so an edit or a pull that was not followed by `npm run build` is not silently ignored. An installed package is never checked.
 */
export function staleBuildWarning(packageRoot = fileURLToPath(new URL('..', import.meta.url)), environment: NodeJS.ProcessEnv = process.env): string | undefined {
  if (environment.RDS_STALE_BUILD_CHECK === '0') return undefined
  try {
    const root = realpathSync(packageRoot)
    if (!existsSync(join(root, 'tsconfig.json')) || !existsSync(join(root, 'src')) || !existsSync(join(root, 'dist'))) return undefined
    const sources = Math.max(newest(join(root, 'src')), newest(join(root, 'package.json')))
    if (sources <= newest(join(root, 'dist'))) return undefined
    return `rds: the build in ${join(root, 'dist')} is older than its sources. Run "npm run build" in ${root} (RDS_STALE_BUILD_CHECK=0 silences this, RDS_AUTO_BUILD=0 keeps it from rebuilding by itself).`
  } catch { return undefined }
}

/** Runs `npm run build` in this source checkout, with the build output on stderr so a caller that parses stdout is not disturbed. True when the build succeeded. */
export function rebuildStaleBuild(packageRoot = fileURLToPath(new URL('..', import.meta.url))): boolean {
  try {
    const args = ['run', 'build']
    const [command, argv] = process.platform === 'win32' ? resolveExecutable('npm', args, packageRoot) : ['npm', args] as const
    return spawnSync(command, argv, { cwd: packageRoot, shell: false, windowsHide: true, stdio: ['ignore', 2, 2] }).status === 0
  } catch { return false }
}
