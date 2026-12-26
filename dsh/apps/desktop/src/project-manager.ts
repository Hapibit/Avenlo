/** Desktop profile initialization and native recovery. */

import { randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  DESKTOP_HOST_PACKAGE,
  desktopCorePackageOverrides,
  verifyDesktopCorePackageSet,
} from './core-package-set.ts'
import type { DesktopPaths } from './paths.ts'
import type { DesktopRelease } from './release.ts'
import { readDesktopRuntime } from './runtime-tree.ts'
import { initProfile, readProfileManifest, writeProfileBundles, removeLinkProjections, sanitizeProfile } from '@deepseek-ai/dsh-app-boot'
import { PROFILE_TEMPLATES, type ProfileTemplate } from '@deepseek-ai/dsh-official-bundles'

const PROJECT_NAME = '@deepseek-ai/dsh-desktop-runtime'
const DSH_PACKAGE = '@deepseek-ai/dsh'
const CORE_BUILD_PACKAGE = '@deepseek-ai/dsh-subprocess-local'
const WEB_PROFILE = PROFILE_TEMPLATES.web as ProfileTemplate
const DESKTOP_BUNDLES = [...WEB_PROFILE.bundles, DESKTOP_HOST_PACKAGE]
const WORKSPACE_SETTINGS = 'nodeLinker: hoisted\nautoInstallPeers: false\n'
const STALE_CORRUPT_LOCK_GRACE_MS = 5_000
const ACTIVE_LOCK_ERROR = 'desktop project: another profile operation is active'

function parseLockOwnerPid(rawContent: string): number {
  const match = /^(\d+)(?::[0-9a-f]+)?$/iu.exec(rawContent.trim())
  return match?.[1] === undefined ? Number.NaN : Number(match[1])
}

function isExistingLockError(error: unknown, lockPath: string): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'EEXIST' || code === 'EISDIR'
    || (code === 'EPERM' && lstatSync(lockPath, { throwIfNoEntry: false }) !== undefined)
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, undefined, 2)}\n`, { mode: 0o600 })
}

function workspaceFile(overrides: Readonly<Record<string, string>> = {}): string {
  const entries = Object.entries(overrides).sort(([left], [right]) => left.localeCompare(right))
  const overrideSection = entries.length === 0
    ? ''
    : `overrides:\n${entries.map(([name, spec]) => `  ${JSON.stringify(name)}: ${JSON.stringify(spec)}`).join('\n')}\n`
  if (entries.length === 0) return `packages:\n  - .\n\n${WORKSPACE_SETTINGS}allowBuilds:\n  koffi: true\n`
  const coreBuildSpec = overrides[CORE_BUILD_PACKAGE]
  const coreBuildKey = coreBuildSpec === undefined
    ? CORE_BUILD_PACKAGE
    : `${CORE_BUILD_PACKAGE}@${coreBuildSpec.replace('file:./', 'file:')}`
  return `packages:\n  - .\n\n${overrideSection}${WORKSPACE_SETTINGS}allowBuilds:\n  node-pty: true\n  koffi: true\n  fs-ext: true\n  ${JSON.stringify(coreBuildKey)}: true\n  '@google/genai': false\n  protobufjs: false\n  node-addon-require-builtin: false\n`
}

function migrateProfileSettings(projectDir: string): void {
  const path = join(projectDir, 'pnpm-workspace.yaml')
  if (!existsSync(path)) return
  const normalized = readFileSync(path, 'utf8').replaceAll('\r\n', '\n')
  const legacyWithKoffiTrue = `packages:\n  - .\n\n${WORKSPACE_SETTINGS}strictDepBuilds: true\nallowBuilds:\n  node-pty: true\n  koffi: true\n  fs-ext: true\n  "${CORE_BUILD_PACKAGE}": true\n  '@google/genai': false\n  protobufjs: false\n  node-addon-require-builtin: false\n`
  const legacyWithKoffiFalse = `packages:\n  - .\n\n${WORKSPACE_SETTINGS}strictDepBuilds: true\nallowBuilds:\n  node-pty: true\n  koffi: false\n  fs-ext: true\n  "${CORE_BUILD_PACKAGE}": true\n  '@google/genai': false\n  protobufjs: false\n  node-addon-require-builtin: false\n`
  if (normalized === legacyWithKoffiTrue || normalized === legacyWithKoffiFalse) {
    writeFileSync(path, workspaceFile())
  }
}

/** Initializes the Desktop profile and disables third-party bundles during recovery. */
export class DesktopProjectManager {
  /**
   * @param paths - Electron-owned package state and reserved desktop profile paths.
   * @param runtime - location of the bundled application runtime.
   */
  constructor(
    readonly paths: DesktopPaths,
    readonly runtime: { readonly dsh: string },
  ) {}

  /**
   * Back up the profile patch and disable third-party bundles without loading application resources.
   * The caller must stop the Host first.
   * @returns Backup path after the locked profile write, or undefined if the patch was absent.
   */
  async disableAllPlugins(): Promise<string | undefined> {
    return this.withLock(() => sanitizeProfile('dsh', this.paths.profile, DESKTOP_BUNDLES))
  }

  /**
   * Load application metadata and prepare the external plugin profile without installing packages.
   */
  async applyRelease(): Promise<void> {
    await this.withLock(() => {
      // Validation only: an unreadable or mismatched runtime descriptor stops preparation before the Host starts.
      readDesktopRuntime(this.runtime.dsh)
      migrateProfileSettings(this.paths.profile)
      createPluginProfile(this.paths.profile)
      removeLinkProjections(this.paths.profile)
    })
  }

  private claimLockFile(tmpPath: string, lockPath: string, payload: string): void {
    try {
      linkSync(tmpPath, lockPath)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EXDEV' && code !== 'ENOSYS') throw error
    }
    const descriptor = openSync(lockPath, 'wx', 0o600)
    let written = false
    try {
      writeSync(descriptor, payload)
      fsyncSync(descriptor)
      written = true
    } finally {
      try {
        closeSync(descriptor)
      } finally {
        if (!written) {
          try {
            rmSync(lockPath, { force: true })
          } catch (cleanupError) {
            console.warn('[desktop-project] failed to clean partial profile lock:', cleanupError)
          }
        }
      }
    }
  }

  private reclaimStaleLock(profileDir: string, lockPath: string, staleRaw: string, tmpPath: string, lockPayload: string): void {
    const staleTmpPath = join(profileDir, `.lock-stale-${String(process.pid)}-${randomBytes(8).toString('hex')}.tmp`)
    try {
      renameSync(lockPath, staleTmpPath)
    } catch (renameError) {
      const code = (renameError as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'EEXIST' || code === 'EPERM' || code === 'EACCES') {
        throw new Error(ACTIVE_LOCK_ERROR)
      }
      throw renameError
    }
    let movedRaw: string
    try {
      movedRaw = readFileSync(staleTmpPath, 'utf8')
    } catch (readMovedError) {
      rmSync(staleTmpPath, { force: true })
      if ((readMovedError as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(ACTIVE_LOCK_ERROR)
      }
      throw readMovedError
    }
    if (movedRaw !== staleRaw) {
      try {
        linkSync(staleTmpPath, lockPath)
      } catch (restoreError) {
        const restoreCode = (restoreError as NodeJS.ErrnoException).code
        if (restoreCode === 'EPERM' || restoreCode === 'EXDEV' || restoreCode === 'ENOSYS') {
          try {
            if (lstatSync(lockPath, { throwIfNoEntry: false }) === undefined) {
              renameSync(staleTmpPath, lockPath)
            }
          } catch (fallbackRestoreError) {
            console.warn('[desktop-project] failed to restore raced profile lock:', fallbackRestoreError)
          }
        }
      } finally {
        rmSync(staleTmpPath, { force: true })
      }
      throw new Error(ACTIVE_LOCK_ERROR)
    }
    rmSync(staleTmpPath, { force: true })
    try {
      this.claimLockFile(tmpPath, lockPath, lockPayload)
    } catch (reclaimError) {
      if (isExistingLockError(reclaimError, lockPath)) {
        throw new Error(ACTIVE_LOCK_ERROR)
      }
      throw reclaimError
    }
  }

  private releaseLockIfOwned(lockPath: string, expectedPayload: string): void {
    let current: string
    try {
      const stat = lstatSync(lockPath, { throwIfNoEntry: false })
      if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return
      current = readFileSync(lockPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      console.warn('[desktop-project] failed to verify profile lock ownership on release:', error)
      return
    }
    if (current !== expectedPayload) return
    try {
      rmSync(lockPath, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      console.warn('[desktop-project] failed to release profile lock:', error)
    }
  }

  private async withLock<T>(operation: () => T | Promise<T>): Promise<T> {
    mkdirSync(this.paths.profile, { recursive: true, mode: 0o700 })
    const profileDir = realpathSync(this.paths.profile)
    const lockPath = join(profileDir, 'lock')
    const nonce = randomBytes(8).toString('hex')
    const lockPayload = `${String(process.pid)}:${nonce}\n`
    const tmpPath = join(profileDir, `.lock-${String(process.pid)}-${nonce}.tmp`)
    const tmpFd = openSync(tmpPath, 'wx', 0o600)
    try {
      try {
        writeSync(tmpFd, lockPayload)
        fsyncSync(tmpFd)
      } finally {
        closeSync(tmpFd)
      }
      try {
        this.claimLockFile(tmpPath, lockPath, lockPayload)
      } catch (error) {
        if (!isExistingLockError(error, lockPath)) throw error
        const lock = lstatSync(lockPath, { throwIfNoEntry: false })
        if (lock === undefined) throw new Error(ACTIVE_LOCK_ERROR)
        if (lock.isSymbolicLink() || !lock.isFile()) {
          throw new Error('desktop project: profile lock is not a regular file')
        }
        let staleRaw: string
        try {
          staleRaw = readFileSync(lockPath, 'utf8')
        } catch (readError) {
          if ((readError as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new Error(ACTIVE_LOCK_ERROR)
          }
          throw readError
        }
        const owner = parseLockOwnerPid(staleRaw)
        let active: boolean
        if (!Number.isSafeInteger(owner) || owner <= 0) {
          active = Date.now() - lock.mtimeMs <= STALE_CORRUPT_LOCK_GRACE_MS
        } else {
          try {
            process.kill(owner, 0)
            active = true
          } catch (signalError) {
            active = (signalError as NodeJS.ErrnoException).code !== 'ESRCH'
          }
        }
        if (active) throw new Error(ACTIVE_LOCK_ERROR)
        this.reclaimStaleLock(profileDir, lockPath, staleRaw, tmpPath, lockPayload)
      }
    } finally {
      rmSync(tmpPath, { force: true })
    }
    try {
      return await operation()
    } finally {
      this.releaseLockIfOwned(lockPath, lockPayload)
    }
  }
}

/** Create build-only project metadata for materializing the signed runtime. */
export function createRuntimeProjectMetadata(projectDir: string, release: DesktopRelease): void {
  mkdirSync(projectDir, { recursive: true, mode: 0o700 })
  const packageSet = verifyDesktopCorePackageSet(projectDir, release.version)
  const manifest = {
    name: PROJECT_NAME,
    private: true,
    version: '0.0.0',
    dependencies: desktopCorePackageOverrides(packageSet),
    dsh: { profile: { bundles: [...DESKTOP_BUNDLES] } },
  }
  writeJson(join(projectDir, 'package.json'), manifest)
  writeFileSync(
    join(projectDir, 'pnpm-workspace.yaml'),
    workspaceFile(desktopCorePackageOverrides(packageSet)),
    { mode: 0o600 },
  )
}

/**
 * Create metadata for the unpackaged development project that links the current workspace.
 * @param projectDir - Disposable development profile directory.
 * @param release - Release identity shared by the linked CLI package and Electron shell.
 */
export function createDevelopmentProjectMetadata(projectDir: string, release: DesktopRelease): void {
  mkdirSync(projectDir, { recursive: true, mode: 0o700 })
  const manifest = {
    name: PROJECT_NAME,
    private: true,
    version: '0.0.0',
    dependencies: {
      [DSH_PACKAGE]: release.version,
      [DESKTOP_HOST_PACKAGE]: release.version,
    },
    dsh: { profile: { bundles: [...DESKTOP_BUNDLES] } },
  }
  writeJson(join(projectDir, 'package.json'), manifest)
  writeFileSync(join(projectDir, 'pnpm-workspace.yaml'), workspaceFile(), { mode: 0o600 })
}

/** Initialize the desktop profile and retain its private bundle in existing compositions. */
export function createPluginProfile(projectDir: string): void {
  initProfile(projectDir, DESKTOP_BUNDLES)
  const manifest = readProfileManifest('dsh', projectDir)
  const bundles = manifest.dsh?.profile?.bundles ?? []
  if (bundles.includes(DESKTOP_HOST_PACKAGE)) return
  const hostIndex = bundles.findLastIndex(name => WEB_PROFILE.bundles.includes(name)) + 1
  writeProfileBundles(projectDir, manifest, [
    ...bundles.slice(0, hostIndex), DESKTOP_HOST_PACKAGE, ...bundles.slice(hostIndex),
  ])
}
