/** Generation-scoped memoization and deduplication invariants for the profile resolver. */

import fs, {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  installRuntimeInterception,
  ResolutionRestartRequired,
  type RuntimeInterception,
} from '../src/profile-resolution/resolver.ts'
import type { RuntimeResolution } from '../src/profile.ts'

const roots: string[] = []
const registrations: RuntimeInterception[] = []

afterEach(() => {
  for (const registration of registrations.splice(0).reverse()) registration.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function file(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function pkg(dir: string, name: string, marker: number): string {
  file(join(dir, 'package.json'), JSON.stringify({
    name,
    version: `${String(marker)}.0.0`,
    type: 'module',
    exports: { '.': { import: './index.js', require: './index.cjs' }, './sub': './index.js' },
  }))
  file(join(dir, 'index.js'), `export const marker = ${String(marker)}\n`)
  file(join(dir, 'index.cjs'), `module.exports = { marker: ${String(marker)} }\n`)
  return join(dir, 'package.json')
}

function countRealpathCalls<T>(callback: () => T): { result: T; calls: Map<string, number> } {
  const original = fs.realpathSync
  const calls = new Map<string, number>()
  fs.realpathSync = new Proxy(original, {
    apply(target, receiver: unknown, args: unknown[]): unknown {
      const targetPath = String(args[0])
      calls.set(targetPath, (calls.get(targetPath) ?? 0) + 1)
      return Reflect.apply(target, receiver, args)
    },
  })
  syncBuiltinESMExports()
  try {
    return { result: callback(), calls }
  } finally {
    fs.realpathSync = original
    syncBuiltinESMExports()
  }
}

function createTempRoot(prefix: string): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(root)
  return root
}

describe('profile resolver memoization', { concurrent: false }, () => {
  it('deduplicates realpathSync across shared entry directories in compileResolution and replace', () => {
    const root = createTempRoot('dsh-resolver-memo-dedup-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'web')
    mkdirSync(profileDir, { recursive: true })
    const sharedInstallDir = join(root, 'store', 'shared-install')
    const sharedProfileDir = join(root, 'store', 'shared-profile')
    const sharedDeclarer = pkg(sharedInstallDir, '@memo/shared-install', 1)
    pkg(sharedProfileDir, '@memo/shared-profile', 2)
    const linkedDir = join(root, 'work', 'linked')
    mkdirSync(linkedDir, { recursive: true })

    const entries = [
      ...Array.from({ length: 10 }, (_, idx) => ({
        name: `@memo/install-${String(idx)}`,
        packageDir: sharedInstallDir,
        declarer: sharedDeclarer,
        version: '1.0.0',
        scope: 'installation' as const,
      })),
      ...Array.from({ length: 10 }, (_, idx) => ({
        name: `@memo/profile-${String(idx)}`,
        packageDir: sharedProfileDir,
        declarer: sharedDeclarer,
        version: '2.0.0',
        scope: 'profile' as const,
      })),
    ]
    const resolution: RuntimeResolution = {
      profilesDir,
      profileDir,
      localPackageNames: [],
      linkedRoots: [
        { name: 'linked-a', realPath: linkedDir },
        { name: 'linked-b', realPath: linkedDir },
      ],
      entries,
    }

    const compiled = countRealpathCalls(() => {
      const registration = installRuntimeInterception(resolution)
      registrations.push(registration)
      return registration
    })

    // Each distinct path is canonicalized at most once during compileResolution,
    // even when shared by 10 installation entries (which also populate installationPaths)
    // or 10 profile entries or duplicate linked roots.
    expect(compiled.calls.get(sharedInstallDir)).toBe(1)
    expect(compiled.calls.get(sharedProfileDir)).toBe(1)
    expect(compiled.calls.get(linkedDir)).toBe(1)
    expect(compiled.calls.get(profilesDir)).toBe(1)
    expect(compiled.calls.get(profileDir)).toBe(1)

    // Validation + compilation inside replace() shares a fresh per-replace canonical memo.
    const replaced = countRealpathCalls(() => {
      compiled.result.replace({
        ...resolution,
        entries: [
          ...entries,
          {
            name: '@memo/profile-added',
            packageDir: sharedProfileDir,
            declarer: sharedDeclarer,
            version: '2.0.0',
            scope: 'profile',
          },
        ],
      })
    })
    expect(replaced.calls.get(sharedInstallDir) ?? 0).toBeLessThanOrEqual(1)
    expect(replaced.calls.get(sharedProfileDir)).toBe(1)
    expect(replaced.calls.get(linkedDir) ?? 0).toBeLessThanOrEqual(1)
  })

  it('memoizes packageDir hits within a generation and drops caches atomically on replace', () => {
    const root = createTempRoot('dsh-resolver-memo-packagedir-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'web')
    file(join(profileDir, 'package.json'), JSON.stringify({ name: 'memo-profile', private: true }))
    const installDir = join(root, 'install', 'core')
    const installDeclarer = pkg(installDir, '@memo/core', 1)
    const profilePkgDir = join(root, 'bundle', 'feature')
    const profileDeclarer = pkg(profilePkgDir, '@memo/feature', 2)
    const outsideDir = join(root, 'outside')
    const outsidePkgDir = join(outsideDir, 'node_modules', 'outside-pkg')
    pkg(outsidePkgDir, 'outside-pkg', 3)

    const initial: RuntimeResolution = {
      profilesDir,
      profileDir,
      localPackageNames: [],
      linkedRoots: [],
      entries: [
        { name: '@memo/core', packageDir: installDir, declarer: installDeclarer, version: '1.0.0', scope: 'installation' },
        { name: '@memo/feature', packageDir: profilePkgDir, declarer: profileDeclarer, version: '2.0.0', scope: 'profile' },
      ],
    }
    const registration = installRuntimeInterception(initial)
    registrations.push(registration)

    const profileUrl = pathToFileURL(join(profileDir, 'entry.mjs')).href
    const outsideUrl = pathToFileURL(join(outsideDir, 'entry.mjs')).href

    // Repeated bare and subpath lookups return identical directories.
    for (let i = 0; i < 5; i += 1) {
      expect(registration.packageDir('@memo/core', profileUrl)).toBe(installDir)
      expect(registration.packageDir('@memo/core/sub', profileUrl)).toBe(installDir)
      expect(registration.packageDir('@memo/feature', profileUrl)).toBe(profilePkgDir)
      expect(registration.packageDir('outside-pkg', outsideUrl)).toBe(outsidePkgDir)
      expect(registration.packageDir('outside-pkg/sub', outsideUrl)).toBe(outsidePkgDir)
    }

    // Misses are never cached: a profile-local package installed later is observed immediately.
    expect(registration.packageDir('late-local', profileUrl)).toBeUndefined()
    const lateLocalDir = join(profileDir, 'node_modules', 'late-local')
    pkg(lateLocalDir, 'late-local', 4)
    expect(registration.packageDir('late-local', profileUrl)).toBe(lateLocalDir)

    // Removing a profile entry in a successor generation immediately clears the cached packageDir hit.
    const removed: RuntimeResolution = {
      ...initial,
      entries: initial.entries.filter(entry => entry.name !== '@memo/feature'),
    }
    registration.replace(removed)
    expect(registration.packageDir('@memo/feature', profileUrl)).toBeUndefined()
    expect(registration.packageDir('@memo/core', profileUrl)).toBe(installDir)

    // Re-adding the profile entry at a new directory is immediately reflected.
    const replacementDir = join(root, 'bundle-v2', 'feature')
    const replacementDeclarer = pkg(replacementDir, '@memo/feature', 5)
    registration.replace({
      ...removed,
      entries: [
        ...removed.entries,
        { name: '@memo/feature', packageDir: replacementDir, declarer: replacementDeclarer, version: '5.0.0', scope: 'profile' },
      ],
    })
    expect(registration.packageDir('@memo/feature', profileUrl)).toBe(replacementDir)
    expect(registration.packageDir('@memo/feature/sub', profileUrl)).toBe(replacementDir)
  })

  it('never masks symlink target moves across replace with a stale canonical cache', () => {
    const root = createTempRoot('dsh-resolver-memo-symlink-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'web')
    mkdirSync(profileDir, { recursive: true })
    const targetA = join(root, 'targets', 'a')
    const targetB = join(root, 'targets', 'b')
    pkg(targetA, 'moving-pkg', 1)
    pkg(targetB, 'moving-pkg', 2)

    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    const entryLink = join(root, 'links', 'moving-pkg')
    mkdirSync(dirname(entryLink), { recursive: true })
    symlinkSync(targetA, entryLink, linkType)

    const base: RuntimeResolution = {
      profilesDir,
      profileDir,
      localPackageNames: [],
      linkedRoots: [],
      entries: [{
        name: 'moving-pkg',
        packageDir: entryLink,
        declarer: join(entryLink, 'package.json'),
        version: '1.0.0',
        scope: 'profile',
      }],
    }
    const registration = installRuntimeInterception(base)
    registrations.push(registration)

    const profileUrl = pathToFileURL(join(profileDir, 'entry.mjs')).href
    expect(registration.packageDir('moving-pkg', profileUrl)).toBe(entryLink)

    // Retargeting the symlink keeping the same entryLink path must NOT hit generation 1's canonicalMemo.
    unlinkSync(entryLink)
    symlinkSync(targetB, entryLink, linkType)
    expect(() => { registration.replace(base) }).toThrow(ResolutionRestartRequired)

    // After removing the profile entry, a linked root move across replace() is also freshly observed and relocated.
    const outside = join(root, 'outside')
    const outsideLink = join(outside, 'node_modules', 'moving-pkg')
    mkdirSync(dirname(outsideLink), { recursive: true })
    symlinkSync(targetA, outsideLink, linkType)
    const outsideParent = join(outside, 'entry.cjs')
    file(outsideParent, '')
    const outsideRequire = createRequire(outsideParent)

    const linkedA: RuntimeResolution = {
      profilesDir,
      profileDir,
      localPackageNames: [],
      linkedRoots: [{ name: 'moving-pkg', realPath: targetA }],
      entries: [],
    }
    registration.replace(linkedA)
    expect(outsideRequire.resolve('moving-pkg')).toBe(join(targetA, 'index.cjs'))

    unlinkSync(outsideLink)
    symlinkSync(targetB, outsideLink, linkType)
    registration.replace({
      ...linkedA,
      linkedRoots: [{ name: 'moving-pkg', realPath: targetB }],
    })
    expect(outsideRequire.resolve('moving-pkg')).toBe(join(targetB, 'index.cjs'))
  })

  it('reuses directory-scoped self-reference and imports caches within a profile generation without staling linked manifests', () => {
    const root = createTempRoot('dsh-resolver-memo-dir-caches-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'web')
    const coreDir = join(root, 'install', 'core')
    const coreDeclarer = pkg(coreDir, '@memo/core', 1)
    file(join(profileDir, 'package.json'), JSON.stringify({
      name: 'memo-profile',
      private: true,
      exports: { '.': './index.cjs' },
      imports: { '#core': '@memo/core' },
    }))
    file(join(profileDir, 'index.cjs'), 'module.exports = { self: true }\n')

    const linkedDir = join(root, 'work', 'linked-plugin')
    const linkedLocalCore = join(linkedDir, 'node_modules', '@memo', 'core')
    pkg(linkedLocalCore, '@memo/core', 9)
    file(join(linkedDir, 'package.json'), JSON.stringify({
      name: 'linked-plugin',
      version: '1.0.0',
      peerDependencies: {},
    }))

    const registration = installRuntimeInterception({
      profilesDir,
      profileDir,
      localPackageNames: [],
      linkedRoots: [{ name: 'linked-plugin', realPath: linkedDir }],
      entries: [{
        name: '@memo/core',
        packageDir: coreDir,
        declarer: coreDeclarer,
        version: '1.0.0',
        scope: 'installation',
      }],
    })
    registrations.push(registration)

    // Two distinct importers in the same profile directory share self-ref and #imports behavior.
    const reqA = createRequire(join(profileDir, 'a.cjs'))
    const reqB = createRequire(join(profileDir, 'b.cjs'))
    expect(reqA.resolve('memo-profile')).toBe(join(profileDir, 'index.cjs'))
    expect(reqB.resolve('memo-profile')).toBe(join(profileDir, 'index.cjs'))
    expect(reqA.resolve('#core')).toBe(join(coreDir, 'index.cjs'))
    expect(reqB.resolve('#core')).toBe(join(coreDir, 'index.cjs'))

    // Linked plugin manifest edits remain live within the same generation.
    const linkedUrl = pathToFileURL(join(linkedDir, 'entry.mjs')).href
    expect(registration.packageDir('@memo/core', linkedUrl)).toBe(linkedLocalCore)
    file(join(linkedDir, 'package.json'), JSON.stringify({
      name: 'linked-plugin',
      version: '1.0.0',
      peerDependencies: { '@memo/core': '*' },
    }))
    expect(registration.packageDir('@memo/core', linkedUrl)).toBe(coreDir)
  })

  it('does not cache packageDir for unscoped importers so shadowing or deletion takes effect without replace', () => {
    const root = createTempRoot('dsh-resolver-memo-unscoped-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'web')
    mkdirSync(profileDir, { recursive: true })

    const outsideDir = join(root, 'outside')
    const appDir = join(outsideDir, 'app')
    mkdirSync(appDir, { recursive: true })
    const outerFooDir = join(outsideDir, 'node_modules', 'foo')
    pkg(outerFooDir, 'foo', 1)

    const registration = installRuntimeInterception({
      profilesDir,
      profileDir,
      localPackageNames: [],
      linkedRoots: [],
      entries: [],
    })
    registrations.push(registration)

    const outsideUrl = pathToFileURL(join(appDir, 'entry.mjs')).href
    expect(registration.packageDir('foo', outsideUrl)).toBe(outerFooDir)
    expect(registration.packageDir('foo/sub', outsideUrl)).toBe(outerFooDir)

    // Installing a closer shadowing package is observed immediately without replace().
    const closerFooDir = join(appDir, 'node_modules', 'foo')
    pkg(closerFooDir, 'foo', 2)
    expect(registration.packageDir('foo', outsideUrl)).toBe(closerFooDir)
    expect(registration.packageDir('foo/sub', outsideUrl)).toBe(closerFooDir)

    // Deleting both copies is also observed immediately without replace().
    rmSync(closerFooDir, { recursive: true, force: true })
    rmSync(outerFooDir, { recursive: true, force: true })
    expect(registration.packageDir('foo', outsideUrl)).toBeUndefined()
    expect(registration.packageDir('foo/sub', outsideUrl)).toBeUndefined()
  })

  it('does not cache ENOENT fallback in canonicalMemo so a later materialized symlink is observed', () => {
    const root = createTempRoot('dsh-resolver-memo-enoent-symlink-')
    const profilesDir = join(root, 'profiles')
    const profileDir = join(profilesDir, 'web')
    mkdirSync(profileDir, { recursive: true })

    const storeDir = join(root, 'store')
    const realBundleDir = join(storeDir, 'real-bundle')
    mkdirSync(realBundleDir, { recursive: true })
    const storePluginB = join(storeDir, 'node_modules', 'plugin-b')
    pkg(storePluginB, 'plugin-b', 2)

    const bundleLink = join(root, 'links', 'bundle-link')
    const registration = installRuntimeInterception({
      profilesDir,
      profileDir,
      localPackageNames: [],
      linkedRoots: [],
      entries: [],
      bundlePlugins: [
        { name: 'plugin-a', bundleDir: bundleLink },
        { name: 'plugin-b', bundleDir: bundleLink },
      ],
    })
    registrations.push(registration)

    const profileDirUrl = pathToFileURL(profileDir + sep).href
    // Trigger canonicalPath(bundleLink, canonicalMemo) while bundleLink does not exist yet.
    expect(registration.packageDir('plugin-a', profileDirUrl)).toBeUndefined()

    // Materialize bundleLink as a symlink to realBundleDir within the same generation.
    mkdirSync(dirname(bundleLink), { recursive: true })
    symlinkSync(realBundleDir, bundleLink, process.platform === 'win32' ? 'junction' : 'dir')

    // A subsequent lookup through the same bundleLink resolves through its real target (storeDir).
    expect(registration.packageDir('plugin-b', profileDirUrl)).toBe(storePluginB)
  })
})
