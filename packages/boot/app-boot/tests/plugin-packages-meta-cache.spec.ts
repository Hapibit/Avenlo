/** Generation-scoped metadata caching in PluginPackages and live readPluginMeta guarantees. */

import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readPluginMeta } from '../src/package-meta.ts'
import { PluginPackages } from '../src/profile-resolution/service.ts'
import type { RuntimeResolution } from '../src/profile.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  syncBuiltinESMExports()
  for (const context of contexts.splice(0).reverse()) await context.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function createMetaPackage(
  dir: string,
  name: string,
  options: {
    version?: string
    title?: string
    description?: string
    icon?: string
    includeMeta?: boolean
  } = {},
): string {
  const {
    version = '1.0.0',
    title = 'Plugin Title',
    description = 'Plugin description',
    icon,
    includeMeta = true,
  } = options
  const exportsMap: Record<string, string> = {
    '.': './index.js',
  }
  if (includeMeta) {
    exportsMap['./package.json'] = './package.json'
    exportsMap['./locale/*.json'] = './locale/*.json'
  }
  if (icon !== undefined) {
    exportsMap['./icon'] = './icon.svg'
  }
  const manifestPath = join(dir, 'package.json')
  writeFile(manifestPath, JSON.stringify({
    name,
    version,
    type: 'module',
    ...(includeMeta ? { description } : {}),
    ...(icon !== undefined ? { icon: './icon.svg' } : {}),
    exports: exportsMap,
  }))
  writeFile(join(dir, 'index.js'), 'throw new Error("metadata must not evaluate plugin entry")\n')
  if (includeMeta) {
    writeFile(join(dir, 'locale', 'en.json'), JSON.stringify({ meta: { title, description } }))
  }
  if (icon !== undefined) {
    writeFile(join(dir, 'icon.svg'), icon)
  }
  return manifestPath
}

function createTempRoot(prefix: string): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(root)
  return root
}

describe('PluginPackages.metaOf generation-scoped cache', () => {
  it('caches installed/profile package metadata, returns defensive clones, and skips disk reads on hit', async () => {
    const root = createTempRoot('dsh-meta-cache-hit-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'active')
    const pkgDir = join(root, 'store', 'cached-plugin')
    const declarer = createMetaPackage(pkgDir, 'cached-plugin', {
      title: 'Cached Title',
      description: 'Cached Description',
      icon: '<svg/>',
    })
    const emptyPkgDir = join(root, 'store', 'empty-plugin')
    const emptyDeclarer = createMetaPackage(emptyPkgDir, 'empty-plugin', { includeMeta: false })
    const parentFile = join(profileDir, 'entry.mjs')
    writeFile(parentFile, '')
    const parentURL = pathToFileURL(parentFile).href

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(PluginPackages, {
      resolution: {
        profilesDir,
        profileDir,
        localPackageNames: [],
        linkedRoots: [],
        entries: [
          { name: 'cached-plugin', packageDir: pkgDir, version: '1.0.0', declarer, scope: 'installation' },
          { name: 'empty-plugin', packageDir: emptyPkgDir, version: '1.0.0', declarer: emptyDeclarer, scope: 'profile' },
        ],
      },
    })

    const readSpy = vi.spyOn(fs, 'readFileSync')
    syncBuiltinESMExports()

    const first = ctx.pluginPackages.metaOf('cached-plugin', parentURL)
    expect(first).toEqual({
      title: { en: 'Cached Title' },
      description: { en: 'Cached Description' },
      icon: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`,
    })
    expect(readSpy).toHaveBeenCalled()

    // Mutate the returned object and nested locale maps to verify cache immutability.
    if (
      first === undefined
      || typeof first.title !== 'object'
      || first.title === null
      || typeof first.description !== 'object'
      || first.description === null
    ) {
      throw new Error('expected localized title and description maps')
    }
    const mutableTitle: Record<string, string> = first.title
    const mutableDescription: Record<string, string> = first.description
    mutableTitle.en = 'MUTATED TITLE'
    mutableDescription.en = 'MUTATED DESCRIPTION'

    readSpy.mockClear()
    const second = ctx.pluginPackages.metaOf('cached-plugin', parentURL)
    expect(readSpy).not.toHaveBeenCalled()
    expect(second).toEqual({
      title: { en: 'Cached Title' },
      description: { en: 'Cached Description' },
      icon: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`,
    })
    expect(second).not.toBe(first)
    expect(second?.title).not.toBe(first?.title)
    expect(second?.description).not.toBe(first?.description)

    // Absent metadata for an existing package is also cached for the active generation.
    expect(ctx.pluginPackages.metaOf('empty-plugin', parentURL)).toBeUndefined()
    readSpy.mockClear()
    expect(ctx.pluginPackages.metaOf('empty-plugin', parentURL)).toBeUndefined()
    expect(readSpy).not.toHaveBeenCalled()
  })

  it('isolates cache entries per parentURL and enforces bounded LRU capacity', async () => {
    const root = createTempRoot('dsh-meta-cache-bounds-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'active')
    const pkgDir = join(root, 'store', 'bounded-plugin')
    const declarer = createMetaPackage(pkgDir, 'bounded-plugin', { title: 'Profile Copy' })
    const outsideDir = join(root, 'outside')
    const outsidePkg = join(outsideDir, 'node_modules', 'bounded-plugin')
    createMetaPackage(outsidePkg, 'bounded-plugin', { title: 'Outside Copy' })
    const profileParent = pathToFileURL(join(profileDir, 'entry.mjs')).href
    const outsideParent = pathToFileURL(join(outsideDir, 'entry.mjs')).href

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(PluginPackages, {
      resolution: {
        profilesDir,
        profileDir,
        localPackageNames: [],
        linkedRoots: [],
        entries: [{ name: 'bounded-plugin', packageDir: pkgDir, version: '1.0.0', declarer, scope: 'profile' }],
      },
    })

    expect(ctx.pluginPackages.metaOf('bounded-plugin', profileParent)?.title).toEqual({ en: 'Profile Copy' })
    expect(ctx.pluginPackages.metaOf('bounded-plugin', outsideParent)?.title).toEqual({ en: 'Outside Copy' })
    // Unscoped outsideParent stays live (uncached) while profileParent stays isolated and cached.
    writeFile(join(outsidePkg, 'locale', 'en.json'), JSON.stringify({ meta: { title: 'Outside Copy Updated' } }))
    expect(ctx.pluginPackages.metaOf('bounded-plugin', outsideParent)?.title).toEqual({ en: 'Outside Copy Updated' })
    expect(ctx.pluginPackages.metaOf('bounded-plugin', profileParent)?.title).toEqual({ en: 'Profile Copy' })

    // Fill beyond the 512-entry LRU bound to verify eviction does not fail or leak unboundedly.
    for (let i = 0; i < 550; i += 1) {
      const syntheticParent = pathToFileURL(join(profileDir, `caller-${String(i)}.mjs`)).href
      expect(ctx.pluginPackages.metaOf('bounded-plugin', syntheticParent)?.title).toEqual({ en: 'Profile Copy' })
    }
    expect(ctx.pluginPackages.metaOf('bounded-plugin', profileParent)?.title).toEqual({ en: 'Profile Copy' })
  })

  it('invalidates cache immediately on replace() when removing or repointing a profile package', async () => {
    const root = createTempRoot('dsh-meta-cache-replace-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'active')
    const v1Dir = join(root, 'store', 'v1', 'swappable-plugin')
    const v2Dir = join(root, 'store', 'v2', 'swappable-plugin')
    const v1Declarer = createMetaPackage(v1Dir, 'swappable-plugin', { version: '1.0.0', title: 'Version 1' })
    const v2Declarer = createMetaPackage(v2Dir, 'swappable-plugin', { version: '2.0.0', title: 'Version 2' })
    const parentFile = join(profileDir, 'entry.mjs')
    writeFile(parentFile, '')
    const parentURL = pathToFileURL(parentFile).href

    const gen1: RuntimeResolution = {
      profilesDir,
      profileDir,
      localPackageNames: [],
      linkedRoots: [],
      entries: [{ name: 'swappable-plugin', packageDir: v1Dir, version: '1.0.0', declarer: v1Declarer, scope: 'profile' }],
    }
    const genRemoved: RuntimeResolution = {
      ...gen1,
      entries: [],
    }
    const gen2: RuntimeResolution = {
      ...gen1,
      entries: [{ name: 'swappable-plugin', packageDir: v2Dir, version: '2.0.0', declarer: v2Declarer, scope: 'profile' }],
    }

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(PluginPackages, { resolution: gen1 })

    // Populate cache from v1.
    expect(ctx.pluginPackages.metaOf('swappable-plugin', parentURL)?.title).toEqual({ en: 'Version 1' })

    // Removing the profile package immediately returns undefined even while v1 stays unmodified on disk.
    ctx.pluginPackages.replace(genRemoved)
    expect(ctx.pluginPackages.metaOf('swappable-plugin', parentURL)).toBeUndefined()

    // Repointing the package to v2 immediately returns v2 metadata while v1 remains unmodified on disk.
    ctx.pluginPackages.replace(gen2)
    expect(ctx.pluginPackages.metaOf('swappable-plugin', parentURL)?.title).toEqual({ en: 'Version 2' })

    // Also verify direct v1 -> removed -> v2 transition without intermediate reads invalidates v1.
    ctx.pluginPackages.replace(genRemoved)
    ctx.pluginPackages.replace(gen1)
    expect(ctx.pluginPackages.metaOf('swappable-plugin', parentURL)?.title).toEqual({ en: 'Version 1' })
    ctx.pluginPackages.replace(genRemoved)
    ctx.pluginPackages.replace(gen2)
    expect(ctx.pluginPackages.metaOf('swappable-plugin', parentURL)?.title).toEqual({ en: 'Version 2' })
  })

  it('never caches packages under linkedRoots or lookups from importers under linkedRoots', async () => {
    const root = createTempRoot('dsh-meta-cache-linked-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'active')
    const linkedDir = join(root, 'workspace', 'linked-plugin')
    createMetaPackage(linkedDir, 'linked-plugin', { title: 'Linked-1' })

    // Link profileDir/node_modules/linked-plugin -> workspace/linked-plugin.
    mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
    symlinkSync(linkedDir, join(profileDir, 'node_modules', 'linked-plugin'), 'junction')

    // Dependency nested inside the linked workspace, read by an importer inside linkedDir.
    const nestedDepDir = join(linkedDir, 'node_modules', 'linked-dep')
    createMetaPackage(nestedDepDir, 'linked-dep', { title: 'Nested-1' })

    const profileParentFile = join(profileDir, 'entry.mjs')
    writeFile(profileParentFile, '')
    const profileParentURL = pathToFileURL(profileParentFile).href

    const linkedImporterFile = join(linkedDir, 'entry.mjs')
    writeFile(linkedImporterFile, '')
    const linkedImporterURL = pathToFileURL(linkedImporterFile).href

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(PluginPackages, {
      resolution: {
        profilesDir,
        profileDir,
        localPackageNames: ['linked-plugin'],
        linkedRoots: [{ name: 'linked-plugin', realPath: linkedDir }],
        entries: [],
      },
    })

    // 1. Target package is under linkedRoots (reached via profile symlink).
    expect(ctx.pluginPackages.metaOf('linked-plugin', profileParentURL)?.title).toEqual({ en: 'Linked-1' })
    writeFile(join(linkedDir, 'locale', 'en.json'), JSON.stringify({ meta: { title: 'Linked-2' } }))
    expect(ctx.pluginPackages.metaOf('linked-plugin', profileParentURL)?.title).toEqual({ en: 'Linked-2' })

    // 2. Importer is under linkedRoots.
    expect(ctx.pluginPackages.metaOf('linked-dep', linkedImporterURL)?.title).toEqual({ en: 'Nested-1' })
    writeFile(join(nestedDepDir, 'locale', 'en.json'), JSON.stringify({ meta: { title: 'Nested-2' } }))
    expect(ctx.pluginPackages.metaOf('linked-dep', linkedImporterURL)?.title).toEqual({ en: 'Nested-2' })
  })

  it('never caches when PluginPackages runs without an installed resolution', async () => {
    const root = createTempRoot('dsh-meta-cache-bare-')
    const pkgDir = join(root, 'node_modules', 'bare-plugin')
    createMetaPackage(pkgDir, 'bare-plugin', { title: 'Bare-1' })
    const parentURL = pathToFileURL(join(root, 'entry.mjs')).href

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(PluginPackages)

    expect(ctx.pluginPackages.metaOf('bare-plugin', parentURL)?.title).toEqual({ en: 'Bare-1' })
    writeFile(join(pkgDir, 'locale', 'en.json'), JSON.stringify({ meta: { title: 'Bare-2' } }))
    expect(ctx.pluginPackages.metaOf('bare-plugin', parentURL)?.title).toEqual({ en: 'Bare-2' })
  })

  it('never caches error diagnostics and recovers immediately once fixed', async () => {
    const root = createTempRoot('dsh-meta-cache-error-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'active')
    const pkgDir = join(root, 'store', 'flaky-plugin')
    const declarer = createMetaPackage(pkgDir, 'flaky-plugin', { title: 'Healthy' })
    writeFile(join(pkgDir, 'locale', 'en.json'), '{broken json')
    const parentFile = join(profileDir, 'entry.mjs')
    writeFile(parentFile, '')
    const parentURL = pathToFileURL(parentFile).href

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(PluginPackages, {
      resolution: {
        profilesDir,
        profileDir,
        localPackageNames: [],
        linkedRoots: [],
        entries: [{ name: 'flaky-plugin', packageDir: pkgDir, version: '1.0.0', declarer, scope: 'profile' }],
      },
    })

    const failed = ctx.pluginPackages.metaOf('flaky-plugin', parentURL)
    expect(failed?.error).toContain('flaky-plugin')

    // Fix the locale file; because errors are never cached, recovery is immediate without replace().
    writeFile(join(pkgDir, 'locale', 'en.json'), JSON.stringify({ meta: { title: 'Recovered' } }))
    expect(ctx.pluginPackages.metaOf('flaky-plugin', parentURL)).toEqual({
      title: { en: 'Recovered' },
      description: 'Plugin description',
    })
  })

  it('clears cached metadata on dispose and reverts to live reads', async () => {
    const root = createTempRoot('dsh-meta-cache-dispose-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'active')
    const pkgDir = join(root, 'node_modules', 'disposable-plugin')
    const declarer = createMetaPackage(pkgDir, 'disposable-plugin', { title: 'Before-1' })
    const parentFile = join(profileDir, 'entry.mjs')
    writeFile(parentFile, '')
    const parentURL = pathToFileURL(parentFile).href

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(PluginPackages, {
      resolution: {
        profilesDir,
        profileDir,
        localPackageNames: [],
        linkedRoots: [],
        entries: [{ name: 'disposable-plugin', packageDir: pkgDir, version: '1.0.0', declarer, scope: 'installation' }],
      },
    })
    const service = ctx.pluginPackages
    expect(service.metaOf('disposable-plugin', parentURL)?.title).toEqual({ en: 'Before-1' })

    // Disk edits while active remain hidden behind the generation cache until dispose().
    writeFile(join(pkgDir, 'locale', 'en.json'), JSON.stringify({ meta: { title: 'Before-2' } }))
    expect(service.metaOf('disposable-plugin', parentURL)?.title).toEqual({ en: 'Before-1' })

    await ctx.fiber.dispose()
    contexts.pop()

    expect(service.metaOf('disposable-plugin', parentURL)?.title).toEqual({ en: 'Before-2' })
  })

  it('never caches unscoped outsideUrl importers across edits, closer shadowing, and deletions', async () => {
    const root = createTempRoot('dsh-meta-cache-unscoped-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'active')
    const outsideRoot = join(root, 'outside')
    const outsideNested = join(outsideRoot, 'nested')
    const outsidePkg = join(outsideRoot, 'node_modules', 'shared-plugin')
    const declarer = createMetaPackage(outsidePkg, 'shared-plugin', { title: 'Outside-1' })
    const outsideParentFile = join(outsideNested, 'entry.mjs')
    writeFile(outsideParentFile, '')
    const outsideParentURL = pathToFileURL(outsideParentFile).href

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(PluginPackages, {
      resolution: {
        profilesDir,
        profileDir,
        localPackageNames: [],
        linkedRoots: [],
        entries: [{ name: 'shared-plugin', packageDir: outsidePkg, version: '1.0.0', declarer, scope: 'installation' }],
      },
    })

    // 1. Initial lookup from an unscoped importer outside profilesDir (never admitted to metaCache).
    expect(ctx.pluginPackages.metaOf('shared-plugin', outsideParentURL)?.title).toEqual({ en: 'Outside-1' })

    const readSpy = vi.spyOn(fs, 'readFileSync')
    syncBuiltinESMExports()
    expect(ctx.pluginPackages.metaOf('shared-plugin', outsideParentURL)?.title).toEqual({ en: 'Outside-1' })
    expect(readSpy).toHaveBeenCalled()

    // 2. In-place edits must be observed immediately without replace().
    writeFile(join(outsidePkg, 'locale', 'en.json'), JSON.stringify({ meta: { title: 'Outside-2' } }))
    expect(ctx.pluginPackages.metaOf('shared-plugin', outsideParentURL)?.title).toEqual({ en: 'Outside-2' })

    // 3. Closer shadowing: absent lookup is never cached as undefined, and a closer package shadows immediately.
    expect(ctx.pluginPackages.metaOf('shadowed-plugin', outsideParentURL)).toBeUndefined()
    const closerNewPkg = join(outsideNested, 'node_modules', 'shadowed-plugin')
    createMetaPackage(closerNewPkg, 'shadowed-plugin', { title: 'Closer-Added' })
    expect(ctx.pluginPackages.metaOf('shadowed-plugin', outsideParentURL)?.title).toEqual({ en: 'Closer-Added' })

    const closerSharedPkg = join(outsideNested, 'node_modules', 'shared-plugin')
    createMetaPackage(closerSharedPkg, 'shared-plugin', { title: 'Closer-Shadow' })
    const siblingOutsideParentURL = pathToFileURL(join(outsideNested, 'sibling.mjs')).href
    expect(ctx.pluginPackages.metaOf('shared-plugin', siblingOutsideParentURL)?.title).toEqual({ en: 'Closer-Shadow' })

    // 4. Deletions match live readPluginMeta immediately without returning stale cached metadata.
    rmSync(closerSharedPkg, { recursive: true, force: true })
    rmSync(outsidePkg, { recursive: true, force: true })
    const deletedMeta = ctx.pluginPackages.metaOf('shared-plugin', outsideParentURL)
    expect(deletedMeta).toEqual(readPluginMeta('shared-plugin', outsideParentURL))
    expect(deletedMeta?.error).toContain('ENOENT')
    expect(ctx.pluginPackages.metaOf('shared-plugin', pathToFileURL(join(outsideNested, 'after-delete.mjs')).href)).toBeUndefined()
  })

  it('never caches native-after-interception ancestor packages outside resolution.entries', async () => {
    const root = createTempRoot('dsh-meta-cache-ancestor-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'active')
    const ancestorPkg = join(root, 'node_modules', 'ancestor-plugin')
    createMetaPackage(ancestorPkg, 'ancestor-plugin', { title: 'Ancestor-1' })
    const managedPkg = join(root, 'store', 'managed-plugin')
    const managedDeclarer = createMetaPackage(managedPkg, 'managed-plugin', { title: 'Managed-1' })
    const parentFile = join(profileDir, 'entry.mjs')
    writeFile(parentFile, '')
    const parentURL = pathToFileURL(parentFile).href

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(PluginPackages, {
      resolution: {
        profilesDir,
        profileDir,
        localPackageNames: [],
        linkedRoots: [],
        entries: [{ name: 'managed-plugin', packageDir: managedPkg, version: '1.0.0', declarer: managedDeclarer, scope: 'profile' }],
      },
    })

    expect(ctx.pluginPackages.metaOf('ancestor-plugin', parentURL)?.title).toEqual({ en: 'Ancestor-1' })

    const readSpy = vi.spyOn(fs, 'readFileSync')
    syncBuiltinESMExports()
    expect(ctx.pluginPackages.metaOf('ancestor-plugin', parentURL)?.title).toEqual({ en: 'Ancestor-1' })
    expect(readSpy).toHaveBeenCalled()

    // Editing the unmanaged ancestor package above profilesDir must be visible immediately without replace().
    writeFile(join(ancestorPkg, 'locale', 'en.json'), JSON.stringify({ meta: { title: 'Ancestor-2' } }))
    expect(ctx.pluginPackages.metaOf('ancestor-plugin', parentURL)?.title).toEqual({ en: 'Ancestor-2' })

    // Removing the unmanaged ancestor package matches live readPluginMeta immediately without stale cache hits.
    rmSync(ancestorPkg, { recursive: true, force: true })
    const deletedMeta = ctx.pluginPackages.metaOf('ancestor-plugin', parentURL)
    expect(deletedMeta).toEqual(readPluginMeta('ancestor-plugin', parentURL))
    expect(deletedMeta?.error).toContain('ENOENT')
  })

  it('never caches a virtual non-existent parentURL inside a symlink pointing to linkedRoots', async () => {
    const root = createTempRoot('dsh-meta-cache-virtual-linked-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'active')
    const linkedDir = join(root, 'workspace', 'linked-plugin')
    createMetaPackage(linkedDir, 'linked-plugin', { title: 'Linked-Root' })
    const managedPeerDir = join(root, 'store', 'managed-peer')
    const managedPeerDeclarer = createMetaPackage(managedPeerDir, 'managed-peer', { title: 'Peer-1' })

    mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
    symlinkSync(linkedDir, join(profileDir, 'node_modules', 'linked-plugin'), 'junction')

    // Synthetic non-existent file nested below the profile symlink targeting linkedRoots.
    const virtualParentURL = pathToFileURL(
      join(profileDir, 'node_modules', 'linked-plugin', 'nested', 'virtual-entry.mjs'),
    ).href

    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(PluginPackages, {
      resolution: {
        profilesDir,
        profileDir,
        localPackageNames: ['linked-plugin'],
        linkedRoots: [{ name: 'linked-plugin', realPath: linkedDir }],
        entries: [
          { name: 'managed-peer', packageDir: managedPeerDir, version: '1.0.0', declarer: managedPeerDeclarer, scope: 'profile' },
        ],
      },
    })

    expect(ctx.pluginPackages.metaOf('managed-peer', virtualParentURL)?.title).toEqual({ en: 'Peer-1' })
    writeFile(join(managedPeerDir, 'locale', 'en.json'), JSON.stringify({ meta: { title: 'Peer-2' } }))
    expect(ctx.pluginPackages.metaOf('managed-peer', virtualParentURL)?.title).toEqual({ en: 'Peer-2' })
  })
})

describe('readPluginMeta direct stateless live behavior', () => {
  it('immediately observes same-length overwrites and icon symlink escape replacements', () => {
    const root = createTempRoot('dsh-meta-direct-live-')
    const pkgDir = join(root, 'node_modules', 'live-plugin')
    createMetaPackage(pkgDir, 'live-plugin', { title: 'Title-A', icon: '<svg/>' })
    const parentURL = pathToFileURL(join(root, 'entry.mjs')).href

    // 1. Same-length overwrite must be observed immediately (even within a single NTFS timestamp tick).
    expect(readPluginMeta('live-plugin', parentURL)?.title).toEqual({ en: 'Title-A' })
    writeFile(join(pkgDir, 'locale', 'en.json'), JSON.stringify({ meta: { title: 'Title-B', description: 'Plugin description' } }))
    expect(readPluginMeta('live-plugin', parentURL)?.title).toEqual({ en: 'Title-B' })

    // 2. Replacing a valid icon with a symlink pointing outside the manifest directory must be rejected immediately.
    expect(readPluginMeta('live-plugin', parentURL)?.icon).toBe(
      `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`,
    )
    const outsideIcon = join(root, 'outside', 'secret.svg')
    writeFile(outsideIcon, '<svg/>')
    unlinkSync(join(pkgDir, 'icon.svg'))
    symlinkSync(outsideIcon, join(pkgDir, 'icon.svg'), 'file')

    const escaped = readPluginMeta('live-plugin', parentURL)
    expect(escaped?.icon).toBeUndefined()
    expect(escaped?.error).toContain('icon must remain inside its manifest directory')
  })
})
