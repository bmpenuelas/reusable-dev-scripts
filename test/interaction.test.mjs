import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { main, parse } from '../dist/cli.js'
import { capacitorLive } from '../dist/capacitor.js'
import { cloudflare } from '../dist/cloudflare.js'
import { Context } from '../dist/context.js'
import { vscode } from '../dist/extensions.js'
import { hostinger } from '../dist/hostinger.js'
import { hostingReset } from '../dist/hosting-reset.js'
import { interactionMode, unattended } from '../dist/interaction.js'
import { prisma } from '../dist/prisma.js'
import { runProcess, stdinMode } from '../dist/runtime.js'
import { screenshots } from '../dist/screenshots.js'
import { store } from '../dist/store.js'
import { fixture } from './helpers.mjs'

// The developer's or CI runner's own settings must not change what these tests prove.
for (const name of ['CI', 'RDS_NON_INTERACTIVE', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'HOSTINGER_API_TOKEN', 'SUPPLY_JSON_KEY', 'APP_STORE_CONNECT_API_KEY_PATH']) delete process.env[name]

const never = { 'non-interactive': true }
const noNetwork = () => assert.fail('Unexpected network call')
/** A scripted operator. Every question asked is recorded. */
function operator(ctx, ...answers) {
  const questions = []
  ctx.prompter = async question => { questions.push(question); assert.ok(answers.length, `Unexpected question: ${question}`); return answers.shift() }
  return questions
}

test('the mode comes from the flags, then RDS_NON_INTERACTIVE, and defaults to each command and tool as before', () => {
  assert.equal(interactionMode({}, {}), 'default')
  assert.equal(interactionMode({}, { RDS_NON_INTERACTIVE: '1' }), 'never')
  assert.equal(interactionMode({}, { RDS_NON_INTERACTIVE: '0' }), 'default')
  assert.equal(interactionMode({ interactive: true }, { RDS_NON_INTERACTIVE: '1' }), 'interactive')
  assert.equal(interactionMode({ 'non-interactive': true }, { RDS_NON_INTERACTIVE: '0' }), 'never')
  assert.throws(() => interactionMode({}, { RDS_NON_INTERACTIVE: 'yes' }), /must be 0 or 1/)
  assert.throws(() => parse(['exec', '--interactive', '--non-interactive']), /only one of/)
})

test('the new flags are accepted where documented and --yes stays command-specific', async () => {
  for (const key of ['cloudflare migrate-d1', 'cloudflare deploy-worker', 'cloudflare push-secrets', 'vscode package', 'vscode publish']) {
    const lines = []
    await main([...key.split(' '), '--help'], undefined, line => lines.push(line))
    assert.match(lines.join('\n'), /--non-interactive/)
    assert.match(lines.join('\n'), /--yes/)
  }
  const f = await fixture()
  await f.file('reusable-dev-scripts.config.json', '{"version":1}')
  await assert.rejects(main(['exec', '--cwd', f.root, '--yes', '--', 'node'], async () => assert.fail('must not run'), () => {}), /--yes is not supported/)
})

test('a non-interactive run hands tools CI=true and no terminal; other runs are left alone', async () => {
  const plain = await fixture()
  await plain.ctx.run('tool', [])
  assert.equal(plain.calls[0].env.CI, undefined)
  assert.equal(plain.calls[0].env.RDS_NON_INTERACTIVE, undefined)
  assert.equal(plain.calls[0].closeStdin, undefined)

  const quiet = await fixture({ version: 1 }, never)
  await quiet.ctx.run('tool', [], { env: { CI: 'false' } })
  await quiet.ctx.run('terminal', [], { detached: true })
  assert.equal(quiet.calls[0].env.CI, 'true')
  assert.equal(quiet.calls[0].env.RDS_NON_INTERACTIVE, '1')
  assert.equal(quiet.calls[0].closeStdin, true)
  assert.equal(quiet.calls[1].env.CI, undefined, 'a window opened for the user stays interactive')
  assert.equal(quiet.calls[1].closeStdin, undefined)

  // Set through the variable, the mode must not follow the user into a window opened for them either.
  process.env.RDS_NON_INTERACTIVE = '1'
  try {
    const inherited = await fixture()
    await inherited.ctx.run('tool', [])
    await inherited.ctx.run('terminal', [], { detached: true })
    assert.equal(inherited.calls[0].env.CI, 'true')
    assert.equal(inherited.calls[1].env.RDS_NON_INTERACTIVE, undefined)
  } finally { delete process.env.RDS_NON_INTERACTIVE }

  const asking = await fixture({ version: 1 }, { interactive: true })
  await asking.ctx.run('tool', [])
  assert.equal(asking.calls[0].env.RDS_NON_INTERACTIVE, '0', 'nested rds calls follow the explicit flag')
  assert.equal(asking.calls[0].env.CI, undefined)
})

test('only a terminal is withheld: piped input and explicit input still reach the program', async () => {
  assert.equal(stdinMode({ closeStdin: true }, true), 'ignore')
  assert.equal(stdinMode({ closeStdin: true }, false), 'inherit')
  assert.equal(stdinMode({}, true), 'inherit')
  assert.equal(stdinMode({ closeStdin: true, input: '' }, true), 'pipe')
  const echo = 'process.stdin.on("data", d => process.stdout.write(d))'
  const result = await runProcess({ command: process.execPath, args: ['-e', echo], cwd: process.cwd(), input: 'n\n', closeStdin: true, capture: true })
  assert.equal(result.stdout, 'n\n')
  const cli = fileURLToPath(new URL('../bin/rds.mjs', import.meta.url))
  const f = await fixture()
  await f.file('reusable-dev-scripts.config.json', '{"version":1}')
  const child = spawnSync(process.execPath, [cli, 'exec', '--cwd', f.root, '--non-interactive', '--no-banner', '--', 'node', '-e', `${echo}; process.stdin.on("end", () => process.stdout.write(process.env.CI))`], { input: 'piped:', encoding: 'utf8', windowsHide: true })
  assert.equal(child.status, 0, child.stderr)
  assert.match(child.stdout, /piped:true/)
})

async function worker(flags = {}) {
  const f = await fixture({ version: 1, cloudflare: { targets: { api: { kind: 'worker', config: 'wrangler.toml', d1Database: 'db', secretsFile: 'secrets.env', secretNames: ['SESSION_SECRET'] } } } }, { env: 'staging', ...flags })
  await f.file('wrangler.toml', '')
  await f.file('secrets.env', 'SESSION_SECRET=synthetic-value')
  return f
}

test('migrate-d1 needs --yes when nobody can answer, and only --yes makes Wrangler answer', async () => {
  const unapproved = await worker(never)
  await assert.rejects(cloudflare(unapproved.ctx, 'migrate-d1'), /needs --yes/)
  assert.equal(unapproved.calls.length, 0)

  for (const [flags, ci] of [[{}, undefined], [{ yes: true }, 'true'], [{ ...never, yes: true }, 'true']]) {
    const f = await worker(flags)
    await cloudflare(f.ctx, 'migrate-d1')
    assert.equal(f.calls[0].env.CI, ci)
  }
  const planned = await worker({ ...never, 'dry-run': true })
  await cloudflare(planned.ctx, 'migrate-d1')

  const production = await worker({ ...never, yes: true, env: 'production' })
  await assert.rejects(cloudflare(production.ctx, 'migrate-d1'), /--allow-production/, '--yes is not production authorization')

  // --interactive with CI set means Wrangler would answer for the user, so it counts as nobody to ask.
  const asking = await worker({ interactive: true })
  operator(asking.ctx)
  assert.equal(unattended(asking.ctx, {}), false)
  assert.equal(unattended(asking.ctx, { CI: 'true' }), true)
  assert.equal(unattended(asking.ctx, { CI: 'false' }), false)
})

test('deploy-worker adds --strict when unattended without --yes', async () => {
  for (const [flags, strict, ci] of [[{}, false, undefined], [never, true, 'true'], [{ ...never, yes: true }, false, 'true'], [{ yes: true }, false, 'true']]) {
    const f = await worker(flags)
    await cloudflare(f.ctx, 'deploy-worker')
    assert.equal(f.calls[0].args.includes('--strict'), strict, JSON.stringify(flags))
    assert.equal(f.calls[0].env.CI, ci, JSON.stringify(flags))
  }
})

test('push-secrets does not let Wrangler create an unconfirmed Worker in an explicit mode', async () => {
  const missing = f => { f.ctx.runner = async step => { f.calls.push(step); if (step.args[1] === 'list') throw new Error('Check that the Worker exists failed'); return { stdout: '', stderr: '' } } }
  const verbs = f => f.calls.map(step => step.args[1])

  const legacy = await worker()
  await cloudflare(legacy.ctx, 'push-secrets')
  assert.deepEqual(verbs(legacy), ['bulk'])

  const existing = await worker(never)
  await cloudflare(existing.ctx, 'push-secrets')
  assert.deepEqual(verbs(existing), ['list', 'bulk'])
  assert.equal(existing.calls[0].capture, true)
  assert.equal(existing.calls[0].input, undefined, 'the check receives no secret values')

  const refused = await worker(never)
  missing(refused)
  await assert.rejects(cloudflare(refused.ctx, 'push-secrets'), /could not confirm that the Worker exists.*Nothing was uploaded/)
  assert.deepEqual(verbs(refused), ['list'])

  const approved = await worker({ ...never, yes: true })
  missing(approved)
  await cloudflare(approved.ctx, 'push-secrets')
  assert.deepEqual(verbs(approved), ['bulk'])

  for (const [answer, expected] of [['n', ['list']], ['y', ['list', 'bulk']]]) {
    const f = await worker({ interactive: true })
    missing(f)
    const questions = operator(f.ctx, answer)
    if (answer === 'y') await cloudflare(f.ctx, 'push-secrets')
    else await assert.rejects(cloudflare(f.ctx, 'push-secrets'), /Not confirmed/)
    assert.deepEqual(verbs(f), expected)
    assert.match(questions[0], /create a missing Worker/)
    assert.doesNotMatch(f.messages.join('\n') + questions.join('\n'), /synthetic-value/)
  }
})

test('--interactive asks for a missing confirmation, after checking production authorization', async () => {
  const config = { version: 1, hostinger: { targets: { api: { domain: 'api.example.com', username: 'account_example', envFile: 'absent.env' } } } }
  const message = /require --yes/

  const plain = await fixture(config, { env: 'staging' })
  operator(plain.ctx)
  await assert.rejects(hostinger(plain.ctx, 'setup', noNetwork), message)

  const quiet = await fixture(config, { env: 'staging', ...never })
  operator(quiet.ctx)
  await assert.rejects(hostinger(quiet.ctx, 'setup', noNetwork), message)

  const declined = await fixture(config, { env: 'staging', interactive: true })
  const questions = operator(declined.ctx, '')
  await assert.rejects(hostinger(declined.ctx, 'setup', noNetwork), /Not confirmed/)
  assert.match(questions[0], /api\.example\.com.*\[y\/N\]/)

  const accepted = await fixture(config, { env: 'staging', interactive: true })
  operator(accepted.ctx, 'Yes')
  // Past the question, the command continues to its own next requirement.
  await assert.rejects(hostinger(accepted.ctx, 'setup', noNetwork), /HOSTINGER_API_TOKEN/)

  const production = await fixture(config, { env: 'production', interactive: true })
  operator(production.ctx)
  await assert.rejects(hostinger(production.ctx, 'setup', noNetwork), /--allow-production/)

  const pages = await fixture({ version: 1, cloudflare: { targets: { web: { kind: 'pages', projectName: 'fixture' } } } }, { env: 'staging', interactive: true })
  const setup = operator(pages.ctx, 'n')
  await assert.rejects(cloudflare(pages.ctx, 'setup-pages', noNetwork), /Not confirmed/)
  assert.match(setup[0], /Pages project fixture/)

  const release = await fixture({ version: 1, cloudflare: { targets: { api: { kind: 'worker', config: 'wrangler.toml' } } } }, { env: 'staging', interactive: true, 'version-id': '00000000-0000-4000-8000-000000000001' })
  const promote = operator(release.ctx, 'n')
  await assert.rejects(cloudflare(release.ctx, 'promote', noNetwork), /Not confirmed/)
  assert.match(promote[0], /promote in staging.*000000000001/)
})

test('--interactive hosting reset takes typed names and never asks over a wrong flag', async () => {
  const config = { version: 1, hostinger: { targets: { api: { domain: 'api-stage.example.com', username: 'account_example', envFile: 'absent.env', databaseVariable: 'DATABASE_URL' } } }, cloudflare: { targets: { web: { kind: 'pages', projectName: 'example-stage' } } } }
  const reset = async (flags, ...answers) => {
    const f = await fixture(config, { env: 'staging', ...flags })
    const questions = operator(f.ctx, ...answers)
    const error = await hostingReset(f.ctx, noNetwork).then(() => undefined, caught => caught)
    return { error: error?.message ?? '', questions }
  }
  const flagsOnly = await reset({})
  assert.match(flagsOnly.error, /Reset requires --yes/)
  const wrongFlag = await reset({ interactive: true, 'confirm-host': 'other.example.com' })
  assert.match(wrongFlag.error, /Reset requires --yes/)
  assert.equal(wrongFlag.questions.length, 0)
  const wrongName = await reset({ interactive: true }, 'y')
  assert.match(wrongName.error, /Not confirmed/)
  assert.equal(wrongName.questions.length, 1)

  // Confirmed runs get as far as reading provider credentials, which this fixture does not have.
  const typed = await reset({ interactive: true }, 'api-stage.example.com', 'example-stage')
  assert.match(typed.error, /provider tokens/)
  assert.equal(typed.questions.length, 2)
  assert.match(typed.questions[0], /permanently deletes the website, its database.*Pages project/)
  const named = await reset({ interactive: true, 'confirm-host': 'api-stage.example.com', 'confirm-project': 'example-stage' }, 'n')
  assert.match(named.error, /Not confirmed/)
  assert.match(named.questions[0], /\[y\/N\]/)
})

test('non-interactive runs reject device choices, guided capture, deliver confirmation and typed hosts', async () => {
  const capacitor = { version: 1, capacitor: { platforms: ['android'] } }
  const live = await fixture(capacitor, { ...never, platform: 'android' })
  await assert.rejects(capacitorLive(live.ctx), /Pass --device/)
  assert.equal(live.calls.length, 0)
  const open = await fixture(capacitor, { ...never, action: 'open' })
  await assert.rejects(screenshots(open.ctx), /Pass --device/)
  assert.equal(open.calls.length, 0)
  const guided = await fixture(capacitor, { ...never, guided: true })
  await assert.rejects(screenshots(guided.ctx), /--guided asks/)
  assert.equal(guided.calls.length, 0)

  const listing = { version: 1, store: { root: 'store', locales: ['en-US'], iosId: 'app.fixture', appleKey: 'private/apple.json' } }
  const preview = await fixture(listing, { ...never, 'dry-run': true, platform: 'ios' })
  await assert.rejects(store(preview.ctx, 'run', ['ios', 'listing', 'confirm:true']), /confirm:true waits/)
  await store(preview.ctx, 'run', ['ios', 'listing', 'confirm:false'])

  const database = await fixture({ version: 1, prisma: { envFile: '.env.{env}' } }, { ...never, env: 'production', 'allow-production': true })
  await database.file('.env.production', 'DATABASE_URL=postgresql://user:secret@db.example.com/app')
  operator(database.ctx)
  await assert.rejects(prisma(database.ctx, 'migrate'), /--confirm-host db\.example\.com/)
  assert.equal(database.calls.length, 0)
})

async function extension(flags, manifest = {}, files = [], config = {}) {
  const f = await fixture({ version: 1, vscode: config }, flags)
  await f.file('package.json', JSON.stringify({ name: 'fixture', version: '1.0.0', ...manifest }))
  for (const name of files) await f.file(name, 'text')
  f.ctx.runner = async step => {
    f.calls.push(step)
    if (step.args[0] === 'package') await f.file('fixture-1.0.0.vsix', 'synthetic')
    return { stdout: '', stderr: '' }
  }
  return f
}

test('unattended VSIX packaging refuses what vsce would ask about, unless --yes accepts it', async () => {
  const refused = await extension(never, { activationEvents: ['*'] })
  await assert.rejects(vscode(refused.ctx, 'package'), /"repository".*"\*".*license.*--yes/)
  assert.equal(refused.calls.length, 0)

  const accepted = await extension({ ...never, yes: true }, { activationEvents: ['*'] })
  await vscode(accepted.ctx, 'package')
  for (const flag of ['--allow-missing-repository', '--allow-star-activation', '--skip-license']) assert.ok(accepted.calls[0].args.includes(flag))
  assert.equal(accepted.calls[0].input, 'n\n', 'any other question is answered no')

  for (const [manifest, files] of [[{ repository: 'https://example.com/repo' }, ['LICENSE.md']], [{ repository: 'x', license: 'SEE LICENSE IN terms.txt' }, ['terms.txt']], [{ vsce: { allowMissingRepository: true, skipLicense: true } }, []]]) {
    const clean = await extension(never, manifest, files)
    await vscode(clean.ctx, 'package')
    assert.ok(!clean.calls[0].args.includes('--skip-license'))
  }

  const plain = await extension({})
  await vscode(plain.ctx, 'package')
  assert.equal(plain.calls[0].input, undefined, 'without a mode vsce asks as before')
})

test('a refused publish leaves the version unchanged, and publishing answers no to a token question', async () => {
  const refused = await extension({ ...never, bump: 'patch' })
  await assert.rejects(vscode(refused.ctx, 'publish'), /vsce would ask/)
  assert.equal(refused.calls.length, 0, 'nothing ran, including the version bump')

  const published = await extension({ ...never, registry: 'marketplace' }, { repository: 'x' }, ['LICENSE'])
  await vscode(published.ctx, 'publish')
  assert.deepEqual(published.calls.map(step => [step.args[0], step.input]), [['package', 'n\n'], ['publish', 'n\n']])

  // A prepare hook may create the license file, so it is looked for after the hooks.
  const generated = await extension(never, { repository: 'x' }, [], { prepare: [['node', 'copy-license.mjs']] })
  const runner = generated.ctx.runner
  generated.ctx.runner = async step => { if (step.label === 'Project hook') await generated.file('LICENSE', 'text'); return runner(step) }
  await vscode(generated.ctx, 'package')
})

test('programmatic contexts reject conflicting modes', async () => {
  assert.throws(() => new Context(process.cwd(), { version: 1 }, { interactive: true, 'non-interactive': true }), /only one of/)
})
