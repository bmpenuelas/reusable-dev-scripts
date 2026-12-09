import { resolve } from 'node:path'
import { inside, requireValue, runProcess } from './runtime.js'
import { validateCommand } from './config.js'
import { interactionMode, type Interaction } from './interaction.js'
import { expandLanAddress } from './network.js'
import { scopeEnvironment, type Receiver } from './secret-scope.js'
import type { MediaHost } from './media-render.js'
import type { Command, Config, Flags, Invocation, Runner } from './types.js'

function hasEnvironments(config: Config): boolean {
  if (config.production !== undefined || config.env !== undefined) return true
  const targets = [...Object.values(config.cloudflare?.targets ?? {}), ...Object.values(config.hostinger?.targets ?? {})]
  return targets.some(target => target.environments !== undefined)
}

export class Context {
  environment: string
  /** True when no environment was named anywhere and the neutral one was assumed (a project without environments). */
  implicitEnvironment = false
  readonly dryRun: boolean
  readonly interaction: Interaction
  /** Answers rds's own questions; tests inject a fake, otherwise the terminal is used. */
  prompter?: (question: string) => Promise<string>
  /** Browser access for the media commands; tests inject a fake, otherwise the project's own Playwright is used. */
  mediaHost?: MediaHost
  readonly plan: Invocation[] = []
  /** Values of options that may repeat (`--url`, `--file`), in order. */
  repeated: Record<string, string[]> = {}
  /** Set while this process holds the project lock, so nested rds commands inherit it. */
  lockToken?: string
  /** Set by SIGINT or SIGTERM while the lock is held: no further step starts. */
  interrupted = false
  /** Set by the executable boundary, not by programmatic workflow consumers. */
  resultBannerOwner = false
  constructor(public root: string, public config: Config, public flags: Flags, public runner: Runner = runProcess, public log: (message: string) => void = console.log) {
    this.environment = this.string('env', 'development'); this.dryRun = flags['dry-run'] === true
    requireValue(/^[a-zA-Z][\w-]*$/u.test(this.environment), 'Invalid environment name')
    this.interaction = interactionMode(flags)
  }
  /**
   * Commands that act on a named environment (cloudflare, hostinger, hosting, env, prisma) need one chosen on purpose.
   * `--env` always wins; a single-environment project can set `defaultEnvironment` instead. Other commands never use the default,
   * so it cannot switch on production guards for builds.
   * With `implicit`, a project that configures no environments at all (no `production` section, no per-environment target
   * overrides, no `env` module) gets the neutral `default` environment instead of an error. Destructive or data-bearing commands
   * (prisma, env files, hosting reset) never pass `implicit`: they always need a deliberate name.
   */
  requireEnvironment(label: string, options: { implicit?: boolean } = {}): void {
    if (this.flags.env !== undefined) return
    const fallback = this.config.defaultEnvironment
    if (fallback === undefined && options.implicit && !hasEnvironments(this.config)) {
      this.environment = 'default'
      this.implicitEnvironment = true
      return
    }
    requireValue(fallback, `${label} need an explicit --env, or defaultEnvironment in the configuration for a project with a single environment`)
    requireValue(/^[a-zA-Z][\w-]*$/u.test(fallback), 'Invalid environment name')
    this.environment = fallback
  }
  string(name: string, fallback = ''): string { const value = this.flags[name]; requireValue(value === undefined || typeof value === 'string', `--${name} needs a value`); return value ?? fallback }
  boolean(name: string): boolean { const value = this.flags[name]; requireValue(value === undefined || typeof value === 'boolean', `--${name} does not take a value`); return value === true }
  choice(name: string, choices: readonly string[], fallback: string): string { const value = this.string(name, fallback); requireValue(choices.includes(value), `--${name} must be ${choices.join(', ')}`); return value }
  path(path = '.'): string { return inside(this.root, path) }
  section<T extends keyof Config>(key: T): NonNullable<Config[T]> { const value = this.config[key]; requireValue(value, `Configure ${key} in reusable-dev-scripts.config.mjs first`); return value as NonNullable<Config[T]> }
  /** This process's environment as a child may see it: protected variables are removed unless the receiver is entitled to them. */
  childEnvironment(env: NodeJS.ProcessEnv = {}, receiver: Receiver = {}): NodeJS.ProcessEnv {
    return scopeEnvironment(this.config, { ...process.env, ...env }, receiver)
  }
  async run(command: string, args: string[], options: Partial<Omit<Invocation, 'command' | 'args'>> & Receiver & { /** `rds exec` and `platformio` forward the caller's own command, so nothing is removed. */ passthrough?: boolean } = {}) {
    requireValue(!this.interrupted, 'Interrupted')
    const { tool, secrets, passthrough, ...given } = options
    // A detached program is a window opened for the user to work in (dev tabs), so it stays interactive.
    const silent = this.interaction === 'never' && !options.detached
    // CI=true is what Wrangler, Capacitor, Fastlane and other tools read as "do not ask".
    const mode: NodeJS.ProcessEnv = silent ? { CI: 'true', RDS_NON_INTERACTIVE: '1' } : this.flags.interactive ? { RDS_NON_INTERACTIVE: '0' } : {}
    const inherited = passthrough ? { ...process.env, ...given.env } : this.childEnvironment(given.env, { tool, secrets })
    const invocation = { command, args, cwd: given.cwd ?? this.root, ...given, ...(silent ? { closeStdin: true } : {}), env: { ...inherited, RDS_ENV: this.environment, ...(this.resultBannerOwner ? { RDS_BANNER_OWNER: '1' } : {}), ...(this.lockToken ? { RDS_LOCK_TOKEN: this.lockToken } : {}), ...mode } }
    // The variable must not follow the user into a new window either, however this run was made non-interactive.
    if (options.detached) delete (invocation.env as NodeJS.ProcessEnv).RDS_NON_INTERACTIVE
    this.plan.push(invocation)
    // Never log argv, stdin, environment values or child error objects: they can contain credentials.
    this.log(`${this.dryRun ? '[plan]' : '[rds]'} ${options.label ?? command}`)
    return this.dryRun ? { stdout: '', stderr: '' } : this.runner(invocation)
  }
  environmentValues(values: Record<string, string> | undefined, platform = ''): NodeJS.ProcessEnv {
    return Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) => {
      requireValue(/^[A-Za-z_][\w]*$/u.test(key) && typeof value === 'string', 'Environment mappings must have variable names and string values')
      return [key, expandLanAddress(value.replaceAll('{env}', this.environment).replaceAll('{platform}', platform).replaceAll('{root}', this.root))]
    }))
  }
  async hooks(commands: Command[] | undefined, cwd: string, platform = '', env: NodeJS.ProcessEnv = {}, tokens: Record<string, string> = {}) {
    for (const command of commands ?? []) {
      validateCommand(command)
      const expanded = command.map(value => value.replaceAll('{env}', this.environment).replaceAll('{platform}', platform).replaceAll('{root}', this.root)).map(value => Object.entries(tokens).reduce((text, [name, replacement]) => text.replaceAll(`{${name}}`, replacement), value))
      await this.run(expanded[0]!, expanded.slice(1), { cwd, env, label: 'Project hook' })
    }
  }
  private isProtected(): boolean { return (this.config.production?.environments ?? ['production']).includes(this.environment) }
  requireProductionFlag(): void {
    requireValue(!this.isProtected() || this.dryRun || this.boolean('allow-production'), 'Production operation requires --allow-production')
  }
  async guard(cwd = this.root, platform = '') {
    if (!this.isProtected()) return
    this.requireProductionFlag()
    await this.hooks(this.config.production?.verify, this.root, platform)
  }
  moduleRoot(key: 'vue' | 'expo' | 'capacitor' | 'android' | 'store' | 'electron' | 'swift' | 'vscode' | 'browser' | 'dev' | 'prisma' | 'platformio' | 'media' | 'vendor'): string {
    return this.path(this.config[key]?.root ?? '.')
  }
}
