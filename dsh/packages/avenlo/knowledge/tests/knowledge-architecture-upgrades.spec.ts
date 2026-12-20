import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseDocumentBytes, readDocumentSlice } from '../src/parsers.ts'
import { extractPdfPages, resolvePdfOutcomeStatusAndDiagnostic } from '../src/parsers-pdf.ts'
import { extractCsvLines } from '../src/parsers-tabular.ts'
import { verifyCitationSpans, verifyRagliteSearch } from '../src/raglite/citations.ts'
import {
  closeRagliteDatabases,
  executeRagliteReadChunks,
  executeRagliteReadSlice,
  executeRagliteReplace,
  executeRagliteSearch,
  getRagliteVectorCacheStats,
} from '../src/raglite/sqlite-index.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'
import { disposeAllKnowledgeWorkers } from '../src/shared/sqlite-worker.ts'
import type { KnowledgeEmbeddingProvider } from '../src/local-embedding.ts'
import type { KnowledgeReadResult, KnowledgeSearchResponse } from '../src/types.ts'
import { computeWorkspaceHash } from '../src/workspace.ts'
import { buildTestDocx, buildTestPdf } from './fixtures.ts'

function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function makeUpload(name: string, bytes: Uint8Array) {
  return {
    name,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    signal: AbortSignal.timeout(15_000),
    validateWorkspace: async () => {},
    reportIncomplete: () => {},
  }
}

describe('Knowledge Base 5 architectural upgrades', () => {
  let rootDir: string
  const disposables: Array<() => Promise<void> | void> = []

  beforeEach(async () => {
    rootDir = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-kb-5-upgrades-')))
  })

  afterEach(async () => {
    while (disposables.length > 0) {
      await disposables.pop()?.()
    }
    closeRagliteDatabases()
    await disposeAllKnowledgeWorkers()
    vi.unstubAllEnvs()
    await rm(rootDir, { recursive: true, force: true })
  })

  describe('1. RAGLite PRAGMA data_version invalidation', () => {
    it('invalidates RAGLite dense vector cache via PRAGMA data_version when external DB deletes 1 and inserts 1 keeping equal totalCount', () => {
      const dbPath = join(rootDir, 'raglite-dv', 'raglite-sqlite-v1.sqlite')
      const docA = { path: '.avenlo/knowledge/a.md', sha256: sha256Hex('docA'), format: 'text' as const, chunks: [{ text: 'alpha anchor' }] }
      const docB = { path: '.avenlo/knowledge/b.md', sha256: sha256Hex('docB'), format: 'text' as const, chunks: [{ text: 'beta anchor' }] }
      const docC = { path: '.avenlo/knowledge/c.md', sha256: sha256Hex('docC'), format: 'text' as const, chunks: [{ text: 'gamma old target' }] }
      const docD = { path: '.avenlo/knowledge/d.md', sha256: sha256Hex('docD'), format: 'text' as const, chunks: [{ text: 'delta fresh replacement' }] }

      executeRagliteReplace({
        dbPath,
        source: docA,
        vectorModel: 'dv-model',
        segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [1, 0, 0, 0] }],
      })
      executeRagliteReplace({
        dbPath,
        source: docB,
        vectorModel: 'dv-model',
        segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [0, 1, 0, 0] }],
      })
      executeRagliteReplace({
        dbPath,
        source: docC,
        vectorModel: 'dv-model',
        segments: [{ chunkIndex: 0, segmentIndex: 0, vector: [0, 0, 1, 0] }],
      })

      const warm1 = executeRagliteSearch({
        dbPath,
        query: 'unmatched_lexical_probe',
        active: [docA, docB, docC],
        limit: 3,
        embedding: { modelKey: 'dv-model', vector: [0, 0, 1, 0] },
      })
      expect(warm1.hits[0]?.path).toBe(docC.path)
      expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({ fullLoads: 1, vectorCount: 3, cacheHits: 0 })

      executeRagliteSearch({
        dbPath,
        query: 'unmatched_lexical_probe',
        active: [docA, docB, docC],
        limit: 3,
        embedding: { modelKey: 'dv-model', vector: [0, 0, 1, 0] },
      })
      expect(getRagliteVectorCacheStats(dbPath)).toMatchObject({ fullLoads: 1, cacheHits: 1 })

      // External connection deletes docC and inserts docD so COUNT(*) in raglite_embeddings stays unchanged (= 3).
      const extDb = new DatabaseSync(dbPath)
      try {
        const docCRow = extDb.prepare('SELECT doc_id FROM raglite_documents WHERE path = ?').get(docC.path) as { doc_id: string } | undefined
        expect(docCRow?.doc_id).toBeTruthy()
        const docCId = docCRow!.doc_id
        const docDId = sha256Hex(`${docD.path}\0${docD.sha256}`)
        const chunkDId = sha256Hex(`${docDId}\u00000`)
        const vecD = new Uint8Array(new Float32Array([0, 0, 0, 1]).buffer)
        extDb.exec('BEGIN IMMEDIATE')
        extDb.prepare('DELETE FROM raglite_embeddings WHERE chunk_id IN (SELECT chunk_id FROM raglite_chunks WHERE doc_id = ?)').run(docCId)
        extDb.prepare('DELETE FROM raglite_chunks WHERE doc_id = ?').run(docCId)
        extDb.prepare('DELETE FROM raglite_documents WHERE doc_id = ?').run(docCId)
        extDb.prepare(
          'INSERT INTO raglite_documents (doc_id, path, sha256, format, chunk_hash) VALUES (?, ?, ?, ?, ?)',
        ).run(docDId, docD.path, docD.sha256, docD.format, sha256Hex(JSON.stringify(docD.chunks)))
        extDb.prepare(
          'INSERT INTO raglite_chunks (chunk_id, doc_id, chunk_index, section, table_header, body, page, start_line, end_line, path_tokens, section_tokens, search_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(chunkDId, docDId, 0, null, null, docD.chunks[0]!.text, null, null, null, '', '', 'delta')
        extDb.prepare(
          'INSERT INTO raglite_embeddings (chunk_id, segment_index, model_key, dimensions, vector) VALUES (?, ?, ?, ?, ?)',
        ).run(chunkDId, 0, 'dv-model', 4, vecD)
        extDb.exec('COMMIT')
        expect(extDb.prepare('SELECT COUNT(*) AS cnt FROM raglite_embeddings').get()?.cnt).toBe(3)
      } finally {
        extDb.close()
      }

      const afterExternalSwap = executeRagliteSearch({
        dbPath,
        query: 'unmatched_lexical_probe',
        active: [docA, docB, docD],
        limit: 3,
        embedding: { modelKey: 'dv-model', vector: [0, 0, 0, 1] },
      })
      expect(afterExternalSwap.hits[0]?.path).toBe(docD.path)
      const postStats = getRagliteVectorCacheStats(dbPath)
      expect(postStats.fullInvalidations).toBeGreaterThanOrEqual(1)
      expect(postStats.fullLoads).toBe(2)
    })
  })

  describe('2. AND + OR union pool & adjacent/parent context expansion', () => {
    it('prevents pure-OR 256-row truncation via AND + OR union pool and expands controlled neighbor/parent context', () => {
      const dbPath = join(rootDir, 'raglite-union', 'raglite-sqlite-v1.sqlite')
      const active: Array<{ path: string; sha256: string }> = []

      // 270 distractors repeating OrionGateway many times so a pure OR LIMIT 256 pool would exclude the target.
      for (let i = 0; i < 270; i += 1) {
        const path = `.avenlo/knowledge/distractor-${String(i).padStart(3, '0')}.md`
        const sha256 = sha256Hex(path)
        active.push({ path, sha256 })
        executeRagliteReplace({
          dbPath,
          source: {
            path,
            sha256,
            format: 'text',
            chunks: [{
              text: Array.from({ length: 8 }, () => 'OrionGateway').join(' ') + ` shard health check ${i}`,
            }],
          },
        })
      }

      const targetPath = '.avenlo/knowledge/orion-quorum-spec.md'
      const targetSha = sha256Hex(targetPath)
      active.push({ path: targetPath, sha256: targetSha })
      executeRagliteReplace({
        dbPath,
        source: {
          path: targetPath,
          sha256: targetSha,
          format: 'text',
          chunks: [
            {
              section: 'Cluster Architecture',
              startLine: 1,
              endLine: 4,
              text: 'Cluster Architecture overview defines shared epoch fencing across coordinator nodes.',
            },
            {
              section: 'Cluster Architecture > Quorum Lease',
              startLine: 10,
              endLine: 14,
              text: 'OrionGateway coordinates QuorumLease renewal before failover. See next paragraph for grace period.',
            },
            {
              section: 'Cluster Architecture > Quorum Lease',
              startLine: 15,
              endLine: 18,
              text: 'Lease grace window caps recovery at 45 seconds under partition healing.',
            },
          ],
        },
      })

      const result = executeRagliteSearch({
        dbPath,
        query: 'OrionGateway QuorumLease',
        active,
        limit: 3,
      })
      expect(result.hits[0]?.path).toBe(targetPath)
      expect(result.hits[0]?.snippet).toContain('QuorumLease')
      expect(result.supportingHits?.length).toBeGreaterThanOrEqual(1)
      expect(result.supportingHits?.every(hit => hit.path === targetPath)).toBe(true)
      const supportText = result.supportingHits?.map(hit => hit.snippet).join('\n') ?? ''
      expect(supportText.length).toBeLessThanOrEqual(1_200)
      expect(supportText).toMatch(/45 seconds|epoch fencing/)
    })
  })

  describe('3. SHA-256 incremental dedup/skip & no whole-package re-parse on readback', () => {
    it('reuses SQLite chunks & SHA vectors in RAGLite store and skips re-parsing on exact chunk slice readback', async () => {
      const base = join(rootDir, 'sha-raglite')
      const wsDir = join(base, 'ws')
      const stateDir = join(base, 'state')
      await mkdir(wsDir, { recursive: true })
      await mkdir(stateDir, { recursive: true })

      let embedCalls = 0
      const provider: KnowledgeEmbeddingProvider = {
        modelKey: 'raglite-sha-model',
        documentScope: 'knowledge-directory',
        async embed(texts) {
          embedCalls += 1
          return texts.map(() => [0.6, 0.8])
        },
      }
      const baseEngine = createNodeRagliteEngine(stateDir, provider)
      let checkRevCalls = 0
      let readChunksCalls = 0
      let readSliceCalls = 0
      let engineSliceHits = 0
      const spiedEngine = {
        ...baseEngine,
        async checkRevision(...args: Parameters<NonNullable<typeof baseEngine.checkRevision>>) {
          checkRevCalls += 1
          return baseEngine.checkRevision!(...args)
        },
        async readChunks(...args: Parameters<NonNullable<typeof baseEngine.readChunks>>) {
          readChunksCalls += 1
          return baseEngine.readChunks!(...args)
        },
        async readSlice(...args: Parameters<NonNullable<typeof baseEngine.readSlice>>) {
          readSliceCalls += 1
          const res = await baseEngine.readSlice!(...args)
          if (res.hit) engineSliceHits += 1
          return res
        },
      }

      const store = new RagliteWorkspaceStore(wsDir, computeWorkspaceHash(wsDir), stateDir, spiedEngine, {
        workspaceId: 'ws-raglite-sha',
      })
      disposables.push(() => store.close())

      const docxBytes = buildTestDocx([
        { style: 'Heading1', text: 'SHA Cache Section' },
        { text: 'Incremental ingestion avoids duplicate embedding calls.' },
      ])
      const firstReceipt = await store.importOriginal(makeUpload('primary.docx', docxBytes))
      expect(firstReceipt.file?.status).toBe('indexed')
      expect(embedCalls).toBe(1)

      // Importing identical bytes under the same path skips redundant re-embedding via checkRevision fast path.
      const reimportReceipt = await store.importOriginal(makeUpload('primary.docx', docxBytes))
      expect(reimportReceipt.file?.status).toBe('indexed')
      expect(embedCalls).toBe(1)

      // Importing identical bytes under a sibling path clones chunks & vectors without calling provider.embed().
      const copyReceipt = await store.importOriginal(makeUpload('duplicate.docx', docxBytes))
      expect(copyReceipt.file?.status).toBe('indexed')
      expect(readChunksCalls).toBeGreaterThanOrEqual(1)
      expect(embedCalls).toBe(1)
      expect(checkRevCalls).toBeGreaterThanOrEqual(0)

      // Direct worker helpers confirm chunk reuse and slice resolution.
      const dbPath = join(stateDir, 'raglite-sqlite-v1.sqlite')
      const cachedChunks = executeRagliteReadChunks({
        dbPath,
        path: '.avenlo/knowledge/primary.docx',
        sha256: sha256Hex(docxBytes),
        format: 'docx',
      })
      expect(cachedChunks).toHaveLength(1)
      const directSlice = executeRagliteReadSlice({
        dbPath,
        path: '.avenlo/knowledge/primary.docx',
        sha256: sha256Hex(docxBytes),
        startLine: 1,
        endLine: 2,
      })
      expect(directSlice.hit).toBe(true)

      const readBack = await store.read('.avenlo/knowledge/primary.docx', { startLine: 1, endLine: 2 })
      expect(readBack.content).toContain('Incremental ingestion')
      expect(readSliceCalls).toBe(1)
      expect(engineSliceHits).toBe(1)
    })
  })

  describe('4. Tightened citation windows & sentence/clause entity numeric anti-hallucination', () => {
    it('focuses verifiedSource around the minimal excerpt window instead of returning 4K character bloat', async () => {
      const docPath = '.avenlo/knowledge/manual.pdf'
      const sha256 = sha256Hex('manual')
      const revisionId = '5e0df1d0-4f78-44d4-8826-1b91e078f001'
      const primaryExcerpt = '每晚差旅报销上限为 620 元，须附电子发票。'
      const supportExcerpt = '特殊气象预警期间可放宽至 750 元。'
      const longPrimaryPage = `${'冗余背景说明与免责声明条款。'.repeat(280)}\n${primaryExcerpt}\n${'后续财务核销归档流程要求。'.repeat(200)}`
      const longSupportPage = `${'前置定义与术语解释。'.repeat(200)}\n${supportExcerpt}\n${'附录补充。'.repeat(180)}`

      expect(longPrimaryPage.length).toBeGreaterThan(6_000)

      const raw: KnowledgeSearchResponse = {
        workspaceRoot: rootDir,
        autoSynced: false,
        totalHits: 1,
        hits: [{ path: docPath, format: 'pdf', page: 2, sha256, revisionId, score: 1, snippet: primaryExcerpt }],
        supportingHits: [{ path: docPath, format: 'pdf', page: 3, sha256, revisionId, score: 0, snippet: supportExcerpt }],
      }
      const verified = await verifyRagliteSearch(
        {
          read: async (_p, slice): Promise<KnowledgeReadResult> => ({
            path: docPath,
            format: 'pdf',
            page: slice?.page ?? 2,
            currentSha256: sha256,
            indexedSha256: sha256,
            revisionId,
            stale: false,
            content: slice?.page === 3 ? longSupportPage : longPrimaryPage,
          }),
          currentRevisionIds: async () => new Set([revisionId]),
        },
        'ws-cite-window',
        raw,
        new AbortController().signal,
        async () => {},
        true,
      )

      const primaryWindow = verified.hits[0]?.verifiedSource?.content ?? ''
      const supportWindow = verified.supportingHits?.[0]?.verifiedSource?.content ?? ''
      expect(primaryWindow).toContain(primaryExcerpt)
      expect(primaryWindow.length).toBeLessThanOrEqual(1_100)
      expect(supportWindow).toContain(supportExcerpt)
      expect(supportWindow.length).toBeLessThanOrEqual(640)
    })

    it('rejects cross-sentence / cross-entity swapped numeric hallucinations while passing grounded entity claims', () => {
      const evidence = [
        'Alpha tier latency SLA is 12ms with 99.9% uptime. Beta tier latency SLA is 45ms with 95.0% uptime.',
        '产品A每晚报销上限 620 元，产品B每晚报销上限 880 元。',
      ]

      const grounded = verifyCitationSpans(
        'Alpha tier latency SLA is 12ms with 99.9% uptime. 产品A每晚报销上限 620 元。',
        evidence,
      )
      expect(grounded.verified).toBe(true)
      expect(grounded.unsupportedTokens).toEqual([])

      const swappedEnglish = verifyCitationSpans(
        'Alpha tier latency SLA is 45ms with 95.0% uptime.',
        evidence,
      )
      expect(swappedEnglish.verified).toBe(false)
      expect(swappedEnglish.unsupportedTokens).toEqual(expect.arrayContaining(['45ms', '95.0%']))

      const swappedChinese = verifyCitationSpans(
        '产品A每晚报销上限 880 元。',
        evidence,
      )
      expect(swappedChinese.verified).toBe(false)
      expect(swappedChinese.unsupportedTokens).toContain('880 元')
    })
  })

  describe('5. PDF single bad-page fault isolation & unified GB18030 tabular decoding', () => {
    it('isolates a single corrupt PDF page while indexing healthy pages with a partial failure warning', async () => {
      const valid3Pages = Buffer.from(
        buildTestPdf(['Page 1 healthy summary', 'Page 2 healthy metrics', 'Page 3 corrupt']),
      ).toString('latin1')
      // Break only page 3 object so page 1 and page 2 extract cleanly while page 3 fails in pdfjs.
      const badPage3Bytes = Uint8Array.from(
        Buffer.from(
          valid3Pages.replace(
            '8 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 9 0 R >>',
            '8 0 obj\nnull',
          ),
          'latin1',
        ),
      )

      const extracted = await extractPdfPages(badPage3Bytes)
      expect(extracted.failedPages).toBeDefined()
      expect(extracted.failedPages?.length).toBe(1)
      expect(extracted.pages.some(page => page.includes('Page 1 healthy summary'))).toBe(true)

      const mainParsed = await parseDocumentBytes('partial.pdf', badPage3Bytes)
      expect(mainParsed.status).toBe('indexed')
      expect(mainParsed.chunks.length).toBeGreaterThanOrEqual(1)
      expect(mainParsed.chunks[0]?.text).toContain('Page 1 healthy summary')
      expect(mainParsed.diagnostic).toContain('部分 PDF 页面解析失败已隔离跳过')

      expect(resolvePdfOutcomeStatusAndDiagnostic([1, 2], 2, false, false)).toEqual({
        status: 'error',
        diagnostic: '解析 PDF 失败：第 1、2 页均解析异常，无可用正文。',
      })
    })

    it('decodes GB18030 CSV and TSV tabular files cleanly across parsers-tabular and readDocumentSlice without mojibake', async () => {
      // GB18030 bytes for "名称,内容\n测试,容恩\n" and tab-separated TSV variant.
      const gbCsv = Buffer.from('c3fbb3c62cc4dac8dd0ab2e2cad42cc8ddb6f70a', 'hex')
      const gbTsv = Buffer.from('c3fbb3c609c4dac8dd0ab2e2cad409c8ddb6f70a', 'hex')

      const csvLines = await extractCsvLines(gbCsv, 'csv')
      expect(csvLines).toEqual([
        { lineNumber: 1, isTableHeaderRow: true, text: '名称 | 内容' },
        { lineNumber: 2, tableHeader: '名称 | 内容', text: '测试 | 容恩' },
      ])

      const parsedCsv = await parseDocumentBytes('reports/gb.csv', gbCsv)
      expect(parsedCsv.status).toBe('indexed')
      expect(parsedCsv.chunks[0]?.text).toContain('名称 | 内容')
      expect(parsedCsv.chunks[0]?.text).toContain('测试 | 容恩')
      expect(parsedCsv.chunks[0]?.text).not.toContain('\uFFFD')

      const parsedTsv = await parseDocumentBytes('reports/gb.tsv', gbTsv)
      expect(parsedTsv.status).toBe('indexed')
      expect(parsedTsv.chunks[0]?.text).toContain('测试 | 容恩')

      const sliced = await readDocumentSlice('reports/gb.csv', gbCsv, { startLine: 1, endLine: 2 })
      expect(sliced.format).toBe('csv')
      expect(sliced.content).toBe('名称 | 内容\n测试 | 容恩')
    })
  })
})
