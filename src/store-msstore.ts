// Microsoft Store (Partner Center) through Microsoft's `msstore` CLI, for packaged (MSIX) apps that already exist and have been published once.
// rds never signs in to Partner Center and never stores or passes credentials: the user runs `msstore reconfigure` once, and every command here
// uses that configuration. The listing text lives in the same per-language file layout as Google Play and the App Store
// (`fastlane/metadata/msstore/<language>/*.txt`); screenshots are raw captures of the app (`artwork/msstore/<language>/`) that only Partner Center can take.
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { strFromU8, unzipSync } from 'fflate'
import { announceArtifact, forgetArtifact, recordArtifact, verifyArtifact } from './artifact.js'
import { approve } from './interaction.js'
import { ownedDirectory } from './files.js'
import { bumpedVersion } from './versions.js'
import { Failure, inside, outputPath, requireValue, writeChanged } from './runtime.js'
import type { Context } from './context.js'
import type { Config } from './types.js'

export interface MsstoreSettings {
  config: NonNullable<Config['store']>
  /** The store root (`store.root`). */
  root: string
  locales: { app: string; play: string; apple: string; msstore: string }[]
  /** The languages with a Store listing (`store.msstoreLocales`); all of `locales` when absent. */
  msstoreLocales?: { app: string; play: string; apple: string; msstore: string }[]
  metadata: { runCheck(options: Record<string, unknown>, paths: Record<string, string>): Promise<{ count(level: string): number; print(): void }> }
  paths: Record<string, string>
}
type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value)

/** The variable that names another `msstore` executable; otherwise the one on PATH is used. */
export const MSSTORE_BINARY_VARIABLE = 'STORE_MSSTORE'
const binary = () => process.env[MSSTORE_BINARY_VARIABLE] || 'msstore'
const PACKAGE_EXTENSION = /\.(?:msix|msixbundle|msixupload|appx)$/iu
const SIGN_IN = 'rds never signs in to Partner Center: install msstore if needed (rds store install-help) and run `msstore reconfigure` yourself (tenant ID, seller ID, client ID and a client secret or certificate; see docs/configuration.md#store-account-access), then repeat'

function productId(ctx: Context): string {
  const id = ctx.config.store?.msstoreId
  requireValue(id, 'Configure store.msstoreId (the Microsoft Store product ID of the app reserved in Partner Center)')
  return id
}
/**
 * One `msstore` call. Its human-readable output goes to stderr (never stdout, whatever the user's environment says), so a captured stdout holds
 * only the JSON a command prints. It never gets a terminal to ask on: a prompt of msstore is a refusal, not a question rds answers.
 */
async function msstore(ctx: Context, args: string[], options: { label: string; input?: string; capture?: boolean; timeout?: number }): Promise<string> {
  try {
    const result = await ctx.run(binary(), args, { cwd: ctx.root, env: { MSSTORE_OUTPUT_STREAM: 'Stderr' }, closeStdin: true, label: options.label, ...(options.input !== undefined ? { input: options.input } : {}), ...(options.capture ? { capture: true } : {}), ...(options.timeout ? { timeout: options.timeout } : {}) })
    return result.stdout
  } catch (error) {
    if (!(error instanceof Failure)) throw error
    const tail = (error.output ?? '').split(/\r?\n/u).map(line => line.trim()).filter(Boolean).slice(-6).join('\n  ')
    throw new Failure(`${error.message}${tail ? `:\n  ${tail}` : ''}\n${SIGN_IN}`, error.exitCode, error.output)
  }
}
function parseJson(text: string, what: string): Json {
  const start = text.search(/[{[]/u)
  let value: unknown
  try { value = JSON.parse(start < 0 ? '' : text.slice(start)) } catch { throw new Failure(`msstore did not print ${what} as JSON; update the msstore CLI or report this`) }
  requireValue(isObject(value), `msstore printed ${what} in a shape rds does not know`)
  return value
}
const jsonCommand = async (ctx: Context, args: string[], what: string, label: string) => parseJson(await msstore(ctx, args, { label, capture: true }), what)

// --- JSON that tolerates either property casing, and keeps the one msstore used ---
const find = (object: Json, name: string) => Object.keys(object).find(key => key.toLowerCase() === name.toLowerCase())
const read = (object: Json, name: string): unknown => { const key = find(object, name); return key === undefined ? undefined : object[key] }
const camelCase = (object: Json) => { const first = Object.keys(object)[0]; return first !== undefined && /^[a-z]/u.test(first) }
const spelled = (camel: boolean, name: string) => camel ? name[0]!.toLowerCase() + name.slice(1) : name
const write = (object: Json, name: string, value: unknown, camel: boolean) => { object[find(object, name) ?? spelled(camel, name)] = value }

// --- listing text ---
interface ListingText { title?: string; description?: string; shortDescription?: string; releaseNotes?: string; features?: string[]; keywords?: string[] }
type TextField = keyof ListingText
const TEXT_FIELDS: readonly [file: string, field: TextField, name: string][] = [
  ['title.txt', 'title', 'Title'], ['description.txt', 'description', 'Description'], ['short_description.txt', 'shortDescription', 'ShortDescription'],
  ['release_notes.txt', 'releaseNotes', 'ReleaseNotes'], ['features.txt', 'features', 'Features'], ['keywords.txt', 'keywords', 'Keywords']
]
const clean = (raw: string) => raw.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').trim()
const metadataDirectory = (s: MsstoreSettings) => inside(s.root, 'fastlane/metadata/msstore')
/** Only fields with a non-empty local file are present: an empty file never blanks what the Store has. */
async function localListing(s: MsstoreSettings, code: string): Promise<ListingText> {
  const directory = join(metadataDirectory(s), code), text: ListingText = {}
  for (const [file, field] of TEXT_FIELDS) {
    const path = join(directory, file)
    const value = existsSync(path) ? clean(await readFile(path, 'utf8')) : ''
    if (!value) continue
    if (field === 'features') text.features = value.split('\n').map(line => line.trim()).filter(Boolean)
    else if (field === 'keywords') text.keywords = value.split(',').map(word => word.trim()).filter(Boolean)
    else text[field] = value
  }
  return text
}
async function localCertificationNotes(s: MsstoreSettings): Promise<string> {
  const path = join(metadataDirectory(s), 'notes_for_certification.txt')
  return existsSync(path) ? clean(await readFile(path, 'utf8')) : ''
}
const sameValue = (remote: unknown, local: string | string[]) => Array.isArray(local)
  ? Array.isArray(remote) && remote.length === local.length && remote.every((item, index) => clean(String(item)) === local[index])
  : typeof remote === 'string' && clean(remote) === local
const rows = (text: ListingText) => Object.entries(text).filter(([, value]) => value !== undefined) as [TextField, string | string[]][]
const nameOf = (field: TextField) => TEXT_FIELDS.find(entry => entry[1] === field)![2]

async function allListings(s: MsstoreSettings): Promise<Map<string, ListingText>> {
  const listings = new Map<string, ListingText>()
  for (const locale of s.msstoreLocales ?? s.locales) { const text = await localListing(s, locale.msstore); if (Object.keys(text).length) listings.set(locale.msstore, text) }
  return listings
}
/** Writes the local text into a submission the Store returned, and lists what changed. */
export function applyListings(submission: Json, listings: Map<string, ListingText>, certification: string): string[] {
  const camel = camelCase(submission), changes: string[] = []
  let all = read(submission, 'Listings')
  if (!isObject(all)) { all = {}; write(submission, 'Listings', all, camel) }
  for (const [code, text] of listings) {
    const container = all as Json
    let entry = read(container, code)
    if (!isObject(entry)) { entry = {}; container[find(container, code) ?? code] = entry; changes.push(`${code}: new language`) }
    let base = read(entry as Json, 'BaseListing')
    if (!isObject(base)) { base = {}; write(entry as Json, 'BaseListing', base, camel) }
    for (const [field, value] of rows(text)) {
      if (sameValue(read(base as Json, nameOf(field)), value)) continue
      write(base as Json, nameOf(field), value, camel); changes.push(`${code}: ${field}`)
    }
  }
  if (certification && !sameValue(read(submission, 'NotesForCertification'), certification)) { write(submission, 'NotesForCertification', certification, camel); changes.push('notes for certification') }
  return changes
}
const isScreenshot = (image: unknown) => isObject(image) && /^screenshot$/iu.test(String(read(image, 'ImageType') ?? ''))
function remoteBase(submission: Json, code: string): Json | undefined {
  const all = read(submission, 'Listings')
  const entry = isObject(all) ? read(all, code) : undefined
  const base = isObject(entry) ? read(entry, 'BaseListing') : undefined
  return isObject(base) ? base : undefined
}
const remoteScreenshots = (submission: Json, code: string): number => { const images = remoteBase(submission, code) && read(remoteBase(submission, code)!, 'Images'); return Array.isArray(images) ? images.filter(isScreenshot).length : 0 }
async function localScreenshots(s: MsstoreSettings, code: string): Promise<number> {
  const directory = join(inside(s.root, 'artwork/msstore'), code)
  return existsSync(directory) ? (await readdir(directory)).filter(file => /^screenshot-\d+\.png$/iu.test(file)).length : 0
}
/** What the Store has that differs from the local text, one line each. */
export async function listingDifferences(s: MsstoreSettings, submission: Json, scope: 'text' | 'media' | 'all'): Promise<string[]> {
  const found: string[] = []
  if (scope !== 'media') {
    for (const [code, text] of await allListings(s)) {
      const base = remoteBase(submission, code)
      if (!base) { found.push(`${code}: the submission has no listing in this language`); continue }
      for (const [field, value] of rows(text)) {
        const remote = read(base, nameOf(field))
        if (remote === undefined || remote === null || (Array.isArray(remote) ? remote.length === 0 : remote === '')) found.push(`${code}: ${field} is empty in the Store`)
        else if (!sameValue(remote, value)) found.push(`${code}: ${field} differs`)
      }
    }
    const notes = await localCertificationNotes(s)
    if (notes && !sameValue(read(submission, 'NotesForCertification'), notes)) found.push('notes for certification differ')
  }
  if (scope !== 'text') {
    for (const locale of s.msstoreLocales ?? s.locales) {
      const local = await localScreenshots(s, locale.msstore)
      if (!local) continue
      const remote = remoteScreenshots(submission, locale.msstore)
      if (remote !== local) found.push(`${locale.msstore}: ${local} local screenshots, ${remote} in the Store (screenshots are uploaded in Partner Center)`)
    }
  }
  return found
}

// --- versions and packages ---
const versionSource = (ctx: Context, s: MsstoreSettings) => ctx.path(s.config.versionPackage ?? join(ctx.config.electron?.root ?? '.', 'package.json'))
/** The package version as the Store needs it: `major.minor.patch.0`. The Store reserves the fourth part, and the first may not be 0. */
export async function msstoreVersion(ctx: Context, s: MsstoreSettings, bump = ''): Promise<{ version: string; msix: string }> {
  const raw = JSON.parse(await readFile(versionSource(ctx, s), 'utf8')).version as string
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[\da-zA-Z.-]+)?(?:\+[\da-zA-Z.-]+)?$/u.exec(bump ? bumpedVersion(raw, bump) : raw)
  requireValue(match, 'Package version must be valid semver')
  const [major, minor, patch] = match.slice(1, 4).map(Number) as [number, number, number], version = `${major}.${minor}.${patch}`
  requireValue(major >= 1, `A Microsoft Store package version cannot start with 0 (the project is at ${version}); release 1.0.0 or later`)
  requireValue(minor <= 65535 && patch <= 65535 && major <= 65535, `Each part of a Microsoft Store package version is at most 65535 (the project is at ${version})`)
  return { version, msix: `${version}.0` }
}
const compareVersions = (a: string, b: string) => {
  const left = a.split('.').map(Number), right = b.split('.').map(Number)
  for (let index = 0; index < Math.max(left.length, right.length); index++) { const difference = (left[index] ?? 0) - (right[index] ?? 0); if (difference) return difference }
  return 0
}
type Route = 'electron-appx' | 'electron-msix' | 'pwa'
const routeOf = (s: MsstoreSettings): Route => s.config.msstoreRoute ?? 'electron-appx'
const pwaOutput = (s: MsstoreSettings) => (s.config.msstorePwa?.output ?? 'release/msstore-pwa').replaceAll('\\', '/').replace(/\/+$/u, '')
/** Where the route leaves the package when `store.msstorePackage` does not say. */
function defaultPackage(ctx: Context, s: MsstoreSettings): string {
  const route = routeOf(s)
  if (route === 'pwa') return `${pwaOutput(s)}/package/*`
  const directory = join(ctx.config.electron?.root ?? '.', ctx.config.electron?.output ?? 'release/desktop').replaceAll('\\', '/')
  return `${directory}/*.${route === 'electron-msix' ? 'msix' : 'appx'}`
}
async function packagePath(ctx: Context, s: MsstoreSettings): Promise<string> {
  let template = (ctx.string('artifact') || s.config.msstorePackage || defaultPackage(ctx, s)).replaceAll('{env}', ctx.environment)
  if (template.includes('{version}')) template = template.replaceAll('{version}', (await msstoreVersion(ctx, s)).version)
  const normalized = template.replaceAll('\\', '/'), name = normalized.slice(normalized.lastIndexOf('/') + 1)
  requireValue(!normalized.slice(0, normalized.length - name.length).includes('*'), 'The package path may use * only in its last segment')
  let path = ctx.path(template)
  if (name.includes('*')) {
    const directory = ctx.path(dirname(template))
    const expression = new RegExp(`^${name.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&')).join('[^/\\\\]*')}$`, 'u')
    const matches = existsSync(directory) ? (await readdir(directory)).filter(entry => expression.test(entry) && !entry.endsWith('.rds.json')) : []
    if (ctx.dryRun && matches.length !== 1) return join(directory, name)
    requireValue(matches.length === 1, `The package pattern ${template} must match exactly one file; found ${matches.length}. Build the package, or name it with --artifact`)
    path = join(directory, matches[0]!)
  }
  requireValue(PACKAGE_EXTENSION.test(path), 'msstore publishes only .msix, .msixbundle and .msixupload files, and the .appx files of an Electron project (electron-builder\'s appx target). Build one of them: rds electron build --platform windows --format appx (or msix), or rds store package for the pwa route')
  return path
}
export interface PackageIdentity { name: string; publisher: string; version: string }
const attribute = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`, 'u').exec(tag)?.[1]?.replaceAll('&quot;', '"').replaceAll('&amp;', '&')
/** Identity of a .msix or .appx (its manifest) or of a bundle (its bundle manifest); an upload holds several packages and is not opened. Undefined when it cannot be read. */
export async function packageIdentity(path: string): Promise<PackageIdentity | undefined> {
  const bundle = /\.(?:msixbundle|appxbundle)$/iu.test(path)
  if (!(bundle || /\.(?:msix|appx)$/iu.test(path)) || (await stat(path)).size > 1024 ** 3) return undefined
  const wanted = bundle ? 'AppxMetadata/AppxBundleManifest.xml' : 'AppxManifest.xml'
  try {
    const entries = unzipSync(new Uint8Array(await readFile(path)), { filter: file => file.name === wanted })
    const xml = entries[wanted] ? strFromU8(entries[wanted]) : ''
    const tag = /<Identity\b[^>]*>/u.exec(xml)?.[0] ?? ''
    const [name, publisher, version] = ['Name', 'Publisher', 'Version'].map(field => attribute(tag, field))
    return name && publisher && version ? { name, publisher, version } : undefined
  } catch { return undefined }
}
async function checkPackage(ctx: Context, s: MsstoreSettings, path: string): Promise<void> {
  const expected = await msstoreVersion(ctx, s), found = await packageIdentity(path)
  if (!found) { ctx.log(`[rds] ${relative(ctx.root, path)} is an upload or cannot be read as a package: its identity and version are not compared`); return }
  requireValue(found.version === expected.msix, `The package is version ${found.version}, the project is ${expected.msix}: build it again`)
  const identity = s.config.msstoreIdentity
  if (!identity) { ctx.log('[rds] store.msstoreIdentity is not set: the package identity was not compared with the one Partner Center reserved'); return }
  requireValue(found.name === identity.name, `The package identity name is ${found.name}, Partner Center reserved ${identity.name}`)
  requireValue(found.publisher === identity.publisher, `The package publisher is ${found.publisher}, Partner Center reserved ${identity.publisher}`)
}

// --- actions ---
const plan = (ctx: Context) => ctx.dryRun ? '[plan]' : '[rds]'
async function checkListing(s: MsstoreSettings) {
  const result = await s.metadata.runCheck({ platform: 'msstore', scope: 'text', strict: true }, s.paths)
  result.print(); requireValue(!result.count('error'), 'Store metadata checks failed')
}
/** The app as Partner Center reports it: proves that msstore is signed in, and that this account manages the app. */
async function readApp(ctx: Context): Promise<Json> {
  return jsonCommand(ctx, ['apps', 'get', productId(ctx)], 'the app', 'Read the Microsoft Store app')
}
const present = (value: unknown) => isObject(value) || (typeof value === 'string' && value.length > 0)

async function doctor(ctx: Context) {
  if (ctx.dryRun) { await msstore(ctx, ['apps', 'get', productId(ctx)], { label: 'Read the Microsoft Store app', capture: true }); return }
  const app = await readApp(ctx)
  ctx.log(`[rds] Microsoft Store ${productId(ctx)}: readable; ${present(read(app, 'PendingApplicationSubmission')) ? 'a draft submission is pending' : 'no draft is pending'}; ${present(read(app, 'LastPublishedApplicationSubmission')) ? 'published once or more' : 'never published (finish the first submission in Partner Center)'}`)
}
async function preflight(ctx: Context, s: MsstoreSettings) {
  requireValue(!ctx.string('version-code'), '--version-code applies to Google Play; the Microsoft Store takes the package version')
  const bump = ctx.string('bump')
  if (ctx.dryRun) { await msstore(ctx, ['submission', 'get', productId(ctx)], { label: 'Read the Microsoft Store submission', capture: true }); return }
  const next = await msstoreVersion(ctx, s, bump)
  await readApp(ctx)
  const submission = await jsonCommand(ctx, ['submission', 'get', productId(ctx)], 'the submission', 'Read the Microsoft Store submission').catch(() => { throw new Failure('The app has no submission to read: finish the first submission in Partner Center first') })
  const packages = read(submission, 'ApplicationPackages'), versions = (Array.isArray(packages) ? packages : []).flatMap(item => isObject(item) && typeof read(item, 'Version') === 'string' ? [read(item, 'Version') as string] : [])
  const newest = versions.sort(compareVersions).at(-1)
  requireValue(!newest || compareVersions(next.msix, newest) >= 0, `The Store already has package ${newest}; ${next.msix} is lower. Raise the version (--bump)`)
  if (newest && compareVersions(next.msix, newest) === 0) ctx.log(`[rds] Warning: the submission already holds a package ${newest}. Uploading ${next.msix} replaces the pending one, but the Store rejects a version that was already published`)
  ctx.log(`[rds] Microsoft Store ${next.msix}: ${newest ? `above ${newest}` : 'no package yet'}`)
}
async function archive(ctx: Context, s: MsstoreSettings) {
  await ctx.guard(s.root)
  const artifact = await packagePath(ctx, s)
  if (ctx.dryRun) { ctx.log(`[plan] Check and record ${relative(ctx.root, artifact)}`); return }
  requireValue(existsSync(artifact), `No package at ${relative(ctx.root, artifact)}: build it first (rds electron build --platform windows --format appx, or rds store package for the pwa route, or your own build)`)
  await forgetArtifact(ctx, artifact)
  await checkPackage(ctx, s, artifact)
  await recordArtifact(ctx, artifact, { platform: 'msstore', configuration: 'release' })
  await announceArtifact(artifact)
  ctx.log(`[rds] Artifact: ${artifact}`)
}
async function uploadListing(ctx: Context, s: MsstoreSettings) {
  const only = ctx.choice('only', ['text', 'screenshots', 'all'], 'text')
  requireValue(only === 'text', 'rds cannot upload Microsoft Store screenshots: msstore has no image upload, so add them in Partner Center (rds store manual lists this step and detects it)')
  requireValue(!ctx.boolean('include-changelogs'), '--include-changelogs applies to Google Play; the Store takes release_notes.txt with the rest of the text')
  await ctx.guard(s.root)
  if (!ctx.dryRun) await checkListing(s)
  await ctx.hooks(s.config.hooks?.beforeUpload, ctx.root, 'msstore')
  const id = productId(ctx)
  if (ctx.dryRun) {
    await msstore(ctx, ['submission', 'get', id], { label: 'Read the Microsoft Store submission', capture: true })
    ctx.log('[plan] Put the local listing text into it')
    await msstore(ctx, ['submission', 'updateMetadata', id, '-'], { label: 'Upload the Microsoft Store listing text' })
    return
  }
  const listings = await allListings(s), notes = await localCertificationNotes(s)
  requireValue(listings.size > 0, 'There is no Microsoft Store listing text yet: fill fastlane/metadata/msstore (rds store scaffold --platform msstore)')
  await readApp(ctx)
  const submission = await jsonCommand(ctx, ['submission', 'get', id], 'the submission', 'Read the Microsoft Store submission')
  const changes = applyListings(submission, listings, notes)
  if (!changes.length) { ctx.log('[rds] The Microsoft Store submission already has this listing text'); return }
  for (const change of changes) ctx.log(`[rds] ${change}`)
  // `updateMetadata` replaces the whole submission, so the JSON the Store returned goes back with only these fields changed.
  await msstore(ctx, ['submission', 'updateMetadata', id, '-'], { label: 'Upload the Microsoft Store listing text', input: JSON.stringify(submission), capture: true })
  ctx.log(`[rds] Microsoft Store listing text uploaded to the pending submission (${changes.length} change${changes.length === 1 ? '' : 's'}); it is not submitted yet`)
}
async function uploadBuild(ctx: Context, s: MsstoreSettings) {
  requireValue(ctx.string('track', 'internal') === 'internal', '--track applies to Google Play')
  requireValue(!ctx.string('groups') && !ctx.boolean('testflight-only') && !ctx.string('status'), '--groups, --testflight-only and --status do not apply to the Microsoft Store; use --flight for a package flight')
  const flight = ctx.string('flight'), rollout = ctx.string('rollout')
  requireValue(!flight || /^[\w-]+$/u.test(flight), '--flight must be a flight ID from Partner Center')
  requireValue(!rollout || (/^\d{1,3}$/u.test(rollout) && Number(rollout) <= 100), '--rollout must be a percentage from 0 to 100')
  const artifact = await packagePath(ctx, s)
  await ctx.guard(s.root)
  await ctx.hooks(s.config.hooks?.beforeUpload, ctx.root, 'msstore')
  await ctx.hooks(s.config.hooks?.verifyArtifact, ctx.root, 'msstore', {}, { artifact })
  // Last, so a hook cannot swap the file between its check and the upload.
  if (!ctx.dryRun) { requireValue(existsSync(artifact), `No package at ${relative(ctx.root, artifact)}`); await verifyArtifact(ctx, artifact, { platform: 'msstore' }); await checkPackage(ctx, s, artifact) }
  ctx.log(`${plan(ctx)} The package replaces any draft submission the Store holds: upload the listing text afterwards (store upload-listing --platform msstore)`)
  // A file msstore takes by itself; an .appx only through its Electron project route, which scans one folder and uploads every .appx in it.
  let target = [artifact]
  if (/\.appx$/iu.test(artifact)) {
    requireValue(ctx.config.electron, 'An .appx is uploaded through msstore\'s Electron project route: configure electron (its root holds the package.json msstore reads), or use store.msstoreRoute electron-msix or pwa')
    const project = ctx.moduleRoot('electron'), folder = dirname(artifact)
    if (!ctx.dryRun) {
      requireValue(existsSync(join(project, 'package.json')), `msstore's Electron project route reads ${relative(ctx.root, join(project, 'package.json'))}, which is missing`)
      const others = (await readdir(folder)).filter(entry => /\.appx$/iu.test(entry) && entry !== basename(artifact))
      requireValue(!others.length, `msstore uploads every .appx of ${relative(ctx.root, folder)}, and ${others.join(', ')} is not the package of this release: build with --clean or remove it`)
    }
    ctx.log(`${plan(ctx)} msstore runs npm install in ${relative(ctx.root, project) || '.'} while it detects the Electron project, then uploads the .appx of ${relative(ctx.root, folder)}`)
    target = [project, '--inputDirectory', folder]
  }
  // Never `--noCommit`-less: staging is one step and submitting for certification another (store submit).
  await msstore(ctx, ['publish', ...target, '--appId', productId(ctx), '--noCommit', ...(flight ? ['--flightId', flight] : []), ...(rollout ? ['--packageRolloutPercentage', rollout] : [])], { label: `Upload the package as a Microsoft Store draft${flight ? ' flight' : ''}` })
  await ctx.hooks(s.config.hooks?.afterBuildUpload, ctx.root, 'msstore')
}
const EXTRACTED = /_PWABuilderExtractedBundle$/u
async function filesBelow(directory: string): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...await filesBelow(path)); else if (entry.isFile()) found.push(path)
  }
  return found
}
/**
 * The pwa route: `msstore init <url>` has PWABuilder package the deployed web app, with the identity of the Partner Center app, and writes a zip,
 * the folder it unpacks to and `pwaAppInfo.json`. The package inside is copied to `<output>/package`, where `store archive` and `upload-build` look for it.
 */
async function pwaPackage(ctx: Context, s: MsstoreSettings) {
  const pwa = s.config.msstorePwa
  requireValue(pwa, 'Configure store.msstorePwa.url (the public HTTPS URL of the deployed PWA) to package a PWA')
  requireValue(!ctx.string('artifact'), '--artifact does not apply to store package')
  await ctx.guard(s.root)
  const expected = await msstoreVersion(ctx, s), output = await ownedDirectory(ctx, pwaOutput(s), true), work = join(output, 'pwabuilder')
  if (!ctx.dryRun) await mkdir(work, { recursive: true })
  ctx.log(`${plan(ctx)} PWABuilder fetches ${pwa.url}: deploy the site with its current manifest first. The package version is ${expected.msix}`)
  await msstore(ctx, ['init', pwa.url, '--output', work, '--appId', productId(ctx), ...(pwa.publisherDisplayName ? ['--publisherDisplayName', pwa.publisherDisplayName] : []), '--version', expected.msix], { label: 'Package the PWA with PWABuilder (msstore init)', timeout: 15 * 60_000 })
  if (ctx.dryRun) { ctx.log(`[plan] Copy the .msixbundle (or .msix) PWABuilder returned to ${pwaOutput(s)}/package`); return }
  const bundles = (await readdir(work, { withFileTypes: true })).filter(entry => entry.isDirectory() && EXTRACTED.test(entry.name))
  requireValue(bundles.length === 1, `msstore init wrote no unpacked PWABuilder bundle in ${relative(ctx.root, work)}; check its output above (it needs a signed-in msstore and a reachable site)`)
  const files = (await filesBelow(join(work, bundles[0]!.name))).filter(file => !/\.sideload\.msix$/iu.test(file))
  const named = (pattern: RegExp) => files.filter(file => pattern.test(file))
  const chosen = named(/\.msixbundle$/iu).length ? named(/\.msixbundle$/iu) : named(/\.msix$/iu)
  requireValue(chosen.length > 0, `PWABuilder returned no .msixbundle or .msix that msstore can upload (found: ${files.map(file => basename(file)).join(', ') || 'no package'})`)
  requireValue(chosen.length === 1, `PWABuilder returned ${chosen.length} packages (${chosen.map(file => basename(file)).join(', ')}): name the one to upload with store.msstorePackage or --artifact on store archive`)
  const target = join(output, 'package', basename(chosen[0]!))
  await mkdir(dirname(target), { recursive: true }); await copyFile(chosen[0]!, target)
  ctx.log(`[rds] PWA package: ${relative(ctx.root, target)}`)
  await checkPackage(ctx, s, target)
}
async function submit(ctx: Context, s: MsstoreSettings) {
  const id = productId(ctx), flight = ctx.string('flight')
  requireValue(!flight || /^[\w-]+$/u.test(flight), '--flight must be a flight ID from Partner Center')
  await ctx.guard(s.root)
  if (!flight) await approve(ctx, `Submit the pending Microsoft Store update of ${id} for certification and publication to everyone?`, 'Submitting to the public Microsoft Store listing requires --yes; use --flight to reach only a flight group')
  const timeout = ctx.string('timeout')
  requireValue(!timeout || (/^\d+$/u.test(timeout) && Number(timeout) > 0), '--timeout is a number of minutes')
  requireValue(!timeout || ctx.boolean('wait'), '--timeout applies to --wait')
  const commands = flight
    ? { publish: ['flights', 'submission', 'publish', id, flight], poll: ['flights', 'submission', 'poll', id, flight], status: ['flights', 'submission', 'status', id, flight] }
    : { publish: ['submission', 'publish', id], poll: ['submission', 'poll', id], status: ['submission', 'status', id] }
  await msstore(ctx, commands.publish, { label: flight ? 'Submit the Microsoft Store flight for certification' : 'Submit the Microsoft Store update for certification' })
  if (ctx.boolean('wait')) await msstore(ctx, commands.poll, { label: 'Wait for the Microsoft Store submission', ...(timeout ? { timeout: Number(timeout) * 60_000 } : {}) })
  else await msstore(ctx, commands.status, { label: 'Microsoft Store submission status' }).catch(error => ctx.log(`[rds] Could not read the status: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'}`))
}
async function rollout(ctx: Context, s: MsstoreSettings) {
  const id = productId(ctx), percent = ctx.string('percent'), halt = ctx.boolean('halt'), finalize = ctx.boolean('finalize')
  requireValue([percent !== '', halt, finalize].filter(Boolean).length <= 1, 'Use only one of --percent, --halt or --finalize')
  requireValue(!ctx.string('flight'), 'rollout control is implemented for the public submission, not for flights')
  requireValue(!percent || (/^\d{1,3}$/u.test(percent) && Number(percent) <= 100), '--percent must be a percentage from 0 to 100')
  if (percent || halt || finalize) {
    await ctx.guard(s.root)
    if (!halt) await approve(ctx, `${finalize ? 'Finalize the gradual rollout (everyone gets the update)' : `Set the gradual rollout of ${id} to ${percent}%`}?`, 'Changing a Microsoft Store rollout requires --yes (--halt does not)')
  }
  const args = percent ? ['update', id, percent] : halt ? ['halt', id] : finalize ? ['finalize', id] : ['get', id]
  await msstore(ctx, ['submission', 'rollout', ...args], { label: `Microsoft Store rollout ${args[0]}` })
}
async function verify(ctx: Context, s: MsstoreSettings) {
  const scope = ctx.choice('scope', ['text', 'media', 'all'], 'all') as 'text' | 'media' | 'all'
  if (ctx.dryRun) { await msstore(ctx, ['submission', 'get', productId(ctx)], { label: 'Read the Microsoft Store submission', capture: true }); return }
  const submission = await jsonCommand(ctx, ['submission', 'get', productId(ctx)], 'the submission', 'Read the Microsoft Store submission')
  const differences = await listingDifferences(s, submission, scope)
  for (const line of differences) ctx.log(`✖ ${line}`)
  ctx.log(`[rds] Microsoft Store: ${differences.length ? `${differences.length} difference${differences.length === 1 ? '' : 's'}` : 'the local listing matches the submission'} (${scope})`)
  requireValue(!differences.length, 'Store verification failed for: msstore')
}
/** Writes what the Store has into `fastlane/downloaded/msstore`, never over the source listing. */
async function pull(ctx: Context, s: MsstoreSettings) {
  if (ctx.dryRun) { await msstore(ctx, ['submission', 'get', productId(ctx)], { label: 'Read the Microsoft Store submission', capture: true }); return }
  const submission = await jsonCommand(ctx, ['submission', 'get', productId(ctx)], 'the submission', 'Read the Microsoft Store submission')
  let written = 0
  for (const locale of s.msstoreLocales ?? s.locales) {
    const base = remoteBase(submission, locale.msstore)
    if (!base) continue
    for (const [file, , name] of TEXT_FIELDS) {
      const value = read(base, name), text = Array.isArray(value) ? value.join(file === 'keywords.txt' ? ', ' : '\n') : typeof value === 'string' ? value : ''
      if (text.trim() && await writeChanged(outputPath(ctx.root, relative(ctx.root, join(s.root, 'fastlane/downloaded/msstore', locale.msstore, file))), `${clean(text)}\n`)) written++
    }
  }
  ctx.log(`[rds] Wrote ${written} Microsoft Store listing files to ${relative(ctx.root, join(s.root, 'fastlane/downloaded/msstore')).replaceAll('\\', '/')}`)
}

// --- the steps rds cannot do ---
interface ManualStep { id: string; required: boolean; title: string; how: string }
export const MANUAL_STEPS: readonly ManualStep[] = [
  { id: 'partner-center-access', required: true, title: 'Let the msstore CLI reach Partner Center', how: 'Install the CLI if needed (rds store install-help). Link a Microsoft Entra tenant to your Partner Center account (a Microsoft account does not work), register an application in that tenant with a client secret or certificate, and add it in Partner Center → Account settings → User management → Microsoft Entra applications with the Manager role. Then sign in yourself, in your own terminal: msstore reconfigure --tenantId <tenant ID> --sellerId <seller ID> --clientId <application ID> --clientSecret <secret> (or --certificateThumbprint <thumbprint> instead of the secret; the seller ID is in your Partner Center account settings). A secret typed on a command line lands in your shell history, so prefer a certificate or clear the history. Check with: rds store doctor --platform msstore. rds never signs in for you and never sees these values.' },
  { id: 'reserve-name', required: true, title: 'Reserve the app name', how: 'Partner Center → Apps and games → New product → MSIX or PWA app. The CLI cannot create an app. Put the 12-character product ID in store.msstoreId.' },
  { id: 'package-identity', required: true, title: 'Copy the reserved package identity into the build', how: 'Partner Center → the app → Product identity: copy Package/Identity/Name, Package/Identity/Publisher and the publisher display name into store.msstoreIdentity, which rds compares with every built package. The electron routes also need them in your electron-builder appx settings (identityName, publisher, publisherDisplayName); the pwa route needs nothing else, because msstore init reads the identity of the Partner Center app.' },
  { id: 'first-submission', required: true, title: 'Finish and publish the first submission', how: 'The CLI only updates apps that were published once. Complete the first submission (packages, store listing, properties, age rating, pricing and availability) in Partner Center and let it pass certification.' },
  { id: 'age-rating', required: true, title: 'Answer the age-rating questionnaire', how: 'Partner Center → the submission → Properties / Age ratings. The submission API cannot set it; a later submission keeps the rating of the last completed one.' },
  { id: 'pricing-availability', required: true, title: 'Set price and availability (free, for the CLI)', how: 'Partner Center → the submission → Pricing and availability. msstore updates only free products today; paid apps and market-specific prices stay in Partner Center.' },
  { id: 'category', required: true, title: 'Choose the category', how: 'Partner Center → the submission → Properties. A category set in the submission is kept when rds uploads text.' },
  { id: 'properties', required: false, title: 'Set privacy policy URL, website and support contact', how: 'Partner Center → the submission → Properties. The submission API ignores these fields, so rds cannot upload them.' },
  { id: 'screenshots', required: true, title: 'Add the desktop screenshots', how: 'Raw screenshots of the app (1366×768 or larger, PNG, at most 10) are rendered by rds media capture/render into artwork/msstore/<language>/ and checked by store check. msstore has no image upload: add them in Partner Center → the submission → Store listings → Images.' },
  { id: 'store-logos', required: false, title: 'Add the store logos and promotional art', how: 'Partner Center → the submission → Store listings → Images: the 1:1 app tile (300×300, strongly recommended), box art, poster and super hero art. rds media render writes them to artwork/msstore.' },
  { id: 'flight-group', required: false, title: 'Create the package flight and its group', how: 'Partner Center → the app → Package flights: create a flight group with its testers and a flight that targets it, then give its flight ID to rds (--flight or release.targets.<name>.flight). Only needed to test before a public release.' }
]
interface StepState { id: string; required: boolean; title: string; how: string; status: 'done' | 'todo' | 'unknown'; by: 'marked' | 'detected' | 'none'; note?: string }
const stateFile = (s: MsstoreSettings) => inside(s.root, 'msstore-manual.json')
async function readMarks(s: MsstoreSettings): Promise<Record<string, string>> {
  if (!existsSync(stateFile(s))) return {}
  try { const data = JSON.parse(await readFile(stateFile(s), 'utf8')); return isObject(data) && isObject(data.done) ? data.done as Record<string, string> : {} } catch { throw new Failure(`${relative(s.root, stateFile(s))} is not readable; fix or delete it`) }
}
async function detect(ctx: Context, s: MsstoreSettings): Promise<Record<string, { status: 'done' | 'todo' | 'unknown'; note?: string }>> {
  const result: Record<string, { status: 'done' | 'todo' | 'unknown'; note?: string }> = {}
  let app: Json | undefined, submission: Json | undefined
  try { app = await readApp(ctx) } catch { app = undefined }
  const unreadable = { status: 'unknown' as const, note: 'the app could not be read: run rds store doctor --platform msstore' }
  result['partner-center-access'] = app ? { status: 'done', note: 'apps get succeeded' } : unreadable
  result['reserve-name'] = app ? { status: 'done', note: 'the app exists' } : unreadable
  const identity = s.config.msstoreIdentity
  result['package-identity'] = identity ? { status: 'done', note: 'store.msstoreIdentity is set (built packages are compared with it)' } : { status: 'todo', note: 'store.msstoreIdentity is not set' }
  if (app) {
    const published = present(read(app, 'LastPublishedApplicationSubmission'))
    result['first-submission'] = { status: published ? 'done' : 'todo', note: published ? 'a published submission exists' : 'no published submission yet' }
    for (const id of ['age-rating']) result[id] = published ? { status: 'done', note: 'implied: Partner Center needs it to publish' } : { status: 'todo', note: 'not before the first submission' }
    try { submission = await jsonCommand(ctx, ['submission', 'get', productId(ctx)], 'the submission', 'Read the Microsoft Store submission') } catch { submission = undefined }
  } else for (const id of ['first-submission', 'age-rating']) result[id] = unreadable
  if (submission) {
    const pricing = read(submission, 'Pricing'), price = isObject(pricing) ? String(read(pricing, 'PriceId') ?? '') : ''
    result['pricing-availability'] = price.toLowerCase() === 'free' ? { status: 'done', note: 'free' } : { status: 'todo', note: price ? `price ${price}: msstore cannot update paid products yet` : 'no price in the submission' }
    const category = String(read(submission, 'ApplicationCategory') ?? '')
    result.category = category && !/^notset$/iu.test(category) ? { status: 'done', note: category } : { status: 'todo', note: 'no category in the submission' }
    const code = s.locales.find(locale => locale.apple === (s.config.defaultLocales?.ios ?? s.config.defaultLocale ?? s.locales[0]!.apple))?.msstore ?? s.locales[0]!.msstore
    const shots = remoteScreenshots(submission, code), local = await localScreenshots(s, code)
    result.screenshots = shots ? { status: 'done', note: `${shots} in ${code}${local && local !== shots ? ` (${local} rendered locally)` : ''}` } : { status: 'todo', note: `none in ${code}${local ? ` (${local} rendered locally, ready to add)` : ''}` }
    const base = remoteBase(submission, code), images = base && Array.isArray(read(base, 'Images')) ? read(base, 'Images') as unknown[] : []
    result['store-logos'] = images.some(image => isObject(image) && /icon|logo|art|box/iu.test(String(read(image, 'ImageType') ?? ''))) ? { status: 'done' } : { status: 'todo', note: `no logo or art in ${code}` }
  } else for (const id of ['pricing-availability', 'category', 'screenshots', 'store-logos']) result[id] = unreadable
  const flight = ctx.string('flight')
  if (!flight) result['flight-group'] = { status: 'unknown', note: 'pass --flight <id> to check a flight' }
  else try { await msstore(ctx, ['flights', 'get', productId(ctx), flight], { label: 'Read the Microsoft Store flight', capture: true }); result['flight-group'] = { status: 'done', note: `flight ${flight} exists` } } catch { result['flight-group'] = { status: 'todo', note: `flight ${flight} was not found` } }
  return result
}
async function manual(ctx: Context, s: MsstoreSettings) {
  const known = MANUAL_STEPS.map(step => step.id)
  const ids = (name: string) => ctx.string(name).split(',').map(id => id.trim()).filter(Boolean)
  const mark = ids('mark'), unmark = ids('unmark')
  for (const id of [...mark, ...unmark]) requireValue(known.includes(id), `Unknown step ${id}; the steps are ${known.join(', ')}`)
  const marks = await readMarks(s)
  if (mark.length || unmark.length) {
    const today = new Date().toISOString().slice(0, 10)
    for (const id of mark) marks[id] = today
    for (const id of unmark) delete marks[id]
    if (!ctx.dryRun) await writeChanged(stateFile(s), `${JSON.stringify({ version: 1, done: Object.fromEntries(Object.entries(marks).sort(([a], [b]) => a.localeCompare(b))) }, null, 2)}\n`)
    ctx.log(`${plan(ctx)} ${mark.length ? `Marked as done: ${mark.join(', ')}. ` : ''}${unmark.length ? `Marked as not done: ${unmark.join(', ')}.` : ''}`.trim())
  }
  const detected = ctx.boolean('detect') && !ctx.dryRun ? await detect(ctx, s) : {}
  const steps: StepState[] = MANUAL_STEPS.map(step => {
    if (marks[step.id]) return { ...step, status: 'done', by: 'marked', note: `marked on ${marks[step.id]}` }
    const found = detected[step.id]
    return found ? { ...step, status: found.status, by: 'detected', ...(found.note ? { note: found.note } : {}) } : { ...step, status: 'todo', by: 'none', ...(ctx.boolean('detect') ? {} : { note: 'not checked: use --detect' }) }
  })
  if (ctx.boolean('json')) ctx.log(JSON.stringify({ product: ctx.config.store?.msstoreId ?? null, steps: steps.map(({ id, required, title, status, by, note }) => ({ id, required, title, status, by, ...(note ? { note } : {}) })) }, null, 2))
  else {
    ctx.log(`Steps rds cannot do for the Microsoft Store${ctx.config.store?.msstoreId ? ` (${ctx.config.store.msstoreId})` : ''}:`)
    for (const step of steps) {
      ctx.log(`${step.status === 'done' ? '[x]' : step.status === 'unknown' ? '[?]' : '[ ]'} ${step.id}${step.required ? '' : ' (optional)'}: ${step.title}${step.note ? ` - ${step.note}` : ''}`)
      if (step.status !== 'done') ctx.log(`      ${step.how}`)
    }
    ctx.log('Mark a step you did with --mark <id>[,<id>]; --detect asks Partner Center (read-only) what it can.')
  }
  const missing = steps.filter(step => step.required && step.status !== 'done')
  requireValue(!ctx.boolean('check') || !missing.length, `${missing.length} required Microsoft Store step${missing.length === 1 ? '' : 's'} not done: ${missing.map(step => step.id).join(', ')}`)
}

/** General guidance only: the CLI's own README is the reference, and its packaging can change. */
const INSTALL: readonly [system: NodeJS.Platform, title: string, lines: string[]][] = [
  ['win32', 'Windows', ['winget install --id 9P53PC5S0PHJ --source msstore', 'Or install "Microsoft Store Developer CLI" from the Microsoft Store app. Open a new terminal afterwards so PATH is refreshed.']],
  ['darwin', 'macOS', ['brew tap microsoft/msstore-cli https://github.com/microsoft/msstore-cli', 'brew install msstore-cli', 'Without Homebrew, download the macOS archive from the releases page, unpack it and put the msstore file on PATH.']],
  ['linux', 'Linux', ['Download the Linux archive (x64 or arm64) from https://github.com/microsoft/msstore-cli/releases, unpack it and put the msstore file on PATH (for example in ~/.local/bin), then chmod +x it.', 'Some distributions need the .NET runtime libraries (libicu); the CLI says so when one is missing.']]
]
async function installHelp(ctx: Context) {
  const here = process.platform, ordered = [...INSTALL].sort((a, b) => Number(b[0] === here) - Number(a[0] === here))
  ctx.log('Install Microsoft\'s msstore CLI (rds uses it for --platform msstore and never installs it or signs in for you):')
  for (const [system, title, lines] of ordered) {
    ctx.log(`\n${title}${system === here ? ' (this computer)' : ''}:`)
    for (const line of lines) ctx.log(`  ${line}`)
  }
  ctx.log('\nThen check it: msstore --version. If it is not on PATH, set STORE_MSSTORE to its full path.')
  ctx.log('Then sign in to Partner Center yourself, in your own terminal: msstore reconfigure --tenantId <tenant ID> --sellerId <seller ID> --clientId <application ID> --clientSecret <secret> (or --certificateThumbprint <thumbprint>). Use rds store manual --platform msstore for the Partner Center and Entra setup it needs first (docs/configuration.md#store-account-access).')
  ctx.log('Then prove it works for this app: rds store doctor --platform msstore. rds store manual --platform msstore lists the steps that only Partner Center can do.')
  if (ctx.dryRun) return
  const found = await msstore(ctx, ['--version'], { label: 'Check the msstore CLI', capture: true, timeout: 30_000 }).then(out => out.trim().split(/\r?\n/u)[0], () => undefined)
  ctx.log(found ? `\nThis computer: msstore ${found} is installed.` : '\nThis computer: msstore was not found (or did not run).')
}

const ACTIONS = ['scaffold', 'check', 'changelog', 'export', 'upload-listing', 'upload-build', 'archive', 'package', 'preflight', 'pull', 'doctor', 'verify', 'submit', 'rollout', 'manual', 'install-help']
/** Actions of `rds store` that work on the Microsoft Store only (a Fastlane lane cannot run them). */
export const MSSTORE_ONLY_ACTIONS = ['package', 'submit', 'rollout', 'manual', 'install-help']
export async function msstoreCommand(ctx: Context, action: string, s: MsstoreSettings): Promise<void> {
  requireValue(ACTIONS.includes(action), `store ${action} does not apply to the Microsoft Store`)
  if ((action !== 'manual' && action !== 'install-help') || (action === 'manual' && ctx.boolean('detect'))) productId(ctx)
  switch (action) {
    case 'doctor': return doctor(ctx)
    case 'preflight': return preflight(ctx, s)
    case 'archive': return archive(ctx, s)
    case 'package': return pwaPackage(ctx, s)
    case 'upload-listing': return uploadListing(ctx, s)
    case 'upload-build': return uploadBuild(ctx, s)
    case 'submit': return submit(ctx, s)
    case 'rollout': return rollout(ctx, s)
    case 'verify': return verify(ctx, s)
    case 'pull': return pull(ctx, s)
    case 'manual': return manual(ctx, s)
    case 'install-help': return installHelp(ctx)
  }
}
