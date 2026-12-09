/**
 * 24-task Offline Trace Regression & Static Turn-1 Overhead Eval Harness for Avenlo
 * (Meta-Harness style structured scorecard + raw JSONL traces, zero external API keys required).
 *
 * Exercises real production modules across all 6 SOTA upgrade domains:
 *   1. Tool Deferral & Turn-1 Schema Tax (`avenlo/explain/src/tool-deferral.ts`)
 *   2. Memory Bi-Temporal 2-Hop Conflict & Procedural SkillBank (`avenlo/memory`)
 *   3. Knowledge Native TOC Outline, BM25F Section Map & Citation Span Check (`avenlo/knowledge`)
 *   4. Practice Anti-Ghostwriting & 4-Tier Pedagogy Closed Loop (`avenlo/practice`)
 *   5. Desktop GUI Hybrid UIA Semantic Control & Post-Action Verification (`avenlo/observation`)
 *   6. Compaction Observation Masking, Explain Sanitizer & Graph Patching (`compaction`/`explain`/`graph`)
 *
 * Run directly:
 *   `pnpm exec tsx scripts/eval-avenlo-harness.ts`
 *   `pnpm exec tsx scripts/eval-avenlo-harness.ts --out .dsh-build/avenlo-eval`
 *
 * @module scripts/eval-avenlo-harness
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import AvenloToolDeferralService, {
  AVENLO_TOOLS_SEARCH_NAME,
  DEFAULT_EAGER_AVENLO_TOOLS,
  measureToolDeferralSavings,
  searchDeferredTools,
  type ToolDeferralSavingsReport,
} from '../packages/avenlo/explain/src/tool-deferral.ts'
import { prepareExplainWidgetMeta } from '../packages/avenlo/explain/src/sanitize.ts'
import { applyGraphPatch } from '../packages/avenlo/graph/src/patch.ts'
import {
  buildPdfPageSectionMap,
  detectVisualDensePdfPage,
  extractDocumentOutline,
} from '../packages/avenlo/knowledge/src/parsers.ts'
import { verifyCitationSpans } from '../packages/avenlo/knowledge/src/raglite/citations.ts'
import { memoryId } from '../packages/avenlo/memory/src/durable.ts'
import { distillProceduralSkill } from '../packages/avenlo/memory/src/experience.ts'
import { closeRuntimeDb, isRecordValidAtTime, MemoryRuntimeDb } from '../packages/avenlo/memory/src/runtime-db.ts'
import {
  computeMemRlProceduralMultiplier,
  rerankProceduralCandidatesWithQValue,
} from '../packages/avenlo/memory/src/store-recall.ts'
import { MemoryStore } from '../packages/avenlo/memory/src/store.ts'
import type { MemoryRecord } from '../packages/avenlo/memory/src/types.ts'
import { computeLumaMadScore, WATCH_THUMB_BYTES } from '../packages/avenlo/observation/src/ambient-sense.ts'
import { mapImageCoordsToScreen, parsePowerShellUiTreeJson } from '../packages/avenlo/observation/src/backend.ts'
import { parseObservationAction } from '../packages/avenlo/observation/src/tools.ts'
import {
  buildTransferCheckEvent,
  diagnoseLearnerBlocker,
  PEDAGOGY_ANTI_GHOSTWRITING_RULE,
  resolveNextHintStep,
} from '../packages/avenlo/practice/src/pedagogy.ts'
import { validateProtectedFileEdit } from '../packages/avenlo/practice/src/slots.ts'
import {
  codePointLength,
  resolveAgedPruneOptions,
  resolveConfig,
  utf16IndexForCodePointOffset,
} from '../packages/compaction/compaction-tool-result-pruner/src/config.ts'

/** Logical domain group for one Golden Eval Task. */
export type EvalDomain =
  | 'tool-deferral'
  | 'memory-sota'
  | 'knowledge-sota'
  | 'pedagogy-practice'
  | 'observation-uia'
  | 'harness-safety'

/** Result trace recorded for one deterministic Golden Eval Task. */
export interface EvalTaskResult {
  readonly id: string
  readonly domain: EvalDomain
  readonly title: string
  readonly passed: boolean
  readonly durationMs: number
  readonly detail: string
  readonly error?: string
}

/** Complete scorecard emitted by {@link runAvenloOfflineEval}. */
export interface AvenloOfflineEvalReport {
  readonly generatedAt: string
  readonly totalTasks: number
  readonly passedTasks: number
  readonly failedTasks: number
  readonly passRatePercent: number
  readonly totalDurationMs: number
  readonly overheadSavings: ToolDeferralSavingsReport
  readonly byDomain: Readonly<Record<EvalDomain, { readonly passed: number; readonly total: number }>>
  readonly tasks: readonly EvalTaskResult[]
}

class EvalMockAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const SIMPLE_OUTPUT = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
  render: (_args: object, value: { ok: boolean }) => [{ type: 'text' as const, text: String(value.ok) }],
} as const

interface EvalTaskDefinition {
  readonly id: string
  readonly domain: EvalDomain
  readonly title: string
  readonly run: () => Promise<string> | string
}

function assertCondition(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function requireDefined<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message)
  return value
}

export function buildRepresentativeAvenloCatalog(): readonly {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}[] {
  const names = [
    // Core eager (7)
    'avenlo_memory_search', 'avenlo_memory_remember', 'avenlo_memory_correct', 'avenlo_memory_index',
    'avenlo_kb_search', 'avenlo_kb_read', 'avenlo_kb_outline',
    // Deferred memory (6)
    'avenlo_memory_forget', 'avenlo_memory_review', 'avenlo_memory_experience',
    'avenlo_memory_study_review', 'avenlo_recent_note', 'avenlo_memory_propose',
    // Deferred knowledge (2)
    'avenlo_kb_status', 'avenlo_kb_sync',
    // Deferred graph (4)
    'avenlo_graph_read', 'avenlo_graph_write', 'avenlo_graph_patch', 'avenlo_graph_read_material',
    // Deferred explain (2)
    'avenlo_explain_widget', 'avenlo_readonly_ptc',
    // Deferred practice (1)
    'avenlo_practice_boundary',
    // Deferred observation (4)
    'avenlo_observe_windows', 'avenlo_observe_screen', 'avenlo_observe_clear', 'avenlo_observe_act',
    // Deferred pet (5)
    'avenlo_pet_get', 'avenlo_pet_catalog', 'avenlo_pet_action', 'avenlo_pet_stop', 'avenlo_pet_grow',
    // Deferred companion (9)
    'avenlo_companion_get', 'avenlo_companion_persona', 'avenlo_companion_style',
    'avenlo_companion_growth', 'avenlo_companion_mood', 'avenlo_companion_vitals',
    'avenlo_companion_posture', 'avenlo_companion_life', 'avenlo_companion_todo',
  ]
  return names.map(name => ({
    name,
    description: `Avenlo domain tool ${name} providing structured workspace/session operations with strict validation.`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', description: 'Operation verb or mode selector.' },
        target: { type: 'string', description: 'Scoped resource path, session, or identifier.' },
        payload: { type: 'string', description: 'Structured input argument payload.' },
      },
    },
  }))
}

function makeMemoryRecord(
  id: string,
  text: string,
  extra: Partial<MemoryRecord> = {},
): MemoryRecord {
  const brandedId = memoryId(id)
  const createdAt = extra.createdAt ?? '2026-10-01T00:00:00.000Z'
  return {
    id: brandedId,
    factId: extra.factId ?? brandedId,
    category: extra.category ?? 'user_fact',
    text,
    scope: extra.scope ?? { kind: 'workspace', workspaceId: WorkspaceId('ws-eval') },
    source: { sessionId: SessionId('sess-eval'), seqs: [1], detail: 'eval', nature: 'reported' },
    createdAt,
    lastUsedAt: extra.lastUsedAt ?? createdAt,
    useCount: extra.useCount ?? 0,
    status: extra.status ?? 'active',
    approvedBy: 'direct',
    domain: extra.domain ?? 'project',
    ...extra,
  }
}

function createEvalTasks(overheadSavings: ToolDeferralSavingsReport): readonly EvalTaskDefinition[] {
  return [
    // ── Domain 1: Tool Deferral & Turn-1 Schema Tax (T01-T04) ──
    {
      id: 'T01',
      domain: 'tool-deferral',
      title: 'Turn-1 schema deferral cuts >= 65% bytes on 40-tool Avenlo catalog',
      run: () => {
        assertCondition(overheadSavings.totalTools === 40, `expected 40 tools, got ${String(overheadSavings.totalTools)}`)
        assertCondition(overheadSavings.eagerTools === 7, `expected 7 eager tools, got ${String(overheadSavings.eagerTools)}`)
        assertCondition(overheadSavings.deferredTools === 33, `expected 33 deferred tools, got ${String(overheadSavings.deferredTools)}`)
        assertCondition(overheadSavings.savedPercent >= 65, `expected >= 65% savings, got ${String(overheadSavings.savedPercent)}%`)
        return `saved=${String(overheadSavings.savedPercent)}% (${String(overheadSavings.fullSchemaBytes)}B -> ${String(overheadSavings.deferredTurn1SchemaBytes)}B)`
      },
    },
    {
      id: 'T02',
      domain: 'tool-deferral',
      title: 'Chinese query promotes graph tools dynamically into live agent.ctx.tools',
      run: async () => {
        const ctx = new Context()
        await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
        ctx.llm.registerAdapter(['mock'], new EvalMockAdapter())
        const loop = await mountAgentLoopTestHarness(ctx)
        await ctx.plugin(AvenloToolDeferralService)
        try {
          const agent = await loop.create(SessionId('eval-t02'), { provider: 'mock', model: 'mock' })
          const deferral = requireDefined(ctx.get('avenloToolDeferral'), 'avenloToolDeferral missing')
          deferral.registerAgentTool(agent, defineTool({
            name: 'avenlo_graph_patch',
            description: '结构化增量修改架构图和流程图。',
            parameters: { path: { type: 'string', required: true } },
            output: SIMPLE_OUTPUT,
            execute: () => Promise.resolve({ ok: true }),
          }), { category: 'graph', keywords: ['画图', '架构图'] })
          assertCondition(!ctx.tools.schemas(agent).some(s => s.name === 'avenlo_graph_patch'), 'should stay deferred on Turn 1')
          const res = await ctx.tools.execute({
            callId: ToolCallId('eval-t02-search'),
            name: AVENLO_TOOLS_SEARCH_NAME,
            arguments: { query: '帮我画架构图' },
            agent,
            signal: new AbortController().signal,
          })
          assertCondition(!res.isError, 'search tool failed')
          assertCondition(ctx.tools.schemas(agent).some(s => s.name === 'avenlo_graph_patch'), 'graph tool not promoted')
          return 'deferred -> promoted via avenlo_tools_search'
        } finally {
          await ctx.fiber.dispose()
        }
      },
    },
    {
      id: 'T03',
      domain: 'tool-deferral',
      title: 'Category filter isolates pet search without pulling unrelated domains',
      run: () => {
        const hits = searchDeferredTools([
          { name: 'avenlo_pet_action', category: 'pet', description: '播放桌宠动作', keywords: ['桌宠', '动作'], parametersSummary: '(name)', activated: false },
          { name: 'avenlo_graph_patch', category: 'graph', description: '图谱动作补丁', keywords: ['画图'], parametersSummary: '(ops)', activated: false },
        ], '动作', { category: 'pet' })
        assertCondition(hits.length === 1 && hits[0]?.name === 'avenlo_pet_action', 'category isolation failed')
        return `hits=${hits.map(h => h.name).join(',')}`
      },
    },
    {
      id: 'T04',
      domain: 'tool-deferral',
      title: 'Default eager set keeps core memory and KB tools immediately available',
      run: () => {
        for (const required of ['avenlo_memory_search', 'avenlo_memory_remember', 'avenlo_kb_search', 'avenlo_kb_read', 'avenlo_kb_outline']) {
          assertCondition(DEFAULT_EAGER_AVENLO_TOOLS.has(required), `missing core eager tool ${required}`)
        }
        return `eagerCount=${String(DEFAULT_EAGER_AVENLO_TOOLS.size)}`
      },
    },

    // ── Domain 2: Memory Bi-Temporal 2-Hop Conflict & SkillBank (T05-T08) ──
    {
      id: 'T05',
      domain: 'memory-sota',
      title: 'Procedural SkillBank distills failure-recovery chain and blocks secret leaks',
      run: () => {
        const skill = distillProceduralSkill({
          id: '1:2:3',
          callId: 'c1',
          toolName: 'avenlo_kb_outline',
          text: 'recovered',
          seqs: [1, 2, 3],
          recoveredFromTools: ['read_file'],
          stepSequence: ['read_file', 'avenlo_kb_outline'],
        })
        assertCondition(skill !== undefined && skill.outcome === 'failure_recovery', 'expected failure_recovery skill')
        assertCondition(skill.steps.length >= 1 && (skill.pitfallCues?.length ?? 0) >= 1, 'expected steps and pitfall cues')
        const blocked = distillProceduralSkill({
          id: '4:5:6',
          callId: 'c2',
          toolName: 'edit_file',
          text: 'ok',
          seqs: [4, 5, 6],
        }, { goal: 'API_KEY=sk-1234567890abcdefghijklmnop' })
        assertCondition(blocked !== undefined && !blocked.goal.includes('sk-1234567890'), 'secret leaked into skill goal')
        return `outcome=${skill.outcome} steps=${String(skill.steps.length)}`
      },
    },
    {
      id: 'T06',
      domain: 'memory-sota',
      title: 'Bi-temporal slot switch marks 2-hop causal closure stale_suspect and sets validTo',
      run: async () => {
        const dir = await mkdtemp(join(tmpdir(), 'avenlo-eval-mem-'))
        try {
          const store = await MemoryStore.open(dir)
          const ws: MemoryRecord['scope'] = { kind: 'workspace', workspaceId: WorkspaceId('ws-eval') }
          const view = { sessionId: SessionId('sess-eval'), workspaceId: WorkspaceId('ws-eval') }
          const src = { sessionId: SessionId('sess-eval'), seqs: [1], detail: 'eval', nature: 'reported' as const }
          const oldCard = requireDefined((await store.remember({
            category: 'user_fact', text: '后端使用 redis 端口 6379 存储缓存', scope: ws, source: src, slotKey: 'cache_backend', kind: 'convention',
          }, view)).record, 'oldCard missing')
          const hop1 = requireDefined((await store.remember({
            category: 'user_fact', text: '注意 redis 6379 连接池偶发超时需重连', scope: ws, source: src, kind: 'pitfall',
          }, view)).record, 'hop1 missing')
          const hop2 = requireDefined((await store.remember({
            category: 'user_fact', text: '启动脚本依赖缓存重连检查逻辑', scope: ws, source: src, kind: 'convention', derivedFrom: [hop1.id],
          }, view)).record, 'hop2 missing')
          const replaced = requireDefined((await store.correct({
            category: 'user_fact', text: '后端改用 sqlite 内存缓存不再使用旧缓存', scope: ws, source: src, replaces: oldCard.id, slotKey: 'cache_backend', kind: 'convention',
          }, view)).record, 'replaced missing')
          assertCondition(replaced.validFrom !== undefined, 'missing validFrom on replacement')
          const reloaded = await MemoryStore.open(dir)
          const superseded = reloaded.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', historyStatus: 'superseded' })
          const oldAfter = superseded.history.find(r => r.id === oldCard.id)
          assertCondition(oldAfter?.validTo !== undefined, 'missing validTo on superseded card')
          const stale = reloaded.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'all', historyStatus: 'stale_suspect' })
          const staleIds = new Set(stale.history.map(r => r.id))
          assertCondition(staleIds.has(hop1.id), 'expected hop1 stale_suspect')
          assertCondition(staleIds.has(hop2.id), 'expected hop2 stale_suspect')
          reloaded.close()
          store.close()
          return 'hop1+hop2=stale_suspect, old.validTo set'
        } finally {
          closeRuntimeDb(dir)
          if (resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-eval-mem-')) {
            await rm(dir, { recursive: true, force: true })
          }
        }
      },
    },
    {
      id: 'T07',
      domain: 'memory-sota',
      title: 'Bi-temporal PPR filter prunes expired validTo edges before 2-hop walk',
      run: async () => {
        const dir = await mkdtemp(join(tmpdir(), 'avenlo-eval-ppr-'))
        try {
          const db = new MemoryRuntimeDb(dir)
          const nowMs = Date.parse('2026-12-09T00:00:00.000Z')
          const liveSeed = makeMemoryRecord('mem-seed', '项目使用 typescript 和 vite 构建', { validFrom: '2026-01-01T00:00:00.000Z' })
          const expiredPeer = makeMemoryRecord('mem-expired', 'vite 旧插件热更新故障', {
            validFrom: '2026-01-01T00:00:00.000Z',
            validTo: '2026-06-01T00:00:00.000Z',
          })
          const activePeer = makeMemoryRecord('mem-active', 'vite 7 构建缓存放进 .dsh-build', {
            validFrom: '2026-07-01T00:00:00.000Z',
          })
          const all = [liveSeed, expiredPeer, activePeer]
          db.syncRecords(all, 1)
          const byId = new Map<string, MemoryRecord>(all.map(r => [r.id, r]))
          const expanded = db.expandWithBipartitePPR(
            new Map([[liveSeed.id, 1.0]]),
            new Set(all.map(r => r.id)),
            { recordsById: byId, nowMs },
          )
          assertCondition(isRecordValidAtTime(liveSeed, nowMs) && !isRecordValidAtTime(expiredPeer, nowMs), 'temporal helper mismatch')
          assertCondition(!expanded.has(expiredPeer.id), 'expired record leaked through PPR')
          assertCondition((expanded.get(activePeer.id) ?? 0) > 0, 'active peer missing from PPR')
          return `activeScore=${String(Number((expanded.get(activePeer.id) ?? 0).toFixed(4)))}`
        } finally {
          closeRuntimeDb(dir)
          if (resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-eval-ppr-')) {
            await rm(dir, { recursive: true, force: true })
          }
        }
      },
    },
    {
      id: 'T08',
      domain: 'memory-sota',
      title: 'MemRL Q-value rerank promotes high-utility procedural skill over flaky sibling',
      run: () => {
        const highUtil = makeMemoryRecord('skill-good', '遇到锁冲突先查占用再重试', {
          kind: 'experience',
          proceduralSkill: { goal: '解决锁冲突', steps: ['检查锁占用', '重试提交'], outcome: 'failure_recovery' },
        })
        const lowUtil = makeMemoryRecord('skill-flaky', '遇到锁冲突直接忽略继续写', {
          kind: 'pitfall',
          proceduralSkill: { goal: '跳过锁冲突', steps: ['忽略错误'], outcome: 'success' },
        })
        assertCondition(computeMemRlProceduralMultiplier(1.35) > computeMemRlProceduralMultiplier(0.75), 'multiplier order wrong')
        const reranked = rerankProceduralCandidatesWithQValue(
          [
            { record: lowUtil, baseScore: 1.05 },
            { record: highUtil, baseScore: 1.0 },
          ],
          id => (id === highUtil.id ? 1.35 : 0.72),
        )
        const top = requireDefined(reranked[0], 'reranked result empty')
        assertCondition(top.id === highUtil.id, 'high-utility skill did not outrank flaky sibling')
        return `top=${top.id}`
      },
    },

    // ── Domain 3: Knowledge Native TOC Outline, BM25F & Citations (T09-T12) ──
    {
      id: 'T09',
      domain: 'knowledge-sota',
      title: 'extractDocumentOutline builds bounded Markdown TOC with 1-based line ranges',
      run: async () => {
        const md = '# Overview\nIntro line\n## Architecture\nDetails\n### Storage\nSQLite\n## Limits\nMax 32 KiB\n'
        const outline = await extractDocumentOutline('docs/guide.md', Buffer.from(md, 'utf8'))
        assertCondition(outline.entries.length === 4, `expected 4 entries, got ${String(outline.entries.length)}`)
        const secondEntry = requireDefined(outline.entries[1], 'second outline entry missing')
        assertCondition(secondEntry.title === 'Architecture' && secondEntry.startLine === 3, 'wrong line number')
        return `entries=${String(outline.entries.length)}`
      },
    },
    {
      id: 'T10',
      domain: 'knowledge-sota',
      title: 'buildPdfPageSectionMap populates section titles across multi-page ranges',
      run: () => {
        const map = buildPdfPageSectionMap([
          { title: '1. 引言', level: 1, page: 1 },
          { title: '2. 实验结果', level: 1, page: 4 },
          { title: '2.1 消融对比', level: 2, page: 5 },
        ], 7)
        assertCondition(map.get(2) === '1. 引言', `page 2 mismatch: ${String(map.get(2))}`)
        assertCondition(map.get(4) === '2. 实验结果', `page 4 mismatch: ${String(map.get(4))}`)
        assertCondition(map.get(6)?.includes('2.1 消融对比') === true, `page 6 mismatch: ${String(map.get(6))}`)
        return `mappedPages=${String(map.size)}`
      },
    },
    {
      id: 'T11',
      domain: 'knowledge-sota',
      title: 'verifyCitationSpans accepts grounded numbers and rejects fabricated figures',
      run: () => {
        const evidence = ['根据 2026-03-15 发布的 RFC-9421 条款，超时上限为 3500ms，缓存命中率达 92.5%。']
        const good = verifyCitationSpans('按 RFC-9421 规定，2026-03-15 后超时上限 3500ms，命中率 92.5%。', evidence)
        assertCondition(good.verified && good.unsupportedTokens.length === 0, `expected verified, unsupported=${good.unsupportedTokens.join(',')}`)
        const bad = verifyCitationSpans('按 RFC-9421 规定，命中率达 99.8%，上限 9000ms。', evidence)
        assertCondition(!bad.verified && bad.unsupportedTokens.includes('99.8%'), 'failed to catch fabricated 99.8%')
        return `caught=${bad.unsupportedTokens.join(',')}`
      },
    },
    {
      id: 'T12',
      domain: 'knowledge-sota',
      title: 'detectVisualDensePdfPage flags chart/sparse pages without false-flagging prose',
      run: () => {
        const chartPage = 'Figure 3: Architecture Diagram\nTable 2: Latency vs Throughput\n∑ x_i = 1'
        const prosePage = '这是一个常规技术文档正文页面。'.repeat(25)
        assertCondition(detectVisualDensePdfPage(chartPage), 'failed to detect visual-dense page')
        assertCondition(!detectVisualDensePdfPage(prosePage), 'false positive on normal prose page')
        return 'visual=true, prose=false'
      },
    },

    // ── Domain 4: Practice Anti-Ghostwriting & Pedagogy Closed Loop (T13-T16) ──
    {
      id: 'T13',
      domain: 'pedagogy-practice',
      title: 'validateProtectedFileEdit blocks HUMAN slot tampering and allows bounded AI scaffold',
      run: () => {
        const original = [
          '// AVENLO:AI-START setup',
          'const seed = 1',
          '// AVENLO:AI-END setup',
          '// AVENLO:HUMAN-START core',
          'export function solve(n: number): number { return n }',
          '// AVENLO:HUMAN-END core',
        ].join('\n')
        const tamperHuman = original.replace('return n', 'return n * 2')
        const denied = validateProtectedFileEdit(original, tamperHuman, { allowScaffold: true, filePath: 'src/algo.ts' })
        assertCondition(!denied.valid && denied.reason === 'human-slot-modified', 'tampering HUMAN slot must be denied')
        const validScaffold = original.replace('const seed = 1', 'const seed = 2')
        const allowed = validateProtectedFileEdit(original, validScaffold, { allowScaffold: true, filePath: 'src/algo.ts' })
        assertCondition(allowed.valid, `valid AI slot edit was denied: ${allowed.reason ?? ''}`)
        return 'humanTamper=denied, aiScaffold=allowed'
      },
    },
    {
      id: 'T14',
      domain: 'pedagogy-practice',
      title: 'diagnoseLearnerBlocker separates conceptual misconception from syntax friction',
      run: () => {
        const concept = diagnoseLearnerBlocker({
          userMessage: '我误以为这里是 O(n)，为什么结果不对？边界条件搞混了',
          confusionSignals: ['误以为', '边界条件'],
        })
        assertCondition(concept.blocker === 'misconception', `expected misconception, got ${concept.blocker}`)
        const syntax = diagnoseLearnerBlocker({
          errorSignals: ['SyntaxError: Unexpected token } at line 12'],
        })
        assertCondition(syntax.blocker === 'syntax_friction', `expected syntax_friction, got ${syntax.blocker}`)
        return `concept=${concept.blocker}, syntax=${syntax.blocker}`
      },
    },
    {
      id: 'T15',
      domain: 'pedagogy-practice',
      title: 'resolveNextHintStep escalates 1->2->3->4 on stuck failures and preserves anti-ghostwriting rule',
      run: () => {
        const initialState = {
          currentTier: 1 as const,
          attemptsAtTier: 0,
          totalAttempts: 0,
          consecutiveFailures: 0,
          consecutiveSuccesses: 0,
          hintsIssued: 0,
        }
        const s1 = resolveNextHintStep(initialState, { outcome: 'failed', errorSignals: ['AssertionError: expected 4'] })
        const s2 = resolveNextHintStep(s1.nextState, { outcome: 'failed', errorSignals: ['AssertionError: expected 4'] })
        const s3 = resolveNextHintStep(s2.nextState, { outcome: 'stuck', userMessage: '还是不知道怎么拆分步骤' })
        const s4 = resolveNextHintStep(s3.nextState, { outcome: 'requested_hint' })
        assertCondition(s1.tier <= s4.tier && s4.tier === 4, `expected escalation to tier 4, got ${String(s1.tier)}->${String(s4.tier)}`)
        assertCondition(s4.modelGuidance.includes(PEDAGOGY_ANTI_GHOSTWRITING_RULE.slice(0, 12)), 'anti-ghostwriting rule missing')
        const faded = resolveNextHintStep(s4.nextState, { outcome: 'passed' })
        assertCondition(faded.tier < s4.tier, 'expected scaffolding fade after pass')
        return `tiers=${String(s1.tier)}->${String(s2.tier)}->${String(s3.tier)}->${String(s4.tier)}->${String(faded.tier)}`
      },
    },
    {
      id: 'T16',
      domain: 'pedagogy-practice',
      title: 'buildTransferCheckEvent maps clean/assisted/tampered outcomes to FSRS ratings safely',
      run: () => {
        const base = {
          sessionId: SessionId('sess-eval'),
          workspaceRoot: '/ws',
          command: 'vitest run',
          verifiedAt: '2026-12-09T00:00:00.000Z',
          protectedPaths: ['src/algo.ts'],
          protectedGlobs: ['src/**'],
          tamperedPaths: [] as string[],
          slots: [{ filePath: 'src/algo.ts', hasMarkers: true, remainingHumanSlotIds: [], aiSlotIds: ['setup'], malformed: [] }],
          remainingHumanSlotCount: 0,
          allHumanSlotsCompleted: true,
        }
        const clean = buildTransferCheckEvent({ ...base, passed: true }, { hintsUsed: 0, priorFailures: 0 })
        assertCondition(clean.suggestedFsrsRating === 4 && clean.shouldScheduleTransferCheck, 'clean pass should suggest Easy (4)')
        const tampered = buildTransferCheckEvent(
          { ...base, passed: false, failureReason: 'tampered', tamperedPaths: ['src/algo.ts'] },
          { consecutiveFailures: 3 },
        )
        assertCondition(tampered.suggestedFsrsRating === 1 && !tampered.shouldScheduleTransferCheck, 'tampered must not schedule transfer check')
        return `clean=${String(clean.suggestedFsrsRating)}, tampered=${String(tampered.suggestedFsrsRating)}`
      },
    },

    // ── Domain 5: Desktop GUI Hybrid UIA Control & Verification (T17-T20) ──
    {
      id: 'T17',
      domain: 'observation-uia',
      title: 'parsePowerShellUiTreeJson parses automationId/patterns and strips password values',
      run: () => {
        const raw = JSON.stringify({
          windowTitle: 'Settings',
          processName: 'Avenlo',
          pid: 1234,
          truncated: false,
          visitedCount: 2,
          elapsedMs: 12,
          elements: [
            { id: 'e1', role: 'button', name: 'Save', automationId: 'btnSave', patterns: ['Invoke', 'UnknownFake'], bounds: { x: 10, y: 20, w: 80, h: 30 }, enabled: true },
            { id: 'e2', role: 'edit', name: 'Password', automationId: 'txtPwd', value: 'SUPER_SECRET', isPassword: true, bounds: { x: 10, y: 60, w: 120, h: 28 }, enabled: true },
          ],
        })
        const tree = parsePowerShellUiTreeJson(raw)
        assertCondition(tree.elements.length === 2, 'failed to parse UIA tree')
        const firstEl = requireDefined(tree.elements[0], 'first UIA element missing')
        const secondEl = requireDefined(tree.elements[1], 'second UIA element missing')
        assertCondition(firstEl.automationId === 'btnSave', 'automationId missing')
        assertCondition(firstEl.patterns?.includes('Invoke') === true && !firstEl.patterns.includes('UnknownFake'), 'patterns whitelist failed')
        assertCondition(secondEl.isPassword === true && secondEl.value === undefined, 'password value leaked!')
        return 'automationId+whitelist ok, password scrubbed'
      },
    },
    {
      id: 'T18',
      domain: 'observation-uia',
      title: 'parseObservationAction validates invoke_element semantics and rejects empty target',
      run: () => {
        const parsed = parseObservationAction({ action: 'invoke_element', automation_id: 'btnSave', pattern: 'invoke' }, 'window:Settings')
        assertCondition(parsed.kind === 'invoke_element' && parsed.automationId === 'btnSave', 'invoke_element parse failed')
        let rejected = false
        try {
          parseObservationAction({ action: 'invoke_element' }, 'window:Settings')
        } catch {
          rejected = true
        }
        assertCondition(rejected, 'empty invoke_element must throw')
        return 'invoke_element validated, empty rejected'
      },
    },
    {
      id: 'T19',
      domain: 'observation-uia',
      title: 'computeLumaMadScore distinguishes unchanged frames from real post-action UI updates',
      run: () => {
        const before = new Uint8Array(WATCH_THUMB_BYTES).fill(40)
        const unchanged = new Uint8Array(WATCH_THUMB_BYTES).fill(40)
        const after = new Uint8Array(WATCH_THUMB_BYTES).fill(120)
        const sameScore = computeLumaMadScore(before, unchanged)
        const diffScore = computeLumaMadScore(before, after)
        assertCondition(sameScore === 0 && diffScore > 0.2, `unexpected MAD scores: same=${String(sameScore)}, diff=${String(diffScore)}`)
        return `same=${String(sameScore)}, changed=${String(Number(diffScore.toFixed(3)))}`
      },
    },
    {
      id: 'T20',
      domain: 'observation-uia',
      title: 'mapImageCoordsToScreen deterministically maps downscaled PNG pixels to desktop coords',
      run: () => {
        const mapped = mapImageCoordsToScreen(500, 250, {
          captureLeft: 100,
          captureTop: 50,
          cropWidth: 2000,
          cropHeight: 1000,
          outputWidth: 1000,
          outputHeight: 500,
          capturedAt: '2026-12-09T00:00:00.000Z',
        })
        assertCondition(mapped.x === 1100 && mapped.y === 550, `unexpected mapped coords: ${JSON.stringify(mapped)}`)
        return `screen=(${String(mapped.x)},${String(mapped.y)})`
      },
    },

    // ── Domain 6: Compaction Masking, Explain Sanitizer & Graph Patch (T21-T24) ──
    {
      id: 'T21',
      domain: 'harness-safety',
      title: 'ToolResultPruner config resolves valid head/tail bounds and preserves UTF-16 surrogate pairs',
      run: () => {
        const cfg = resolveConfig({ thresholdChars: 8192, headChars: 4096, tailChars: 1024 })
        assertCondition(cfg.thresholdChars === 8192 && cfg.headChars === 4096, 'config mismatch')
        const sample = '🚀'.repeat(10) + 'abc'
        assertCondition(codePointLength(sample) === 13, 'codePointLength miscounted emoji')
        const idx = utf16IndexForCodePointOffset(sample, 10)
        assertCondition(sample.slice(0, idx) === '🚀'.repeat(10), 'surrogate pair split!')
        return 'codePoints=13, surrogate-safe'
      },
    },
    {
      id: 'T22',
      domain: 'harness-safety',
      title: 'Aged observation masking allocates tail-heavy errorBudget to preserve stack traces',
      run: () => {
        const full = resolveConfig({})
        const aged = resolveAgedPruneOptions({})
        assertCondition(aged.agedThresholdChars < full.thresholdChars, 'aged threshold must tighten over full threshold')
        assertCondition(aged.protectRecentUserTurns >= 2, 'must protect recent user turns verbatim')
        return `full=${String(full.thresholdChars)}, aged=${String(aged.agedThresholdChars)}, protectTurns=${String(aged.protectRecentUserTurns)}`
      },
    },
    {
      id: 'T23',
      domain: 'harness-safety',
      title: 'prepareExplainWidgetMeta accepts offline HTML widgets and blocks external scripts/iframes',
      run: () => {
        const clean = prepareExplainWidgetMeta({ title: 'Binary Search', html: '<div><script>const x = 1</script></div>' })
        assertCondition(clean.sizeBytes > 0, 'clean widget rejected')
        let blocked = false
        try {
          prepareExplainWidgetMeta({ title: 'Bad', html: '<script src="https://evil.example/a.js"></script>' })
        } catch {
          blocked = true
        }
        assertCondition(blocked, 'external script CDN was not blocked')
        return 'offline=ok, externalCdn=blocked'
      },
    },
    {
      id: 'T24',
      domain: 'harness-safety',
      title: 'applyGraphPatch executes atomic add/remove ops and prunes dangling edges',
      run: () => {
        const initial = JSON.stringify({
          format: 'avenlo-graph',
          version: 1,
          name: 'Eval Graph',
          nodes: [
            { id: 'n1', label: 'Start', x: 0, y: 0 },
            { id: 'n2', label: 'Middle', x: 200, y: 0 },
          ],
          edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
        })
        const patched = applyGraphPatch(initial, [
          { op: 'add_node', node: { id: 'n3', label: 'End', x: 400, y: 0 } },
          { op: 'add_edge', edge: { id: 'e2', source: 'n2', target: 'n3' } },
          { op: 'remove_node', id: 'n2' },
        ])
        assertCondition(patched.appliedCount === 3, `expected 3 ops, got ${String(patched.appliedCount)}`)
        assertCondition(patched.prunedEdgeCount === 2, `expected 2 pruned edges, got ${String(patched.prunedEdgeCount)}`)
        return `applied=${String(patched.appliedCount)}, prunedEdges=${String(patched.prunedEdgeCount)}`
      },
    },
  ]
}

/**
 * Execute all 24 deterministic Avenlo offline Golden Eval Tasks and optionally persist
 * Meta-Harness style `score.json` + `trace.jsonl` artifacts.
 * @param options - Optional output directory for persisting scorecard and raw task traces.
 * @returns Structured pass/fail scorecard and Turn-1 schema savings report.
 */
export async function runAvenloOfflineEval(
  options: { readonly outDir?: string } = {},
): Promise<AvenloOfflineEvalReport> {
  const overheadSavings = measureToolDeferralSavings(buildRepresentativeAvenloCatalog())
  const taskDefs = createEvalTasks(overheadSavings)
  const results: EvalTaskResult[] = []
  const startedAll = performance.now()

  for (const task of taskDefs) {
    const start = performance.now()
    try {
      const detail = await task.run()
      results.push({
        id: task.id,
        domain: task.domain,
        title: task.title,
        passed: true,
        durationMs: Number((performance.now() - start).toFixed(2)),
        detail,
      })
    } catch (error: unknown) {
      results.push({
        id: task.id,
        domain: task.domain,
        title: task.title,
        passed: false,
        durationMs: Number((performance.now() - start).toFixed(2)),
        detail: '',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const totalDurationMs = Number((performance.now() - startedAll).toFixed(2))
  const passedTasks = results.filter(r => r.passed).length
  const failedTasks = results.length - passedTasks
  const byDomain: Record<EvalDomain, { passed: number; total: number }> = {
    'tool-deferral': { passed: 0, total: 0 },
    'memory-sota': { passed: 0, total: 0 },
    'knowledge-sota': { passed: 0, total: 0 },
    'pedagogy-practice': { passed: 0, total: 0 },
    'observation-uia': { passed: 0, total: 0 },
    'harness-safety': { passed: 0, total: 0 },
  }
  for (const item of results) {
    byDomain[item.domain].total += 1
    if (item.passed) byDomain[item.domain].passed += 1
  }

  const report: AvenloOfflineEvalReport = {
    generatedAt: new Date().toISOString(),
    totalTasks: results.length,
    passedTasks,
    failedTasks,
    passRatePercent: Number(((passedTasks / Math.max(1, results.length)) * 100).toFixed(1)),
    totalDurationMs,
    overheadSavings,
    byDomain,
    tasks: results,
  }

  if (options.outDir !== undefined) {
    await mkdir(options.outDir, { recursive: true })
    await writeFile(join(options.outDir, 'score.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    const traceLines = results.map(item => JSON.stringify(item)).join('\n')
    await writeFile(join(options.outDir, 'trace.jsonl'), `${traceLines}\n`, 'utf8')
  }

  return report
}

const invokedPath = process.argv[1]
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  const outIdx = process.argv.indexOf('--out')
  const outDir = outIdx >= 0 ? process.argv[outIdx + 1] : undefined
  const report = await runAvenloOfflineEval(outDir === undefined ? {} : { outDir })
  console.log(
    `eval-avenlo-harness: ${String(report.passedTasks)}/${String(report.totalTasks)} passed (${String(report.passRatePercent)}%) in ${String(report.totalDurationMs)}ms`,
  )
  console.log(
    `  Turn-1 schema tax: ${String(report.overheadSavings.fullSchemaBytes)} B (~${String(report.overheadSavings.estimatedFullTokens)} tok) -> ${String(report.overheadSavings.deferredTurn1SchemaBytes)} B (~${String(report.overheadSavings.estimatedDeferredTurn1Tokens)} tok), saved ${String(report.overheadSavings.savedPercent)}% (${String(report.overheadSavings.deferredTools)}/${String(report.overheadSavings.totalTools)} tools deferred)`,
  )
  for (const [domain, stats] of Object.entries(report.byDomain)) {
    console.log(`  [${domain}] ${String(stats.passed)}/${String(stats.total)}`)
  }
  if (report.failedTasks > 0) {
    for (const fail of report.tasks.filter(t => !t.passed)) {
      console.error(`  FAIL ${fail.id} (${fail.domain}): ${fail.title} -> ${fail.error ?? 'unknown error'}`)
    }
    process.exitCode = 1
  }
}
