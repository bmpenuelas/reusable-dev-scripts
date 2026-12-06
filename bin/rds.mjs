#!/usr/bin/env node
import { runCli } from '../dist/result.js'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { rebuildStaleBuild, staleBuildWarning } from '../dist/stale.js'
// A source checkout (for example a linked dependency) whose build is behind its sources would otherwise run old code without saying so.
// It rebuilds itself and runs again; if that is not possible the old build runs after a warning.
const args = process.argv.slice(2)
const separator = args.indexOf('--')
const flags = separator < 0 ? args : args.slice(0, separator)
const readOnly = flags.some(arg => ['--dry-run', '--help', '--version'].includes(arg))
let warning = staleBuildWarning()
if (warning && !readOnly && process.env.RDS_AUTO_BUILD !== '0' && !process.env.RDS_REBUILT) {
  console.error('rds: rebuilding its out-of-date build (RDS_AUTO_BUILD=0 turns this off)')
  if (rebuildStaleBuild()) {
    const again = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args], { stdio: 'inherit', env: { ...process.env, RDS_REBUILT: '1' } })
    process.exit(again.status ?? 1)
  }
  warning = staleBuildWarning()
}
if (warning) console.error(warning)
// Let Node drain its Unicode-aware streams normally; never force an exit hook write.
process.exitCode = await runCli(args)
