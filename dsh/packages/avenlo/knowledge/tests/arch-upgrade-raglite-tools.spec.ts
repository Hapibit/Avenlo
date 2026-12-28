/**
 * L4 regression tests for RAGLite corpus-wide avgdl / single-BM25F scoring (P2-9)
 * and Knowledge tool disambiguation + optionality schemas (Part B).
 */
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { collectCorpusLexicalHits, type CorpusLexicalChunk } from '../src/raglite/corpus-and-expr.ts'
import { closeRagliteDatabases, executeRagliteReplace, executeRagliteSearch, type RagliteRevisionRef } from '../src/raglite/sqlite-index.ts'
import { registerKnowledgeTools } from '../src/tools.ts'

class NoopAdapter extends LlmAdapter {
  override async *stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

const tempDirs: string[] = []

afterEach(async () => {
  closeRagliteDatabases()
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('RAGLite corpus-wide avgdl, single-BM25F, and KB tool disambiguation upgrades', () => {
  it('[P2-9] skips redundant BM25 pre-scoring when corpus hits <= tier1Limit and uses corpus-wide field avgdl cleanly in executeRagliteSearch', async () => {
    // 1. Direct collectCorpusLexicalHits check: <= tier1Limit returns directly with ftsBm25 = 0 (no duplicate BM25 pass)
    const chunks: CorpusLexicalChunk[] = [
      {
        rid: 1,
        row: { docId: 'd1' },
        pathStats: { dl: 1, tf: new Map([['t_a', 1]]) },
        sectionStats: { dl: 1, tf: new Map() },
        bodyStats: { dl: 4, tf: new Map([['t_b', 1]]) },
      },
      {
        rid: 2,
        row: { docId: 'd2' },
        pathStats: { dl: 1, tf: new Map() },
        sectionStats: { dl: 1, tf: new Map() },
        bodyStats: { dl: 6, tf: new Map([['t_a', 2]]) },
      },
    ]
    const ftsHits: Array<{ readonly rid: number; readonly ftsBm25: number }> = []
    const collected = collectCorpusLexicalHits({
      corpusIndex: { totalChunks: 2, avgTotalDl: 6, postings: new Map([['t_a', chunks], ['t_b', [chunks[0]!]]]) },
      chunkByRid: new Map(chunks.map(c => [c.rid, c])),
      allDocsActive: true,
      activeDocIds: new Set(),
      tier1Keys: ['t_a', 't_b'],
      tier2Keys: [],
      tier1Limit: 256,
      recordFtsHit: (rid, ftsBm25) => {
        if (!ftsHits.some(h => h.rid === rid)) ftsHits.push({ rid, ftsBm25 })
      },
      setAndHitCount: () => {},
      shouldScanTier2: () => false,
      ftsHits,
    })
    expect(collected).toHaveLength(2)
    expect(collected.every(h => h.ftsBm25 === 0)).toBe(true)

    // 2. End-to-end SQLite corpusIndex search: corpus-wide avgBodyDl penalizes a long diluted doc vs a concise focused doc
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-p29-raglite-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'raglite.sqlite')
    const active: RagliteRevisionRef[] = []

    const concisePath = '.avenlo/knowledge/concise-quota.md'
    const conciseRev: RagliteRevisionRef = { path: concisePath, sha256: sha256('concise-quota') }
    active.push(conciseRev)
    executeRagliteReplace({
      dbPath,
      source: {
        ...conciseRev,
        format: 'text',
        chunks: [{
          section: 'Quota Rule',
          startLine: 1,
          endLine: 2,
          text: 'zeta_quota_cap limit is 420 requests per minute for tier one tenants.',
        }],
      },
    })

    const verbosePath = '.avenlo/knowledge/verbose-archive.md'
    const verboseRev: RagliteRevisionRef = { path: verbosePath, sha256: sha256('verbose-archive') }
    active.push(verboseRev)
    const filler = Array.from({ length: 140 }, (_, i) => `background_clause_${String(i)}`).join(' ')
    executeRagliteReplace({
      dbPath,
      source: {
        ...verboseRev,
        format: 'text',
        chunks: [{
          section: 'Archive Notes',
          startLine: 1,
          endLine: 40,
          text: `${filler} zeta_quota_cap mentioned briefly here ${filler} zeta_quota_cap repeated again ${filler}`,
        }],
      },
    })

    // Add 24 short unrelated docs so corpus-wide avgBodyDl stays small (~10 tokens) while candidate avgBodyDl would be huge!
    for (let i = 0; i < 24; i += 1) {
      const bgPath = `.avenlo/knowledge/bg-note-${String(i)}.md`
      const bgRev: RagliteRevisionRef = { path: bgPath, sha256: sha256(`bg-note-${String(i)}`) }
      active.push(bgRev)
      executeRagliteReplace({
        dbPath,
        source: {
          ...bgRev,
          format: 'text',
          chunks: [{
            section: `Note ${String(i)}`,
            startLine: 1,
            endLine: 1,
            text: `short unrelated summary item ${String(i)} for office handbook`,
          }],
        },
      })
    }

    const res = executeRagliteSearch({ dbPath, query: 'zeta_quota_cap', active, limit: 5 })
    expect(res.retrievalMode).toBe('lexical')
    expect(res.hits.length).toBeGreaterThanOrEqual(2)
    expect(res.hits[0]?.path).toBe(concisePath)
    expect(res.hits[1]?.path).toBe(verbosePath)
  })

  it('[Part B] routes source code to grep/read vs docs to avenlo_kb_* and aligns raglite expected_sha256/expected_revision_id optionality + examples', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new NoopAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('kb-partb-root'), { provider: 'mock', model: 'mock' })
    const lifetime = new AbortController()

    type ParamSchemaEntry = {
      readonly required?: boolean
      readonly description?: string
      readonly examples?: readonly unknown[]
    }
    const readParam = (def: ToolDefinition, key: string): ParamSchemaEntry => {
      const schema = def.parameters as {
        readonly properties?: Record<string, ParamSchemaEntry>
        readonly required?: readonly string[]
      } & Record<string, ParamSchemaEntry>
      const entry = schema.properties?.[key] ?? schema[key] ?? {}
      const isRequired = entry.required === true || schema.required?.includes(key) === true
      return { ...entry, required: isRequired }
    }

    for (const backend of ['raglite', true, false] as const) {
      const dispose = registerKnowledgeTools(agent, {} as never, lifetime.signal, backend)
      const searchTool = agent.ctx.tools.get('avenlo_kb_search', agent)!
      const readTool = agent.ctx.tools.get('avenlo_kb_read', agent)!

      expect(searchTool.description).toContain('grep/read')
      expect(searchTool.description).toContain('PDF/Office/资料库文档')
      expect(searchTool.description).toContain('avenlo_memory_remember')
      expect(readTool.description).toContain('grep/read')
      expect(readTool.description).toContain('PDF/Office/资料库文档')
      expect(readTool.description).toContain('avenlo_memory_remember')

      if (backend === 'raglite') {
        expect(readTool.description).toContain('可选的 expected_sha256')
        expect(readTool.description).toContain('expected_revision_id')
        const shaParam = readParam(readTool, 'expected_sha256')
        const revParam = readParam(readTool, 'expected_revision_id')
        expect(shaParam.required).not.toBe(true)
        expect(shaParam.description).toContain('可选')
        expect(shaParam.examples?.[0]).toMatch(/^[a-f0-9]{64}$/u)
        expect(revParam.required).not.toBe(true)
        expect(revParam.description).toContain('可选')
        expect(typeof revParam.examples?.[0]).toBe('string')
      }
      dispose()
    }

    await ctx.fiber.dispose()
  })
})
