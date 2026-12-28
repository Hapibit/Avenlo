/** Package metadata resolved through one runtime interception. */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { LocalizedText, PluginLocalizedMeta } from '@deepseek-ai/dsh-package-manifest'
import {
  barePackageName,
  installRuntimeInterception,
  registerWorkerResolution,
  type RuntimeInterception,
} from './resolver.ts'
import { ProfileRuntimeResolution, type RuntimeResolution } from '../profile.ts'
import { readPluginMeta } from '../package-meta.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Deterministic package lookup for configured plugin specifiers. */
    pluginPackages: PluginPackages
  }
}

/** The package that owns a resolved module. */
export interface PluginPackage {
  /** Manifest package name. */
  name: string
  /** Manifest version when declared. */
  version: string | undefined
  /** Absolute package directory. */
  dir: string
  /** Absolute package.json path. */
  manifestPath: string
  /** Parsed manifest shared by metadata readers. */
  manifest: Record<string, unknown>
}

/** Optional runtime interception installed and owned by {@link PluginPackages}. */
export interface PluginPackagesConfig {
  /** Complete package table; omit it to expose native package lookup only. */
  resolution?: RuntimeResolution
}

function readPackage(dir: string, fallbackName: string): PluginPackage | undefined {
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) return undefined
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  const name = manifest.name
  const version = manifest.version
  return {
    name: typeof name === 'string' ? name : fallbackName,
    version: typeof version === 'string' ? version : undefined,
    dir,
    manifestPath,
    manifest,
  }
}

const MAX_META_CACHE_ENTRIES = 512

function cloneLocalizedText(value: LocalizedText | undefined): LocalizedText | undefined {
  if (value === undefined || typeof value === 'string') return value
  return { ...value }
}

function clonePluginMeta(meta: PluginLocalizedMeta | undefined): PluginLocalizedMeta | undefined {
  if (meta === undefined) return undefined
  const title = cloneLocalizedText(meta.title)
  const description = cloneLocalizedText(meta.description)
  return {
    ...title === undefined ? {} : { title },
    ...description === undefined ? {} : { description },
    ...meta.icon === undefined ? {} : { icon: meta.icon },
    ...meta.error === undefined ? {} : { error: meta.error },
  }
}

function filePathFromUrl(url: string): string | undefined {
  try {
    return fileURLToPath(url)
  } catch (_invalidUrl) {
    // Non-file URLs cannot match filesystem linked-root prefixes.
    return undefined
  }
}

function normalizePathPrefix(path: string): string {
  const withSep = path.endsWith(sep) ? path : path + sep
  return process.platform === 'win32' ? withSep.toLowerCase() : withSep
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function rejoinTail(base: string, reversedTail: readonly string[]): string {
  return reversedTail.length === 0 ? base : join(base, ...[...reversedTail].reverse())
}

function resolveRealpaths(
  resolvedPath: string,
  nativeRealpath: ((target: string) => string) | undefined,
): readonly string[] {
  const results: string[] = []
  let current = resolvedPath
  const tailSegments: string[] = []

  while (true) {
    try {
      const real = realpathSync(current)
      results.push(rejoinTail(real, tailSegments))
      if (nativeRealpath !== undefined) {
        try {
          results.push(rejoinTail(nativeRealpath(current), tailSegments))
        } catch (_missingNativePath) {
          // Packed workers or absent paths may lack native realpath.
        }
      }
      return results
    } catch (error) {
      if (!isEnoent(error)) return results
      const parent = dirname(current)
      if (parent === current) return results
      tailSegments.push(basename(current))
      current = parent
    }
  }
}

function pathPrefixesOf(path: string): readonly string[] {
  const resolvedPath = resolve(path)
  const prefixes = new Set<string>()
  prefixes.add(normalizePathPrefix(resolvedPath))
  const rawNativeRealpath: unknown = Reflect.get(realpathSync, 'native')
  const nativeRealpath: ((target: string) => string) | undefined = typeof rawNativeRealpath === 'function'
    ? target => String(Reflect.apply(rawNativeRealpath, realpathSync, [target]))
    : undefined
  for (const real of resolveRealpaths(resolvedPath, nativeRealpath)) {
    prefixes.add(normalizePathPrefix(real))
  }
  return [...prefixes]
}

function computeLinkedPrefixes(resolution: RuntimeResolution): readonly string[] {
  const prefixes = new Set<string>()
  for (const root of resolution.linkedRoots) {
    for (const prefix of pathPrefixesOf(root.realPath)) prefixes.add(prefix)
  }
  return [...prefixes]
}

function computeProfileScopePrefixes(resolution: RuntimeResolution): readonly string[] {
  const prefixes = new Set<string>()
  for (const prefix of pathPrefixesOf(resolution.profilesDir)) prefixes.add(prefix)
  if (resolution.profileDir !== undefined) {
    for (const prefix of pathPrefixesOf(resolution.profileDir)) prefixes.add(prefix)
  }
  return [...prefixes]
}

function hasPrefixWithin(candidates: readonly string[], prefixes: readonly string[]): boolean {
  if (prefixes.length === 0) return false
  for (const candidate of candidates) {
    for (const prefix of prefixes) {
      if (candidate.startsWith(prefix)) return true
    }
  }
  return false
}

function isWithinPrefixes(path: string, prefixes: readonly string[]): boolean {
  if (prefixes.length === 0) return false
  return hasPrefixWithin(pathPrefixesOf(path), prefixes)
}

function computeManagedEntryDirs(
  resolution: RuntimeResolution,
  linkedPrefixes: readonly string[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const managed = new Map<string, Set<string>>()
  for (const entry of resolution.entries) {
    if (isWithinPrefixes(entry.packageDir, linkedPrefixes)) continue
    let dirs = managed.get(entry.name)
    if (dirs === undefined) {
      dirs = new Set<string>()
      managed.set(entry.name, dirs)
    }
    for (const prefix of pathPrefixesOf(entry.packageDir)) dirs.add(prefix)
  }
  return managed
}

/** Package lookup shared by metadata consumers in one profile process. */
export class PluginPackages extends Service {
  private packages = new Map<string, PluginPackage | undefined>()
  private metaCache = new Map<string, PluginLocalizedMeta | undefined>()
  private linkedPrefixes: readonly string[] = []
  private profileScopePrefixes: readonly string[] = []
  private managedEntryDirs: ReadonlyMap<string, ReadonlySet<string>> = new Map()
  private readonly interception: RuntimeInterception | undefined
  private disposeWorkerResolution: (() => void) | undefined
  private current: RuntimeResolution | undefined
  private disposed = false

  constructor(ctx: Context, config: PluginPackagesConfig = {}) {
    super(ctx, 'pluginPackages')
    if (config.resolution === undefined) return
    this.current = config.resolution
    this.linkedPrefixes = computeLinkedPrefixes(config.resolution)
    this.profileScopePrefixes = computeProfileScopePrefixes(config.resolution)
    this.managedEntryDirs = computeManagedEntryDirs(config.resolution, this.linkedPrefixes)
    const interception = installRuntimeInterception(config.resolution)
    this.disposeWorkerResolution = registerWorkerResolution(config.resolution)
    this.interception = interception
    ctx.effect(() => () => {
      this.disposed = true
      this.metaCache.clear()
      this.disposeWorkerResolution?.()
      interception.dispose()
    }, 'profile package resolution')
  }

  /** The published runtime resolution, or `undefined` when Node resolves packages alone. */
  get resolution(): RuntimeResolution | undefined {
    return this.current
  }

  /**
   * Publish a complete successor generation for this process and subsequently created Workers.
   * Profile mappings and local package names may be removed after their plugins stop; linked roots may also be removed.
   * Retained profile mappings may change their declarer and version, but not their normalized directory or scope;
   * installation mappings must remain unchanged. Publication does not unload modules or clear Node caches.
   * @param successor - fully constructed generation accepted by {@link RuntimeInterception.replace}.
   */
  replace(successor: RuntimeResolution): void {
    if (this.interception === undefined) throw new Error('plugin-packages: runtime resolution is not installed')
    this.interception.replace(successor)
    this.current = successor
    this.linkedPrefixes = computeLinkedPrefixes(successor)
    this.profileScopePrefixes = computeProfileScopePrefixes(successor)
    this.managedEntryDirs = computeManagedEntryDirs(successor, this.linkedPrefixes)
    this.packages = new Map()
    this.metaCache = new Map()
    this.disposeWorkerResolution?.()
    this.disposeWorkerResolution = registerWorkerResolution(successor)
  }

  /**
   * Publish the latest generation computed by the installed resolution through {@link replace}. Package contents
   * and loaded modules are not reloaded.
   * @throws when no resolution is installed, it is plain data rather than a {@link ProfileRuntimeResolution},
   * reading the latest files fails, or the successor is rejected. A computed resolution without a profile can refresh.
   */
  async refresh(): Promise<void> {
    if (!(this.current instanceof ProfileRuntimeResolution)) {
      throw new Error('plugin-packages: the installed runtime resolution cannot be recomputed')
    }
    this.replace(await this.current.computeLatestResolution())
  }

  /**
   * Locate the package named by a specifier without requiring a package export.
   * @param specifier - module specifier whose package owns the requested module.
   * @param parentURL - URL whose Node lookup order applies.
   * @returns the parsed package, or undefined when no package owns the request.
   */
  packageOf(specifier: string, parentURL: string): PluginPackage | undefined {
    const name = barePackageName(specifier)
    if (name === undefined) return undefined
    const dir = this.interception === undefined
      ? packageDirFromParent(name, parentURL)
      : this.interception.packageDir(name, parentURL)
    if (dir === undefined) return undefined
    const key = JSON.stringify({ dir, name })
    if (!this.packages.has(key)) this.packages.set(key, readPackage(dir, name))
    return this.packages.get(key)
  }

  /**
   * Read display metadata without loading or activating the target plugin.
   * @param specifier - configured package module, including package subpaths.
   * @param parentURL - owning Loader tree's resolution base.
   * @returns local display metadata or its diagnostic; undefined for non-package requests or absent metadata.
   */
  metaOf(specifier: string, parentURL: string): PluginLocalizedMeta | undefined {
    if (this.disposed || this.current === undefined || this.interception === undefined) {
      return readPluginMeta(specifier, parentURL)
    }
    const name = barePackageName(specifier)
    if (name === undefined) return readPluginMeta(specifier, parentURL)
    const cacheKey = `${parentURL}\0${specifier}`
    if (this.metaCache.has(cacheKey)) {
      const cached = this.metaCache.get(cacheKey)
      this.metaCache.delete(cacheKey)
      this.metaCache.set(cacheKey, cached)
      return clonePluginMeta(cached)
    }
    const allowedDirs = this.managedEntryDirs.get(name)
    if (allowedDirs === undefined) return readPluginMeta(specifier, parentURL)
    const parentPath = filePathFromUrl(parentURL)
    if (parentPath === undefined) return readPluginMeta(specifier, parentURL)
    const parentPrefixes = pathPrefixesOf(parentPath)
    if (!hasPrefixWithin(parentPrefixes, this.profileScopePrefixes)
      || hasPrefixWithin(parentPrefixes, this.linkedPrefixes)) {
      return readPluginMeta(specifier, parentURL)
    }
    const resolvedDir = this.interception.packageDir(name, parentURL)
    if (resolvedDir === undefined) return readPluginMeta(specifier, parentURL)
    const resolvedPrefixes = pathPrefixesOf(resolvedDir)
    if (hasPrefixWithin(resolvedPrefixes, this.linkedPrefixes)
      || !resolvedPrefixes.some(prefix => allowedDirs.has(prefix))) {
      return readPluginMeta(specifier, parentURL)
    }
    const meta = readPluginMeta(specifier, parentURL)
    if (meta?.error === undefined) {
      this.setMetaCache(cacheKey, clonePluginMeta(meta))
    }
    return meta
  }

  private setMetaCache(key: string, value: PluginLocalizedMeta | undefined): void {
    if (this.metaCache.has(key)) this.metaCache.delete(key)
    else if (this.metaCache.size >= MAX_META_CACHE_ENTRIES) {
      const oldest = this.metaCache.keys().next()
      if (!oldest.done) this.metaCache.delete(oldest.value)
    }
    this.metaCache.set(key, value)
  }
}

function packageDirFromParent(name: string, parentURL: string): string | undefined {
  for (const searchPath of createRequire(parentURL).resolve.paths(name) as string[]) {
    const candidate = join(searchPath, name)
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  return undefined
}
