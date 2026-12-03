import { createInterface } from 'node:readline/promises'
import { Failure, requireValue } from './runtime.js'
import type { Context } from './context.js'
import type { Flags } from './types.js'

/**
 * `never` (--non-interactive) does not wait for an answer, and the confirmations rds checks still need their flags; a tool run
 * through `exec`, `platformio` or a hook may answer itself. `interactive` asks where a missing flag would otherwise fail the
 * command. `default` keeps each command's and tool's own behavior.
 */
export type Interaction = 'default' | 'interactive' | 'never'

/** CLI flags win over RDS_NON_INTERACTIVE. */
export function interactionMode(flags: Flags, env: NodeJS.ProcessEnv = process.env): Interaction {
  requireValue(!(flags.interactive && flags['non-interactive']), 'Use only one of --interactive or --non-interactive')
  if (flags['non-interactive']) return 'never'
  if (flags.interactive) return 'interactive'
  const value = env.RDS_NON_INTERACTIVE
  requireValue(value === undefined || value === '0' || value === '1', 'RDS_NON_INTERACTIVE must be 0 or 1')
  return value === '1' ? 'never' : 'default'
}

const hasTerminal = (ctx: Context) => ctx.prompter !== undefined || Boolean(process.stdin.isTTY && process.stdout.isTTY)

/**
 * True when the run asked for a mode in which an external tool must not be left to ask: `never`, or `interactive` where
 * nobody can be asked (no terminal, or CI set, which tools treat as "answer for the user").
 */
export function unattended(ctx: Context, env: NodeJS.ProcessEnv = process.env): boolean {
  if (ctx.interaction !== 'interactive') return ctx.interaction === 'never'
  return !hasTerminal(ctx) || Boolean(env.CI && env.CI !== 'false')
}

export const notConfirmed = 'Not confirmed; stopped before the operation'

async function terminalPrompt(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  // A closed input (Ctrl+D) is a refusal, not an answer to wait for.
  const closed = new AbortController()
  terminal.once('close', () => closed.abort())
  try { return await terminal.question(question, { signal: closed.signal }) }
  catch { throw new Failure(notConfirmed) }
  finally { terminal.close() }
}

export async function ask(ctx: Context, question: string): Promise<string> {
  requireValue(ctx.interaction !== 'never' && hasTerminal(ctx), 'A question cannot be asked without a terminal; pass the flag that answers it')
  return (await (ctx.prompter ?? terminalPrompt)(question)).trim()
}

export async function confirm(ctx: Context, question: string): Promise<void> {
  requireValue(/^y(?:es)?$/iu.test(await ask(ctx, `${question} [y/N] `)), notConfirmed)
}

/** A command's own confirmation: `--yes`, or a question under `--interactive`, else `missing`. A dry-run needs neither. */
export async function approve(ctx: Context, question: string, missing: string): Promise<void> {
  if (ctx.dryRun || ctx.boolean('yes')) return
  requireValue(ctx.interaction === 'interactive', missing)
  // Do not ask about an operation that the production guard will refuse anyway.
  ctx.requireProductionFlag()
  await confirm(ctx, question)
}
