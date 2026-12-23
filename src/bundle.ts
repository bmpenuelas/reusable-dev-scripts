// `rds bundle node`: a self-contained npm application directory from one workspace package.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { inside, outputPath, requireValue } from './runtime.js'
import { globToRegExp, loadWorkspace, posix, readPackageJson } from './workspace.js'
import { approve } from './interaction.js'
import { withLock } from './lock.js'
import type { Context } from './context.js'
import type { BundleSettings, BundleTarget } from './types.js'
import type { Workspace, WorkspacePackage } from './workspace.js'

const SETTINGS = ['package', 'output', 'files', 'include', 'require', 'workspaceDependencies', 'keepDevDependencies', 'dependencies', 'keepScripts', 'skipHostBuild', 'scripts', 'packageJson', 'manifest']
const NAME = /^[A-Za-z0-9][\w.-]*$/u
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish']
const VENDOR_FIELDS = ['name', 'version', 'description', 'license', 'type', 'main', 'module', 'types', 'typings', 'exports', 'imports', 'bin', 'sideEffects', 'engines', 'peerDependenciesMeta']
type Deps = Record<string, string>

const object = (value: unknown, label: string) => requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), `${label} must be an object`)
const known = (value: unknown, allowed: string[], label: string) => { object(value, label); for (const key of Object.keys(value as object)) requireValue(allowed.includes(key), `Unknown ${label} field: ${key}`) }
const path = (value: unknown, label: string) => requireValue(typeof value === 'string' && value.length > 0 && !value.includes('\0'), `${label} must be a non-empty path`)
const strings = (value: unknown, label: string) => requireValue(Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0 && !item.includes('\0')), `${label} must be an array of non-empty strings`)

function validateSettings(settings: unknown, label: string, partial: boolean) {
  known(settings, SETTINGS, label)
  const value = settings as Record<string, unknown>
  if (!partial || value.package !== undefined) path(value.package, `${label}.package`)
  if (value.output !== undefined) path(value.output, `${label}.output`)
  if (value.files !== undefined) { strings(value.files, `${label}.files`); requireValue((value.files as string[]).length > 0, `${label}.files must not be empty`) }
  if (value.include !== undefined) {
    requireValue(Array.isArray(value.include), `${label}.include must be an array`)
    for (const item of value.include as unknown[]) {
      known(item, ['from', 'to', 'optional'], `${label}.include entry`)
      const entry = item as Record<string, unknown>
      path(entry.from, `${label}.include from`)
      if (entry.to !== undefined) path(entry.to, `${label}.include to`)
      if (entry.optional !== undefined) requireValue(typeof entry.optional === 'boolean', `${label}.include optional must be a boolean`)
    }
  }
  if (value.require !== undefined) {
    requireValue(Array.isArray(value.require), `${label}.require must be an array`)
    for (const item of value.require as unknown[]) {
      known(item, ['path', 'hint'], `${label}.require entry`)
      const entry = item as Record<string, unknown>
      path(entry.path, `${label}.require path`)
      if (entry.hint !== undefined) requireValue(typeof entry.hint === 'string', `${label}.require hint must be a string`)
    }
  }
  if (value.workspaceDependencies !== undefined) requireValue(value.workspaceDependencies === 'vendor' || value.workspaceDependencies === 'error', `${label}.workspaceDependencies must be vendor or error`)
  if (value.keepDevDependencies !== undefined) strings(value.keepDevDependencies, `${label}.keepDevDependencies`)
  if (value.dependencies !== undefined) {
    known(value.dependencies, ['add', 'remove'], `${label}.dependencies`)
    const { add, remove } = value.dependencies as Record<string, unknown>
    if (add !== undefined) { object(add, `${label}.dependencies.add`); requireValue(Object.values(add as object).every(spec => typeof spec === 'string' && spec.length > 0), `${label}.dependencies.add maps names to version strings`) }
    if (remove !== undefined) strings(remove, `${label}.dependencies.remove`)
  }
  if (value.scripts !== undefined) { object(value.scripts, `${label}.scripts`); requireValue(Object.values(value.scripts as object).every(script => script === null || typeof script === 'string'), `${label}.scripts maps names to a command string or null`) }
  if (value.keepScripts !== undefined) strings(value.keepScripts, `${label}.keepScripts`)
  if (value.skipHostBuild !== undefined) requireValue(typeof value.skipHostBuild === 'boolean', `${label}.skipHostBuild must be a boolean`)
  if (value.skipHostBuild === true && value.scripts && typeof (value.scripts as Record<string, unknown>).build === 'string') requireValue(false, `${label}.skipHostBuild conflicts with a scripts.build command`)
  if (value.packageJson !== undefined) object(value.packageJson, `${label}.packageJson`)
  if (value.manifest !== undefined) requireValue(typeof value.manifest === 'boolean', `${label}.manifest must be a boolean`)
}

/** Format checks for the top-level `bundles` section; called by validateConfig. */
export function validateBundles(bundles: unknown) {
  if (bundles === undefined) return
  object(bundles, 'bundles')
  for (const [name, target] of Object.entries(bundles as Record<string, unknown>)) {
    requireValue(NAME.test(name), 'A bundle name is letters, digits, dots, dashes and underscores')
    known(target, [...SETTINGS, 'environments'], `bundles.${name}`)
    const { environments, ...settings } = target as BundleTarget
    validateSettings(settings, `bundles.${name}`, false)
    if (environments === undefined) continue
    object(environments, `bundles.${name}.environments`)
    for (const [environment, override] of Object.entries(environments)) {
      requireValue(/^[a-zA-Z][\w-]*$/u.test(environment), 'Invalid bundle environment')
      validateSettings(override, `bundles.${name}.environments.${environment}`, true)
    }
  }
}

interface Selected { name: string; settings: BundleSettings; usesEnvironment: boolean; output: string }
const mentionsEnvironment = (value: unknown) => JSON.stringify(value).includes('{env}')

/** The selected bundle with its environment override applied, and its contained output directory. */
export function bundleSettings(ctx: Context, requested?: string): Selected {
  const bundles = ctx.section('bundles'), names = Object.keys(bundles)
  const name = requested ?? ctx.string('target', names.length === 1 ? names[0]! : '')
  requireValue(Object.hasOwn(bundles, name), 'Select a configured bundle with --target')
  const { environments, ...base } = bundles[name]!
  const needsEnvironment = (environments !== undefined && Object.keys(environments).length > 0) || mentionsEnvironment(base)
  if (needsEnvironment) ctx.requireEnvironment('Bundles that use environments')
  // An explicit --env also names the default output, even when no setting uses it.
  const usesEnvironment = needsEnvironment || ctx.flags.env !== undefined
  const override = usesEnvironment ? environments?.[ctx.environment] : undefined
  const settings = { ...base, ...override } as BundleSettings
  requireValue(settings.package, `Bundle ${name} needs a package`)
  const fill = (text: string) => text.replaceAll('{name}', name).replaceAll('{env}', ctx.environment)
  const template = settings.output ?? (usesEnvironment ? 'deploy/{name}-{env}' : 'deploy/{name}')
  const output = outputPath(ctx.root, fill(template))
  const segments = posix(relative(ctx.root, output)).split('/')
  requireValue(!segments.includes('node_modules') && !segments.includes('.git'), 'A bundle output must not be inside node_modules or .git')
  return { name, settings, usesEnvironment, output }
}

interface Entry { dest: string; source?: string; content?: string }
interface Vendored { pkg: WorkspacePackage; safe: string; manifest: Record<string, unknown> }

/** Files of a directory that match, or are inside, the given paths or globs of a package.json `files` list. */
function selectFiles(dir: string, entries: string[], label: string): string[] {
  const all: string[] = [], links = new Set<string>()
  let listed = false
  const walk = (current: string, prefix: string) => {
    for (const item of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (item.name === 'node_modules' || item.name.endsWith('.tsbuildinfo')) continue
      const rel = prefix ? `${prefix}/${item.name}` : item.name
      if (item.isSymbolicLink()) links.add(rel)
      else if (item.isDirectory()) walk(join(current, item.name), rel)
      else if (item.isFile()) all.push(rel)
    }
  }
  const listing = () => { if (!listed) { walk(dir, ''); listed = true } return all }
  const clean = (entry: string) => posix(normalize(entry.replace(/^!/u, ''))).replace(/^\.\//u, '').replace(/\/+$/u, '')
  const refuse = (rel: string) => { throw new Error(`${label}: ${rel} is a symbolic link; copy the real path instead`) }
  const selected = new Set<string>()
  for (const entry of entries.filter(item => !item.startsWith('!'))) {
    const rel = clean(entry)
    if (!/[*?]/u.test(entry)) {
      const abs = inside(dir, rel)
      requireValue(existsSync(abs), `${label}: "${entry}" does not exist (is the package built?)`)
      const stat = lstatSync(abs)
      if (stat.isSymbolicLink()) refuse(rel)
      if (stat.isFile()) { selected.add(rel); continue }
      listing()
      for (const link of links) if (link.startsWith(`${rel}/`)) refuse(link)
      for (const file of all) if (file.startsWith(`${rel}/`)) selected.add(file)
      continue
    }
    const matcher = globToRegExp(rel), inner = globToRegExp(`${rel}/**`)
    listing()
    for (const link of links) if (matcher.test(link) || inner.test(link)) refuse(link)
    const found = all.filter(file => matcher.test(file) || inner.test(file))
    requireValue(found.length > 0, `${label}: "${entry}" matches no file (is the package built?)`)
    for (const file of found) selected.add(file)
  }
  for (const entry of entries.filter(item => item.startsWith('!'))) {
    const rel = clean(entry), matcher = globToRegExp(rel), inner = globToRegExp(`${rel}/**`)
    for (const file of [...selected]) if (matcher.test(file) || inner.test(file)) selected.delete(file)
  }
  selected.delete('package.json')
  return [...selected].sort()
}

/** A source file or directory as bundle entries; symbolic links are refused. */
function collect(source: string, dest: string, label: string): Entry[] {
  const stat = lstatSync(source)
  requireValue(!stat.isSymbolicLink(), `${label} is a symbolic link; copy the real path instead`)
  if (stat.isFile()) return [{ dest, source }]
  const entries: Entry[] = []
  const walk = (current: string, prefix: string) => {
    for (const item of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (item.name === 'node_modules' || item.name.endsWith('.tsbuildinfo')) continue
      const rel = prefix ? `${prefix}/${item.name}` : item.name, abs = join(current, item.name)
      requireValue(!item.isSymbolicLink(), `${label} contains a symbolic link (${rel}); copy the real path instead`)
      if (item.isDirectory()) walk(abs, rel)
      else if (item.isFile()) entries.push({ dest: dest ? `${dest}/${rel}` : rel, source: abs })
    }
  }
  walk(source, '')
  return entries
}

const sorted = (deps: Deps): Deps => Object.fromEntries(Object.entries(deps).sort(([a], [b]) => (a < b ? -1 : 1)))
const section = (value: unknown, label: string): Deps => {
  if (value === undefined) return {}
  object(value, label)
  requireValue(Object.values(value as object).every(spec => typeof spec === 'string'), `${label} must map names to version strings`)
  return { ...(value as Deps) }
}
const safeName = (name: string) => name.replace(/^@/u, '').replaceAll('/', '-').replace(/[^A-Za-z0-9._-]/gu, '_')
/** The version a published package would carry for a `workspace:` range. */
const publishedSpec = (spec: string, version: string) => {
  const range = spec.slice('workspace:'.length)
  return range === '^' ? `^${version}` : range === '~' ? `~${version}` : range === '*' || range === '' || /[/\\]|^[A-Za-z@]/u.test(range) ? version : range
}

/** Builds a bundle (or, with --dry-run, prints the plan for it) and returns the output directory. */
export async function bundleNode(ctx: Context, requested?: string): Promise<string> {
  const { name, settings, usesEnvironment, output } = bundleSettings(ctx, requested)
  const fill = (text: string) => text.replaceAll('{name}', name).replaceAll('{env}', ctx.environment)
  const root = ctx.root, prefix = ctx.dryRun ? '[plan]' : '[rds]'
  const say = (message: string) => ctx.log(`${prefix} ${message}`)
  const rel = (abs: string) => posix(relative(root, abs)) || '.'
  const packageDir = ctx.path(settings.package)
  requireValue(existsSync(join(packageDir, 'package.json')), `Bundle ${name}: ${settings.package} has no package.json`)
  const pkg = readPackageJson(join(packageDir, 'package.json'))
  const missing = (settings.require ?? []).filter(item => !existsSync(ctx.path(fill(item.path))))
  requireValue(!missing.length, `Bundle ${name} cannot be built yet. Missing:\n${missing.map(item => `  ${fill(item.path)}${item.hint ? ` (${item.hint})` : ''}`).join('\n')}`)

  const workspace: Workspace = loadWorkspace(root)
  const mode = settings.workspaceDependencies ?? 'vendor'
  const files: Entry[] = []
  const vendored = new Map<string, Vendored>(), safeNames = new Map<string, string>()
  const problems: string[] = [], rewrites: string[] = [], externals: Deps = {}, notes: string[] = []
  const reads = [join(packageDir, 'package.json')]

  const own = (entries: unknown, fallback: string[]) => Array.isArray(entries) && entries.every(item => typeof item === 'string') && entries.length ? entries as string[] : fallback
  /** The workspace package a dependency specifier points at, or undefined for a registry specifier. */
  const target = (depName: string, spec: string, fromDir: string, owner: string): WorkspacePackage | undefined => {
    let found: WorkspacePackage | undefined
    if (spec.startsWith('workspace:')) {
      const range = spec.slice('workspace:'.length), alias = /^(@?[^@/]+(?:\/[^@]+)?)@/u.exec(range)?.[1]
      const direct = /^\.{1,2}[\\/]/u.test(range) ? workspace.byDir(resolve(fromDir, range)) : undefined
      found = direct ?? workspace.packages.get(alias ?? depName)
      if (!found) problems.push(`${owner}: ${depName} (${spec}) is not a package of this workspace`)
      return found
    }
    if (spec.startsWith('link:') || spec.startsWith('file:')) {
      const dir = resolve(fromDir, spec.replace(/^(?:link|file):/u, ''))
      found = workspace.byDir(dir)
      if (!found) problems.push(`${owner}: ${depName} (${spec}) points at ${rel(dir)}, which is not a workspace package, so it cannot be bundled`)
      return found
    }
    return undefined
  }
  const vendor = (dependency: WorkspacePackage): Vendored => {
    const existing = vendored.get(dependency.name)
    if (existing) return existing
    const safe = safeName(dependency.name)
    requireValue(!safeNames.has(safe) || safeNames.get(safe) === dependency.name, `Workspace packages ${safeNames.get(safe)} and ${dependency.name} would share the vendor folder ${safe}`)
    safeNames.set(safe, dependency.name)
    const record: Vendored = { pkg: dependency, safe, manifest: {} }
    vendored.set(dependency.name, record)
    reads.push(join(dependency.dir, 'package.json'))
    const label = `${dependency.name} files`
    for (const file of selectFiles(dependency.dir, own(dependency.pkg.files, ['dist']), label)) files.push({ dest: `vendor/${safe}/${file}`, source: join(dependency.dir, file) })
    const manifest: Record<string, unknown> = { private: true }
    for (const field of VENDOR_FIELDS) if (dependency.pkg[field] !== undefined) manifest[field] = dependency.pkg[field]
    manifest.version = dependency.version
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
      const resolved = resolveDeps(section(dependency.pkg[field], `${dependency.name} ${field}`), dependency.dir, dependency.name, '../', field === 'peerDependencies')
      if (Object.keys(resolved).length) manifest[field] = sorted(resolved)
      if (field !== 'peerDependencies') for (const [depName, spec] of Object.entries(resolved)) if (!spec.startsWith('file:')) {
        if (externals[depName] === undefined) externals[depName] = spec
        else if (externals[depName] !== spec) notes.push(`${depName} is ${externals[depName]} for the application and ${spec} for ${dependency.name}; both stay in their own package.json`)
      }
    }
    record.manifest = manifest
    return record
  }
  /** Catalog and workspace references of one dependency map, rewritten for a location outside the monorepo. */
  function resolveDeps(deps: Deps, fromDir: string, owner: string, vendorPrefix: string, peer = false): Deps {
    const result: Deps = {}
    for (const [depName, original] of Object.entries(deps)) {
      let spec = original
      if (spec.startsWith('catalog:')) {
        try { spec = workspace.catalog(spec, depName) } catch (error) { problems.push(`${owner}: ${(error as Error).message}`); continue }
        if (spec !== original) rewrites.push(`${owner}: ${depName} ${original} -> ${spec}`)
      }
      const linked = target(depName, spec, fromDir, owner)
      if (linked) {
        if (mode === 'error') { problems.push(`${owner}: ${depName} (${spec}) is a workspace dependency and workspaceDependencies is "error"`); continue }
        if (peer) { spec = publishedSpec(spec.startsWith('workspace:') ? spec : '*', linked.version); rewrites.push(`${owner}: ${depName} ${original} -> ${spec}`) }
        else { const record = vendor(linked); spec = `file:${vendorPrefix}${record.safe}`; rewrites.push(`${owner}: ${depName} ${original} -> ${spec}`) }
      }
      result[depName] = spec
    }
    return result
  }

  const rootFiles = settings.files ?? own(pkg.files, ['dist'])
  for (const file of selectFiles(packageDir, rootFiles, `Bundle ${name} files`)) files.push({ dest: file, source: join(packageDir, file) })
  const dependencies = resolveDeps(section(pkg.dependencies, 'dependencies'), packageDir, String(pkg.name ?? name), './vendor/')
  const optional = resolveDeps(section(pkg.optionalDependencies, 'optionalDependencies'), packageDir, String(pkg.name ?? name), './vendor/')
  const peers = resolveDeps(section(pkg.peerDependencies, 'peerDependencies'), packageDir, String(pkg.name ?? name), './vendor/', true)
  const dev = section(pkg.devDependencies, 'devDependencies')
  const kept: Deps = {}
  for (const keep of settings.keepDevDependencies ?? []) {
    if (dependencies[keep] !== undefined) continue
    if (dev[keep] === undefined) { problems.push(`keepDevDependencies names ${keep}, which is not a devDependency of ${settings.package}`); continue }
    Object.assign(kept, resolveDeps({ [keep]: dev[keep] }, packageDir, String(pkg.name ?? name), './vendor/'))
  }
  requireValue(!problems.length, `Bundle ${name} cannot be built:\n${[...new Set(problems)].map(item => `  ${item}`).join('\n')}`)
  const merged: Deps = { ...dependencies, ...kept }
  for (const [depName, spec] of Object.entries(externals)) if (merged[depName] === undefined && optional[depName] === undefined) merged[depName] = spec
  for (const depName of settings.dependencies?.remove ?? []) { delete merged[depName]; delete optional[depName] }
  Object.assign(merged, settings.dependencies?.add ?? {})

  const result: Record<string, unknown> = { ...pkg }
  for (const field of ['devDependencies', 'workspaces', 'pnpm', 'packageManager']) delete result[field]
  for (const [field, value] of [['dependencies', merged], ['optionalDependencies', optional], ['peerDependencies', peers]] as const) {
    if (Object.keys(value).length) result[field] = sorted(value); else delete result[field]
  }
  let scripts: Record<string, string> = { ...section(pkg.scripts, 'scripts') }
  if (settings.keepScripts) {
    const dropped = Object.keys(scripts).filter(script => !settings.keepScripts!.includes(script))
    scripts = Object.fromEntries(Object.entries(scripts).filter(([script]) => settings.keepScripts!.includes(script)))
    if (dropped.length) say(`  scripts dropped (keepScripts): ${dropped.join(', ')}`)
  }
  for (const [script, command] of Object.entries(settings.scripts ?? {})) { if (command === null) delete scripts[script]; else scripts[script] = command }
  if (settings.skipHostBuild && scripts.build !== undefined) { delete scripts.build; say('  scripts: build removed (skipHostBuild); the host runs no build') }
  if (Object.keys(scripts).length) result.scripts = scripts; else delete result.scripts
  Object.assign(result, settings.packageJson ?? {})
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`
  files.push({ dest: 'package.json', content: json(result) })
  for (const record of vendored.values()) files.push({ dest: `vendor/${record.safe}/package.json`, content: json(record.manifest) })

  const copies: string[] = []
  copies.push(`${rel(packageDir)}: ${files.filter(file => file.source && !file.dest.startsWith('vendor/')).length} file(s)`)
  for (const [index, item] of (settings.include ?? []).entries()) {
    const from = fill(item.from), source = ctx.path(from)
    if (!existsSync(source)) {
      requireValue(item.optional, `Bundle ${name} include ${from} does not exist${settings.require?.length ? '' : ' (build it first)'}`)
      copies.push(`include ${from}: not present, skipped (optional)`); continue
    }
    const to = posix(normalize(fill(item.to ?? basename(from)))).replace(/^\.$/u, '').replace(/\/+$/u, '')
    requireValue(!isAbsolute(to) && to !== '..' && !to.startsWith('../') && !/^[A-Za-z]:/u.test(to) && !to.includes('\0'), `Bundle ${name} include #${index + 1}: "to" must stay inside the bundle`)
    const added = collect(source, to, `Bundle ${name} include ${from}`)
    files.push(...added); reads.push(source)
    copies.push(`include ${from} -> ${to || '.'}: ${added.length} file(s)`)
  }
  const destinations = new Map<string, Entry>()
  for (const file of files) {
    requireValue(!destinations.has(file.dest), `Bundle ${name}: more than one source writes ${file.dest}`)
    requireValue(!(settings.manifest !== false && file.dest === 'bundle-manifest.json'), `Bundle ${name}: ${file.dest} is reserved for the manifest (set manifest: false to supply your own)`)
    destinations.set(file.dest, file)
  }
  // Cleaning the output must never delete a source: nothing that is read may live inside it.
  const physical = existsSync(output) ? [output, realpathSync(output)] : [output]
  for (const read of [...files.flatMap(file => (file.source ? [file.source] : [])), ...reads]) for (const place of physical) {
    const inner = relative(place, existsSync(read) ? realpathSync(read) : read)
    requireValue(inner === '..' || inner.startsWith(`..${sep}`) || isAbsolute(inner), `Bundle ${name}: the output ${rel(output)} contains source ${rel(read)}; choose another output`)
  }

  const published = `${String(pkg.name ?? name)}@${String(pkg.version ?? '0.0.0')}`
  say(`Bundle ${name}${usesEnvironment ? ` (${ctx.environment})` : ''}: ${published} -> ${rel(output)}`)
  for (const line of copies) say(`  ${line}`)
  for (const record of vendored.values()) say(`  vendor ${record.pkg.name}@${record.pkg.version} -> vendor/${record.safe}: ${files.filter(file => file.dest.startsWith(`vendor/${record.safe}/`) && file.source).length} file(s)`)
  for (const line of rewrites) say(`  dependency ${line}`)
  for (const keep of Object.keys(kept)) say(`  kept devDependency ${keep} as a dependency`)
  for (const line of notes) say(`  note: ${line}`)
  for (const script of INSTALL_SCRIPTS) if (scripts[script] !== undefined && settings.scripts?.[script] === undefined) say(`  note: package.json script "${script}" runs when the host installs the bundle; override it with scripts if the host lacks the tools it needs`)
  if (ctx.dryRun) { say(`Would write ${files.length}${settings.manifest === false ? '' : ' + 1'} file(s); nothing was written`); return output }

  rmSync(output, { recursive: true, force: true })
  mkdirSync(output, { recursive: true })
  const manifestFiles: { path: string; size: number; sha256: string | null }[] = []
  for (const file of files.sort((a, b) => (a.dest < b.dest ? -1 : 1))) {
    const destination = join(output, file.dest)
    mkdirSync(dirname(destination), { recursive: true })
    const bytes = file.content !== undefined ? Buffer.from(file.content) : readFileSync(file.source!)
    if (file.content !== undefined) writeFileSync(destination, bytes); else copyFileSync(file.source!, destination)
    // A file that is probably an environment file is listed without its hash: a hash of a secret is still derived from it.
    manifestFiles.push({ path: file.dest, size: bytes.length, sha256: /(^|\/)\.env(\.|$)/u.test(file.dest) ? null : createHash('sha256').update(bytes).digest('hex') })
  }
  if (settings.manifest !== false) {
    writeFileSync(join(output, 'bundle-manifest.json'), json({
      bundle: name, ...(usesEnvironment ? { environment: ctx.environment } : {}),
      source: { name: pkg.name ?? null, version: pkg.version ?? null },
      workspaceDependencies: [...vendored.values()].map(record => ({ name: record.pkg.name, version: record.pkg.version, path: `vendor/${record.safe}` })),
      files: manifestFiles,
    }))
  }
  say(`Bundle written to ${rel(output)} (${files.length} file(s))`)
  return output
}

/** Refresh only an explicitly configured source lock copied into the generated npm bundle. */
export async function refreshBundleLock(ctx: Context): Promise<void> {
  const { name, settings, output } = bundleSettings(ctx)
  const fill = (value: string) => value.replaceAll('{name}', name).replaceAll('{env}', ctx.environment)
  const inputs = (settings.include ?? []).filter(entry => fill(entry.to ?? basename(entry.from)) === 'package-lock.json')
  requireValue(inputs.length === 1, 'Configure one bundle include copied to package-lock.json before refreshing its lock')
  const source = ctx.path(fill(inputs[0]!.from))
  requireValue(existsSync(source) && lstatSync(source).isFile(), 'The source bundle lock must be an existing regular file')
  await approve(ctx, 'Rebuild the local bundle, refresh its npm lock, audit production dependencies, and update the explicitly configured source lock?', 'Bundle lock refresh requires --yes')
  await ctx.guard()
  if (ctx.dryRun) { ctx.log('[plan] Build bundle; npm install --package-lock-only --ignore-scripts; npm audit --omit=dev; update configured source lock only after successful audit. No writes or registry requests.'); return }
  await withLock(ctx, 'bundle node-lock', async () => {
    const before = readFileSync(source, 'utf8')
    const sourceManifest = ctx.path(join(settings.package, 'package.json')), beforeManifest = readFileSync(sourceManifest, 'utf8')
    const built = await bundleNode(ctx, name)
    requireValue(built === output, 'Unexpected bundle output directory')
    await ctx.run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--include=optional', '--no-audit', '--no-fund'], { cwd: output, label: 'Refresh standalone npm lock' })
    await ctx.run('npm', ['audit', '--omit=dev', '--audit-level', 'high'], { cwd: output, label: 'Audit standalone production dependencies' })
    const lock = readFileSync(join(output, 'package-lock.json'), 'utf8'), parsed = JSON.parse(lock)
    const manifest = readPackageJson(join(output, 'package.json'))
    requireValue(parsed.lockfileVersion >= 2 && parsed.packages?.['']?.name === manifest.name, 'Generated lockfile does not describe the selected bundle')
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) requireValue(JSON.stringify(sorted(section(parsed.packages[''][field], field))) === JSON.stringify(sorted(section(manifest[field], field))), 'Generated lock dependency set differs from bundle manifest')
    requireValue(readFileSync(sourceManifest, 'utf8') === beforeManifest, 'Source package changed during refresh; review and retry')
    requireValue(readFileSync(source, 'utf8') === before && lstatSync(source).isFile(), 'Source lock changed during refresh; review and retry')
    const temporary = `${source}.rds-${process.pid}.tmp`
    try { writeFileSync(temporary, lock, { flag: 'wx' }); renameSync(temporary, source) }
    finally { if (existsSync(temporary)) rmSync(temporary, { force: true }) }
    await bundleNode(ctx, name) // Regenerate the bundle manifest after the source lock changes.
    ctx.log('[rds] Standalone lock refreshed; review the diff including platform-specific optional dependencies before committing')
  })
}