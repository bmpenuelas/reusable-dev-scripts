// Which child processes receive protected environment variables. Everything else gets an environment without them.
import type { Config } from './types.js'

export const SECRET_TOOLS = ['gradle', 'fastlane', 'vsce', 'ovsx', 'wrangler', 'electron-builder', 'eas'] as const
export type SecretTool = typeof SECRET_TOOLS[number]
export const SECRET_PATTERN = /^[A-Za-z_]\w*\*?$/u

/** A name, or a prefix ending in `*`. Compared without case, as Windows does. */
export function matchesName(pattern: string, name: string): boolean {
  const wanted = pattern.toUpperCase(), actual = name.toUpperCase()
  return wanted.endsWith('*') ? actual.startsWith(wanted.slice(0, -1)) : actual === wanted
}

/** `protectedEnv` plus the Android signing variables, each with the tools that may receive it. */
export function protectedRules(config: Config): [string, readonly string[]][] {
  const signing = Object.values(config.android?.signing?.variables ?? {}).map(name => [name, ['gradle']] as [string, string[]])
  return [...Object.entries(config.protectedEnv ?? {}), ...signing]
}

export interface Receiver {
  /** The built-in tool this child is, when rds itself started it. */
  tool?: SecretTool | readonly SecretTool[]
  /** Protected names a project step asked for. */
  secrets?: readonly string[]
}

export function scopeEnvironment(config: Config, env: NodeJS.ProcessEnv, receiver: Receiver = {}): NodeJS.ProcessEnv {
  const rules = protectedRules(config)
  if (!rules.length) return env
  const tools: readonly string[] = typeof receiver.tool === 'string' ? [receiver.tool] : receiver.tool ?? []
  return Object.fromEntries(Object.entries(env).filter(([name]) => {
    const matched = rules.filter(([pattern]) => matchesName(pattern, name))
    return !matched.length
      || matched.some(([, allowed]) => allowed.some(tool => tools.includes(tool)))
      || (receiver.secrets ?? []).some(pattern => matchesName(pattern, name))
  }))
}
