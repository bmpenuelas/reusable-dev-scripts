import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { archiveDirectory } from './files.js'
import { unattended } from './interaction.js'
import { bumpNpmVersion, type UndoBump } from './npm-version.js'
import { inside, outputPath, requireValue, writeChanged } from './runtime.js'
import type { Context } from './context.js'

// What `vsce package` stops to ask about. It answers "yes" by itself when its output is not a terminal, so rds has to look first.
async function packagingWarnings(root: string, license: boolean): Promise<string[]> {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const allowed = manifest.vsce ?? {}, found: string[] = []
  if (!manifest.repository && !allowed.allowMissingRepository) found.push('a missing "repository" field')
  if (Array.isArray(manifest.activationEvents) && manifest.activationEvents.includes('*') && !allowed.allowStarActivation) found.push('the "*" activation event')
  if (license && !allowed.skipLicense) {
    const named = /^SEE LICENSE IN (.+)$/u.exec(typeof manifest.license === 'string' ? manifest.license : '')?.[1]
    if (named ? !existsSync(inside(root, named)) : !(await readdir(root)).some(name => /^licen[cs]e(?:\.(?:md|txt))?$/iu.test(name))) found.push('a missing license file')
  }
  return found
}

export async function vscode(ctx: Context, action: string) {
  const config = ctx.section('vscode'), root = ctx.moduleRoot('vscode')
  const registry = ctx.choice('registry', ['marketplace', 'openvsx', 'all'], 'all')
  const approved = ctx.boolean('yes'), alone = unattended(ctx)
  const checkWarnings = async (license: boolean) => {
    if (!alone || approved || ctx.dryRun) return
    const found = await packagingWarnings(root, license)
    requireValue(!found.length, `vsce would ask about ${found.join(', ')}; fix the extension, or pass --yes to accept these warnings`)
  }
  // If vsce still asks something (such as a missing token), this answers "no" instead of leaving it waiting.
  const refuse = alone ? { input: 'n\n' } : {}
  if (action === 'publish') await ctx.guard(root)
  // Before any version bump. A prepare hook may create the license file, so with hooks that one is checked only afterwards.
  await checkWarnings(!config.prepare?.length)
  let undo: UndoBump | undefined, accepted = false
  try {
    if (action === 'publish') {
      const bump = ctx.string('bump')
      if (bump) {
        requireValue(['patch', 'minor', 'major'].includes(bump), 'Invalid extension version bump')
        undo = await bumpNpmVersion(ctx, join(root, 'package.json'), bump, 'Bump extension version')
      }
    }
    await ctx.hooks(config.prepare, root)
    await checkWarnings(true)
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    requireValue(typeof manifest.name === 'string' && typeof manifest.version === 'string' && /^[\w.-]+$/u.test(manifest.name) && /^[\w.+-]+$/u.test(manifest.version), 'Invalid extension name/version')
    const path = outputPath(root, ctx.string('output', config.output ?? '{name}-{version}.vsix').replaceAll('{name}', manifest.name).replaceAll('{version}', manifest.version))
    // vsce does not create the directory of --out.
    if (!ctx.dryRun) await mkdir(dirname(path), { recursive: true })
    const args = ['package', '--out', path]
    if (config.noDependencies || ctx.boolean('no-dependencies')) args.push('--no-dependencies')
    if (approved) args.push('--allow-missing-repository', '--allow-star-activation', '--skip-license')
    await ctx.run('vsce', args, { cwd: root, label: 'Package one VSIX', ...refuse })
    requireValue(ctx.dryRun || existsSync(path), 'VSCE did not produce the configured VSIX')
    if (action === 'publish') {
      if (registry !== 'openvsx') { await ctx.run('vsce', ['publish', '--packagePath', path], { cwd: root, label: 'Publish VSIX to Marketplace', ...refuse }); accepted = !ctx.dryRun }
      if (registry !== 'marketplace') await ctx.run('ovsx', ['publish', path], { cwd: root, label: 'Publish same VSIX to Open VSX' })
    }
  } catch (error) {
    if (undo) {
      // Once the Marketplace took the version, going back would make a re-run fail with "already published".
      if (accepted) ctx.log('[rds] The Marketplace already has this version, so the bumped version stays. Publish the other registry without --bump to finish.')
      else { await undo(); ctx.log('[rds] The publish failed, so package.json and the npm lockfiles were restored to their previous version') }
    }
    throw error
  }
}
export async function browserPackage(ctx: Context) {
  const config = ctx.section('browser'), root = ctx.moduleRoot('browser')
  requireValue(typeof config.directory === 'string' && typeof config.output === 'string', 'Configure browser directory and output')
  const directory = inside(root, config.directory), output = outputPath(root, ctx.string('output', config.output))
  requireValue(!output.startsWith(directory + '/') && !output.startsWith(directory + '\\') && output !== directory, 'Archive output must be outside its input directory')
  await ctx.hooks(config.prepare, root)
  if (!ctx.dryRun) {
    const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
    requireValue(manifest.manifest_version === 2 || manifest.manifest_version === 3, 'Browser manifest must be version 2 or 3')
    await writeChanged(output, await archiveDirectory(root, config.directory))
  }
  ctx.log(`${ctx.dryRun ? '[plan]' : '[rds]'} Browser extension ZIP: ${output}`)
}
