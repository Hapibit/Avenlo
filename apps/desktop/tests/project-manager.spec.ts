import { afterEach, describe, expect, it, vi } from 'vitest'

const fsControl = vi.hoisted(() => ({
  linkSyncImpl: undefined as ((
    actual: typeof import('node:fs').linkSync,
    ...args: Parameters<typeof import('node:fs').linkSync>
  ) => ReturnType<typeof import('node:fs').linkSync>) | undefined,
  renameSyncImpl: undefined as ((
    actual: typeof import('node:fs').renameSync,
    ...args: Parameters<typeof import('node:fs').renameSync>
  ) => ReturnType<typeof import('node:fs').renameSync>) | undefined,
  openSyncImpl: undefined as ((
    actual: typeof import('node:fs').openSync,
    ...args: Parameters<typeof import('node:fs').openSync>
  ) => ReturnType<typeof import('node:fs').openSync>) | undefined,
  writeSyncImpl: undefined as ((
    actual: typeof import('node:fs').writeSync,
    ...args: Parameters<typeof import('node:fs').writeSync>
  ) => ReturnType<typeof import('node:fs').writeSync>) | undefined,
  fsyncSyncImpl: undefined as ((
    actual: typeof import('node:fs').fsyncSync,
    ...args: Parameters<typeof import('node:fs').fsyncSync>
  ) => ReturnType<typeof import('node:fs').fsyncSync>) | undefined,
  closeSyncImpl: undefined as ((
    actual: typeof import('node:fs').closeSync,
    ...args: Parameters<typeof import('node:fs').closeSync>
  ) => ReturnType<typeof import('node:fs').closeSync>) | undefined,
  readFileSyncImpl: undefined as ((
    actual: typeof import('node:fs').readFileSync,
    ...args: Parameters<typeof import('node:fs').readFileSync>
  ) => ReturnType<typeof import('node:fs').readFileSync>) | undefined,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    linkSync(...args: Parameters<typeof actual.linkSync>): void {
      if (fsControl.linkSyncImpl !== undefined) {
        fsControl.linkSyncImpl(actual.linkSync, ...args)
        return
      }
      actual.linkSync(...args)
    },
    renameSync(...args: Parameters<typeof actual.renameSync>): void {
      if (fsControl.renameSyncImpl !== undefined) {
        fsControl.renameSyncImpl(actual.renameSync, ...args)
        return
      }
      actual.renameSync(...args)
    },
    openSync(...args: Parameters<typeof actual.openSync>): ReturnType<typeof actual.openSync> {
      if (fsControl.openSyncImpl !== undefined) return fsControl.openSyncImpl(actual.openSync, ...args)
      return actual.openSync(...args)
    },
    writeSync(...args: Parameters<typeof actual.writeSync>): ReturnType<typeof actual.writeSync> {
      if (fsControl.writeSyncImpl !== undefined) return fsControl.writeSyncImpl(actual.writeSync, ...args)
      return actual.writeSync(...args)
    },
    fsyncSync(...args: Parameters<typeof actual.fsyncSync>): void {
      if (fsControl.fsyncSyncImpl !== undefined) {
        fsControl.fsyncSyncImpl(actual.fsyncSync, ...args)
        return
      }
      actual.fsyncSync(...args)
    },
    closeSync(...args: Parameters<typeof actual.closeSync>): void {
      if (fsControl.closeSyncImpl !== undefined) {
        fsControl.closeSyncImpl(actual.closeSync, ...args)
        return
      }
      actual.closeSync(...args)
    },
    readFileSync(...args: Parameters<typeof actual.readFileSync>): ReturnType<typeof actual.readFileSync> {
      if (fsControl.readFileSyncImpl !== undefined) return fsControl.readFileSyncImpl(actual.readFileSync, ...args)
      return actual.readFileSync(...args)
    },
  }
})

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveDesktopPaths } from '../src/paths.ts'
import { DesktopProjectManager } from '../src/project-manager.ts'
import { composeEntries, loadProfileDirectory, readProfileManifest, readProfilePlugins } from '@deepseek-ai/dsh-app-boot'
import { runtimeFixture } from './runtime-fixture.ts'

const roots: string[] = []
function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-test-'))
  roots.push(root)
  return root
}
function seedPlugin(manager: DesktopProjectManager): void {
  const path = join(manager.paths.profile, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
    dependencies: Record<string, string>
    dsh: { profile: { bundles: string[] } }
  }
  manifest.dependencies.plugin = '1.0.0'
  manifest.dsh.profile.bundles.push('plugin')
  writeFileSync(path, JSON.stringify(manifest))
  const directory = join(manager.paths.profile, 'node_modules/plugin')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'plugin', version: '1.0.0', dsh: { bundle: { patch: 'bundle.yml' } } }))
  writeFileSync(join(directory, 'bundle.yml'), '[]\n')
}
function plugins(manager: DesktopProjectManager) {
  return readProfilePlugins({ binName: 'dsh', profileDir: manager.paths.profile,
    installAnchor: join(manager.runtime.dsh, 'node_modules/@deepseek-ai/dsh/package.json') }).dependencies
    .map(({ name, version, enabled }) => ({ name, version, enabled }))
}
function setup(): { root: string; manager: DesktopProjectManager } {
  const root = temporaryRoot()
  const dsh = join(root, 'resources', 'dsh')
  runtimeFixture(dsh)
  return { root, manager: new DesktopProjectManager(resolveDesktopPaths(join(root, '.dsh')), { dsh }) }
}
afterEach(() => {
  fsControl.linkSyncImpl = undefined
  fsControl.renameSyncImpl = undefined
  fsControl.openSyncImpl = undefined
  fsControl.writeSyncImpl = undefined
  fsControl.fsyncSyncImpl = undefined
  fsControl.closeSyncImpl = undefined
  fsControl.readFileSyncImpl = undefined
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('desktop external plugin profile', () => {
  it('preserves installed packages, profile state, and the lockfile when preparing a launch', async () => {
    const { manager } = setup()
    await manager.applyRelease()
    seedPlugin(manager)
    const profile = manager.paths.profile
    const name = '@deepseek-ai/dsh-web-app'
    const path = join(profile, 'node_modules', name)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
    const manifestPath = join(profile, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies: Record<string, string> }
    manifest.dependencies[name] = '1.0.0'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    writeFileSync(join(profile, 'desktop-runtime-state.json'), JSON.stringify({ links: [] }))
    writeFileSync(join(profile, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    const files = [
      'package.json',
      'pnpm-workspace.yaml',
      'desktop-runtime-state.json',
      'pnpm-lock.yaml',
      `node_modules/${name}/package.json`,
      'node_modules/plugin/package.json',
      'node_modules/plugin/bundle.yml',
    ]
    const before = files.map(file => readFileSync(join(profile, file), 'utf8'))

    await expect(manager.applyRelease()).resolves.toBeUndefined()

    expect(files.map(file => readFileSync(join(profile, file), 'utf8'))).toEqual(before)
    expect(lstatSync(path).isDirectory()).toBe(true)
    expect(lstatSync(join(profile, 'node_modules/plugin')).isDirectory()).toBe(true)
  })

  it('opens an existing Desktop profile with its recognizable legacy knowledge settings in the new bundle', async () => {
    const { manager } = setup()
    const knowledge = '@deepseek-ai/dsh-avenlo-knowledge'
    const modules = join(manager.runtime.dsh, 'node_modules')
    const anchor = join(modules, '@deepseek-ai/dsh', 'package.json')
    const profile = manager.paths.profile
    mkdirSync(profile, { recursive: true })
    writeFileSync(join(profile, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop', private: true, dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
    }))
    const previous = '- id: avenlo-knowledge\n  config: { localEmbedding: {} }\n'
    writeFileSync(join(profile, 'cordis.patch.yml'), previous)
    writeFileSync(join(modules, knowledge, 'bundle.yml'), JSON.stringify([{ insert: [
      { id: 'avenlo-knowledge', name: `${knowledge}/raglite` },
      { id: 'ui-avenlo-knowledge', name: '@deepseek-ai/dsh-client-ui-avenlo-knowledge' },
    ] }]))

    await manager.applyRelease()
    const loaded = loadProfileDirectory('dsh', profile, anchor)
    const rows = composeEntries([...loaded.layers.map(layer => layer.patches), loaded.patches])
    expect(rows.map(row => [row.id, row.name])).toEqual([
      ['avenlo-knowledge', `${knowledge}/raglite`],
      ['ui-avenlo-knowledge', '@deepseek-ai/dsh-client-ui-avenlo-knowledge'],
    ])
    expect(readProfileManifest('dsh', profile).version).toBe('1.0.0')
    expect(readFileSync(loaded.patchPath, 'utf8')).toBe(previous)
  })
  it('reuses plugin files without scanning manifests and can disable them', async () => {
    const { manager } = setup()
    await manager.applyRelease()
    seedPlugin(manager)
    const manifest = join(manager.paths.profile, 'node_modules/plugin/package.json')
    writeFileSync(manifest, '{broken')
    await expect(manager.applyRelease()).resolves.toBeUndefined()
    await manager.disableAllPlugins()
    await expect(manager.applyRelease()).resolves.toBeUndefined()
    expect(readFileSync(manifest, 'utf8')).toBe('{broken')
  })

  it('disables every third-party bundle without reading a broken plugin patch declaration', async () => {
    const { manager } = setup()
    await manager.applyRelease()
    seedPlugin(manager)
    const patch = join(manager.paths.profile, 'node_modules/plugin/bundle.yml')
    unlinkSync(patch)
    await manager.disableAllPlugins()
    expect((JSON.parse(readFileSync(join(manager.paths.profile, 'package.json'), 'utf8')) as {
      dsh: { profile: { bundles: string[] } }
    }).dsh.profile.bundles).not.toContain('plugin')
    expect(existsSync(join(manager.paths.profile, 'node_modules/plugin/package.json'))).toBe(true)
    await expect(manager.applyRelease()).resolves.toBeUndefined()
  })

  it('disables plugins before runtime initialization and backs up the patch while preserving package files', async () => {
    const { manager } = setup()
    await manager.applyRelease()
    seedPlugin(manager)
    const patch = join(manager.paths.profile, 'cordis.patch.yml')
    writeFileSync(patch, ': broken')
    const uninitialized = new DesktopProjectManager(manager.paths, { ...manager.runtime, dsh: 'missing-runtime' })
    const backupPath = await uninitialized.disableAllPlugins()
    expect(existsSync(patch)).toBe(false)
    const backups = readdirSync(manager.paths.profile).filter(name => name.startsWith('cordis.patch.yml.bak-'))
    expect(backups).toHaveLength(1)
    expect(backupPath).toBe(join(manager.paths.profile, backups[0]!))
    expect(readFileSync(join(manager.paths.profile, backups[0]!), 'utf8')).toBe(': broken')
    expect(existsSync(join(manager.paths.profile, 'node_modules/plugin/package.json'))).toBe(true)
    const manifest = JSON.parse(readFileSync(join(manager.paths.profile, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      dsh: { profile: { bundles: string[] } }
    }
    expect(manifest.dependencies.plugin).toBe('1.0.0')
    expect(manifest.dsh.profile.bundles).not.toContain('plugin')
    expect(manifest.dsh.profile.bundles).toContain('@deepseek-ai/dsh-web-app')
    expect(manifest.dsh.profile.bundles).toContain('@deepseek-ai/dsh-avenlo-knowledge')
    await manager.applyRelease()
    expect(readFileSync(patch, 'utf8')).toContain('[]')
  })

  it('needs no runtime or package manifest when no plugins have been installed', async () => {
    const { manager } = setup()
    await expect(manager.disableAllPlugins()).resolves.toBeUndefined()
    expect(existsSync(join(manager.paths.profile, 'package.json'))).toBe(false)
    expect(existsSync(manager.paths.lock)).toBe(false)
  })

  it('reports invalid profile JSON without replacing it', async () => {
    const { manager } = setup()
    await manager.applyRelease()
    const path = join(manager.paths.profile, 'package.json')
    writeFileSync(path, '{broken')
    await expect(manager.disableAllPlugins()).rejects.toThrow()
    expect(readFileSync(path, 'utf8')).toBe('{broken')
    expect(existsSync(manager.paths.lock)).toBe(false)
  })

  it('initializes the same pnpm settings as a Web profile without a Desktop build allowlist', async () => {
    const { manager } = setup()
    await manager.applyRelease()
    expect(readFileSync(join(manager.paths.profile, 'pnpm-workspace.yaml'), 'utf8'))
      .toBe('packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  })

  it('opens a linked profile and migrates only the generated pnpm defaults', async () => {
    const { root, manager } = setup()
    const target = join(root, 'linked-profile')
    mkdirSync(target)
    mkdirSync(join(manager.paths.profile, '..'), { recursive: true })
    symlinkSync(target, manager.paths.profile, process.platform === 'win32' ? 'junction' : 'dir')
    await manager.applyRelease()
    const path = join(target, 'pnpm-workspace.yaml')
    const defaults = readFileSync(path, 'utf8')
    writeFileSync(path, `${defaults}strictDepBuilds: true\nallowBuilds:\n  node-pty: true\n  koffi: true\n  fs-ext: true\n  "@deepseek-ai/dsh-subprocess-local": true\n  '@google/genai': false\n  protobufjs: false\n  node-addon-require-builtin: false\n`)
    await manager.applyRelease()
    expect(readFileSync(path, 'utf8')).toBe(defaults)
    const custom = `${defaults}allowBuilds:\n  my-plugin: true\n`
    writeFileSync(path, custom)
    await manager.applyRelease()
    expect(readFileSync(path, 'utf8')).toBe(custom)
  })

  it('reports damaged application metadata as a reinstall failure', async () => {
    const { manager } = setup()
    writeFileSync(join(manager.runtime.dsh, 'desktop-runtime.json'), '{broken')
    await expect(manager.applyRelease()).rejects.toThrow()
  })

  it('preserves unknown files when initializing a profile', async () => {
    const { manager } = setup()
    mkdirSync(manager.paths.profile, { recursive: true })
    writeFileSync(join(manager.paths.profile, '.DS_Store'), 'metadata')
    writeFileSync(join(manager.paths.profile, 'user-file'), 'retain')
    await expect(manager.applyRelease()).resolves.toBeUndefined()
    expect(readFileSync(join(manager.paths.profile, '.DS_Store'), 'utf8')).toBe('metadata')
    expect(readFileSync(join(manager.paths.profile, 'user-file'), 'utf8')).toBe('retain')
    expect(readFileSync(join(manager.paths.profile, 'cordis.patch.yml'), 'utf8')).toContain('[]')
    expect(existsSync(join(manager.paths.profile, 'desktop-runtime-state.json'))).toBe(false)
  })

  it('initializes and restarts offline without executing pnpm', async () => {
    const { manager } = setup()
    await expect(manager.applyRelease()).resolves.toBeUndefined()
    await expect(manager.applyRelease()).resolves.toBeUndefined()
    expect(plugins(manager)).toEqual([])
    expect(JSON.parse(readFileSync(join(manager.paths.profile, 'package.json'), 'utf8'))).toMatchObject({ dependencies: {} })
  })

  it.skipIf(process.platform !== 'win32')('reuses the profile when the launch path changes only Windows letter casing', async () => {
    const { manager } = setup()
    await manager.applyRelease()
    const relaunched = new DesktopProjectManager(manager.paths, { ...manager.runtime, dsh: manager.runtime.dsh.toUpperCase() })
    await expect(relaunched.applyRelease()).resolves.toBeUndefined()
  })

  it.each(['changed', 'same-size', 'extra', 'missing'])('starts and reuses a profile without checking %s runtime bytes', async (operation) => {
    const { manager } = setup()
    if (operation === 'changed') writeFileSync(join(manager.runtime.dsh, 'package.json'), '{}')
    if (operation === 'same-size') writeFileSync(join(manager.runtime.dsh, 'package.json'), '{"type":"Module"}\n')
    if (operation === 'extra') writeFileSync(join(manager.runtime.dsh, 'extra'), '')
    if (operation === 'missing') unlinkSync(join(manager.runtime.dsh, 'package.json'))
    await expect(manager.applyRelease()).resolves.toBeUndefined()
    const relaunched = new DesktopProjectManager(manager.paths, manager.runtime)
    await expect(relaunched.applyRelease()).resolves.toBeUndefined()
    expect(existsSync(manager.paths.profile)).toBe(true)
  })

  it('keeps plugin files and patches through a compatible release and application relocation', async () => {
    const { root, manager } = setup()
    await manager.applyRelease()
    seedPlugin(manager)
    writeFileSync(join(manager.paths.profile, 'cordis.patch.yml'), '[]\n')
    const nextRoot = join(root, 'relocated', 'dsh')
    runtimeFixture(nextRoot, '1.1.0')
    const next = new DesktopProjectManager(manager.paths, { ...manager.runtime, dsh: nextRoot })
    await expect(next.applyRelease()).resolves.toBeUndefined()
    expect(plugins(next)).toEqual(plugins(manager))
    expect(readFileSync(join(manager.paths.profile, 'cordis.patch.yml'), 'utf8')).toBe('[]\n')
    expect(readFileSync(join(manager.paths.profile, 'node_modules/plugin/bundle.yml'), 'utf8')).toBe('[]\n')
  })

  it('preserves plugin files without running pnpm when bundled Node changes', async () => {
    const { root, manager } = setup()
    await manager.applyRelease()
    seedPlugin(manager)
    const dsh = join(root, 'new-node')
    runtimeFixture(dsh, '1.1.0', '24.18.0')
    const next = new DesktopProjectManager(manager.paths, { ...manager.runtime, dsh })
    await next.applyRelease()
    expect(plugins(next)).toEqual([{ name: 'plugin', version: '1.0.0', enabled: true }])
  })

  it('allows peer version mismatches to reach Host startup and remain available for recovery', async () => {
    const { root, manager } = setup()
    await manager.applyRelease()
    seedPlugin(manager)
    const dsh = join(root, 'next-major')
    runtimeFixture(dsh, '2.0.0')
    const next = new DesktopProjectManager(manager.paths, { ...manager.runtime, dsh })
    await expect(next.applyRelease()).resolves.toBeUndefined()
    await next.disableAllPlugins()
    expect(plugins(next)).toEqual([{ name: 'plugin', version: '1.0.0', enabled: false }])
  })
})

describe.each(['applyRelease', 'disableAllPlugins'] as const)('desktop profile lock during %s', (operation) => {
  it('preserves a live owner lock and leaves the profile untouched', async () => {
    const { manager } = setup()
    mkdirSync(manager.paths.profile, { recursive: true })
    const owner = `${String(process.pid)}\n`
    writeFileSync(manager.paths.lock, owner)
    await expect(manager[operation]()).rejects.toThrow('another profile operation is active')
    expect(readFileSync(manager.paths.lock, 'utf8')).toBe(owner)
    expect(readdirSync(manager.paths.profile)).toEqual(['lock'])
  })

  it('reclaims a stale owner lock and releases it after the operation', async () => {
    const { manager } = setup()
    mkdirSync(manager.paths.profile, { recursive: true })
    writeFileSync(manager.paths.lock, `${String(process.pid)}\n`)
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('process absent'), { code: 'ESRCH' })
    })
    try {
      await expect(manager[operation]()).resolves.toBeUndefined()
      expect(probe).toHaveBeenCalledExactlyOnceWith(process.pid, 0)
      expect(existsSync(manager.paths.lock)).toBe(false)
    } finally {
      probe.mockRestore()
    }
  })

  it.each(['invalid', '0', '-1', '9007199254740992'])('preserves a lock with invalid owner %s', async (owner) => {
    const { manager } = setup()
    mkdirSync(manager.paths.profile, { recursive: true })
    writeFileSync(manager.paths.lock, owner)
    await expect(manager[operation]()).rejects.toThrow('another profile operation is active')
    expect(readFileSync(manager.paths.lock, 'utf8')).toBe(owner)
    expect(readdirSync(manager.paths.profile)).toEqual(['lock'])
  })

  it.each(['', 'corrupt-lock'])('self-heals an aged (>5s) 0-byte or unparseable lock (%j) without bricking startup', async (content) => {
    const { manager } = setup()
    mkdirSync(manager.paths.profile, { recursive: true })
    writeFileSync(manager.paths.lock, content)
    const staleAt = new Date(Date.now() - 10_000)
    utimesSync(manager.paths.lock, staleAt, staleAt)
    await expect(manager[operation]()).resolves.toBeUndefined()
    expect(existsSync(manager.paths.lock)).toBe(false)
    expect(readdirSync(manager.paths.profile).filter(name => name.startsWith('.lock-'))).toEqual([])
  })

  it('rejects a directory at the lock path', async () => {
    const { manager } = setup()
    mkdirSync(manager.paths.lock, { recursive: true })
    await expect(manager[operation]()).rejects.toThrow('profile lock is not a regular file')
    expect(lstatSync(manager.paths.lock).isDirectory()).toBe(true)
  })

  it('rejects a linked lock without touching its target', async () => {
    const { root, manager } = setup()
    mkdirSync(manager.paths.profile, { recursive: true })
    const target = join(root, 'lock-target')
    mkdirSync(target)
    writeFileSync(join(target, 'sentinel'), 'retain')
    symlinkSync(target, manager.paths.lock, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      await expect(manager[operation]()).rejects.toThrow('profile lock is not a regular file')
      expect(lstatSync(manager.paths.lock).isSymbolicLink()).toBe(true)
      expect(readFileSync(join(target, 'sentinel'), 'utf8')).toBe('retain')
    } finally {
      unlinkSync(manager.paths.lock)
    }
  })
})

describe('desktop link-backend projections', () => {
  it('removes .dsh-module-fallback projections when preparing a launch', async () => {
    const { manager } = setup()
    await manager.applyRelease()
    const profile = manager.paths.profile
    const target = join(profile, 'node_modules', 'my-bundle', 'node_modules', 'bridge')
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'bridge', version: '1.0.0' }))
    const owned = join(profile, '.dsh-module-fallback', 'node_modules', 'bridge')
    mkdirSync(dirname(owned), { recursive: true })
    symlinkSync(target, owned, process.platform === 'win32' ? 'junction' : 'dir')
    symlinkSync(owned, join(profile, 'node_modules', 'bridge'), process.platform === 'win32' ? 'junction' : 'dir')

    await manager.applyRelease()

    expect(existsSync(join(profile, '.dsh-module-fallback'))).toBe(false)
    expect(lstatSync(join(profile, 'node_modules', 'bridge'), { throwIfNoEntry: false })).toBeUndefined()
    expect(existsSync(join(target, 'package.json'))).toBe(true)
  })
})

describe('desktop profile lock atomic stale recovery, ownership verification, and fallback cleanup', () => {
  it('writes pid:nonce owner token during operation, refuses to delete another owner lock in finally, and never masks operation errors with ENOENT', async () => {
    const { manager } = setup()
    let observedLockPayload: string | undefined

    fsControl.readFileSyncImpl = (actualRead, targetPath, ...rest) => {
      if (String(targetPath).endsWith('desktop-runtime.json') && observedLockPayload === undefined) {
        observedLockPayload = actualRead(manager.paths.lock, 'utf8')
      }
      return actualRead(targetPath, ...rest)
    }
    await expect(manager.applyRelease()).resolves.toBeUndefined()
    expect(observedLockPayload).toMatch(new RegExp(`^${String(process.pid)}:[0-9a-f]{16}\\n$`, 'u'))
    expect(existsSync(manager.paths.lock)).toBe(false)

    // Replace lock with another owner's live token while operation() is running -> finally MUST keep other owner's lock intact.
    const otherOwnerPayload = '999999:deadbeefcafebabe\n'
    let swapped = false
    fsControl.readFileSyncImpl = (actualRead, targetPath, ...rest) => {
      if (String(targetPath).endsWith('desktop-runtime.json') && !swapped) {
        swapped = true
        writeFileSync(manager.paths.lock, otherOwnerPayload)
      }
      return actualRead(targetPath, ...rest)
    }
    await expect(manager.applyRelease()).resolves.toBeUndefined()
    expect(existsSync(manager.paths.lock)).toBe(true)
    expect(readFileSync(manager.paths.lock, 'utf8')).toBe(otherOwnerPayload)
    rmSync(manager.paths.lock, { force: true })

    // If lock disappears before finally while operation() throws -> original runtime error is preserved (not masked by ENOENT).
    writeFileSync(join(manager.runtime.dsh, 'desktop-runtime.json'), '{broken')
    let unlinkedDuringOp = false
    fsControl.readFileSyncImpl = (actualRead, targetPath, ...rest) => {
      if (String(targetPath).endsWith('desktop-runtime.json') && !unlinkedDuringOp) {
        unlinkedDuringOp = true
        rmSync(manager.paths.lock, { force: true })
      }
      return actualRead(targetPath, ...rest)
    }
    await expect(manager.applyRelease()).rejects.toThrow(/JSON|Unexpected|property|runtime/iu)
    expect(existsSync(manager.paths.lock)).toBe(false)
  })

  it('allows only one winner during concurrent stale-lock recovery without deleting the winner lock', async () => {
    const { manager } = setup()
    const contender = new DesktopProjectManager(manager.paths, manager.runtime)
    mkdirSync(manager.paths.profile, { recursive: true })
    writeFileSync(manager.paths.lock, '')
    const staleAt = new Date(Date.now() - 10_000)
    utimesSync(manager.paths.lock, staleAt, staleAt)

    const results = await Promise.allSettled([manager.applyRelease(), contender.applyRelease()])
    const fulfilled = results.filter(r => r.status === 'fulfilled')
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(String(rejected[0]?.reason)).toContain('another profile operation is active')
    expect(existsSync(manager.paths.lock)).toBe(false)
    expect(readdirSync(manager.paths.profile).filter(name => name.startsWith('.lock-'))).toEqual([])
  })

  it.each(['ENOENT', 'EEXIST', 'EPERM', 'EACCES'] as const)(
    'treats renameSync %s during stale-lock reclaim as concurrent contention without deleting the winner lock',
    async (raceCode) => {
      const { manager } = setup()
      mkdirSync(manager.paths.profile, { recursive: true })
      writeFileSync(manager.paths.lock, '424242:0000111122223333\n')
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('process absent'), { code: 'ESRCH' })
      })
      const winnerLock = `${String(process.pid)}:aaaaaaaaaaaaaaaa\n`
      fsControl.renameSyncImpl = (_actualRename, oldPath) => {
        if (String(oldPath).endsWith('lock')) {
          writeFileSync(manager.paths.lock, winnerLock)
          throw Object.assign(new Error(`race: ${raceCode}`), { code: raceCode })
        }
        throw new Error('unexpected renameSync call')
      }

      await expect(manager.applyRelease()).rejects.toThrow('another profile operation is active')
      expect(readFileSync(manager.paths.lock, 'utf8')).toBe(winnerLock)
      expect(readdirSync(manager.paths.profile).filter(name => name.startsWith('.lock-'))).toEqual([])
    },
  )

  it('restores a newly installed live lock and aborts cleanly if another contender already replaced the stale lock before renameSync', async () => {
    const { manager } = setup()
    mkdirSync(manager.paths.profile, { recursive: true })
    writeFileSync(manager.paths.lock, 'stale-corrupt')
    const staleAt = new Date(Date.now() - 10_000)
    utimesSync(manager.paths.lock, staleAt, staleAt)

    const winnerLock = `${String(process.pid)}:bbbbbbbbbbbbbbbb\n`
    fsControl.renameSyncImpl = (actualRename, oldPath, newPath) => {
      if (String(oldPath).endsWith('lock')) {
        // Simulate contender A finishing reclaim and installing its live lock just before B's renameSync executes.
        writeFileSync(manager.paths.lock, winnerLock)
      }
      actualRename(oldPath, newPath)
    }

    await expect(manager.applyRelease()).rejects.toThrow('another profile operation is active')
    expect(existsSync(manager.paths.lock)).toBe(true)
    expect(readFileSync(manager.paths.lock, 'utf8')).toBe(winnerLock)
    expect(readdirSync(manager.paths.profile).filter(name => name.startsWith('.lock-'))).toEqual([])
  })

  it.each(['writeSync', 'fsyncSync'] as const)(
    'closes fd and removes partial lock file when non-hardlink fallback %s throws (zero 0-byte orphan)',
    async (failingCall) => {
      const { manager } = setup()
      let lockFallbackFd: number | undefined
      const closedFds: number[] = []

      fsControl.linkSyncImpl = () => {
        throw Object.assign(new Error('cross-device hardlink unsupported'), { code: 'EXDEV' })
      }
      fsControl.openSyncImpl = (actualOpen, path, flags, mode) => {
        const fd = actualOpen(path, flags, mode)
        if (String(path).endsWith('lock') && flags === 'wx') {
          lockFallbackFd = fd
        }
        return fd
      }
      if (failingCall === 'writeSync') {
        fsControl.writeSyncImpl = (actualWrite, fd, ...rest) => {
          if (lockFallbackFd !== undefined && fd === lockFallbackFd) {
            throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
          }
          return actualWrite(fd, ...(rest as [string]))
        }
      } else {
        fsControl.fsyncSyncImpl = (actualFsync, fd) => {
          if (lockFallbackFd !== undefined && fd === lockFallbackFd) {
            throw Object.assign(new Error('disk I/O error'), { code: 'EIO' })
          }
          actualFsync(fd)
        }
      }
      fsControl.closeSyncImpl = (actualClose, fd) => {
        closedFds.push(fd)
        actualClose(fd)
      }

      await expect(manager.applyRelease()).rejects.toMatchObject({
        code: failingCall === 'writeSync' ? 'ENOSPC' : 'EIO',
      })
      expect(lockFallbackFd).toBeDefined()
      expect(closedFds).toContain(lockFallbackFd)
      expect(existsSync(manager.paths.lock)).toBe(false)
      expect(readdirSync(manager.paths.profile).filter(name => name.startsWith('.lock-'))).toEqual([])
    },
  )
})
