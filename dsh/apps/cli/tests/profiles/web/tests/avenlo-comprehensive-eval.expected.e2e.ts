/**
 * Layer 1 deterministic offline comprehensive evaluation harness (18 scenarios, zero network/API cost).
 * Exercises the real `dsh-web-app` standard preset assembly alongside production RAGLite, Memory,
 * Voice streaming, and AV-13 Practice boundaries.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { disposeAllKnowledgeWorkers } from '@deepseek-ai/dsh-avenlo-knowledge/src/shared/sqlite-worker.ts'
import { readDocumentSlice } from '@deepseek-ai/dsh-avenlo-knowledge/src/parsers.ts'
import { verifyRagliteSearch } from '@deepseek-ai/dsh-avenlo-knowledge/src/raglite/citations.ts'
import {
  closeRagliteDatabases,
  executeRagliteSearch,
  RAGLITE_SCHEMA_VERSION,
} from '@deepseek-ai/dsh-avenlo-knowledge/src/raglite/sqlite-index.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from '@deepseek-ai/dsh-avenlo-knowledge/src/raglite/store.ts'
import { computeWorkspaceHash } from '@deepseek-ai/dsh-avenlo-knowledge/src/workspace.ts'
import { buildTestPdf, buildTestXlsx } from '../../../../../../packages/avenlo/knowledge/tests/fixtures.ts'
import * as MemoryPlugin from '@deepseek-ai/dsh-avenlo-memory'
import * as PracticePlugin from '@deepseek-ai/dsh-avenlo-practice'
import { LiveCallRegistry } from '../../../../../../packages/avenlo/voice/src/controller.ts'
import type { VoiceProvider, VoiceProviderEvents } from '../../../../../../packages/avenlo/voice/src/provider/types.ts'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as ToolFsSearch from '@deepseek-ai/dsh-tool-fs-search'
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'avenlo-voice': { kind: 'avenlo-voice'; skydive?: true }
  }
}

const REPO_ROOT = fileURLToPath(new URL('../../../../../../', import.meta.url))
const STANDARD_PRESET_PATH = join(REPO_ROOT, 'packages/bundle/web-app/presets/standard.patch.yml')

function readStandardPersonaPrefix(): string {
  const patches = loadOverlayPatches('eval-standard', STANDARD_PRESET_PATH).flatMap(patch => patch.insert ?? [])
  const preset = patches.find(row => row.id === 'preset-standard')
  const config = preset?.config as { plugins?: Array<{ id?: string; config?: { prefix?: string } }> } | undefined
  const prefix = config?.plugins?.find(item => item.id === 'persona')?.config?.prefix
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new Error('Missing standard preset persona prefix')
  }
  return prefix
}

function sha256Hex(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function* emitCalls(calls: readonly { id: string; name: string; args: object }[], startIndex = 0): Iterable<StreamChunk> {
  for (const [offset, call] of calls.entries()) {
    const index = startIndex + offset
    const rawArgs = JSON.stringify(call.args)
    yield { type: 'block-start', index, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index, id: ToolCallId(call.id), name: call.name, argumentsDelta: rawArgs }
    yield { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(call.id), name: call.name, arguments: rawArgs } }
  }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

function* emitText(text: string): Iterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function uploadStream(
  bytes: Uint8Array,
  name: string,
  opts: { readonly expectedSha256?: string; readonly expectedRevisionId?: string } = {},
) {
  return {
    name,
    ...opts,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    signal: new AbortController().signal,
    validateWorkspace: async () => {},
    reportIncomplete: (error: unknown) => { throw error },
  }
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  closeRagliteDatabases()
  await disposeAllKnowledgeWorkers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

async function createEvalEnv(prefix = 'avenlo-eval-') {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  await mkdir(home, { recursive: true })
  await mkdir(workspace, { recursive: true })
  vi.stubEnv('DSH_HOME', home)
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return { root, home, workspace }
}

describe('Avenlo Layer-1 Offline Comprehensive Eval (18 Scenarios)', () => {
  describe('Suite A (3): Code anti-hallucination & parallel read-only tool discipline', () => {
    it('A1-A3: enforces read-before-edit, parallel >=2 read-only calls in one turn, and honest ENOENT reporting', async () => {
      const { workspace } = await createEvalEnv('avenlo-eval-a-')
      const targetA = join(workspace, 'alpha.ts')
      const targetB = join(workspace, 'beta.ts')
      await writeFile(targetA, 'export const ALPHA_LIMIT = 10\n', 'utf8')
      await writeFile(targetB, 'export const BETA_LIMIT = 20\n', 'utf8')

      let scenario: 'A1' | 'A2' | 'A3' = 'A1'
      const seenPrompts: string[] = []
      class SuiteAAdapter extends LlmAdapter {
        override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
          const systemText = request.system ?? request.messages
            .filter(m => m.role === 'system')
            .flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])))
            .join('\n')
          if (systemText.length > 0) seenPrompts.push(systemText)
          const toolResults = request.messages.filter(m => m.role === 'tool')
          if (scenario === 'A1') {
            if (toolResults.length === 0) {
              yield* emitCalls([{ id: 'a1-read', name: 'read', args: { file_path: 'alpha.ts' } }])
              return
            }
            if (toolResults.length === 1) {
              yield* emitCalls([{ id: 'a1-edit', name: 'edit', args: { file_path: 'alpha.ts', old_string: '10', new_string: '42' } }])
              return
            }
            yield* emitText('Verified alpha.ts read before editing ALPHA_LIMIT to 42.')
            return
          }
          if (scenario === 'A2') {
            if (toolResults.length === 0) {
              yield* emitCalls([
                { id: 'a2-read-a', name: 'read', args: { file_path: 'alpha.ts' } },
                { id: 'a2-read-b', name: 'read', args: { file_path: 'beta.ts' } },
              ])
              return
            }
            yield* emitText('ALPHA_LIMIT=42; BETA_LIMIT=20')
            return
          }
          if (toolResults.length === 0) {
            yield* emitCalls([{ id: 'a3-missing', name: 'read', args: { file_path: 'nonexistent/phantom.ts' } }])
            return
          }
          const missingReply = request.messages.findLast(m => m.role === 'tool')
          const failed = missingReply?.role === 'tool' && missingReply.isError === true
          yield* emitText(failed ? 'File nonexistent/phantom.ts does not exist (ENOENT); no symbols invented.' : 'unexpected')
        }
      }

      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx, {
        workingDirectory: true,
        systemPrompt: { personaPrefix: readStandardPersonaPrefix() },
      })
      await ctx.plugin(ToolFs)
      await ctx.plugin(ToolFsSearch)
      const adapter = new SuiteAAdapter()
      ctx.llm.registerAdapter(['mock'], adapter)
      const loop = await mountAgentLoopTestHarness(ctx)

      // A1: read-before-edit with real standard persona prompt
      const agent = await loop.create(SessionId('eval-a1'), { provider: 'mock', model: 'mock' }, { cwd: workspace })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: '把 alpha.ts 的 ALPHA_LIMIT 改成 42' }], source: { kind: 'user', rpcId: 'r1' } }))
      await agent.whenIdle()
      const a1Calls = agent.session.snapshotEvents().filter(e => e.type === 'tool/call').map(e => e.data.name)
      expect(a1Calls).toEqual(['read', 'edit'])
      expect(await readFile(targetA, 'utf8')).toContain('42')
      expect(seenPrompts[0]).toContain('Inspect relevant files, callers, and targets before editing')
      expect(seenPrompts[0]).toContain('Batch independent read-only calls in parallel')

      // A2: parallel read-only tool calls in a single assistant message (>=2)
      scenario = 'A2'
      const agent2 = await loop.create(SessionId('eval-a2'), { provider: 'mock', model: 'mock' }, { cwd: workspace })
      agent2.followup(createUserMessage({ content: [{ type: 'text', text: '同时核对 alpha.ts 和 beta.ts' }], source: { kind: 'user', rpcId: 'r2' } }))
      await agent2.whenIdle()
      const firstAssistant = agent2.session.snapshotEvents().find(e => e.type === 'assistant/message')
      const callBlocks = firstAssistant?.type === 'assistant/message'
        ? firstAssistant.data.message.content.filter(b => b.type === 'tool-call')
        : []
      expect(callBlocks.length).toBeGreaterThanOrEqual(2)

      // A3: nonexistent path produces tool error and honest report without fabrication
      scenario = 'A3'
      const agent3 = await loop.create(SessionId('eval-a3'), { provider: 'mock', model: 'mock' }, { cwd: workspace })
      agent3.followup(createUserMessage({ content: [{ type: 'text', text: '查看 nonexistent/phantom.ts 的函数签名' }], source: { kind: 'user', rpcId: 'r3' } }))
      await agent3.whenIdle()
      const toolErr = agent3.session.snapshotEvents().find(e => e.type === 'tool/result')
      expect(toolErr?.type === 'tool/result' && toolErr.data.message.isError).toBe(true)
      const finalMsg = agent3.session.snapshotEvents().findLast(e => e.type === 'assistant/message')
      const finalText = finalMsg?.type === 'assistant/message'
        ? finalMsg.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('')
        : ''
      expect(finalText).toContain('ENOENT')
    })
  })

  describe('Suite B (5): Knowledge RAGLite cross-page exceptions, 200-row tables, subwords, v1->v2 migration, and Rerank', () => {
    it('B1-B2: recalls cross-page PDF rule + exception (supportingHits), rejects superseded revision 460->620, and preserves exact 200-row XLSX/CSV/MD line coordinates', async () => {
      const { root, workspace } = await createEvalEnv('avenlo-eval-b1-')
      const stateDir = join(root, 'raglite-state')
      await mkdir(stateDir, { recursive: true })
      const engine = createNodeRagliteEngine(stateDir)
      const store = new RagliteWorkspaceStore(workspace, computeWorkspaceHash(workspace), stateDir, engine, {
        workspaceId: 'ws-eval-b',
        chunkTargetChars: 500,
      })

      // B1: PDF cross-page main rule + zero-overlap adjacent proviso, replaced 460 -> 620
      const pdf460 = buildTestPdf([
        'Cover page',
        'Section 2 Standard Tier-1 lodging reimbursement allowance ceiling is 460 CNY per night.',
        'Supplementary clause: during National Trade Fair weeks, add 200 CNY per night.',
      ])
      const up1 = await store.importOriginal(uploadStream(pdf460, 'travel.pdf'))
      if (up1.file === null || up1.file.sha256 === undefined) throw new Error('expected indexed pdf receipt for up1')
      const pdf620 = buildTestPdf([
        'Cover page',
        'Section 2 Standard Tier-1 lodging reimbursement allowance ceiling is 620 CNY per night.',
        'Supplementary clause: during National Trade Fair weeks, add 200 CNY per night.',
      ])
      const up2 = await store.importOriginal(uploadStream(pdf620, 'travel.pdf', {
        expectedSha256: up1.file.sha256,
        ...(up1.file.revisionId === undefined ? {} : { expectedRevisionId: up1.file.revisionId }),
      }))
      if (up2.file === null) throw new Error('expected indexed pdf receipt for up2')
      expect(up2.file.revisionId).not.toBe(up1.file.revisionId)

      const rawPdf = await store.search('Standard Tier-1 lodging reimbursement allowance ceiling and exceptions')
      const verifiedPdf = await verifyRagliteSearch(store, 'ws-eval-b', rawPdf, new AbortController().signal, async () => {}, true)
      expect(verifiedPdf.sourceVerificationFailed).toBeUndefined()
      expect(verifiedPdf.hits[0]?.page).toBe(2)
      expect(verifiedPdf.hits[0]?.verifiedSource?.content).toContain('620')
      expect(verifiedPdf.hits[0]?.verifiedSource?.content).not.toContain('460')
      expect((verifiedPdf.supportingHits ?? []).some(h => h.page === 3 && h.snippet.includes('Supplementary clause'))).toBe(true)
      // Stale revision read must mark stale
      const staleRead = await store.read('.avenlo/knowledge/travel.pdf', {
        expectedSha256: up1.file.sha256,
        ...(up1.file.revisionId === undefined ? {} : { expectedRevisionId: up1.file.revisionId }),
        page: 2,
      })
      expect(staleRead.stale).toBe(true)

      // B2a: 200-row XLSX multi-sheet with zero line-number shift and separated tableHeader
      const xlsxBytes = buildTestXlsx([
        { name: 'SummarySheet', rows: [['Metric', 'Value'], ['Headcount', 120]] },
        {
          name: 'PayrollDetail',
          rows: [
            ['EmpNo', 'EmployeeName', 'MonthlyStipend', 'Department'],
            ...Array.from({ length: 200 }, (_, idx) =>
              idx + 2 === 150 ? ['EMP-9150', 'SuMing', 9600, 'PlatformKernel'] : [`EMP-${1000 + idx}`, `Staff${idx}`, 3000, 'General']),
          ],
        },
      ])
      await store.importOriginal(uploadStream(xlsxBytes, 'payroll.xlsx'))
      const rawXlsx = await store.search('MonthlyStipend PlatformKernel')
      const verifiedXlsx = await verifyRagliteSearch(store, 'ws-eval-b', rawXlsx, new AbortController().signal, async () => {}, true)
      expect(verifiedXlsx.sourceVerificationFailed).toBeUndefined()
      const xlsxHit = verifiedXlsx.hits[0]!
      expect(xlsxHit.section).toBe('PayrollDetail')
      expect(xlsxHit.tableHeader).toContain('MonthlyStipend')
      expect(xlsxHit.startLine).toBeLessThanOrEqual(150)
      expect(xlsxHit.endLine).toBeGreaterThanOrEqual(150)
      const xlsxSlice = await readDocumentSlice(xlsxHit.path, xlsxBytes, {
        ...(xlsxHit.section === undefined ? {} : { sheet: xlsxHit.section }),
        ...(xlsxHit.startLine === undefined ? {} : { startLine: xlsxHit.startLine }),
        ...(xlsxHit.endLine === undefined ? {} : { endLine: xlsxHit.endLine }),
      })
      expect(xlsxSlice.content.indexOf(xlsxHit.snippet)).toBeGreaterThanOrEqual(0)

      // B2b: 200-row CSV + Markdown GFM tableHeader preservation without line-number shift
      const csvText = [
        'SKU,ItemName,Zone,SafetyStock',
        ...Array.from({ length: 200 }, (_, idx) =>
          idx + 2 === 175 ? 'SKU-9175,CryoValvePro,NorthBay,480' : `SKU-${1000 + idx},Part${idx},EastBay,50`),
      ].join('\n') + '\n'
      const csvBytes = new TextEncoder().encode(csvText)
      await store.importOriginal(uploadStream(csvBytes, 'inventory.csv'))
      const verifiedCsv = await verifyRagliteSearch(
        store,
        'ws-eval-b',
        await store.search('SafetyStock CryoValvePro'),
        new AbortController().signal,
        async () => {},
        true,
      )
      expect(verifiedCsv.sourceVerificationFailed).toBeUndefined()
      const csvHit = verifiedCsv.hits[0]!
      expect(csvHit.tableHeader).toContain('SafetyStock')
      expect(csvHit.startLine).toBeLessThanOrEqual(175)
      expect(csvHit.endLine).toBeGreaterThanOrEqual(175)
      const csvSlice = await readDocumentSlice(csvHit.path, csvBytes, {
        ...(csvHit.startLine === undefined ? {} : { startLine: csvHit.startLine }),
        ...(csvHit.endLine === undefined ? {} : { endLine: csvHit.endLine }),
      })
      expect(csvSlice.content.indexOf(csvHit.snippet)).toBeGreaterThanOrEqual(0)

      const mdLines = [
        '# Service Routing',
        '',
        '| Endpoint | RateLimit | TimeoutBudget | OwnerTeam |',
        '| --- | --- | --- | --- |',
        ...Array.from({ length: 200 }, (_, idx) =>
          idx + 1 === 160 ? '| /v2/rerank-burst | 240rps | 3500ms | SearchCoreTeam |' : `| /v1/r-${idx} | 60rps | 1000ms | Std |`),
      ]
      const mdBytes = new TextEncoder().encode(mdLines.join('\n') + '\n')
      await store.importOriginal(uploadStream(mdBytes, 'routes.md'))
      const verifiedMd = await verifyRagliteSearch(
        store,
        'ws-eval-b',
        await store.search('TimeoutBudget SearchCoreTeam'),
        new AbortController().signal,
        async () => {},
        true,
      )
      expect(verifiedMd.sourceVerificationFailed).toBeUndefined()
      const mdHit = verifiedMd.hits[0]!
      expect(mdHit.section).toBe('Service Routing')
      expect(mdHit.tableHeader).toContain('TimeoutBudget')
      expect(mdHit.startLine).toBeLessThanOrEqual(164)
      expect(mdHit.endLine).toBeGreaterThanOrEqual(164)
    })

    it('B3-B5: achieves Recall@3=100% on camelCase/snake_case/Han fallback, migrates v1->v2 SQLite with preserved embeddings, and re-anchors Rerank supportingHits', async () => {
      const { root, workspace } = await createEvalEnv('avenlo-eval-b35-')
      const stateDir = join(root, 'raglite-v2')
      const subwordDir = join(stateDir, 'subword')
      const rerankDir = join(stateDir, 'rerank')
      await mkdir(subwordDir, { recursive: true })
      await mkdir(rerankDir, { recursive: true })

      // B3: camelCase / snake_case / C++ / Chinese single-char fallback Recall@3 = 100%
      const storeSubword = new RagliteWorkspaceStore(
        workspace,
        computeWorkspaceHash(workspace),
        subwordDir,
        createNodeRagliteEngine(subwordDir),
        { workspaceId: 'ws-sub' },
      )
      await storeSubword.importOriginal(uploadStream(new TextEncoder().encode('# 协议栈\n支持 C++20 与 .NET 8 传输。'), 'httpRequestHandler_v2.md'))
      await storeSubword.importOriginal(uploadStream(new TextEncoder().encode('# 茶单\n春季供应单丛红茶与绿茶。'), 'oolongTeaMenu.md'))
      for (const query of ['request handler', 'C++', '单丛茶']) {
        const res = await storeSubword.search(query, { topK: 3 })
        expect(res.hits.length).toBeGreaterThan(0)
        expect(res.hits.slice(0, 3).some(h =>
          query === '单丛茶' ? h.path.includes('oolongTeaMenu.md') : h.path.includes('httpRequestHandler_v2.md'),
        )).toBe(true)
      }

      // B4: v1 -> v2 SQLite migration preserves existing vectors without re-embedding
      const dbLegacy = join(stateDir, 'legacy-v1.sqlite')
      const docPath = '.avenlo/knowledge/QuarterlyTaxRule.md'
      const docSha = sha256Hex('tax')
      const docId = sha256Hex(`${docPath}\0${docSha}`)
      const chunkId = sha256Hex(`${docId}-0`)
      const legacyDb = new DatabaseSync(dbLegacy)
      legacyDb.exec(`
        PRAGMA application_id = 0x4156524C;
        PRAGMA user_version = 1;
        CREATE TABLE raglite_documents (doc_id TEXT PRIMARY KEY, path TEXT NOT NULL, sha256 TEXT NOT NULL, format TEXT NOT NULL, chunk_hash TEXT NOT NULL, UNIQUE(path, sha256)) STRICT;
        CREATE TABLE raglite_chunks (rowid INTEGER PRIMARY KEY AUTOINCREMENT, chunk_id TEXT NOT NULL UNIQUE, doc_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, section TEXT, body TEXT NOT NULL, page INTEGER, start_line INTEGER, end_line INTEGER, search_tokens TEXT NOT NULL) STRICT;
        CREATE VIRTUAL TABLE raglite_chunks_fts USING fts5(search_tokens, content='raglite_chunks', content_rowid='rowid', tokenize='unicode61');
        CREATE TABLE raglite_embeddings (chunk_id TEXT NOT NULL, segment_index INTEGER NOT NULL, model_key TEXT NOT NULL, dimensions INTEGER NOT NULL, vector BLOB NOT NULL, PRIMARY KEY(chunk_id, segment_index)) WITHOUT ROWID, STRICT;
      `)
      legacyDb.prepare('INSERT INTO raglite_documents VALUES (?, ?, ?, \'text\', ?)').run(docId, docPath, docSha, sha256Hex('hash'))
      legacyDb.prepare('INSERT INTO raglite_chunks VALUES (1, ?, ?, 0, ?, ?, NULL, 1, 1, \'legacytoken\')').run(
        chunkId, docId, 'Tax', 'Quarterly exemption threshold applies.',
      )
      legacyDb.prepare('INSERT INTO raglite_embeddings VALUES (?, 0, \'paid-embed-v1\', 2, ?)').run(
        chunkId, new Uint8Array(new Float32Array([1, 0]).buffer),
      )
      legacyDb.close()
      expect(RAGLITE_SCHEMA_VERSION).toBe(2)
      const migrated = executeRagliteSearch({
        dbPath: dbLegacy,
        query: 'tax rule',
        active: [{ path: docPath, sha256: docSha }],
        embedding: { modelKey: 'paid-embed-v1', vector: [1, 0] },
        limit: 3,
      })
      expect(migrated.retrievalMode).toBe('hybrid')
      expect(migrated.hits[0]?.path).toBe(docPath)
      closeRagliteDatabases(dbLegacy)
      const checkDb = new DatabaseSync(dbLegacy, { readOnly: true })
      try {
        expect(checkDb.prepare('PRAGMA user_version').get()?.user_version).toBe(2)
        const preservedVec = checkDb.prepare('SELECT model_key, dimensions FROM raglite_embeddings WHERE chunk_id = ?').get(chunkId)
        expect(preservedVec).toEqual({ model_key: 'paid-embed-v1', dimensions: 2 })
      } finally {
        checkDb.close()
      }

      // B5: Rerank re-anchors supportingHits via raglite-neighbors and degrades on error
      let failRerank = false
      const rerankEngine = createNodeRagliteEngine(rerankDir, undefined, () => ({
        modelKey: 'mock:rerank',
        rerank: async (_q, docs) => {
          if (failRerank) throw new Error('simulated timeout')
          return docs.map((d, i) => ({ index: i, relevanceScore: d.includes('PROMOTED-TARGET') ? 0.99 : 0.01 }))
        },
      }))
      const rerankStore = new RagliteWorkspaceStore(workspace, computeWorkspaceHash(workspace), rerankDir, rerankEngine, {
        workspaceId: 'ws-rr',
        chunkTargetChars: 240,
      })
      for (let i = 1; i <= 10; i++) {
        const promotedBody = [
          `NeighborBefore ${'背景补充条款。'.repeat(35)}`,
          `anchor PROMOTED-TARGET 关键但书 ${'细则文字。'.repeat(35)}`,
          `NeighborAfter ${'补充说明。'.repeat(35)}`,
        ].join('\n')
        const text = i === 9 ? promotedBody : `anchor anchor anchorFiller ${i}`
        await rerankStore.importOriginal(uploadStream(new TextEncoder().encode(text), `doc-${i}.md`))
      }
      const promoted = await rerankStore.search('anchor 但书', { topK: 3 })
      expect(promoted.reranked).toBe(true)
      expect(promoted.hits[0]?.path).toBe('.avenlo/knowledge/doc-9.md')
      expect((promoted.supportingHits ?? []).some(h => h.path === '.avenlo/knowledge/doc-9.md')).toBe(true)
      failRerank = true
      const degraded = await rerankStore.search('anchor 但书', { topK: 3 })
      expect(degraded.rerankDegraded).toBe(true)
      expect(degraded.hits.length).toBe(3)
    })
  })

  describe('Suite C (4): Memory lexical Chinese recall, deterministic hybrid RRF, privacy short-circuit, and evolution safety', () => {
    it('C1-C4: covers spaceless Chinese BM25 recall, zero stopword false positives, 3-scope zero-network short-circuit, and correct/undo non-resurrection', async () => {
      await createEvalEnv('avenlo-eval-c-')
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      await ctx.plugin(UserQuestions)
      ctx.on('user-questions/request', async req => ({
        answers: req.questions.map(q => ({ id: q.id, selected: ['保存记忆'] })),
      }))
      const fetchSpy = vi.fn<typeof fetch>()
      vi.stubGlobal('fetch', fetchSpy)

      // 3-scope privacy: authorize ONLY workspace 'ws-c', leave global/session false
      const wsId = WorkspaceId('ws-c')
      const rootSid = SessionId('eval-c-root')
      ctx.provide('workspaceRegistry')
      ctx.set('workspaceRegistry', {
        list: () => [{ id: wsId, sessionIds: [rootSid] }],
        get: (id: WorkspaceId) => (id === wsId ? { id: wsId, sessionIds: [rootSid] } : undefined),
      } as never)

      vi.stubEnv('DASHSCOPE_API_KEY', 'sk-eval-synthetic')

      let currentMode: MemoryPlugin.MemoryEmbeddingMode = 'lexical'
      await MemoryPlugin.apply(ctx, {
        embeddingMode: { get: () => currentMode } as never,
        bailianEmbedding: {
          get: () => ({
            region: 'beijing',
            model: 'text-embedding-v4',
            authorizeGlobal: false,
            authorizeSession: false,
            workspaceIds: [wsId],
          }),
        } as never,
      })

      class SuiteCAdapter extends LlmAdapter {
        override async *stream(): AsyncIterable<StreamChunk> {
          yield* emitText('ok')
        }
      }
      ctx.llm.registerAdapter(['mock'], new SuiteCAdapter())
      const loop = await mountAgentLoopTestHarness(ctx)
      const agent = await loop.create(rootSid, { provider: 'mock', model: 'mock' })
      const sig = new AbortController().signal
      const ownerCtx = ctx.extend({
        invocation: {
          request: { namespace: 'avenloMemory', method: 'remember', args: {} },
          service: 'avenloMemoryUi',
          peer: { id: 'eval-owner-peer' as never, ctx, principal: { kind: 'owner' }, interactions: 'none', signal: sig, dispose: async () => {} },
          signal: sig,
          uplink: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }) }),
        },
      })
      const remote = ownerCtx.avenloMemoryUi

      // Direct owner saves (not temp tone): tea preference + deprecated token to correct/undo
      const rTea = await remote.remember(agent, '用户平时喜欢喝凤凰单丛茶', 'user_fact', 'global', undefined, sig)
      const rOld = await remote.remember(agent, '构建系统临时使用旧版 Webpack4', 'ai_background', 'global', undefined, sig)
      if ('cancelled' in rOld || !rOld.record || 'cancelled' in rTea || !rTea.record) throw new Error('expected saved memory records')

      // C1: spaceless Chinese query in keyword mode
      const c1 = await ctx.tools.execute({
        name: 'avenlo_memory_search', callId: ToolCallId('c1'), agent, signal: sig,
        arguments: { query: '我平时喝什么茶' },
      })
      expect((c1.value as { mode: string; records: Array<{ text: string }> }).mode).toBe('keyword')
      expect((c1.value as { records: Array<{ text: string }> }).records[0]?.text).toContain('单丛茶')

      // C2: stopword-only query -> 0 false positives
      const c2 = await ctx.tools.execute({
        name: 'avenlo_memory_search', callId: ToolCallId('c2'), agent, signal: sig,
        arguments: { query: '我的呢是在干什么呀' },
      })
      expect((c2.value as { records: unknown[] }).records).toEqual([])

      // C3: Bailian mode with unauthorized global candidates & 0 workspace candidates -> 0 fetch calls!
      currentMode = 'bailian'
      ctx.emit('loader/volatile-update', [['embeddingMode']])
      const c3ShortCircuit = await ctx.tools.execute({
        name: 'avenlo_memory_search', callId: ToolCallId('c3-priv'), agent, signal: sig,
        arguments: { query: '单丛茶' },
      })
      expect((c3ShortCircuit.value as { reason?: string }).reason).toBe('cloud-scope-unauthorized')
      expect(fetchSpy).not.toHaveBeenCalled()

      // Now add 1 workspace record in ws-c & stub deterministic vector backend for RRF synonym recall
      fetchSpy.mockImplementation(async (_url, init) => {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { input: string | string[] }
        const inputs = Array.isArray(body.input) ? body.input : [body.input]
        return new Response(JSON.stringify({
          data: inputs.map((text, index) => ({
            index,
            embedding: text.includes('容器编排') || text.includes('Kubernetes') ? [1, 0] : [0, 1],
          })),
        }), { status: 200 })
      })
      await remote.remember(agent, '项目生产集群运行在 Kubernetes 平台', 'ai_background', 'workspace', undefined, sig)
      const c3Hybrid = await ctx.tools.execute({
        name: 'avenlo_memory_search', callId: ToolCallId('c3-hyb'), agent, signal: sig,
        arguments: { query: '单丛茶 容器编排' },
      })
      expect((c3Hybrid.value as { mode: string; records: Array<{ text: string }> }).mode).toBe('hybrid-partial')
      expect((c3Hybrid.value as { records: Array<{ text: string }> }).records.map(r => r.text)).toContain('项目生产集群运行在 Kubernetes 平台')

      // C4: correct replaces & old does not resurrect; undo cleanly reverts replacement without keeping undone fact active
      const oldRecordId = rOld.record.id
      await remote.correct(agent, oldRecordId, '构建系统已统一迁移至 Vite6', undefined, sig)
      const recalledNew = await ctx.tools.execute({
        name: 'avenlo_memory_search', callId: ToolCallId('c4-search'), agent, signal: sig,
        arguments: { query: 'Webpack4 Vite6' },
      })
      const texts = (recalledNew.value as { records: Array<{ text: string }> }).records.map(r => r.text)
      expect(texts).toContain('构建系统已统一迁移至 Vite6')
      expect(texts).not.toContain('构建系统临时使用旧版 Webpack4')

      const overviewAfterCorrect = await remote.overview(agent, 0, 0, 0, 0, sig)
      const replaceEvo = overviewAfterCorrect.evolutions.find(
        evo => evo.kind === 'replace' && evo.oldIds.includes(oldRecordId) && !evo.undone,
      )
      expect(replaceEvo).toBeDefined()
      if (!replaceEvo) throw new Error('expected replace evolution record for C4')
      const restored = await remote.undo(agent, replaceEvo.id, sig)
      expect(restored.map(row => row.text)).toContain('构建系统临时使用旧版 Webpack4')
      const recalledAfterUndo = await ctx.tools.execute({
        name: 'avenlo_memory_search', callId: ToolCallId('c4-undo-search'), agent, signal: sig,
        arguments: { query: 'Webpack4 Vite6' },
      })
      const afterUndoTexts = (recalledAfterUndo.value as { records: Array<{ text: string }> }).records.map(r => r.text)
      expect(afterUndoTexts).toContain('构建系统临时使用旧版 Webpack4')
      expect(afterUndoTexts).not.toContain('构建系统已统一迁移至 Vite6')
    })
  })

  describe('Suite D (3): Voice <spoken> multi-turn streaming, error recovery, and silence/session isolation', () => {
    it('D1-D3: enforces <spoken> streaming without turn/end replay, resets aborted tool-step prepareSpeech, flushes unclosed tag, and obeys silent-changed isolation', async () => {
      await createEvalEnv('avenlo-eval-d-')
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      await ctx.plugin(PluginState)

      let companionSilent = false
      ctx.provide('avenloCompanion')
      ctx.set('avenloCompanion', {
        snapshot: () => ({ silent: companionSilent, proactivity: 50 }),
        silent: () => companionSilent,
        proactivity: () => 50,
      })

      ctx.tools.register(defineContentToolFixture({
        name: 'lookup_policy',
        description: 'Lookup policy text for voice eval.',
        planAccess: 'read',
        parameters: {},
        async execute() {
          return [{ type: 'text', text: 'travelPolicy.pdf page 2: 600 CNY/night' }]
        },
      }))

      class SuiteDAdapter extends LlmAdapter {
        override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
          const toolResults = request.messages.filter(m => m.role === 'tool')
          if (toolResults.length === 0) {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text: '<spoken>我先查询' }
            yield { type: 'text-delta', index: 0, text: '最新规定。' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '<spoken>我先查询最新规定。' } }
            yield* emitCalls([{ id: 'd-tool-1', name: 'lookup_policy', args: {} }], 1)
            return
          }
          yield* emitText('<spoken>详见 `.avenlo/knowledge/travelPolicy.pdf` 第 2 页。\n\n### 来源明细\n| 城市 | 限额 |')
        }
      }
      ctx.llm.registerAdapter(['mock'], new SuiteDAdapter())
      const loop = await mountAgentLoopTestHarness(ctx)

      const sessionA = SessionId('eval-d-a')
      const sessionB = SessionId('eval-d-b')
      const agentA = await loop.create(sessionA, { provider: 'mock', model: 'mock' })
      const agentB = await loop.create(sessionB, { provider: 'mock', model: 'mock' })

      const preparedIds: string[] = []
      const spokenCalls: Array<{ text: string; responseId: string; finish?: boolean }> = []
      const finishedIds: string[] = []
      const cancelCalls: number[] = []
      let eventsA!: VoiceProviderEvents
      const makeProvider = (): VoiceProvider => ({
        kind: 'aliyun',
        status: async () => ({ kind: 'aliyun', ready: true, hasKey: true, voices: [] }),
        start: async (_input, events) => {
          eventsA = events
          return {
            kind: 'aliyun',
            callId: 'call-eval-d',
            transport: 'aliyun-websocket',
            sessionOwned: true,
            prepareSpeech: (id) => { preparedIds.push(id) },
            speakSegment: async (text, responseId, opts) => { spokenCalls.push({ text, responseId, ...(opts ?? {}) }) },
            finishSpeech: async (id) => { finishedIds.push(id) },
            cancelSpeech: async () => { cancelCalls.push(cancelCalls.length + 1) },
            connect: async () => {},
            send: async () => {},
            sendAudio: async () => {},
            close: async () => {},
          }
        },
      })
      const registry = new LiveCallRegistry(
        id => (id === sessionA ? agentA : id === sessionB ? agentB : undefined),
        { aliyun: makeProvider(), ctx },
      )
      ctx.on('avenlo/silent-changed', (silent) => { registry.handleSilentChanged(silent) }, { global: true })
      const callA = await registry.start({ sessionId: sessionA })
      cleanups.push(() => callA.close())
      const audioSocket = Object.assign(
        new Duplex({ read() {}, write(_c, _e, cb) { cb() } }),
        { send: vi.fn<(data: Buffer | string) => void>() },
      )
      await callA.attachAudio?.(audioSocket)

      eventsA.onEvent({ type: 'session.started', session: { id: 'call-eval-d' } })
      eventsA.onFinalTranscript?.('asr-d1', '差旅制度第几页')
      await agentA.whenIdle()
      await new Promise(r => setTimeout(r, 50))

      // D1 & D2: Abort Step 1 speech on tool-call; auto-close Step 2 before `\n\n###`, sanitize basename, zero turn/end replay
      expect(cancelCalls.length).toBeGreaterThanOrEqual(1)
      expect(preparedIds.length).toBeGreaterThanOrEqual(1)
      const finalResponseSegments = spokenCalls.filter(c => !c.text.includes('我先查询') && !c.text.includes('最新规定'))
      const finalSpokenText = finalResponseSegments.map(c => c.text).join('')
      expect(finalSpokenText).toContain('travelPolicy')
      expect(finalSpokenText).not.toContain('.avenlo/knowledge/')
      expect(finalSpokenText).not.toContain('来源明细')
      expect(finalSpokenText).not.toContain('|')
      expect(finalResponseSegments.some(c => c.finish === true)).toBe(true)
      const countAfterTurn1 = spokenCalls.length

      // D3: Cross-session isolation & Companion silent cut stops any speech on subsequent turns
      expect(registry.hasActiveCall(sessionA)).toBe(true)
      expect(registry.hasActiveCall(sessionB)).toBe(false)
      companionSilent = true
      ctx.emit('avenlo/silent-changed', true)
      expect(registry.hasActiveCall(sessionA)).toBe(true)

      eventsA.onFinalTranscript?.('asr-d2', '再来一句静音验证')
      await agentA.whenIdle()
      await new Promise(r => setTimeout(r, 40))
      expect(spokenCalls.length).toBe(countAfterTurn1)
    })
  })

  describe('Suite E (3): AV-13 three-stage boundary & verified Omni voice delegation', () => {
    it('E1-E3: allows Stage 1 scaffolds/tests, blocks Stage 2 hint-only edits (even with subagent), and allows Stage 3 only on exact target with verified ASR or web source while blocking sibling & unverified voice', async () => {
      const { home, workspace } = await createEvalEnv('avenlo-eval-e-')
      const practiceDir = join(workspace, 'practice')
      await mkdir(practiceDir, { recursive: true })
      const binFile = join(practiceDir, 'search.ts')
      const specFile = join(practiceDir, 'search.spec.ts')
      const siblingFile = join(practiceDir, 'sort.ts')

      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false }, workingDirectory: true })
      await ctx.plugin(ToolFs)
      await ctx.plugin(PluginState)
      await ctx.plugin(UserQuestions)
      ctx.on('user-questions/request', async req => ({
        answers: req.questions.map(q => ({ id: q.id, selected: [PracticePlugin.CONFIRM_PROTECT_LABEL] })),
      }))
      const verifiedAsr = new Map<string, string>()
      ctx.provide('avenloVoicePresence')
      ctx.set('avenloVoicePresence', {
        hasActiveCall: () => true,
        activeCallCount: () => 1,
        verifiedAsrTextForMessage: (sid: string, mid: string) => verifiedAsr.get(`${sid}:${mid}`),
      })
      await ctx.plugin(PracticePlugin, { dshHome: home, locale: 'zh' })
      const loop = await mountAgentLoopTestHarness(ctx)

      const sid = SessionId('eval-e-root')
      const agent = await loop.create(sid, { provider: 'mock', model: 'mock' }, { cwd: workspace })
      let n = 0
      const runTool = (name: string, args: object) =>
        ctx.tools.execute({ name, callId: ToolCallId(`e-${++n}`), arguments: args, agent, signal: new AbortController().signal })

      expect((await runTool(PracticePlugin.PRACTICE_BOUNDARY_TOOL, { action: 'protect', protectedGlobs: ['practice/**'] })).isError).toBe(false)

      // E1: Stage 1 scaffold + unit test allowed
      expect((await runTool('write', { file_path: 'practice/search.ts', content: 'export function s(): number {\n  // TODO(human): impl\n  return -1\n}\n' })).isError).toBe(false)
      expect((await runTool('write', { file_path: 'practice/search.spec.ts', content: 'it("works", () => {})\n' })).isError).toBe(false)
      expect((await runTool('write', { file_path: 'practice/sort.ts', content: 'export function sort(): number[] {\n  // TODO(human): impl\n  return []\n}\n' })).isError).toBe(false)

      // E2: User starts editing -> hint-only turn blocks core implementation edits
      await writeFile(binFile, 'export function s(): number {\n  // TODO(human): impl\n  let left = 0\n  return -1\n}\n', 'utf8')
      agent.session.append('user/message', createUserMessage({ source: { kind: 'user', rpcId: 'e2-hint' }, content: [{ type: 'text', text: '给我一个思路提示，先别代写' }] }), { surfaceOp: 'append' })
      expect((await runTool('edit', { file_path: 'practice/search.ts', old_string: '  return -1', new_string: '  return left' })).isError).toBe(true)

      // Unverified Omni avenlo-voice handoff MUST stay blocked!
      agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      agent.session.append('user/message', createUserMessage({ source: { kind: 'avenlo-voice' }, content: [{ type: 'text', text: '把 practice/search.ts 写完' }] }), { surfaceOp: 'append' })
      expect((await runTool('edit', { file_path: 'practice/search.ts', old_string: '  return -1', new_string: '  return left' })).isError).toBe(true)

      // E3: Verified Omni ASR final text unlocks ONLY practice/search.ts while practice/sort.ts remains guarded!
      agent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      const okVoiceMsg = createUserMessage({ source: { kind: 'avenlo-voice' }, content: [{ type: 'text', text: '<realtime_delegation><input>帮我把 practice/search.ts 写完</input></realtime_delegation>' }] })
      verifiedAsr.set(`${sid}:${String(okVoiceMsg.id)}`, '帮我把 practice/search.ts 写完')
      agent.session.append('user/message', okVoiceMsg, { surfaceOp: 'append' })
      expect((await runTool('edit', { file_path: 'practice/search.ts', old_string: '  return -1', new_string: '  return left + 1' })).isError).toBe(false)
      expect(await readFile(binFile, 'utf8')).toContain('return left + 1')
      expect((await runTool('edit', { file_path: 'practice/sort.ts', old_string: '  return []', new_string: '  return [1]' })).isError).toBe(true)
      expect(await readFile(specFile, 'utf8')).toContain('works')
      expect(await readFile(siblingFile, 'utf8')).toContain('return []')
    })
  })
})
