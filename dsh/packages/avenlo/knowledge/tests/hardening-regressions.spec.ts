import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  activeKnowledgeWorkerCount,
  disposeAllKnowledgeWorkers,
  disposeKnowledgeWorker,
  runSqliteWorkerTask,
} from '../src/shared/sqlite-worker.ts'
import { buildSnippet } from '../src/bm25.ts'
import { createLocalEmbeddingProvider } from '../src/local-embedding.ts'
import { RagflowWorkspaceStore } from '../src/ragflow/store.ts'
import { verifyCitationSpans } from '../src/raglite/citation-span-check.ts'
import { documentPreviewCitation } from '../src/raglite/citations.ts'
import { normalizePathKey, resolveLinkedDiskFile, validateLinkedFolderPath } from '../src/raglite/folder-validation.ts'
import { assertKnowledgeUploadName, publishKnowledgeOriginal } from '../src/upload.ts'

const cleanupDirs: string[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await disposeAllKnowledgeWorkers()
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('knowledge backend hardening regressions', () => {
  it('serializes runSqliteWorkerTask behind an in-flight disposeKnowledgeWorker for the same dbPath', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-kb-worker-dispose-'))
    cleanupDirs.push(dir)
    const dbPath = join(dir, 'raglite-sqlite-v1.sqlite')

    await runSqliteWorkerTask(dbPath, {
      kind: 'raglite-replace',
      request: {
        dbPath,
        source: {
          path: 'doc.txt',
          sha256: 'a'.repeat(64),
          format: 'text',
          chunks: [{ text: 'hello sqlite worker serialization' }],
        },
      },
    })
    expect(activeKnowledgeWorkerCount()).toBe(1)

    const disposing = disposeKnowledgeWorker(dbPath)
    const searchAfterDispose = runSqliteWorkerTask(dbPath, {
      kind: 'raglite-search',
      request: {
        dbPath,
        query: 'serialization',
        active: [{ path: 'doc.txt', sha256: 'a'.repeat(64) }],
        limit: 5,
      },
    })

    const [, result] = await Promise.all([disposing, searchAfterDispose])
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]?.path).toBe('doc.txt')
    expect(activeKnowledgeWorkerCount()).toBe(1)
  })

  it('tracks idle worker recycle through trackDispose so concurrent tasks and disposeAll await shutdown cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-kb-worker-idle-recycle-'))
    cleanupDirs.push(dir)
    const dbPath = join(dir, 'raglite-sqlite-v1.sqlite')

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await runSqliteWorkerTask(dbPath, {
        kind: 'raglite-replace',
        request: {
          dbPath,
          source: {
            path: 'idle.txt',
            sha256: 'b'.repeat(64),
            format: 'text',
            chunks: [{ text: 'idle recycle serialization verification' }],
          },
        },
      })
      expect(activeKnowledgeWorkerCount()).toBe(1)

      // Trigger the 15s idle recycle timer; recycle enters tracked disposingWorkers immediately
      vi.advanceTimersByTime(15_000)

      // Immediately launch a concurrent task on the same dbPath while recycle is in flight
      const searchPromise = runSqliteWorkerTask(dbPath, {
        kind: 'raglite-search',
        request: {
          dbPath,
          query: 'serialization',
          active: [{ path: 'idle.txt', sha256: 'b'.repeat(64) }],
          limit: 5,
        },
      })
      const result = await searchPromise
      expect(result.hits).toHaveLength(1)
      expect(result.hits[0]?.path).toBe('idle.txt')
      expect(activeKnowledgeWorkerCount()).toBe(1)

      // Trigger another idle recycle and immediately verify disposeAllKnowledgeWorkers awaits it cleanly
      vi.advanceTimersByTime(15_000)
      await disposeAllKnowledgeWorkers()
      expect(activeKnowledgeWorkerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels unread HTTP response body when local embedding endpoint returns non-OK status', async () => {
    const cancel = vi.fn(async () => undefined)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ cancel }), { status: 503 })))

    const provider = createLocalEmbeddingProvider({
      endpoint: 'http://127.0.0.1:11434/v1/embeddings',
      model: 'nomic-embed-text',
    })
    await expect(provider.embed(['hello'])).rejects.toThrow('HTTP 503')
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('terminates RagflowWorkspaceStore.watchStatus cleanly without throwing when aborted mid-poll', async () => {
    const abort = new AbortController()
    const store = new RagflowWorkspaceStore(
      '/workspace',
      'a'.repeat(24),
      async (signal) => {
        abort.abort(new DOMException('cancelled', 'AbortError'))
        signal?.throwIfAborted()
        throw new Error('unreachable')
      },
      1024 * 1024,
    )

    const snapshots = []
    for await (const snapshot of store.watchStatus(abort.signal)) {
      snapshots.push(snapshot)
    }
    expect(snapshots).toEqual([])
  })

  it('blocks nested symlink escape in publishKnowledgeOriginal, cleans staging temp file, and tracks atomic creation', async () => {
    const base = await mkdtemp(join(tmpdir(), 'avenlo-kb-nested-symlink-'))
    cleanupDirs.push(base)
    const workspace = join(base, 'workspace')
    const outside = join(base, 'outside')
    const kbDir = join(workspace, '.avenlo', 'knowledge')
    await mkdir(join(kbDir, 'a'), { recursive: true })
    await mkdir(outside, { recursive: true })
    await symlink(outside, join(kbDir, 'a', 'b'))

    const makeStream = (text: string) => new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text))
        controller.close()
      },
    })

    await expect(publishKnowledgeOriginal(workspace, 1024 * 1024, {
      name: 'secret.md',
      linkedRelativePath: 'a/b/secret.md',
      body: makeStream('confidential'),
      signal: new AbortController().signal,
      validateWorkspace: async () => {},
      reportIncomplete: () => {},
    })).rejects.toMatchObject({ code: 'knowledge/workspace-unavailable' })

    await expect(readFile(join(outside, 'secret.md'), 'utf8')).rejects.toThrow()
    const entries = await readdir(kbDir)
    expect(entries.filter(item => item.startsWith('.upload-'))).toEqual([])

    const first = await publishKnowledgeOriginal(workspace, 1024 * 1024, {
      name: 'guide.md',
      linkedRelativePath: 'notes/specs/guide.md',
      body: makeStream('same-payload'),
      signal: new AbortController().signal,
      validateWorkspace: async () => {},
      reportIncomplete: () => {},
    })
    expect(first.created).toBe(true)

    const duplicate = await publishKnowledgeOriginal(workspace, 1024 * 1024, {
      name: 'guide.md',
      linkedRelativePath: 'notes/specs/guide.md',
      body: makeStream('same-payload'),
      signal: new AbortController().signal,
      validateWorkspace: async () => {},
      reportIncomplete: () => {},
    })
    expect(duplicate.created).toBe(false)
  })

  it('preserves UTF-16 entity alignment after supplementary emojis and strips CJK punctuation from Han context bigrams', () => {
    const evidence = ['2026-05-01 Alpha 营收为 42 万元。\n2026-05-01 Beta 营收为 99 万元。']
    expect(verifyCitationSpans('📌🚀✅ 2026-05-01 Alpha 营收为 99 万元。', evidence).verified).toBe(false)
    expect(verifyCitationSpans('📌🚀✅ 2026-05-01 Alpha 营收为 42 万元。', evidence).verified).toBe(true)

    const emojiEvidence = ['📌🚀✅ 2026-05-01 Alpha revenue is 42.\n📌🚀✅ 2026-05-01 Beta revenue is 99.']
    expect(verifyCitationSpans('2026-05-01 Alpha revenue is 42.', emojiEvidence).verified).toBe(true)

    const bracketEvidence = ['【净利】为 42 万元。\n「毛利」为 99 万元。']
    expect(verifyCitationSpans('「净利」为 42 万元。', bracketEvidence).verified).toBe(true)
    expect(verifyCitationSpans('「净利」为 99 万元。', bracketEvidence).verified).toBe(false)

    const extBHanEvidence = ['【𠮷】延迟 42ms。\n【乙】延迟 99ms。']
    expect(verifyCitationSpans('𠮷：42ms。', extBHanEvidence).verified).toBe(true)
    expect(verifyCitationSpans('𠮷：99ms。', extBHanEvidence).verified).toBe(false)
  })

  it('rejects Windows volume/GLOBALROOT device paths, \\\\?\\ drive prefixes, NT \\??\\ paths, and NTFS ADS streams before disk probes', async () => {
    await expect(validateLinkedFolderPath('\\\\?\\C:\\Users\\Alice\\Docs')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('//?/C:/Users/Alice/Docs')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('\\\\?\\C:\\Windows')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('\\\\?\\Volume{b75e2c83-0000-0000-0000-602f00000000}\\')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\Windows')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('\\\\??\\GLOBALROOT\\Device\\HarddiskVolume1\\Windows')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('\\\\??\\UNC\\evil\\share')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('//??/UNC/evil/share')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('/??/UNC/evil/share')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('\\??\\C:\\Users\\Alice\\Docs')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('/??/C:/Users/Alice/Docs')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('\\\\??\\C:\\Windows')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('\\\\??')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('\\\\.\\PhysicalDrive0')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('\\\\.\\C:\\Users\\Alice\\Docs')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('\\??\\UNC\\attacker.example\\share')).rejects.toThrow(/UNC|设备路径/u)
    await expect(validateLinkedFolderPath('C:\\Users\\Alice\\Docs:hidden')).rejects.toThrow(/UNC|设备路径/u)
    expect(normalizePathKey('C:\\Work\\Docs\\')).toBe(normalizePathKey('c:/work/docs'))
  })

  it('truncates citations and BM25 snippets without splitting UTF-16 surrogate pairs', () => {
    const hasLoneSurrogate = (text: string): boolean => {
      for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i)
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
          if (next < 0xdc00 || next > 0xdfff) return true
          i += 1
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true
        }
      }
      return false
    }

    const quoteWithBoundaryEmoji = `${'a'.repeat(279)}😀tail`
    const preview = documentPreviewCitation(
      'ws-utf16',
      {
        path: 'notes.md',
        format: 'text',
        stale: false,
        currentSha256: 'a'.repeat(64),
        content: quoteWithBoundaryEmoji,
      },
      'a'.repeat(64),
      quoteWithBoundaryEmoji,
    )
    expect(preview).toBeDefined()
    expect(preview?.quote.length).toBe(279)
    expect(hasLoneSurrogate(preview?.quote ?? '')).toBe(false)

    const headEmojiText = `${'b'.repeat(239)}😀${'c'.repeat(40)}`
    const headSnippet = buildSnippet(headEmojiText, 'unmatched-term')
    expect(hasLoneSurrogate(headSnippet)).toBe(false)
    expect(headSnippet).toBe(`${'b'.repeat(239)}...`)

    const centeredEmojiText = `${'😀'.repeat(70)}xTARGETx${'𠮷'.repeat(70)}`
    const centeredSnippet = buildSnippet(centeredEmojiText, 'xTARGETx')
    expect(hasLoneSurrogate(centeredSnippet)).toBe(false)
    expect(centeredSnippet).toContain('xTARGETx')
  })

  it('returns undefined for prototype-chain keys in resolveLinkedDiskFile', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-kb-proto-key-'))
    cleanupDirs.push(dir)
    await writeFile(join(dir, 'linked-folders-state.json'), JSON.stringify({ version: 1, entries: {} }), 'utf8')
    for (const key of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
      await expect(resolveLinkedDiskFile(dir, [dir], key)).resolves.toBeUndefined()
    }
  })

  it('rejects extended Windows reserved device names in assertKnowledgeUploadName', () => {
    for (const name of ['CONIN$', 'CONIN$.txt', 'CONOUT$', 'CONOUT$.log', 'COM0', 'LPT0.md', 'COM¹.txt', 'LPT².txt', 'COM³.txt', 'CON .txt', 'NUL   .md']) {
      expect(() => { assertKnowledgeUploadName(name) }, name).toThrow()
    }
    expect(() => { assertKnowledgeUploadName('console.log') }).not.toThrow()
  })
})
