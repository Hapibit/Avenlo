/**
 * 回合后单次 `AuxiliaryModel` 结构化记忆捕获管线（事实 / 冲突演进 / 程序性避坑技能卡）。
 * 严守 P3/P4/P8：静态系统前缀保 KV-Cache、严格 `allowPrimaryFallback: false`、单一 `bg:aux:YYYY-MM-DD` 预算锁、
 * 逐字 `quote` 锚定防幻觉、密钥/拒写/知识库防回声/墓碑防复活全量复用既有红线，并显式保护 `study` 域与 FSRS-6 复习地基。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { z } from 'zod'
import { refuseDeniedWrite } from './authority.ts'
import {
  estimateMemoryTokenCount,
  refundBackgroundExtraCall,
  reserveBackgroundExtraCall,
  type BudgetLedger,
} from './budget-ledger.ts'
import {
  defaultScopeKind,
  inferMemoryMetadata,
  isExplicitPromiseText,
  PROMISE_DEFAULT_TTL_MS,
} from './confirmation-policy.ts'
import { passesSemanticSafetyGate } from './cues.ts'
import { memoryId } from './durable.ts'
import { runBoundedEphemeralLlmCall } from './ephemeral-llm-call.ts'
import { needsSensitiveConfirmation, refuseSecrets } from './evolution.ts'
import { createInitialFsrsState, isFsrsTrackedStudyRecord } from './fsrs.ts'
import { errorMessage, isPlainRecord, pickDefined, sliceSafeUtf16 } from './internal-helpers.ts'
import { isKbEchoForSession } from './procedural-skill-lifecycle.ts'
import type { MemoryStore } from './store.ts'
import type {
  MemoryProposal,
  MemoryScope,
  MemoryView,
  ProceduralSkillSpec,
} from './types.ts'

/** 回合后结构化抽取单次最大输出 Token 上限。 */
export const MAX_POST_TURN_OUTPUT_TOKENS = 900
const MAX_POST_TURN_RESPONSE_CHARS = 4_096
const POST_TURN_TIMEOUT_MS = 25_000
const MAX_EXISTING_CONTEXT_ITEMS = 12
const MAX_USER_TURN_CHARS = 2_400

/**
 * 静态系统提示词前缀（严禁混入动态时间戳或会话 ID，确保独立 `avenlo-bg:memory:consolidate` 桶复用 KV-Cache）。
 * 显式保留 `study` 域（学习习惯、薄弱点、错题、顿悟突破）以守护个性化学习助手地基。
 */
export const POST_TURN_EXTRACTION_SYSTEM_PROMPT = [
  '你是 Avenlo 回合后结构化记忆抽取器。请根据本轮真实用户原话、可选工具失败恢复轨迹与已有相似记忆，宁缺毋滥，一次性输出严格 JSON 对象。',
  '只输出合法 JSON 对象（不要解释文字），结构必须严格匹配：',
  '{"memories":[{"category":"user_fact|shared_experience","domain":"daily|project|study",'
    + '"kind":"feedback|profile|promise|life|decision|convention|pitfall|experience|mistake|weak_concept|misconception|reviewed_concept|template|study_goal|reference",'
    + '"text":"简洁陈述句","quote":"逐字原文摘录","scope":"global|workspace|session","topic":"可选主题","mastery":"active|weak|reviewing"}],'
    + '"conflicts":[{"replacesId":"已有记忆ID","text":"更新后陈述句","quote":"逐字原文摘录",'
    + '"evolutionIntent":"change|correct","category":"user_fact|shared_experience","domain":"daily|project|study"}],'
    + '"pitfalls":[{"goal":"避坑目标","text":"可复用避坑经验陈述","quote":"逐字原文摘录",'
    + '"steps":["可复用步骤"],"pitfallCues":["避坑提示"],"failedTools":["可选失败工具"],"recoveredTool":"可选恢复工具","tags":["可选标签"]}]}',
  '高价值记忆类型：',
  '1. 自然语言事实、身份、生活习惯、偏好与工程决策/规范（不要求出现“喜欢/偏好/习惯”等固定关键词）。',
  '2. 学习习惯、薄弱点、错题、复习目标与顿悟突破（domain="study"）：用户自述“刚搞懂/好像明白了”时 mastery 须标为 "reviewing" 待 FSRS-6 复测，切勿直接标记掌握。',
  '3. 若本轮明确推翻、演进或纠正了 <existing_memories> 中的旧记忆，必须写入 conflicts 并填写真实 replacesId，不要在 memories 中重复追加互相矛盾的新条目。',
  '4. 存在工具失败后成功恢复轨迹，或用户明确口述可复用排障避坑经验时，提炼到 pitfalls；没有则输出空数组 []。',
  '硬安全红线：',
  '- 每条项目的 quote 必须逐字取自 <turn_user_messages>（pitfalls 也可逐字锚定 <tool_recovery_trace>）；严禁编造或反转否定极性。',
  '- 严禁提取 API Key、密码、Token、证件号、寒暄应答、纯提问、模拟角色剧情或知识库原始引用片段。',
  '- 无高价值内容时直接输出 {"memories":[],"conflicts":[],"pitfalls":[]}。',
].join('\n')

const MEMORY_ITEM_SCHEMA = z.object({
  category: z.enum(['user_fact', 'shared_experience']).default('user_fact'),
  domain: z.enum(['daily', 'project', 'study']).optional(),
  kind: z.enum([
    'feedback', 'profile', 'promise', 'life', 'decision', 'convention',
    'pitfall', 'experience', 'mistake', 'weak_concept', 'misconception', 'reviewed_concept',
    'template', 'study_goal', 'reference',
  ]).optional(),
  text: z.string().trim().min(2).max(240),
  quote: z.string().trim().min(2).max(320),
  scope: z.enum(['global', 'workspace', 'session']).optional(),
  topic: z.string().trim().min(1).max(64).optional(),
  mastery: z.enum(['active', 'weak', 'reviewing']).optional(),
}).strict()

const CONFLICT_ITEM_SCHEMA = z.object({
  replacesId: z.string().trim().min(1).max(128),
  text: z.string().trim().min(2).max(240),
  quote: z.string().trim().min(2).max(320),
  evolutionIntent: z.enum(['change', 'correct']).default('change'),
  category: z.enum(['user_fact', 'shared_experience']).optional(),
  domain: z.enum(['daily', 'project', 'study']).optional(),
}).strict()

const PITFALL_ITEM_SCHEMA = z.object({
  goal: z.string().trim().min(2).max(160),
  text: z.string().trim().min(4).max(240),
  quote: z.string().trim().min(2).max(320),
  steps: z.array(z.string().trim().min(2).max(160)).min(1).max(8),
  pitfallCues: z.array(z.string().trim().min(2).max(160)).max(6).optional(),
  failedTools: z.array(z.string().trim().min(1).max(64)).min(1).max(5).optional(),
  recoveredTool: z.string().trim().min(1).max(64).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
}).strict()

const POST_TURN_PAYLOAD_SCHEMA = z.object({
  memories: z.array(MEMORY_ITEM_SCHEMA).max(5).default([]),
  conflicts: z.array(CONFLICT_ITEM_SCHEMA).max(3).default([]),
  pitfalls: z.array(PITFALL_ITEM_SCHEMA).max(2).default([]),
}).strict()

type PostTurnPayload = z.infer<typeof POST_TURN_PAYLOAD_SCHEMA>

/** 单回合内已核验的工具失败后恢复轨迹摘要（不含任何工具原文或密钥）。 */
export interface PostTurnToolRecoveryTrace {
  readonly failedTools: readonly string[]
  readonly recoveredTool: string
  readonly failureSummary?: string
  readonly stepSequence?: readonly string[]
  readonly seqs?: readonly number[]
}

/** 回合后辅助模型抽取输入参数。 */
export interface PostTurnExtractionParams {
  readonly ctx: Context
  readonly agent: Agent
  readonly store: MemoryStore
  readonly view: MemoryView
  readonly turn: number
  readonly reasonKind: string
  readonly readOnly: boolean
  readonly tainted: boolean
  readonly userTexts: readonly string[]
  readonly sourceSeqs: readonly number[]
  readonly toolRecoveryTraces?: readonly PostTurnToolRecoveryTrace[]
  readonly signal: AbortSignal
  readonly assertLive?: () => void
  readonly ledger?: BudgetLedger
  readonly creditId?: string
}

/** 回合后辅助模型抽取统计结果。 */
export interface PostTurnExtractionResult {
  readonly skippedReason?:
    | 'incomplete-turn'
    | 'read-only'
    | 'tainted'
    | 'empty-turn'
    | 'safety-gate'
    | 'budget-exhausted'
    | 'auxiliary-unavailable'
    | 'invalid-json'
    | 'aborted'
  readonly memoriesCommitted: number
  readonly conflictsResolved: number
  readonly pitfallsCommitted: number
  readonly draftsStaged: number
  readonly rejectedCount: number
}

function emptyResult(skippedReason?: PostTurnExtractionResult['skippedReason']): PostTurnExtractionResult {
  return {
    ...pickDefined({ skippedReason }),
    memoriesCommitted: 0,
    conflictsResolved: 0,
    pitfallsCommitted: 0,
    draftsStaged: 0,
    rejectedCount: 0,
  }
}

const WS_RUN_RE = /\s+/gu

function normalizeAnchorText(value: string): string {
  return value.normalize('NFKC').replaceAll(WS_RUN_RE, ' ').trim().toLowerCase()
}

function isQuoteAnchored(quote: string, sources: readonly string[]): boolean {
  const normQuote = normalizeAnchorText(quote)
  if (normQuote.length < 2) return false
  return sources.some(src => normalizeAnchorText(src).includes(normQuote))
}

function isSafeText(text: string): boolean {
  try {
    refuseSecrets(text)
    refuseDeniedWrite(text)
    return true
  } catch {
    return false
  }
}

function extractJsonObject(rawText: string): Record<string, unknown> | undefined {
  const trimmed = rawText.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed)
  const candidate = fenced?.[1]?.trim() ?? trimmed
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1))
    return isPlainRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function sanitizeTraces(traces: readonly PostTurnToolRecoveryTrace[] | undefined): PostTurnToolRecoveryTrace[] {
  if (traces === undefined || traces.length === 0) return []
  const safe: PostTurnToolRecoveryTrace[] = []
  for (const trace of traces) {
    const failedTools = [...new Set(trace.failedTools.map(t => t.trim()).filter(t => t.length > 0 && isSafeText(t)))].slice(0, 5)
    const recoveredTool = trace.recoveredTool.trim()
    if (failedTools.length === 0 || recoveredTool.length === 0 || !isSafeText(recoveredTool)) continue
    if (trace.failureSummary !== undefined && !isSafeText(trace.failureSummary)) continue
    const summary = trace.failureSummary === undefined ? undefined : sliceSafeUtf16(trace.failureSummary.trim(), 96)
    safe.push({
      failedTools,
      recoveredTool,
      ...pickDefined({
        failureSummary: summary !== undefined && summary.length > 0 ? summary : undefined,
        stepSequence: trace.stepSequence?.filter(s => s.trim().length > 0 && isSafeText(s)).slice(0, 8),
        seqs: trace.seqs,
      }),
    })
  }
  return safe
}

function formatTraceLine(trace: PostTurnToolRecoveryTrace): string {
  const seqText = `${trace.failedTools.join(' / ')} -> ${trace.recoveredTool}`
  return trace.failureSummary !== undefined ? `${seqText} (${trace.failureSummary})` : seqText
}

function resolveTargetScope(
  requestedScope: MemoryScope['kind'] | undefined,
  text: string,
  view: MemoryView,
): MemoryScope {
  const kind = requestedScope ?? defaultScopeKind(text)
  if (kind === 'workspace' && view.workspaceId !== undefined) {
    return { kind: 'workspace', workspaceId: view.workspaceId }
  }
  if (kind === 'session') return { kind: 'session', sessionId: view.sessionId }
  return { kind: 'global' }
}

function buildDynamicPrompt(params: {
  readonly safeUserTexts: readonly string[]
  readonly safeTraces: readonly PostTurnToolRecoveryTrace[]
  readonly existingLines: readonly string[]
}): string {
  const sections: string[] = []
  if (params.safeUserTexts.length > 0) {
    const joinedUsers = sliceSafeUtf16(params.safeUserTexts.join('\n'), MAX_USER_TURN_CHARS)
    sections.push(`<turn_user_messages>\n${joinedUsers}\n</turn_user_messages>`)
  }
  if (params.safeTraces.length > 0) {
    sections.push(`<tool_recovery_trace>\n${params.safeTraces.map(t => `- ${formatTraceLine(t)}`).join('\n')}\n</tool_recovery_trace>`)
  }
  if (params.existingLines.length > 0) {
    sections.push(`<existing_memories>\n${params.existingLines.join('\n')}\n</existing_memories>`)
  }
  return sections.join('\n\n')
}

function buildPitfallTags(
  itemTags: readonly string[] | undefined,
  traceFailed: readonly string[],
  traceRecovered: string | undefined,
): string[] {
  const raw = traceFailed.length > 0 && traceRecovered !== undefined
    ? ['autonomous-recovery', ...traceFailed, traceRecovered, ...(itemTags ?? [])]
    : ['pitfall', ...(itemTags ?? [])]
  const out: string[] = []
  const seen = new Set<string>()
  for (const tag of raw) {
    const clean = tag.trim()
    if (clean.length === 0 || Buffer.byteLength(clean, 'utf8') > 64 || !isSafeText(clean)) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= 16) break
  }
  return out
}

function isSafeList(values: readonly string[] | undefined): boolean {
  if (values === undefined) return true
  return values.every(value => isSafeText(value))
}

function persistPayloadItems(params: {
  readonly payload: PostTurnPayload
  readonly ctx: Context
  readonly store: MemoryStore
  readonly view: MemoryView
  readonly safeUserTexts: readonly string[]
  readonly safeTraces: readonly PostTurnToolRecoveryTrace[]
  readonly sourceSeqs: readonly number[]
  readonly signal: AbortSignal
  readonly assertLive?: () => void
}): Promise<PostTurnExtractionResult> {
  return (async () => {
    const { payload, ctx, store, view, safeUserTexts, safeTraces, sourceSeqs, signal, assertLive } = params
    const sessionKey = String(view.sessionId)
    const wsHint = pickDefined({ workspaceId: view.workspaceId ? String(view.workspaceId) : undefined })
    const traceAnchorTexts = safeTraces.map(formatTraceLine)
    const pitfallAnchors = [...safeUserTexts, ...traceAnchorTexts]
    const nowIso = new Date().toISOString()

    let memoriesCommitted = 0
    let conflictsResolved = 0
    let pitfallsCommitted = 0
    let draftsStaged = 0
    let rejectedCount = 0

    const guardLive = (): boolean => {
      if (signal.aborted) return false
      if (assertLive !== undefined) {
        try {
          assertLive()
        } catch {
          return false
        }
      }
      return true
    }

    const writeErrorSkip = (err: unknown): void => {
      const msg = errorMessage(err)
      rejectedCount += 1
      ctx.logger.debug('memory: post-turn write skipped: %s', msg.length > 0 ? msg : err)
    }

    // 1) Conflicts first so subsequent new facts see evolved state.
    for (const conflict of payload.conflicts) {
      if (!guardLive()) break
      if (
        !isQuoteAnchored(conflict.quote, safeUserTexts)
        || !isSafeText(conflict.text)
        || !isSafeText(conflict.quote)
        || isKbEchoForSession(ctx, sessionKey, conflict.text)
      ) {
        rejectedCount += 1
        continue
      }
      const old = store.get(memoryId(conflict.replacesId), view)
      if (old === undefined || store.isTombstonedText(conflict.text, old.scope, { sessionId: sessionKey, ...wsHint })) {
        rejectedCount += 1
        continue
      }
      try {
        const proposal: MemoryProposal = {
          category: old.category,
          text: conflict.text,
          scope: old.scope,
          replaces: old.id,
          evolutionIntent: conflict.evolutionIntent,
          domain: conflict.domain ?? old.domain ?? 'daily',
          trustTier: 'T2_CONSOLIDATED',
          source: {
            kind: 'session',
            sessionId: view.sessionId,
            seqs: sourceSeqs,
            detail: '回合后辅助模型冲突更新',
            nature: 'reported',
          },
        }
        const written = await store.correct(proposal, view, signal, {
          approval: 'consolidate:post-turn',
          verifiedSourceText: conflict.quote,
        })
        if (written.state === 'active') conflictsResolved += 1
        else draftsStaged += 1
      } catch (err) {
        writeErrorSkip(err)
      }
    }

    // 2) General memories (daily/project/study — including FSRS-6 weak concepts/mistakes & reviewing breakthroughs).
    for (const item of payload.memories) {
      if (!guardLive()) break
      if (
        !isQuoteAnchored(item.quote, safeUserTexts)
        || !isSafeText(item.text)
        || !isSafeText(item.quote)
        || (item.topic !== undefined && !isSafeText(item.topic))
        || isKbEchoForSession(ctx, sessionKey, item.text)
      ) {
        rejectedCount += 1
        continue
      }
      const targetScope = resolveTargetScope(item.scope, item.text, view)
      if (store.isTombstonedText(item.text, targetScope, { sessionId: sessionKey, ...wsHint })) {
        rejectedCount += 1
        continue
      }
      const inferred = inferMemoryMetadata({
        text: item.text,
        category: item.category,
        scopeKind: targetScope.kind,
        ...pickDefined({
          domain: item.domain,
          kind: item.kind,
          topic: item.topic,
          mastery: item.mastery,
        }),
      })
      const shouldInitFsrs = isFsrsTrackedStudyRecord({
        domain: inferred.domain,
        kind: inferred.kind,
        mastery: inferred.mastery,
      })
      const expiresAt = isExplicitPromiseText(item.text) && targetScope.kind !== 'session'
        ? new Date(Date.now() + PROMISE_DEFAULT_TTL_MS).toISOString()
        : undefined
      const detail = '回合后辅助模型语义抽取'
      const proposal: MemoryProposal = {
        category: item.category,
        text: item.text,
        scope: targetScope,
        domain: inferred.domain,
        kind: inferred.kind,
        mastery: inferred.mastery,
        facets: inferred.facets,
        trustTier: 'T2_CONSOLIDATED',
        source: {
          kind: 'session',
          sessionId: view.sessionId,
          seqs: sourceSeqs,
          detail,
          nature: 'reported',
        },
        ...pickDefined({
          topic: inferred.topic,
          contextCondition: inferred.contextCondition,
          expiresAt,
          fsrs: shouldInitFsrs ? createInitialFsrsState(nowIso, inferred.mastery === 'weak') : undefined,
        }),
      }
      try {
        if (needsSensitiveConfirmation(item.text, detail)) {
          await store.propose(proposal, signal, view, item.quote, false, undefined, {
            deferSensitiveConfirmation: true,
            draftReason: 'sensitive',
          })
          draftsStaged += 1
          continue
        }
        const written = await store.remember(proposal, view, signal, {
          approval: 'consolidate:post-turn',
          verifiedSourceText: item.quote,
        })
        if (written.state === 'active' && written.duplicate !== true) memoriesCommitted += 1
        else if (written.state === 'draft') draftsStaged += 1
      } catch (err) {
        writeErrorSkip(err)
      }
    }

    // 3) Procedural pitfall skill cards aligned with `procedural-skill-lifecycle.ts`.
    for (const pitfall of payload.pitfalls) {
      if (!guardLive()) break
      const primaryTrace = safeTraces[0]
      const anchorPool = safeTraces.length > 0 ? pitfallAnchors : safeUserTexts
      if (
        !isQuoteAnchored(pitfall.quote, anchorPool)
        || !isSafeText(pitfall.goal)
        || !isSafeText(pitfall.text)
        || !isSafeText(pitfall.quote)
        || !isSafeList(pitfall.steps)
        || !isSafeList(pitfall.pitfallCues)
        || isKbEchoForSession(ctx, sessionKey, pitfall.text)
      ) {
        rejectedCount += 1
        continue
      }
      const targetScope: MemoryScope = view.workspaceId !== undefined
        ? { kind: 'workspace', workspaceId: view.workspaceId }
        : { kind: 'session', sessionId: view.sessionId }
      if (store.isTombstonedText(pitfall.text, targetScope, { sessionId: sessionKey, ...wsHint })) {
        rejectedCount += 1
        continue
      }
      const failedTools = (pitfall.failedTools ?? primaryTrace?.failedTools ?? []).filter(t => isSafeText(t)).slice(0, 5)
      const recoveredTool = pitfall.recoveredTool ?? primaryTrace?.recoveredTool
      const detail = failedTools.length > 0 && recoveredTool !== undefined && isSafeText(recoveredTool)
        ? `自动恢复轨迹（${failedTools.join(' / ')} -> ${recoveredTool}）`
        : '回合后辅助模型避坑技能提炼'
      const proceduralSkill: ProceduralSkillSpec = {
        goal: pitfall.goal,
        steps: pitfall.steps,
        outcome: 'failure_recovery',
        ...pickDefined({
          pitfallCues: pitfall.pitfallCues !== undefined && pitfall.pitfallCues.length > 0 ? pitfall.pitfallCues : undefined,
        }),
      }
      const tags = buildPitfallTags(pitfall.tags, failedTools, recoveredTool)
      const seqs = primaryTrace?.seqs !== undefined && primaryTrace.seqs.length > 0 ? primaryTrace.seqs : sourceSeqs
      const proposal: MemoryProposal = {
        category: 'shared_experience',
        text: pitfall.text,
        scope: targetScope,
        domain: 'project',
        kind: 'pitfall',
        trustTier: 'T2_CONSOLIDATED',
        proceduralSkill,
        tags,
        source: {
          kind: 'session',
          sessionId: view.sessionId,
          seqs,
          detail,
          nature: 'reported',
        },
      }
      try {
        const written = await store.remember(proposal, view, signal, {
          approval: 'consolidate:post-turn',
          verifiedSourceText: pitfall.quote,
        })
        if (written.state === 'active' && written.duplicate !== true) pitfallsCommitted += 1
        else if (written.state === 'draft') draftsStaged += 1
      } catch (err) {
        writeErrorSkip(err)
      }
    }

    return { memoriesCommitted, conflictsResolved, pitfallsCommitted, draftsStaged, rejectedCount }
  })()
}

/**
 * 在 `turn/end` 完成后异步执行单次 `AuxiliaryModel` 结构化记忆抽取、冲突演进与避坑技能卡提炼。
 * 严格遵循 `allowPrimaryFallback: false` 与统一 `bg:aux:YYYY-MM-DD` 预算锁；不可用或超额时零回退静默跳过。
 * @param params - 当前已完成回合的上下文、安全筛查输入、可选工具恢复轨迹与取消信号。
 * @returns 抽取与落库统计结果（跳过原因或提交/冲突/避坑/草稿/拒收计数）。
 */
export async function runPostTurnMemoryExtraction(
  params: PostTurnExtractionParams,
): Promise<PostTurnExtractionResult> {
  const {
    ctx, agent, store, view, turn, reasonKind, readOnly, tainted,
    userTexts, sourceSeqs, toolRecoveryTraces, signal, assertLive, ledger, creditId,
  } = params
  if (signal.aborted) return emptyResult('aborted')
  if (reasonKind !== 'completed') return emptyResult('incomplete-turn')
  if (readOnly) return emptyResult('read-only')
  if (tainted) return emptyResult('tainted')

  let sawSecret = false
  const safeUserTexts: string[] = []
  for (const rawText of userTexts) {
    const gate = passesSemanticSafetyGate(rawText)
    if (!gate.ok) {
      if (gate.reason === 'denied-write') return emptyResult('safety-gate')
      if (gate.reason === 'secret') sawSecret = true
      continue
    }
    if (gate.snippet !== undefined) safeUserTexts.push(gate.snippet)
  }

  const safeTraces = sanitizeTraces(toolRecoveryTraces)
  if (safeUserTexts.length === 0 && safeTraces.length === 0) {
    return emptyResult(sawSecret ? 'safety-gate' : 'empty-turn')
  }

  const existingRecords = store.listConsolidationContext(
    view,
    safeUserTexts.length > 0 ? safeUserTexts : safeTraces.map(formatTraceLine),
    MAX_EXISTING_CONTEXT_ITEMS,
  )
  const existingLines = existingRecords.map((rec) => {
    const domain = rec.domain ?? (rec.scope.kind === 'workspace' ? 'project' : 'daily')
    return `- [${rec.id}] (${rec.scope.kind}/${domain}) ${sliceSafeUtf16(rec.text.replaceAll(WS_RUN_RE, ' ').trim(), 120)}`
  })
  const prompt = buildDynamicPrompt({ safeUserTexts, safeTraces, existingLines })
  if (prompt.length === 0) return emptyResult('empty-turn')

  const estimatedCost =
    estimateMemoryTokenCount(POST_TURN_EXTRACTION_SYSTEM_PROMPT)
    + estimateMemoryTokenCount(prompt)
    + MAX_POST_TURN_OUTPUT_TOKENS
  const effectiveCreditId = creditId ?? `post-turn:${String(view.sessionId)}:${String(turn)}:${randomUUID().slice(0, 8)}`
  const reservation = reserveBackgroundExtraCall({
    ctx,
    store,
    estimatedCost,
    creditId: effectiveCreditId,
    ...pickDefined({ ledger }),
  })
  if (!reservation.allowed) return emptyResult('budget-exhausted')

  const dispatchState = { dispatched: false }
  let outcome: Awaited<ReturnType<typeof runBoundedEphemeralLlmCall>>
  try {
    outcome = await runBoundedEphemeralLlmCall({
      ctx,
      agent,
      system: POST_TURN_EXTRACTION_SYSTEM_PROMPT,
      prompt,
      purpose: 'consolidate',
      maxOutputTokens: MAX_POST_TURN_OUTPUT_TOKENS,
      maxResponseChars: MAX_POST_TURN_RESPONSE_CHARS,
      timeoutMs: POST_TURN_TIMEOUT_MS,
      signal,
      allowDuringActiveTurn: true,
      requireIdleInbox: false,
      allowPrimaryFallback: false,
      budgetEstimatedTokens: estimatedCost,
      budgetCreditId: effectiveCreditId,
      onDispatched: () => { dispatchState.dispatched = true },
    })
  } finally {
    if (!dispatchState.dispatched && !reservation.deduplicated) {
      refundBackgroundExtraCall({
        ctx,
        store,
        window: reservation.window,
        amount: estimatedCost,
        creditId: `${effectiveCreditId}:refund`,
        ...pickDefined({ ledger }),
      })
    }
  }
  if (outcome.status !== 'ok') {
    if (outcome.status === 'aborted') return emptyResult('aborted')
    if (outcome.status === 'skipped-budget') return emptyResult('budget-exhausted')
    return emptyResult('auxiliary-unavailable')
  }

  const rawJson = extractJsonObject(outcome.text)
  if (rawJson === undefined) return emptyResult('invalid-json')
  const parsed = POST_TURN_PAYLOAD_SCHEMA.safeParse(rawJson)
  if (!parsed.success) return emptyResult('invalid-json')

  return persistPayloadItems({
    payload: parsed.data,
    ctx,
    store,
    view,
    safeUserTexts,
    safeTraces,
    sourceSeqs,
    signal,
    ...pickDefined({ assertLive }),
  })
}
