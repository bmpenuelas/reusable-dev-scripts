import type { Context } from './context.js'
import { requireValue } from './runtime.js'
import type { Command } from './types.js'

/*
 * Routine update of a running Bunny route. rds owns the order, the refusals and the production guard; the project's steps
 * decide what is published, which zone is named and which checks run. Nothing here calls a provider directly.
 */

export type BunnyRouteState = { state: 'live' | 'parked' | 'missing'; settings: boolean; rules: boolean }

/** The inspect step prints one JSON line (npm and tools may print their own lines before it); only that line is read. */
export function parseBunnyRouteState(stdout: string): BunnyRouteState {
  const line = stdout.split(/\r?\n/u).map(text => text.trim()).filter(Boolean).at(-1) ?? ''
  let value: unknown
  try { value = JSON.parse(line) } catch { throw new Error('The bunny inspect step did not print its state as JSON.') }
  const record = value as Partial<BunnyRouteState> | null
  requireValue(record && typeof record === 'object' && ['live', 'parked', 'missing'].includes(record.state as string), 'The bunny inspect step reported an unknown route state.')
  requireValue(typeof record.settings === 'boolean' && typeof record.rules === 'boolean', 'The bunny inspect step must report settings and rules as booleans.')
  return { state: record.state!, settings: record.settings, rules: record.rules }
}

/** `rds bunny update --env <name>`: read the route, refuse what a routine update must not change, publish, connect only on settings drift, verify. */
export async function bunnyUpdate(ctx: Context) {
  ctx.requireEnvironment('bunny update')
  const steps = ctx.section('bunny').update?.[ctx.environment]
  requireValue(steps, `Configure bunny.update.${ctx.environment} in reusable-dev-scripts.config.mjs first`)
  // A protected environment needs --allow-production and its production.verify hooks, before anything is read or written.
  await ctx.guard()
  const expand = (command: Command) => command.map(value => value.replaceAll('{env}', ctx.environment).replaceAll('{root}', ctx.root))
  const run = (command: Command, label: string, capture = false) => {
    const [program, ...args] = expand(command)
    return ctx.run(program!, args, { cwd: ctx.root, label, capture })
  }
  if (ctx.dryRun) {
    await run(steps.inspect, 'Bunny route state (read-only)')
    ctx.log('[plan] publish only if the route is live and has no rule drift')
    await run(steps.publish, 'Bunny publish')
    ctx.log('[plan] connect only if the inspect step reports settings drift')
    await run(steps.connect, 'Bunny connect (conditional)')
    await run(steps.verify, 'Bunny verify')
    return
  }
  const { stdout } = await run(steps.inspect, 'Bunny route state (read-only)', true)
  const route = parseBunnyRouteState(stdout)
  requireValue(route.state !== 'missing', 'The Bunny route is not provisioned; set it up first, then update.')
  requireValue(route.state === 'live', 'The Bunny route is parked; a routine update only changes a live route. Reconnect it deliberately.')
  requireValue(!route.rules, 'Active Bunny rules have drifted; park the route and reconcile them before updating.')
  await run(steps.publish, 'Bunny publish')
  if (route.settings) await run(steps.connect, 'Bunny connect (settings drifted)')
  else ctx.log('[rds] Bunny settings match the configuration; connect skipped')
  await run(steps.verify, 'Bunny verify')
}
