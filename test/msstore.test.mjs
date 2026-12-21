import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import sharp from 'sharp'
import { validateConfig } from '../dist/config.js'
import { store, storeSettings } from '../dist/store.js'
import { release } from '../dist/release.js'
import { resolveMedia } from '../dist/media-catalog.js'
import { storeLocales } from '../dist/store-locales.js'
import { applyListings, listingDifferences, packageIdentity, msstoreVersion, MANUAL_STEPS } from '../dist/store-msstore.js'
import { fixture } from './helpers.mjs'

const ID = '9EXAMPLE0000'
const IDENTITY = { name: 'Example.App', publisher: 'CN=00000000-0000-0000-0000-000000000000' }
const base = (extra = {}) => ({ version: 1, store: { root: 'store', locales: ['en-US', 'it'], msstoreId: ID, msstoreIdentity: IDENTITY, msstorePackage: 'release/*.msix', ...extra } })
const manifest = (version = '1.2.3.0', identity = IDENTITY) => `<?xml version="1.0"?><Package><Identity Name="${identity.name}" Publisher="${identity.publisher.replaceAll('"', '&quot;')}" Version="${version}" ProcessorArchitecture="x64"/></Package>`
async function msix(f, { path = 'release/App.msix', version, identity } = {}) {
  const target = join(f.root, path); await mkdir(join(target, '..'), { recursive: true })
  await writeFile(target, zipSync({ 'AppxManifest.xml': strToU8(manifest(version, identity)), 'Assets/logo.png': new Uint8Array([1, 2, 3]) }))
  return target
}
/** Replaces the runner: `answers` maps the first words of an msstore call to its stdout. Returns the recorded msstore calls. */
function script(f, answers = {}) {
  f.ctx.runner = async step => {
    f.calls.push(step)
    const key = step.args.slice(0, 2).join(' ')
    const answer = Object.entries(answers).find(([prefix]) => key.startsWith(prefix) || step.args.join(' ').startsWith(prefix))?.[1]
    if (answer instanceof Error) throw answer
    return { stdout: typeof answer === 'function' ? answer(step) : answer ?? '', stderr: '' }
  }
  return () => f.calls.filter(call => call.command === 'msstore')
}
const submissionJson = (extra = {}) => JSON.stringify({
  Listings: { 'en-us': { BaseListing: { Description: 'Old', Title: 'Keep', Keywords: ['a'], Images: [{ FileName: 'a.png', ImageType: 'Screenshot' }, { FileName: 'i.png', ImageType: 'Icon' }] } } },
  Pricing: { PriceId: 'Free' }, ApplicationCategory: 'Productivity', ApplicationPackages: [{ Version: '1.0.0.0' }], ...extra
})
const app = (published = true) => JSON.stringify({ Id: ID, PendingApplicationSubmission: null, LastPublishedApplicationSubmission: published ? { Id: '1' } : null })
async function listing(f, code, files) { for (const [name, text] of Object.entries(files)) await f.file(`store/fastlane/metadata/msstore/${code}/${name}`, text) }

test('msstore configuration is validated', () => {
  validateConfig(base())
  assert.throws(() => validateConfig(base({ msstoreId: 'short' })), /12-character/)
  assert.throws(() => validateConfig(base({ msstorePackage: 'release/App.zip' })), /\.msix/)
  validateConfig(base({ msstorePackage: 'release/App.appx' }))
  assert.throws(() => validateConfig(base({ msstoreRoute: 'store' })), /electron-appx, electron-msix or pwa/)
  assert.throws(() => validateConfig(base({ msstoreRoute: 'pwa' })), /needs store\.msstorePwa\.url/)
  assert.throws(() => validateConfig(base({ msstorePwa: { url: 'http://app.example.com' } })), /public HTTPS URL/)
  assert.throws(() => validateConfig(base({ msstorePwa: { url: 'https://localhost:5173' } })), /public HTTPS URL/)
  assert.throws(() => validateConfig(base({ msstorePwa: { url: 'https://user:secret@app.example.com' } })), /public HTTPS URL/)
  assert.throws(() => validateConfig(base({ msstorePwa: { url: 'https://app.example.com', extra: 1 } })), /Unknown/)
  validateConfig(base({ msstoreRoute: 'pwa', msstorePwa: { url: 'https://app.example.com/', publisherDisplayName: 'Example Ltd', output: 'out/pwa' } }))
  assert.throws(() => validateConfig(base({ msstoreIdentity: { name: 'Example.App' } })), /publisher/)
  assert.throws(() => validateConfig(base({ msstoreIdentity: { name: 'Example.App', publisher: 'Example Ltd' } })), /CN=/)
  assert.throws(() => validateConfig(base({ msstoreIdentity: { ...IDENTITY, extra: 1 } })), /Unknown/)
})

test('msstore languages come from the App Store code, an explicit entry or an override', async () => {
  const f = await fixture(base({ locales: ['en-US', 'it', 'zh-Hans', { app: 'pt', android: 'pt-BR', ios: 'pt-BR', msstore: 'pt-br' }, { app: 'ja', android: 'ja-JP', ios: 'ja', msstore: 'ja-jp' }] }))
  assert.deepEqual(storeSettings(f.ctx).locales.map(locale => locale.msstore), ['en-us', 'it-it', 'zh-cn', 'pt-br', 'ja-jp'])
  assert.deepEqual(storeLocales(['en', 'it'], { it: { msstore: 'it-ch' } }).map(locale => locale.msstore), [undefined, 'it-ch'])
  const clash = await fixture(base({ locales: [{ app: 'fr', android: 'fr', ios: 'fr-FR', msstore: 'fr-fr' }, { app: 'fra', android: 'fr-CA', ios: 'fr-CA', msstore: 'fr-fr' }] }))
  assert.throws(() => storeSettings(clash.ctx), /Duplicate/)
})

test('msstore scaffold, check and export follow the fastlane layout', async () => {
  const f = await fixture(base(), { platform: 'msstore' })
  await store(f.ctx, 'scaffold', [])
  for (const code of ['en-us', 'it-it']) for (const name of ['title', 'description', 'short_description', 'release_notes', 'features', 'keywords']) assert.ok(existsSync(join(f.root, `store/fastlane/metadata/msstore/${code}/${name}.txt`)), `${code}/${name}`)
  assert.ok(existsSync(join(f.root, 'store/fastlane/metadata/msstore/notes_for_certification.txt')))
  assert.ok(existsSync(join(f.root, 'store/artwork/msstore/en-us/.gitkeep')))
  assert.ok(!existsSync(join(f.root, 'store/fastlane/metadata/android')), 'only the Microsoft Store is scaffolded')
  f.ctx.flags.strict = true; f.ctx.flags.scope = 'text'
  await assert.rejects(store(f.ctx, 'check', []), /checks failed/)
  for (const code of ['en-us', 'it-it']) await listing(f, code, { 'description.txt': 'A description\n', 'short_description.txt': 'Short', 'release_notes.txt': 'Fixes', 'features.txt': 'One\nTwo', 'keywords.txt': 'a, b', 'title.txt': 'Example' })
  await store(f.ctx, 'check', [])
  await store(f.ctx, 'export', [])
  const csv = await readFile(join(f.root, 'store/exports/msstore.csv'), 'utf8')
  assert.match(csv, /"locale","title","short_description","description","features","keywords","release_notes"/); assert.match(csv, /"en-us"/); assert.match(csv, /"One\nTwo"/)
})

test('msstore text limits are the documented ones and unknown limits are not invented', async () => {
  const f = await fixture(base({ locales: ['en-US'] }), { platform: 'msstore', scope: 'text' })
  await listing(f, 'en-us', { 'description.txt': 'x'.repeat(10001), 'short_description.txt': 'y'.repeat(300), 'release_notes.txt': 'z'.repeat(1501), 'features.txt': Array.from({ length: 21 }, () => 'f').join('\n'), 'keywords.txt': 'dup, Dup, , other', 'title.txt': 't'.repeat(500) })
  const lines = []; f.ctx.log = line => lines.push(line)
  await assert.rejects(store(f.ctx, 'check', []), /checks failed/)
  const text = lines.join('\n')
  assert.match(text, /description\.txt.*10000/s); assert.match(text, /release_notes\.txt.*1500/s); assert.match(text, /lists 21 features/)
  assert.match(text, /short_description\.txt.*first 270/s); assert.match(text, /repeats dup/); assert.match(text, /empty search term/)
  assert.doesNotMatch(text, /title\.txt/, 'the Store documents no title limit here')
  await listing(f, 'en-us', { 'features.txt': `${'w'.repeat(201)}`, 'description.txt': 'ok', 'release_notes.txt': 'ok' })
  lines.length = 0; await assert.rejects(store(f.ctx, 'check', []), /checks failed/); assert.match(lines.join('\n'), /feature 1 is 201 characters/)
})

test('msstore screenshots are checked as raw desktop captures', async () => {
  const f = await fixture(base({ locales: ['en-US'] }), { platform: 'msstore', scope: 'media' })
  await mkdir(join(f.root, 'store/artwork/msstore/en-us'), { recursive: true })
  const lines = []; f.ctx.log = line => lines.push(line)
  await store(f.ctx, 'check', []); assert.match(lines.join('\n'), /1 todo/); assert.match(lines.join('\n'), /Microsoft Store screenshots: add 1 to 10/)
  const png = (width, height) => sharp({ create: { width, height, channels: 3, background: '#fff' } }).png().toBuffer()
  await writeFile(join(f.root, 'store/artwork/msstore/en-us/screenshot-01.png'), await png(1366, 768))
  await writeFile(join(f.root, 'store/artwork/msstore/en-us/screenshot-02.png'), await png(1000, 600))
  lines.length = 0; await assert.rejects(store(f.ctx, 'check', []), /checks failed/)
  assert.match(lines.join('\n'), /screenshot-02\.png.*short side must be 768–2160/s); assert.doesNotMatch(lines.join('\n'), /screenshot-01\.png/)
})

test('msstore changelog copies the App Store release notes and keeps edited ones', async () => {
  const f = await fixture(base({ locales: ['en-US'] }), { platform: 'msstore' }); await f.file('package.json', '{"version":"1.2.3"}')
  await f.file('store/fastlane/metadata/ios/en-US/release_notes.txt', 'What is new\n')
  await store(f.ctx, 'changelog', [])
  assert.equal(await readFile(join(f.root, 'store/fastlane/metadata/msstore/en-us/release_notes.txt'), 'utf8'), 'What is new\n')
  assert.ok(!existsSync(join(f.root, 'store/fastlane/metadata/android')))
  await listing(f, 'en-us', { 'release_notes.txt': 'Mine' }); await store(f.ctx, 'changelog', [])
  assert.equal(await readFile(join(f.root, 'store/fastlane/metadata/msstore/en-us/release_notes.txt'), 'utf8'), 'Mine')
})

test('a package version becomes major.minor.patch.0 and the first part cannot be 0', async () => {
  const f = await fixture(base()); await f.file('package.json', '{"version":"1.2.3-beta.1"}')
  const settings = storeSettings(f.ctx)
  assert.deepEqual(await msstoreVersion(f.ctx, settings), { version: '1.2.3', msix: '1.2.3.0' })
  assert.equal((await msstoreVersion(f.ctx, settings, 'minor')).msix, '1.3.0.0')
  await f.file('package.json', '{"version":"0.9.0"}'); await assert.rejects(msstoreVersion(f.ctx, settings), /cannot start with 0/)
  await f.file('package.json', '{"version":"1.70000.0"}'); await assert.rejects(msstoreVersion(f.ctx, settings), /65535/)
})

test('the package identity is read from a plain .msix and nothing else is opened', async () => {
  const f = await fixture(base())
  assert.deepEqual(await packageIdentity(await msix(f)), { ...IDENTITY, version: '1.2.3.0' })
  await f.file('release/App.msixbundle', 'not read'); assert.equal(await packageIdentity(join(f.root, 'release/App.msixbundle')), undefined)
  await f.file('release/Bad.msix', 'not a zip'); assert.equal(await packageIdentity(join(f.root, 'release/Bad.msix')), undefined)
})

test('store archive records a matching .msix, and refuses a wrong version, identity or .appx', async () => {
  const f = await fixture(base(), { platform: 'msstore' }); await f.file('package.json', '{"version":"1.2.3"}')
  const path = await msix(f)
  await store(f.ctx, 'archive', [])
  const record = JSON.parse(await readFile(`${path}.rds.json`, 'utf8')); assert.equal(record.platform, 'msstore'); assert.match(record.sha256, /^[0-9a-f]{64}$/)
  assert.equal(f.calls.length, 0, 'nothing is built or run')
  await msix(f, { version: '1.2.2.0' }); await assert.rejects(store(f.ctx, 'archive', []), /version 1\.2\.2\.0, the project is 1\.2\.3\.0/)
  await msix(f, { identity: { name: 'Other.App', publisher: IDENTITY.publisher } }); await assert.rejects(store(f.ctx, 'archive', []), /reserved Example\.App/)
  await f.file('release/App.zip', ''); f.ctx.flags.artifact = 'release/App.zip'; await assert.rejects(store(f.ctx, 'archive', []), /\.msix/)
})

test('upload-build stages the package without committing, after a verified record', async () => {
  const f = await fixture(base(), { platform: 'msstore' }); await f.file('package.json', '{"version":"1.2.3"}')
  const path = await msix(f); await store(f.ctx, 'archive', [])
  const calls = script(f)
  await store(f.ctx, 'upload-build', [])
  const [call] = calls()
  assert.deepEqual(call.args, ['publish', path, '--appId', ID, '--noCommit'])
  assert.equal(call.env.MSSTORE_OUTPUT_STREAM, 'Stderr'); assert.equal(call.closeStdin, true)
  f.ctx.flags.flight = 'f-123'; f.ctx.flags.rollout = '25'; await store(f.ctx, 'upload-build', [])
  assert.deepEqual(calls().at(-1).args, ['publish', path, '--appId', ID, '--noCommit', '--flightId', 'f-123', '--packageRolloutPercentage', '25'])
  f.ctx.flags.rollout = '101'; await assert.rejects(store(f.ctx, 'upload-build', []), /0 to 100/)
  await writeFile(path, 'changed after the record'); delete f.ctx.flags.rollout; delete f.ctx.flags.flight
  const before = calls().length; await assert.rejects(store(f.ctx, 'upload-build', []))
  assert.equal(calls().length, before, 'a package that differs from its record is never uploaded')
})

test('upload-listing sends the whole submission back with only the changed fields, through stdin', async () => {
  const f = await fixture(base({ locales: ['en-US'] }), { platform: 'msstore' })
  await listing(f, 'en-us', { 'description.txt': 'New description\n', 'features.txt': 'One\nTwo\n', 'keywords.txt': 'a, b\n', 'title.txt': '', 'release_notes.txt': 'Notes' })
  await f.file('store/fastlane/metadata/msstore/notes_for_certification.txt', 'Sign in with the demo account')
  const calls = script(f, { 'apps get': app(), 'submission get': submissionJson(), 'submission updateMetadata': '{}' })
  await store(f.ctx, 'upload-listing', [])
  const [read, get, update] = calls(); assert.deepEqual(read.args, ['apps', 'get', ID]); assert.deepEqual(get.args, ['submission', 'get', ID])
  assert.deepEqual(update.args, ['submission', 'updateMetadata', ID, '-'])
  const sent = JSON.parse(update.input), base0 = sent.Listings['en-us'].BaseListing
  assert.equal(base0.Description, 'New description'); assert.deepEqual(base0.Features, ['One', 'Two']); assert.deepEqual(base0.Keywords, ['a', 'b']); assert.equal(base0.ReleaseNotes, 'Notes')
  assert.equal(base0.Title, 'Keep', 'an empty local file never blanks the Store'); assert.equal(base0.Images.length, 2, 'images the Store holds are sent back unchanged')
  assert.equal(sent.NotesForCertification, 'Sign in with the demo account'); assert.equal(sent.Pricing.PriceId, 'Free')
  assert.ok(!update.args.join(' ').includes('Description'), 'text never travels through argv')
  assert.ok(f.messages.every(line => !line.includes('New description') && !line.includes('demo account')), 'listing text is not logged')
  // Unchanged text sends nothing.
  const again = script(f, { 'apps get': app(), 'submission get': JSON.stringify({ ...sent }) }); f.calls.length = 0
  await store(f.ctx, 'upload-listing', []); assert.equal(again().filter(call => call.args[1] === 'updateMetadata').length, 0)
})

test('upload-listing refuses screenshots and applies camelCase submissions as they are', async () => {
  const f = await fixture(base({ locales: ['en-US'] }), { platform: 'msstore', only: 'screenshots' }); await listing(f, 'en-us', { 'description.txt': 'D' })
  await assert.rejects(store(f.ctx, 'upload-listing', []), /no image upload/)
  const submission = { listings: { 'en-us': { baseListing: { description: 'Old' } } } }
  const changes = applyListings(submission, new Map([['en-us', { description: 'New', shortDescription: 'S' }]]), '')
  assert.deepEqual(changes, ['en-us: description', 'en-us: shortDescription']); assert.deepEqual(submission.listings['en-us'].baseListing, { description: 'New', shortDescription: 'S' })
})

test('verify compares text and screenshot counts read-only and fails on any difference', async () => {
  const f = await fixture(base({ locales: ['en-US'] }), { platform: 'msstore' }); await listing(f, 'en-us', { 'description.txt': 'Old', 'keywords.txt': 'a' })
  await mkdir(join(f.root, 'store/artwork/msstore/en-us'), { recursive: true }); await writeFile(join(f.root, 'store/artwork/msstore/en-us/screenshot-01.png'), '')
  await writeFile(join(f.root, 'store/artwork/msstore/en-us/screenshot-02.png'), '')
  const calls = script(f, { 'submission get': submissionJson() })
  const settings = storeSettings(f.ctx), submission = JSON.parse(submissionJson())
  assert.deepEqual(await listingDifferences(settings, submission, 'text'), [])
  const media = await listingDifferences(settings, submission, 'media'); assert.match(media[0], /2 local screenshots, 1 in the Store/)
  await assert.rejects(store(f.ctx, 'verify', []), /Store verification failed/)
  assert.deepEqual(calls().map(call => call.args.slice(0, 2).join(' ')), ['submission get']); assert.ok(!calls().some(call => /update|publish/.test(call.args.join(' '))))
  f.ctx.flags.scope = 'text'; await store(f.ctx, 'verify', [])
})

test('doctor and preflight read the app, never sign in, and compare versions', async () => {
  const f = await fixture(base(), { platform: 'msstore' }); await f.file('package.json', '{"version":"1.2.3"}')
  let calls = script(f, { 'apps get': app() }); await store(f.ctx, 'doctor', [])
  assert.deepEqual(calls().map(call => call.args), [['apps', 'get', ID]]); assert.ok(f.messages.some(line => /published once or more/.test(line)))
  const failing = await fixture(base(), { platform: 'msstore' })
  script(failing, { 'apps get': Object.assign(new Error('Command failed'), { exitCode: 1 }) }); failing.ctx.runner = async () => { throw new (await import('../dist/runtime.js')).Failure('msstore failed', -1, 'Not configured\nrun reconfigure') }
  await assert.rejects(store(failing.ctx, 'doctor', []), /msstore reconfigure.*yourself/s)
  assert.ok(![...failing.calls].some(call => call.args?.includes('reconfigure')), 'rds never runs reconfigure')
  calls = script(f, { 'apps get': app(), 'submission get': submissionJson({ ApplicationPackages: [{ Version: '1.2.3.0' }] }) })
  await store(f.ctx, 'preflight', []); assert.ok(f.messages.some(line => /already holds a package 1\.2\.3\.0/.test(line)))
  f.calls.length = 0; calls = script(f, { 'apps get': app(), 'submission get': submissionJson({ ApplicationPackages: [{ Version: '2.0.0.0' }] }) })
  await assert.rejects(store(f.ctx, 'preflight', []), /already has package 2\.0\.0\.0/)
})

test('submit to everyone needs --yes, a flight does not, and rollout changes need --yes', async () => {
  let f = await fixture(base(), { platform: 'msstore' })
  let calls = script(f, { 'submission status': '' })
  await assert.rejects(store(f.ctx, 'submit', []), /--yes/); assert.equal(calls().length, 0)
  f = await fixture(base(), { platform: 'msstore', yes: true, wait: true, timeout: '30' }); calls = script(f)
  await store(f.ctx, 'submit', []); assert.deepEqual(calls().map(call => call.args), [['submission', 'publish', ID], ['submission', 'poll', ID]]); assert.equal(calls()[1].timeout, 30 * 60_000)
  f = await fixture(base(), { platform: 'msstore', flight: 'f-1' }); calls = script(f)
  await store(f.ctx, 'submit', []); assert.deepEqual(calls().map(call => call.args), [['flights', 'submission', 'publish', ID, 'f-1'], ['flights', 'submission', 'status', ID, 'f-1']])
  f = await fixture(base(), { platform: 'msstore', percent: '20' }); calls = script(f)
  await assert.rejects(store(f.ctx, 'rollout', []), /--yes/)
  f.ctx.flags.yes = true; await store(f.ctx, 'rollout', []); assert.deepEqual(calls().at(-1).args, ['submission', 'rollout', 'update', ID, '20'])
  f = await fixture(base(), { platform: 'msstore', halt: true }); calls = script(f); await store(f.ctx, 'rollout', []); assert.deepEqual(calls().at(-1).args, ['submission', 'rollout', 'halt', ID])
  f = await fixture(base(), { platform: 'msstore' }); calls = script(f); await store(f.ctx, 'rollout', []); assert.deepEqual(calls().at(-1).args, ['submission', 'rollout', 'get', ID])
  f = await fixture(base(), { platform: 'msstore', percent: '5', halt: true, yes: true }); await assert.rejects(store(f.ctx, 'rollout', []), /only one of/)
  f = await fixture(base(), { platform: 'android' }); await assert.rejects(store(f.ctx, 'submit', []), /Microsoft Store only/)
})

test('the manual steps are listed, detected read-only and marked in a plain file', async () => {
  const f = await fixture(base({ locales: ['en-US'] }), { platform: 'msstore', json: true })
  let calls = script(f)
  await store(f.ctx, 'manual', []); assert.equal(calls().length, 0, 'without --detect no command runs')
  const listed = JSON.parse(f.messages.at(-1)); assert.deepEqual(listed.steps.map(step => step.id), MANUAL_STEPS.map(step => step.id)); assert.ok(listed.steps.every(step => step.status === 'todo' && step.by === 'none'))
  f.ctx.flags.mark = 'screenshots,age-rating'; await store(f.ctx, 'manual', [])
  const file = JSON.parse(await readFile(join(f.root, 'store/msstore-manual.json'), 'utf8')); assert.deepEqual(Object.keys(file.done), ['age-rating', 'screenshots']); assert.equal(file.version, 1)
  assert.equal(JSON.stringify(file).includes(ID), false, 'the marks hold no identifiers')
  delete f.ctx.flags.mark; f.ctx.flags.unmark = 'age-rating'; f.messages.length = 0; await store(f.ctx, 'manual', [])
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(f.root, 'store/msstore-manual.json'), 'utf8')).done), ['screenshots'])
  f.ctx.flags.mark = 'nonsense'; await assert.rejects(store(f.ctx, 'manual', []), /Unknown step nonsense/)
  // Detection asks Partner Center, and a mark is never overridden by it.
  const detecting = await fixture(base({ locales: ['en-US'] }), { platform: 'msstore', json: true, detect: true })
  calls = script(detecting, { 'apps get': app(), 'submission get': submissionJson() })
  await store(detecting.ctx, 'manual', [])
  const status = Object.fromEntries(JSON.parse(detecting.messages.at(-1)).steps.map(step => [step.id, step.status]))
  assert.equal(status['first-submission'], 'done'); assert.equal(status['pricing-availability'], 'done'); assert.equal(status.category, 'done'); assert.equal(status.screenshots, 'done'); assert.equal(status['package-identity'], 'done')
  assert.equal(status['store-logos'], 'done'); assert.equal(status['flight-group'], 'unknown'); assert.equal(status.properties, 'todo')
  assert.ok(calls().every(call => ['apps', 'submission', 'flights'].includes(call.args[0]) && call.args[1] === 'get'), 'detection only reads')
  detecting.ctx.flags.check = true; await store(detecting.ctx, 'manual', []) // every required step is detected as done; the optional ones do not count
  const paid = await fixture(base({ locales: ['en-US'] }), { platform: 'msstore', json: true, detect: true, flight: 'f-1' })
  script(paid, { 'apps get': app(false), 'submission get': submissionJson({ Pricing: { PriceId: 'Tier2' }, ApplicationCategory: '' }), 'flights get': '{}' }); await store(paid.ctx, 'manual', [])
  const paidStatus = Object.fromEntries(JSON.parse(paid.messages.at(-1)).steps.map(step => [step.id, step.status]))
  assert.equal(paidStatus['first-submission'], 'todo'); assert.equal(paidStatus['pricing-availability'], 'todo'); assert.equal(paidStatus.category, 'todo'); assert.equal(paidStatus['flight-group'], 'done')
  paid.ctx.flags.check = true; await assert.rejects(store(paid.ctx, 'manual', []), /required Microsoft Store steps not done: first-submission, age-rating, pricing-availability, category/)
})

test('--platform all covers the Microsoft Store only when store.msstoreId is configured', async () => {
  const without = await fixture({ version: 1, store: { root: 'store', locales: ['en-US'] } }, { scope: 'text' })
  await store(without.ctx, 'scaffold', []); assert.ok(!existsSync(join(without.root, 'store/fastlane/metadata/msstore')))
  const withStore = await fixture(base({ locales: ['en-US'] }), { scope: 'text' })
  await store(withStore.ctx, 'scaffold', []); assert.ok(existsSync(join(withStore.root, 'store/fastlane/metadata/msstore/en-us/description.txt')))
  const calls = script(withStore, { 'submission get': submissionJson() }); await store(withStore.ctx, 'verify', []).catch(() => {})
  assert.deepEqual(calls().map(call => call.args.slice(0, 2).join(' ')), ['submission get'], 'verify --platform all reads the Store and needs no Fastlane when only the Store is configured')
})

test('a msstore release plans package, listing and submission in order and guards the public submit', async () => {
  const targets = (target) => ({ ...base(), electron: {}, release: { targets: { store: { kind: 'msstore', ...target } } } })
  assert.throws(() => validateConfig(targets({ submit: 'commit' })), /acknowledge/)
  assert.throws(() => validateConfig(targets({ rollout: 120 })), /0 to 100/)
  assert.throws(() => validateConfig(targets({ flight: 'f-1', listing: true })), /no listing of its own/)
  assert.throws(() => validateConfig(targets({ arch: 'ia32' })), /x64 or arm64/)
  const plan = async (target, flags = {}, extra = {}) => { const config = targets(target); config.store = { ...config.store, ...extra }; const f = await fixture(config, { 'dry-run': true, env: 'staging', ...flags }); await f.file('package.json', '{"version":"1.2.3"}'); await release(f.ctx, 'store'); return f.ctx.plan.map(step => step.args.filter(arg => !['--env', 'staging', '--cwd'].includes(arg) && !arg.includes(f.root)).join(' ')) }
  assert.deepEqual(await plan({}), ['store preflight --platform msstore', 'electron build --platform windows --format appx --arch x64', 'store archive --platform msstore', 'store upload-build --platform msstore --artifact <artifact>', 'store upload-listing --platform msstore'])
  assert.deepEqual(await plan({ submit: 'commit', acknowledge: 'public', rollout: 10, arch: 'arm64' }, { acknowledge: 'public' }), ['store preflight --platform msstore', 'electron build --platform windows --format appx --arch arm64', 'store archive --platform msstore', 'store upload-build --platform msstore --artifact <artifact> --rollout 10', 'store upload-listing --platform msstore', 'store submit --platform msstore --yes'])
  assert.deepEqual(await plan({ submit: 'commit', flight: 'f-9' }), ['store preflight --platform msstore', 'electron build --platform windows --format appx --arch x64', 'store archive --platform msstore', 'store upload-build --platform msstore --artifact <artifact> --flight f-9', 'store submit --platform msstore --flight f-9'])
  assert.deepEqual(await plan({}, {}, { msstoreRoute: 'electron-msix' }), ['store preflight --platform msstore', 'electron build --platform windows --format msix --arch x64', 'store archive --platform msstore', 'store upload-build --platform msstore --artifact <artifact>', 'store upload-listing --platform msstore'])
  const pwa = { msstoreRoute: 'pwa', msstorePwa: { url: 'https://app.example.com/' } }
  assert.deepEqual(await plan({}, {}, pwa), ['store preflight --platform msstore', 'store package --platform msstore', 'store archive --platform msstore', 'store upload-build --platform msstore --artifact <artifact>', 'store upload-listing --platform msstore'])
  await assert.rejects(plan({ arch: 'arm64' }, {}, pwa), /does not apply to the pwa route/)
})

test('the former windows media names are refused with the new name, and custom ids of that spelling stay yours', () => {
  const media = (extra = {}) => ({ version: 1, store: { root: 'store', locales: ['en-US'] }, media: { locales: ['en-US'], ...extra } })
  assert.throws(() => resolveMedia(media({ platforms: ['windows'] })), /platforms: windows was renamed msstore/)
  assert.throws(() => validateConfig(media({ platforms: ['msstore'], scenes: { 'windows.screenshots': ['home'] } })), /scenes: windows\.screenshots was renamed msstore\.screenshots.*artwork\/msstore/)
  assert.throws(() => resolveMedia(media({ exclude: ['windows.superHero'] })), /exclude: windows\.superHero was renamed msstore\.superHero/)
  const resolved = resolveMedia(media({ platforms: ['msstore'] }))
  assert.deepEqual(resolved.specs.map(spec => spec.id), ['msstore.screenshots', 'msstore.tile', 'msstore.boxArt', 'msstore.poster', 'msstore.superHero'].filter(id => resolved.specs.some(spec => spec.id === id)))
  assert.ok(resolved.specs.some(spec => spec.id === 'msstore.screenshots')); assert.equal(resolved.locales[0].msstore, 'en-us')
  assert.throws(() => resolveMedia(media({ platforms: ['msstore'], designs: { 'msstore.screenshots': 'x.html' } })), /cannot have a design/)
  const own = { id: 'windows.tile', platform: 'windows', label: 'Mine', width: 100, height: 100 }
  validateConfig(media({ platforms: ['android'], custom: [own], assets: ['windows.tile'] }))
})

test('pull writes the Store text below fastlane/downloaded and never over the source listing', async () => {
  const f = await fixture(base({ locales: ['en-US'] }), { platform: 'msstore' }); await listing(f, 'en-us', { 'description.txt': 'Mine' })
  script(f, { 'submission get': JSON.stringify({ Listings: { 'en-us': { BaseListing: { Description: 'Theirs', Features: ['One', 'Two'], Keywords: ['a', 'b'], Title: '' } } } }) })
  await store(f.ctx, 'pull', [])
  const down = file => readFile(join(f.root, 'store/fastlane/downloaded/msstore/en-us', file), 'utf8')
  assert.equal(await down('description.txt'), 'Theirs\n'); assert.equal(await down('features.txt'), 'One\nTwo\n'); assert.equal(await down('keywords.txt'), 'a, b\n')
  assert.ok(!existsSync(join(f.root, 'store/fastlane/downloaded/msstore/en-us/title.txt')), 'empty fields are not written')
  assert.equal(await readFile(join(f.root, 'store/fastlane/metadata/msstore/en-us/description.txt'), 'utf8'), 'Mine')
})

test('install-help lists every system, this computer first, needs no Store ID and installs nothing', async () => {
  const f = await fixture({ version: 1, store: { root: 'store', locales: ['en-US'] } }, { platform: 'msstore' })
  const calls = script(f, { '--version': '0.4.5.3\n' })
  await store(f.ctx, 'install-help', [])
  const text = f.messages.join('\n')
  for (const system of ['Windows', 'macOS', 'Linux']) assert.match(text, new RegExp(system)); assert.match(text, /winget install/); assert.match(text, /brew install msstore-cli/); assert.match(text, /msstore reconfigure/)
  const here = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[process.platform]; if (here) assert.ok(text.indexOf(here) < text.indexOf({ Windows: 'macOS', macOS: 'Windows', Linux: 'Windows' }[here]))
  assert.deepEqual(calls().map(call => call.args), [['--version']]); assert.match(text, /msstore 0\.4\.5\.3 is installed/)
  assert.ok(!calls().some(call => call.args.some(arg => /install|reconfigure/.test(arg))))
})

test('electron build --format msix runs the appx target and renames what it wrote to .msix', async () => {
  const { electron } = await import('../dist/desktop.js')
  const dry = await fixture({ version: 1, electron: {} }, { 'dry-run': true, platform: 'windows', arch: 'x64', format: 'msix' }); await electron(dry.ctx, 'build')
  assert.deepEqual(dry.ctx.plan[0].args.slice(0, 2), ['--win', 'appx'])
  const f = await fixture({ version: 1, electron: {} }, { platform: 'windows', arch: 'x64', format: 'msix' })
  await f.file('release/desktop/Old-0.9.0-win-x64.appx', 'stale')
  const old = new Date(Date.now() - 3600_000); await (await import('node:fs/promises')).utimes(join(f.root, 'release/desktop/Old-0.9.0-win-x64.appx'), old, old)
  const run = f.ctx.run.bind(f.ctx)
  f.ctx.run = async (...args) => { await f.file('release/desktop/App-1.2.3-win-x64.appx', 'package'); return run(...args) }
  await electron(f.ctx, 'build')
  assert.ok(existsSync(join(f.root, 'release/desktop/App-1.2.3-win-x64.msix')) && !existsSync(join(f.root, 'release/desktop/App-1.2.3-win-x64.appx')))
  assert.ok(existsSync(join(f.root, 'release/desktop/Old-0.9.0-win-x64.appx')), 'an older appx is left alone')
  const none = await fixture({ version: 1, electron: {} }, { platform: 'windows', arch: 'x64', format: 'msix' })
  await assert.rejects(electron(none.ctx, 'build'), /no \.appx package/)
  const mac = await fixture({ version: 1, electron: {} }, { 'dry-run': true, platform: 'mac', format: 'msix' })
  await assert.rejects(electron(mac.ctx, 'build'), /--platform windows/)
})

test('store.msstoreLocales limits the Store listing to some of the app languages', async () => {
  const cfg = (extra = {}) => base({ locales: ['en-US', 'it', 'fr'], msstoreLocales: ['en-US', 'fr'], ...extra })
  assert.throws(() => validateConfig(cfg({ msstoreLocales: [] })), /msstoreLocales/)
  assert.throws(() => validateConfig(cfg({ msstoreLocales: ['fr', 'fr'] })), /distinct/)
  assert.doesNotThrow(() => validateConfig(cfg()))
  await assert.rejects(store((await fixture(cfg({ msstoreLocales: ['en-US', 'de'] }), { scope: 'text' })).ctx, 'scaffold', []), /not an app language/)
  await assert.rejects(store((await fixture(cfg({ msstoreLocales: ['it', 'fr'] }), { scope: 'text' })).ctx, 'scaffold', []), /default language must be in store.msstoreLocales/)
  const f = await fixture(cfg(), { scope: 'text' })
  await store(f.ctx, 'scaffold', [])
  const folders = (await readdir(join(f.root, 'store/fastlane/metadata/msstore'))).filter(name => name !== 'notes_for_certification.txt').sort()
  assert.deepEqual(folders, ['en-us', 'fr-fr'], 'no folder for it-it')
  const settings = storeSettings(f.ctx)
  const report = await settings.metadata.runCheck({ platform: 'msstore', scope: 'text', strict: false }, settings.paths)
  const out = []; const print = console.log, error = console.error; console.log = console.error = (...args) => out.push(args.join(' ')); try { report.print() } finally { console.log = print; console.error = error }
  const text = [...out, ...f.messages].join('\n')
  assert.ok(text.includes('msstore/fr-fr') && !text.includes('it-it'), text)
})

const writeBundle = (work, { version = '1.2.3.0', extra = {}, name = 'App_1.2.3.0.msixbundle' } = {}) => {
  const folder = join(work, 'pwabuilder_PWABuilderExtractedBundle', 'App_Windows'); mkdirSync(folder, { recursive: true })
  const bundle = zipSync({ 'AppxMetadata/AppxBundleManifest.xml': strToU8(manifest(version)) })
  if (name) writeFileSync(join(folder, name), bundle)
  writeFileSync(join(folder, 'App.classic.appxbundle'), bundle); writeFileSync(join(folder, 'App.sideload.msix'), 'sideload')
  for (const [file, content] of Object.entries(extra)) writeFileSync(join(folder, file), content)
  return ''
}

test('store package has PWABuilder package the deployed PWA through msstore init and hands the bundle to archive and upload-build', async () => {
  const pwa = { url: 'https://app.example.com/', publisherDisplayName: 'Example Ltd' }
  const f = await fixture(base({ msstorePackage: undefined, msstoreRoute: 'pwa', msstorePwa: pwa }), { platform: 'msstore' }); await f.file('package.json', '{"version":"1.2.3"}')
  let calls = script(f, { init: step => writeBundle(step.args[3]) })
  await store(f.ctx, 'package', [])
  const [init] = calls()
  assert.deepEqual(init.args.slice(0, 3), ['init', pwa.url, '--output']); assert.match(init.args[3].replaceAll('\\', '/'), /release\/msstore-pwa\/pwabuilder$/)
  assert.deepEqual(init.args.slice(4), ['--appId', ID, '--publisherDisplayName', 'Example Ltd', '--version', '1.2.3.0'])
  assert.equal(init.closeStdin, true, 'msstore never gets a terminal to ask on')
  const bundle = join(f.root, 'release/msstore-pwa/package/App_1.2.3.0.msixbundle')
  assert.ok(existsSync(bundle), 'the .msixbundle is copied; the classic bundle and the sideload package are not')
  assert.deepEqual(await readdir(join(f.root, 'release/msstore-pwa/package')), ['App_1.2.3.0.msixbundle'])
  assert.deepEqual(await packageIdentity(bundle), { ...IDENTITY, version: '1.2.3.0' })
  await store(f.ctx, 'archive', []); assert.ok(existsSync(`${bundle}.rds.json`))
  await store(f.ctx, 'upload-build', [])
  assert.deepEqual(calls().at(-1).args, ['publish', bundle, '--appId', ID, '--noCommit'])
  // A package of another version is refused right away, and a second run starts from a clean folder.
  calls = script(f, { init: step => writeBundle(step.args[3], { version: '1.2.4.0' }) })
  await assert.rejects(store(f.ctx, 'package', []), /version 1\.2\.4\.0, the project is 1\.2\.3\.0/)
  calls = script(f, { init: step => writeBundle(step.args[3], { name: '' }) })
  await assert.rejects(store(f.ctx, 'package', []), /no \.msixbundle or \.msix[^]*App\.classic\.appxbundle/)
  calls = script(f, { init: step => writeBundle(step.args[3], { extra: { 'Other.msixbundle': 'x' } }) })
  await assert.rejects(store(f.ctx, 'package', []), /2 packages/)
  calls = script(f, { init: () => '' })
  await assert.rejects(store(f.ctx, 'package', []), /no unpacked PWABuilder bundle/)
  f.ctx.flags.artifact = 'x.msix'; await assert.rejects(store(f.ctx, 'package', []), /--artifact/)
  const none = await fixture(base(), { platform: 'msstore' }); await none.file('package.json', '{"version":"1.2.3"}')
  await assert.rejects(store(none.ctx, 'package', []), /Configure store\.msstorePwa\.url/)
})

test('store package plans msstore init in a dry run and writes nothing', async () => {
  const f = await fixture(base({ msstoreRoute: 'pwa', msstorePwa: { url: 'https://app.example.com/' } }), { 'dry-run': true, platform: 'msstore' }); await f.file('package.json', '{"version":"1.2.3"}')
  await store(f.ctx, 'package', [])
  assert.equal(f.ctx.plan.length, 1); assert.deepEqual(f.ctx.plan[0].args.slice(0, 2), ['init', 'https://app.example.com/'])
  assert.ok(!existsSync(join(f.root, 'release')))
})

test('the electron-appx route uploads the .appx as built, through msstore\'s Electron project route and without renaming', async () => {
  const f = await fixture({ ...base({ msstorePackage: undefined }), electron: {} }, { platform: 'msstore' }); await f.file('package.json', '{"version":"1.2.3"}')
  const path = await msix(f, { path: 'release/desktop/App-1.2.3-win-x64.appx' })
  assert.deepEqual(await packageIdentity(path), { ...IDENTITY, version: '1.2.3.0' })
  await store(f.ctx, 'archive', []); assert.ok(existsSync(`${path}.rds.json`), 'the default package is the .appx of the electron output')
  const calls = script(f); await store(f.ctx, 'upload-build', [])
  const [call] = calls()
  assert.equal(call.args[0], 'publish'); assert.equal(resolve(call.args[1]), resolve(f.root)); assert.equal(call.args[2], '--inputDirectory'); assert.equal(resolve(call.args[3]), resolve(join(f.root, 'release/desktop')))
  assert.deepEqual(call.args.slice(4), ['--appId', ID, '--noCommit'])
  // msstore uploads every .appx of the folder: another one is refused, and so is a project without electron.
  await f.file('release/desktop/Old-0.9.0-win-x64.appx', 'stale'); f.ctx.flags.artifact = 'release/desktop/App-1.2.3-win-x64.appx'
  const before = calls().length; await assert.rejects(store(f.ctx, 'upload-build', []), /every \.appx[^]*Old-0\.9\.0-win-x64\.appx/); assert.equal(calls().length, before)
  const bare = await fixture(base({ msstorePackage: 'release/*.appx' }), { platform: 'msstore' }); await bare.file('package.json', '{"version":"1.2.3"}')
  await msix(bare, { path: 'release/App.appx' }); await store(bare.ctx, 'archive', [])
  await assert.rejects(store(bare.ctx, 'upload-build', []), /Electron project route: configure electron/)
})
