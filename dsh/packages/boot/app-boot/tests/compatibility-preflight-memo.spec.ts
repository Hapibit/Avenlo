/** Per-invocation memoization invariants for compatibility preflight. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  PROFILE_COMPATIBILITY_FILENAME, PluginPackages, getDshRuntimeVersion,
  prepareProfileEntries, prepareProfilePatches, type ProfileContext,
} from '../src/index.ts'
import { evaluatePluginCompatibility } from '../src/plugin-compatibility.ts'

vi.mock('node:fs', { spy: true })
vi.mock('node:module', { spy: true })
vi.mock('../src/plugin-compatibility.ts', { spy: true })

const runtime = getDshRuntimeVersion()

function createFixture() {
  const temporary = mkdtempSync(join(tmpdir(), 'dsh-preflight-memo-'))
  const dir = realpathSync(temporary)
  const ctx = new Context()
  const warnings: string[] = []
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    warnings.push(String(chunk))
    return true
  })
  onTestFinished(async () => {
    stderr.mockRestore()
    try { await ctx.fiber.dispose() } finally { rmSync(temporary, { recursive: true, force: true }) }
  })

  const profile: ProfileContext = {
    name: 'preflight-memo',
    dir,
    patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(dir, 'package.json'),
    cwd: dir,
    home: dir,
    startedBundles: [],
    overlayPaths: [],
    telemetryDisabledEnv: undefined,
  }
  ctx.provide('profileContext', profile)
  writeFileSync(join(dir, PROFILE_COMPATIBILITY_FILENAME), JSON.stringify({}))

  function writePackage(name: string, manifest: unknown): string {
    const packageDir = join(dir, 'node_modules', name)
    mkdirSync(packageDir, { recursive: true })
    const manifestPath = join(packageDir, 'package.json')
    writeFileSync(manifestPath, typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
    writeFileSync(join(packageDir, 'index.mjs'), 'export function apply() {}\n')
    return manifestPath
  }

  function setExemptions(value: Record<string, string[]>): void {
    writeFileSync(join(dir, PROFILE_COMPATIBILITY_FILENAME), JSON.stringify(value))
  }

  return {
    dir,
    base: `${pathToFileURL(dir).href}/`,
    ctx,
    warnings,
    writePackage,
    setExemptions,
  }
}

describe('compatibility preflight per-invocation memoization', () => {
  it('produces identical outcomes across repeated compatible, incompatible, exempted, unresolvable, and malformed entries', () => {
    const f = createFixture()
    f.writePackage('ok-plugin', { name: 'ok-plugin', version: '1.0.0', type: 'module', exports: './index.mjs' })
    f.writePackage('bad-plugin', {
      name: 'bad-plugin',
      version: '1.0.0',
      peerDependencies: { '@deepseek-ai/dsh-test': '^9.0.0' },
    })
    f.writePackage('exempt-plugin', {
      name: 'exempt-plugin',
      version: '1.0.0',
      peerDependencies: { '@deepseek-ai/dsh-test': '^9.0.0' },
    })
    f.setExemptions({ 'exempt-plugin@1.0.0': [runtime] })
    f.writePackage('broken-json', '{ invalid json')
    f.writePackage('null-json', 'null')
    f.writePackage('bad-peers', { name: 'bad-peers', version: '1.0.0', peerDependencies: ['@deepseek-ai/dsh'] })

    const dirManifest = join(f.dir, 'node_modules', 'dir-manifest')
    mkdirSync(join(dirManifest, 'package.json'), { recursive: true })
    writeFileSync(join(dirManifest, 'index.mjs'), 'export function apply() {}\n')

    const loopDir = join(f.dir, 'loop-pkg')
    mkdirSync(loopDir, { recursive: true })
    symlinkSync('self.mjs', join(loopDir, 'self.mjs'))

    const included = join(f.dir, 'nested.cordis.yml')
    writeFileSync(included, '- id: inc-bad\n  name: bad-plugin\n')

    const entries: EntryOptions[] = [
      { id: 'ok-1', name: 'ok-plugin' },
      { id: 'ok-2', name: 'ok-plugin' },
      { id: 'bad-1', name: 'bad-plugin' },
      { id: 'bad-2', name: 'bad-plugin' },
      { id: 'bad-sub', name: 'bad-plugin/subpath' },
      { id: 'exempt-1', name: 'exempt-plugin' },
      { id: 'exempt-2', name: 'exempt-plugin' },
      { id: 'missing-1', name: './does-not-exist.mjs' },
      { id: 'missing-2', name: './does-not-exist.mjs' },
      { id: 'missing-bare-1', name: 'nonexistent-package' },
      { id: 'missing-bare-2', name: 'nonexistent-package' },
      { id: 'broken-1', name: 'broken-json' },
      { id: 'broken-2', name: 'broken-json' },
      { id: 'null-1', name: 'null-json' },
      { id: 'null-2', name: 'null-json' },
      { id: 'peers-1', name: 'bad-peers' },
      { id: 'peers-2', name: 'bad-peers' },
      { id: 'dir-1', name: './node_modules/dir-manifest/index.mjs' },
      { id: 'dir-2', name: './node_modules/dir-manifest/index.mjs' },
      { id: 'loop-1', name: './loop-pkg/self.mjs' },
      { id: 'loop-2', name: './loop-pkg/self.mjs' },
      { id: 'inc-1', name: 'cordis:include', config: { path: included } },
      { id: 'inc-2', name: 'cordis:include', config: { path: included } },
    ]

    const result = prepareProfileEntries(f.ctx, entries, f.base)
    const byId = new Map(result.map(row => [row.id, row]))

    for (const id of ['ok-1', 'ok-2', 'exempt-1', 'exempt-2', 'missing-1', 'missing-2', 'missing-bare-1', 'missing-bare-2']) {
      expect(byId.get(id)?.disabled, id).toBeUndefined()
    }
    for (const id of [
      'bad-1', 'bad-2', 'bad-sub', 'broken-1', 'broken-2', 'null-1', 'null-2',
      'peers-1', 'peers-2', 'dir-1', 'dir-2', 'loop-1', 'loop-2', 'inc-1', 'inc-2',
    ]) {
      expect(byId.get(id)?.disabled, id).toBe(true)
    }

    const warningFor = (id: string) => f.warnings.find(line => line.includes(`row ${JSON.stringify(id)}:`))
    expect(warningFor('bad-1')).toContain('Plugin bad-plugin@1.0.0 is incompatible with dsh')
    expect(warningFor('bad-2')?.replace('"bad-2"', '"bad-1"')).toBe(warningFor('bad-1'))
    expect(warningFor('bad-sub')?.replace('"bad-sub"', '"bad-1"')).toBe(warningFor('bad-1'))
    expect(warningFor('broken-1')).toContain('its declared dsh requirements cannot be validated:')
    expect(warningFor('broken-2')?.replace('"broken-2"', '"broken-1"')).toBe(warningFor('broken-1'))
    expect(warningFor('null-1')).toContain('Plugin manifest must be an object')
    expect(warningFor('null-2')?.replace('"null-2"', '"null-1"')).toBe(warningFor('null-1'))
    expect(warningFor('peers-1')).toContain('Plugin manifest peerDependencies must be an object')
    expect(warningFor('peers-2')?.replace('"peers-2"', '"peers-1"')).toBe(warningFor('peers-1'))
    expect(warningFor('dir-1')).toContain('its declared dsh requirements cannot be validated:')
    expect(warningFor('dir-2')?.replace('"dir-2"', '"dir-1"')).toBe(warningFor('dir-1'))
    expect(warningFor('loop-1')).toContain('its declared dsh requirements cannot be validated:')
    expect(warningFor('loop-2')?.replace('"loop-2"', '"loop-1"')).toBe(warningFor('loop-1'))
    expect(warningFor('inc-1')).toContain('never rewritten')
    expect(warningFor('inc-2')?.replace('"inc-2"', '"inc-1"')).toBe(warningFor('inc-1'))
  })

  it('has zero cross-call staleness when package.json changes on disk between calls', () => {
    const f = createFixture()
    const manifestPath = f.writePackage('mutable-plugin', { name: 'mutable-plugin', version: '1.0.0' })
    const entries: EntryOptions[] = [{ id: 'mutable', name: 'mutable-plugin' }]

    const first = prepareProfileEntries(f.ctx, entries, f.base)
    expect(first[0]?.disabled).toBeUndefined()
    expect(f.warnings).toEqual([])

    writeFileSync(manifestPath, JSON.stringify({
      name: 'mutable-plugin',
      version: '1.0.0',
      peerDependencies: { '@deepseek-ai/dsh-test': '^9.0.0' },
    }))
    const second = prepareProfileEntries(f.ctx, entries, f.base)
    expect(second[0]?.disabled).toBe(true)
    expect(f.warnings.join('\n')).toContain('mutable-plugin@1.0.0')

    f.warnings.length = 0
    writeFileSync(manifestPath, JSON.stringify({ name: 'mutable-plugin', version: '1.0.1' }))
    const third = prepareProfilePatches(f.ctx, [{ insert: entries }], f.base)
    expect(third).toEqual([{ insert: [{ id: 'mutable', name: 'mutable-plugin' }] }])
    expect(f.warnings).toEqual([])

    // Ancestor manifest walk also starts fresh on every call.
    const deepDir = join(f.dir, 'local-pkg', 'a', 'b')
    mkdirSync(deepDir, { recursive: true })
    writeFileSync(join(deepDir, 'entry.mjs'), 'export function apply() {}\n')
    const relEntries: EntryOptions[] = [{ id: 'local', name: './local-pkg/a/b/entry.mjs' }]

    expect(prepareProfileEntries(f.ctx, relEntries, f.base)[0]?.disabled).toBeUndefined()
    writeFileSync(join(f.dir, 'local-pkg', 'package.json'), JSON.stringify({
      name: 'local-pkg',
      version: '1.0.0',
      engines: { dsh: '^99.0.0' },
    }))
    expect(prepareProfileEntries(f.ctx, relEntries, f.base)[0]?.disabled).toBe(true)
  })

  it('eliminates redundant fs reads, createRequire calls, and compatibility evaluations across 120 rows sharing bare packages', () => {
    const f = createFixture()
    const manifests = [
      f.writePackage('alpha-plugin', { name: 'alpha-plugin', version: '1.0.0' }),
      f.writePackage('beta-plugin', {
        name: 'beta-plugin',
        version: '1.0.0',
        peerDependencies: { '@deepseek-ai/dsh-test': '^9.0.0' },
      }),
      f.writePackage('gamma-plugin', { name: 'gamma-plugin', version: '2.0.0' }),
      f.writePackage('delta-plugin', { name: 'delta-plugin', version: '1.0.0', peerDependencies: ['bad'] }),
    ]

    const specifiers = [
      'alpha-plugin', 'alpha-plugin/sub-a', 'alpha-plugin/sub-b',
      'beta-plugin', 'beta-plugin/sub-a', 'beta-plugin/sub-b',
      'gamma-plugin', 'gamma-plugin/sub-a', 'gamma-plugin/sub-b',
      'delta-plugin', 'delta-plugin/sub-a', 'delta-plugin/sub-b',
    ]
    const entries: EntryOptions[] = Array.from({ length: 120 }, (_, index) => ({
      id: `row-${String(index)}`,
      name: specifiers[index % specifiers.length] as string,
    }))

    vi.mocked(readFileSync).mockClear()
    vi.mocked(createRequire).mockClear()
    vi.mocked(evaluatePluginCompatibility).mockClear()
    vi.mocked(getDshRuntimeVersion).mockClear()

    const result = prepareProfileEntries(f.ctx, entries, f.base)
    expect(result).toHaveLength(120)
    expect(result.filter(row => row.disabled === true)).toHaveLength(60)

    const manifestSet = new Set(manifests)
    const pluginManifestReads = vi.mocked(readFileSync).mock.calls
      .filter(([target]) => typeof target === 'string' && manifestSet.has(target))
    expect(pluginManifestReads).toHaveLength(manifests.length)
    expect(vi.mocked(createRequire)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(evaluatePluginCompatibility)).toHaveBeenCalledTimes(manifests.length)
    expect(vi.mocked(getDshRuntimeVersion)).toHaveBeenCalledTimes(1)
  })

  it('caches realpath and intermediate ancestor directories across 100+ nested file-URL and relative rows', () => {
    const f = createFixture()
    const pkgRoot = join(f.dir, 'workspace-pkg')
    const sharedSub = join(pkgRoot, 'dist', 'features')
    mkdirSync(sharedSub, { recursive: true })
    const rootManifest = join(pkgRoot, 'package.json')
    writeFileSync(rootManifest, JSON.stringify({ name: 'workspace-pkg', version: '1.0.0' }))

    const moduleSpecifiers: string[] = []
    for (let i = 0; i < 10; i++) {
      const leafDir = join(sharedSub, `mod-${String(i)}`)
      mkdirSync(leafDir, { recursive: true })
      const file = join(leafDir, 'index.mjs')
      writeFileSync(file, 'export function apply() {}\n')
      moduleSpecifiers.push(`./workspace-pkg/dist/features/mod-${String(i)}/index.mjs`)
    }

    const entries: EntryOptions[] = Array.from({ length: 120 }, (_, index) => ({
      id: `nested-${String(index)}`,
      name: moduleSpecifiers[index % moduleSpecifiers.length] as string,
    }))

    vi.mocked(readFileSync).mockClear()
    vi.mocked(realpathSync).mockClear()
    vi.mocked(evaluatePluginCompatibility).mockClear()

    const result = prepareProfileEntries(f.ctx, entries, f.base)
    expect(result).toHaveLength(120)
    expect(result.every(row => row.disabled === undefined)).toBe(true)

    // 10 unique module files => at most 10 realpathSync calls despite 120 rows.
    expect(vi.mocked(realpathSync)).toHaveBeenCalledTimes(10)
    // Shared intermediate directories (`dist/features` and `dist`) are probed only once each,
    // and `workspace-pkg/package.json` is read once across all 10 sibling leaves and 120 rows.
    const rootManifestReads = vi.mocked(readFileSync).mock.calls
      .filter(([target]) => target === rootManifest)
    const intermediateProbes = vi.mocked(readFileSync).mock.calls
      .filter(([target]) => target === join(sharedSub, 'package.json') || target === join(pkgRoot, 'dist', 'package.json'))
    expect(rootManifestReads).toHaveLength(1)
    expect(intermediateProbes).toHaveLength(2)
    expect(vi.mocked(evaluatePluginCompatibility)).toHaveBeenCalledTimes(1)
  })

  it('memoizes package service manifest reads and compatibility checks across 120 rows', async () => {
    const f = createFixture()
    const manifests = [
      f.writePackage('svc-ok', { name: 'svc-ok', version: '1.0.0' }),
      f.writePackage('svc-bad', {
        name: 'svc-bad',
        version: '1.0.0',
        peerDependencies: { '@deepseek-ai/dsh-test': '^9.0.0' },
      }),
    ]
    await f.ctx.plugin(PluginPackages)

    const specifiers = ['svc-ok', 'svc-ok/sub', 'svc-bad', 'svc-bad/sub']
    const entries: EntryOptions[] = Array.from({ length: 120 }, (_, index) => ({
      id: `svc-${String(index)}`,
      name: specifiers[index % specifiers.length] as string,
    }))

    const pkgService = f.ctx.get('pluginPackages')
    expect(pkgService).toBeDefined()
    const packageOfSpy = vi.spyOn(pkgService as PluginPackages, 'packageOf')
    onTestFinished(() => { packageOfSpy.mockRestore() })

    vi.mocked(readFileSync).mockClear()
    vi.mocked(evaluatePluginCompatibility).mockClear()

    const result = prepareProfileEntries(f.ctx, entries, f.base)
    expect(result).toHaveLength(120)
    expect(result.filter(row => row.disabled === true)).toHaveLength(60)

    const manifestSet = new Set(manifests)
    const coldManifestReads = vi.mocked(readFileSync).mock.calls
      .filter(([target]) => typeof target === 'string' && manifestSet.has(target))
    // Cold PluginPackages reads each manifest once to populate its own table, and preflight reads each once.
    expect(packageOfSpy).toHaveBeenCalledTimes(specifiers.length)
    expect(coldManifestReads).toHaveLength(manifests.length * 2)
    expect(vi.mocked(evaluatePluginCompatibility)).toHaveBeenCalledTimes(manifests.length)

    // With PluginPackages already warm, a subsequent preflight reads each manifest once across all 120 rows.
    packageOfSpy.mockClear()
    vi.mocked(readFileSync).mockClear()
    vi.mocked(evaluatePluginCompatibility).mockClear()

    const second = prepareProfileEntries(f.ctx, entries, f.base)
    expect(second.filter(row => row.disabled === true)).toHaveLength(60)
    const warmManifestReads = vi.mocked(readFileSync).mock.calls
      .filter(([target]) => typeof target === 'string' && manifestSet.has(target))
    expect(packageOfSpy).toHaveBeenCalledTimes(specifiers.length)
    expect(warmManifestReads).toHaveLength(manifests.length)
    expect(vi.mocked(evaluatePluginCompatibility)).toHaveBeenCalledTimes(manifests.length)
  })

  it('does not poison bareSearchPaths cache when a builtin subpath precedes a denied bare plugin', () => {
    const f = createFixture()
    expect(f.ctx.get('pluginPackages')).toBeUndefined()
    f.writePackage('denied-plugin', {
      name: 'denied-plugin',
      version: '1.0.0',
      peerDependencies: { '@deepseek-ai/dsh-test': '^9.0.0' },
    })

    const result = prepareProfileEntries(
      f.ctx,
      [
        { id: 'a', name: 'buffer/sub' },
        { id: 'b', name: 'denied-plugin' },
      ],
      f.base,
    )
    const byId = new Map(result.map(row => [row.id, row]))

    expect(byId.get('a')?.disabled).toBeUndefined()
    expect(byId.get('b')?.disabled).toBe(true)
    expect(f.warnings.join('\n')).toContain('row "b": Plugin denied-plugin@1.0.0 is incompatible with dsh')
  })

  it('denies an incompatible builtin-named npm package when pluginPackages service is absent', () => {
    const f = createFixture()
    expect(f.ctx.get('pluginPackages')).toBeUndefined()
    f.writePackage('buffer', {
      name: 'buffer',
      version: '1.0.0',
      engines: { dsh: '^99.0.0' },
    })

    const result = prepareProfileEntries(
      f.ctx,
      [{ id: 'buf-bad', name: 'buffer/sub' }],
      f.base,
    )

    expect(result[0]?.disabled).toBe(true)
    expect(f.warnings.join('\n')).toContain('row "buf-bad": Plugin buffer@1.0.0 is incompatible with dsh')
  })
})
