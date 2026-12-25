import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import type { FSWatcher } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as plugin from '../src/raglite.ts'
import {
  LibraryFolderWatcher,
  syncLinkedFolder,
  validateLinkedFolderPath,
  type LinkedFolderStoreTarget,
} from '../src/raglite/folder-watcher.ts'
import { closeRagliteDatabases } from '../src/raglite/sqlite-index.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'

async function withIsolatedTempHome(prefix: string): Promise<{ readonly base: string; readonly docs: string }> {
  const base = await mkdtemp(join(tmpdir(), prefix))
  const home = join(base, 'home')
  const docs = join(base, 'arbitrary-project-docs')
  await Promise.all([mkdir(home, { recursive: true }), mkdir(docs, { recursive: true })])
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('DSH_HOME', join(home, '.dsh'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    closeRagliteDatabases()
    await rm(base, { recursive: true, force: true })
  })
  return { base, docs }
}

it('validates arbitrary local folder paths and rejects roots, system dirs, and escaping symlinks', async () => {
  const { base, docs } = await withIsolatedTempHome('avenlo-folder-val-')
  const arbitraryNested = join(docs, 'my-notes-2026', 'drafts')
  await mkdir(arbitraryNested, { recursive: true })
  const canonical = await validateLinkedFolderPath(arbitraryNested)
  expect(canonical.toLowerCase()).toContain('drafts')

  const driveRoot = parse(base).root
  await expect(validateLinkedFolderPath(driveRoot)).rejects.toThrow(/根目录/u)
  await expect(validateLinkedFolderPath('relative/path')).rejects.toThrow(/绝对/u)

  const avenloInternal = dshHomePath('avenlo')
  await mkdir(avenloInternal, { recursive: true })
  await expect(validateLinkedFolderPath(avenloInternal)).rejects.toThrow(/Avenlo/u)

  const outsideDir = await mkdtemp(join(tmpdir(), 'avenlo-outside-'))
  onTestFinished(async () => { await rm(outsideDir, { recursive: true, force: true }) })
  const linkPath = join(docs, 'escape-link')
  let symlinkCreated = true
  try {
    await symlink(outsideDir, linkPath, 'dir')
  } catch {
    symlinkCreated = false
  }
  if (symlinkCreated) {
    await expect(validateLinkedFolderPath(linkPath, { allowedRoot: docs })).rejects.toThrow()
  }
})

it('performs mtime+size fast-path skip and debounced add/edit/delete sync with polling fallback and clean dispose', async () => {
  const { base, docs } = await withIsolatedTempHome('avenlo-folder-watch-')
  const storeDir = join(base, 'lib-store')
  await mkdir(storeDir, { recursive: true })

  const store = new RagliteWorkspaceStore(
    '',
    '11111111-1111-4111-8111-111111111111',
    storeDir,
    createNodeRagliteEngine(storeDir),
    {
      workspaceId: '11111111-1111-4111-8111-111111111111',
      libraryId: '11111111-1111-4111-8111-111111111111',
      libraryName: 'Notes',
      allowCrossWorkspace: true,
    },
  )
  onTestFinished(async () => { await store.close() })

  const target: LinkedFolderStoreTarget = {
    libraryId: '11111111-1111-4111-8111-111111111111',
    libraryDir: storeDir,
    store,
  }
  const canonicalDocs = await validateLinkedFolderPath(docs)
  const noteFile = join(canonicalDocs, 'design.md')
  await writeFile(noteFile, '# Design Notes\n\nInitial version with alpha token ALMOND-101.\n', 'utf8')

  const originalSpy = vi.spyOn(store, 'importOriginal')
  const first = await syncLinkedFolder(target, canonicalDocs, AbortSignal.timeout(10_000))
  expect(first.added).toHaveLength(1)
  expect(first.unchangedCount).toBe(0)
  expect(originalSpy).toHaveBeenCalledTimes(1)

  const second = await syncLinkedFolder(target, canonicalDocs, AbortSignal.timeout(10_000))
  expect(second.added).toEqual([])
  expect(second.updated).toEqual([])
  expect(second.removed).toEqual([])
  expect(second.unchangedCount).toBe(1)
  expect(originalSpy).toHaveBeenCalledTimes(1)

  const touchedAt = new Date(Date.now() + 5000)
  await utimes(noteFile, touchedAt, touchedAt)
  const sameShaAfterMtimeBump = await syncLinkedFolder(target, canonicalDocs, AbortSignal.timeout(10_000))
  expect(sameShaAfterMtimeBump.unchangedCount).toBe(1)
  expect(originalSpy).toHaveBeenCalledTimes(1)

  let emitWatchEvent: ((eventType: 'rename' | 'change', filename: string | null) => void) | undefined
  let closeCalls = 0
  const syncedEvents: Array<{ added: readonly string[]; updated: readonly string[]; removed: readonly string[] }> = []
  const watcher = new LibraryFolderWatcher({
    debounceMs: 40,
    onSynced: (_libId, result) => { syncedEvents.push(result) },
    watchFactory: ((_path: unknown, _options: unknown, listener?: (eventType: 'rename' | 'change', filename: string | null) => void) => {
      emitWatchEvent = (eventType, filename) => {
        if (typeof listener === 'function') listener(eventType, filename ?? '')
      }
      const emitter = new EventEmitter()
      const handle: FSWatcher = Object.assign(emitter, {
        close: () => { closeCalls += 1 },
        ref: () => handle,
        unref: () => handle,
      })
      return handle
    }) as typeof import('node:fs').watch,
  })
  onTestFinished(async () => { await watcher.dispose() })

  watcher.reconcileLibrary(target, [canonicalDocs])
  expect(watcher.activeSlotCount).toBe(1)
  expect(watcher.activeWatchHandleCount).toBe(1)

  await writeFile(noteFile, '# Design Notes\n\nEdited version with beta token BERYL-202.\n', 'utf8')
  const addedFile = join(canonicalDocs, 'sub', 'extra.txt')
  await mkdir(dirname(addedFile), { recursive: true })
  await writeFile(addedFile, 'Extra document token CEDAR-303.', 'utf8')

  emitWatchEvent?.('change', 'design.md')
  emitWatchEvent?.('rename', 'sub/extra.txt')
  await vi.waitFor(() => {
    expect(syncedEvents.some(e => e.added.length === 1 && e.updated.length === 1)).toBe(true)
  }, { timeout: 5000 })

  await rm(addedFile)
  emitWatchEvent?.('rename', 'sub/extra.txt')
  await vi.waitFor(() => {
    expect(syncedEvents.some(e => e.removed.length === 1)).toBe(true)
  }, { timeout: 5000 })

  // Graceful fallback polling when recursive fs.watch is unsupported.
  const pollErrors: unknown[] = []
  const fallbackWatcher = new LibraryFolderWatcher({
    fallbackPollIntervalMs: 60,
    onError: (_lib, _folder, err) => { pollErrors.push(err) },
    watchFactory: () => { throw new Error('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') },
  })
  onTestFinished(async () => { await fallbackWatcher.dispose() })
  fallbackWatcher.reconcileLibrary(target, [canonicalDocs])
  expect(pollErrors).toHaveLength(1)
  expect(fallbackWatcher.activeTimerCount).toBe(1)

  await watcher.dispose()
  await watcher.dispose()
  await fallbackWatcher.dispose()
  expect(closeCalls).toBe(1)
  expect(watcher.activeSlotCount).toBe(0)
  expect(watcher.activeWatchHandleCount).toBe(0)
  expect(watcher.activeTimerCount).toBe(0)
  expect(fallbackWatcher.activeSlotCount).toBe(0)
  expect(fallbackWatcher.activeTimerCount).toBe(0)
})

it('links/unlinks arbitrary folders via owner-only @Remote RPCs and purges unlinked indexes', async () => {
  const { docs } = await withIsolatedTempHome('avenlo-folder-remote-')
  const customFolder = join(docs, 'random-personal-vault')
  await mkdir(customFolder, { recursive: true })
  await writeFile(join(customFolder, 'roadmap.md'), '# Roadmap\n\nArbitrary folder keyword QUARTZ-808.\n', 'utf8')

  const ctx = new Context()
  await ctx.plugin((scope) => {
    new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
  }).await()
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(plugin, { embeddingMode: 'lexical' }).await()
  onTestFinished(async () => { await ctx.fiber.dispose() })

  const ownerRemote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi
  const guestRemote = ctx.extend({
    invocation: { peer: { principal: { kind: 'test-knowledge-guest' } } } as Context['invocation'],
  }).avenloKnowledgeUi

  const lib = await ownerRemote.createLibrary('Arbitrary Vault', AbortSignal.timeout(10_000))
  await expect(guestRemote.linkLibraryFolder(lib.id, customFolder, AbortSignal.timeout(10_000))).rejects.toThrow(/仅拥有者/u)
  await expect(guestRemote.listLinkedFolders(lib.id, AbortSignal.timeout(10_000))).rejects.toThrow(/仅拥有者/u)
  await expect(guestRemote.unlinkLibraryFolder(lib.id, customFolder, AbortSignal.timeout(10_000))).rejects.toThrow(/仅拥有者/u)

  const linked = await ownerRemote.linkLibraryFolder(lib.id, customFolder, AbortSignal.timeout(15_000))
  expect(linked).toHaveLength(1)
  const listed = await ownerRemote.listLinkedFolders(lib.id, AbortSignal.timeout(10_000))
  expect(listed).toEqual(linked)

  const hitRes = await ownerRemote.searchLibrary(lib.id, 'QUARTZ-808', undefined, undefined, AbortSignal.timeout(10_000))
  expect(hitRes.hits).toHaveLength(1)
  expect(hitRes.hits[0]?.snippet).toContain('QUARTZ-808')

  const afterUnlink = await ownerRemote.unlinkLibraryFolder(lib.id, customFolder, AbortSignal.timeout(15_000))
  expect(afterUnlink).toEqual([])
  const postSearch = await ownerRemote.searchLibrary(lib.id, 'QUARTZ-808', undefined, undefined, AbortSignal.timeout(10_000))
  expect(postSearch.hits).toHaveLength(0)
})

it('skips ENOENT files vanishing before SHA-256 hashing without aborting the rest of the sync batch', async () => {
  const { base, docs } = await withIsolatedTempHome('avenlo-folder-enoent-')
  const storeDir = join(base, 'lib-store-enoent')
  await mkdir(storeDir, { recursive: true })

  const store = new RagliteWorkspaceStore(
    '',
    '22222222-2222-4222-8222-222222222222',
    storeDir,
    createNodeRagliteEngine(storeDir),
    {
      workspaceId: '22222222-2222-4222-8222-222222222222',
      libraryId: '22222222-2222-4222-8222-222222222222',
      libraryName: 'EnoentResilience',
      allowCrossWorkspace: true,
    },
  )
  onTestFinished(async () => { await store.close() })

  const canonicalDocs = await validateLinkedFolderPath(docs)
  const vanishingNew = join(canonicalDocs, 'a-vanish.md')
  const surviving = join(canonicalDocs, 'b-keep.md')
  await writeFile(vanishingNew, '# Ephemeral Draft\n\nTemporary file VANISH-1.\n', 'utf8')
  await writeFile(surviving, '# Durable Note\n\nPersistent token SURVIVE-2.\n', 'utf8')

  // Remove a-vanish.md deterministically AFTER scanLinkedFolderFiles completes and BEFORE computeFileSha256 runs.
  let deleteOnIndexedRead = true
  const wrappedStore: LinkedFolderStoreTarget['store'] = {
    files: (offset, limit, signal) => store.files(offset, limit, signal),
    indexedFileRefs: async (signal) => {
      if (deleteOnIndexedRead) {
        deleteOnIndexedRead = false
        await rm(vanishingNew, { force: true })
      }
      return await store.indexedFileRefs(signal)
    },
    importOriginal: upload => store.importOriginal(upload),
    removeOriginal: (path, expectedSha256, signal, validate, expectedRev) =>
      store.removeOriginal(path, expectedSha256, signal, validate, expectedRev),
  }

  const target: LinkedFolderStoreTarget = {
    libraryId: '22222222-2222-4222-8222-222222222222',
    libraryDir: storeDir,
    store: wrappedStore,
  }

  const first = await syncLinkedFolder(target, canonicalDocs, AbortSignal.timeout(10_000))
  expect(first.added).toHaveLength(1)
  expect(first.added[0]).toContain('b-keep.md')
  expect(first.added.some(p => p.includes('a-vanish.md'))).toBe(false)

  // Previously indexed file that gets modified then vanishes before hashing must NOT be added to seenPaths
  // so it is cleanly removed while a sibling new file is still synced.
  const newSibling = join(canonicalDocs, 'c-added.md')
  await writeFile(surviving, '# Durable Note\n\nChanged right before deletion.\n', 'utf8')
  await writeFile(newSibling, '# Sibling\n\nToken SIBLING-3.\n', 'utf8')
  let deleteExistingOnRead = true
  const targetSecond: LinkedFolderStoreTarget = {
    ...target,
    store: {
      ...wrappedStore,
      indexedFileRefs: async (signal) => {
        if (deleteExistingOnRead) {
          deleteExistingOnRead = false
          await rm(surviving, { force: true })
        }
        return await store.indexedFileRefs(signal)
      },
    },
  }

  const second = await syncLinkedFolder(targetSecond, canonicalDocs, AbortSignal.timeout(10_000))
  expect(second.added).toHaveLength(1)
  expect(second.added[0]).toContain('c-added.md')
  expect(second.removed).toHaveLength(1)
  expect(second.removed[0]).toContain('b-keep.md')
})
