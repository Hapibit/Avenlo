/**
 * Empirical Procedural Skill Growth Loop helpers & KB Anti-Echo Admission Gate:
 * - Repeat-verified autonomous recovery draft auto-promotion (`T2_CONSOLIDATED` workspace/session `pitfall` ONLY)
 * - Procedural skill tool-execution adoption attribution (`computeAdoptedMemoryIds`)
 * - Pre-execution / post-failure `<pitfall_guidance>` tail `<memory_delta>` builder
 * - Knowledge Base citation anti-echo admission gate & active-KB pre-recall trimmer
 *
 * Strictly acyclic: never imports `index.ts`, `store.ts`, `store-health.ts`, or `retrieval-harness.ts`.
 */

import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { isKnowledgeBaseDuplicateText, refuseDeniedWrite } from './authority.ts'
import { updateBeliefState } from './belief-engine.ts'
import { classifyTurnCompartment } from './confirmation-policy.ts'
import { parseMemories, type MemoryDocument } from './durable.ts'
import { refuseSecrets } from './evolution.ts'
import {
  buildAutonomousRecoveryProposal,
  type ExperienceCandidate,
} from './experience.ts'
import {
  escapeXmlAngles,
  pickDefined,
  safeXmlJson,
  sameMemoryScope,
  sliceSafeUtf16,
} from './internal-helpers.ts'
import { CORE_UPDATE_HEADER, type CoreUpdateBudgetEntry } from './prestep-token-budget.ts'
import { applyEvolution, isSessionSource } from './store-evolution.ts'
import { validateProposalWriteInputs } from './store-policy.ts'
import type {
  MemoryDraft,
  MemoryId,
  MemoryRecord,
  MemoryScope,
  MemoryView,
  ProceduralSkillSpec,
  SessionMemoryLens,
} from './types.ts'
import { memoryValidity } from './validity.ts'

/** Optional cross-plugin `avenloKnowledge` Cordis service duck-typed for KB anti-echo coordination. */
export interface OptionalAvenloKnowledgeService {
  readonly matchesRecentKbExcerpt?: (sessionId: string, text: string) => boolean
  readonly hasActiveKbTurnContext?: (sessionId: string) => boolean
}

const KB_DIRECT_TOOL_ECHO_RE = /\bavenlo_kb_(?:read|search)\b/iu
const RECOVERY_DETAIL_SIG_RE = /自动恢复轨迹（([^）]+?)\s*->\s*([^）]+?)）/u
const TARGET_TOOL_ARROW_RE = /->\s*([a-z][a-z0-9_-]{1,63})\b/giu
const TARGET_TOOL_VERB_RE = /(?:改用工具|改用|切换至|切至|使用工具|调用工具|\b(?:switch(?:ed)?\s+to|use\s+tool|invoke|call))\s*([a-z][a-z0-9_-]{1,63})\b/giu
const GENERIC_SKILL_TAGS = new Set([
  'autonomous-recovery', 'pitfall', 'experience', 'convention', 'project', 'coding', 'daily', 'study', 'recovery',
])

const MAX_PITFALL_GUIDANCE_ITEMS = 2
const MAX_PITFALL_LINE_CHARS = 220
const MAX_KB_ACTIVE_RECALLED_ITEMS = 2

interface OptionalAvenloKnowledgePort {
  matchesRecentKbExcerpt?(sessionId: string, text: string): unknown
  hasActiveKbTurnContext?(sessionId: string): unknown
}

function isOptionalAvenloKnowledgePort(value: unknown): value is OptionalAvenloKnowledgePort {
  if (typeof value !== 'object' || value === null) return false
  const hasMatches = 'matchesRecentKbExcerpt' in value && typeof value.matchesRecentKbExcerpt === 'function'
  const hasActive = 'hasActiveKbTurnContext' in value && typeof value.hasActiveKbTurnContext === 'function'
  return hasMatches || hasActive
}

/** Safely resolve optional `avenloKnowledge` service from Cordis `Context` without hard cross-package coupling. */
export function getOptionalAvenloKnowledge(ctx: Context): OptionalAvenloKnowledgeService | undefined {
  const raw: unknown = (ctx as { get(key: string): unknown }).get('avenloKnowledge')
  if (!isOptionalAvenloKnowledgePort(raw)) return undefined
  const matchesRecentKbExcerpt = typeof raw.matchesRecentKbExcerpt === 'function'
    ? (sessionId: string, text: string): boolean => Boolean(raw.matchesRecentKbExcerpt?.(sessionId, text))
    : undefined
  const hasActiveKbTurnContext = typeof raw.hasActiveKbTurnContext === 'function'
    ? (sessionId: string): boolean => Boolean(raw.hasActiveKbTurnContext?.(sessionId))
    : undefined
  if (matchesRecentKbExcerpt === undefined && hasActiveKbTurnContext === undefined) return undefined
  return pickDefined({ matchesRecentKbExcerpt, hasActiveKbTurnContext })
}

/** Detect raw KB citation dumps (`verifiedSource`, `expected_sha256`, `avenlo_kb_read`, `avenlo_kb_search`, etc.). */
export function isKbEchoText(text: string, detail = ''): boolean {
  if (isKnowledgeBaseDuplicateText(text, detail)) return true
  return KB_DIRECT_TOOL_ECHO_RE.test(detail.length > 0 ? `${text}\n${detail}` : text)
}

/** Check whether background cue/distillation text echoes raw KB citations or recent session KB excerpts. */
export function isKbEchoForSession(ctx: Context, sessionId: string, text: string, detail = ''): boolean {
  if (isKbEchoText(text, detail)) return true
  const kb = getOptionalAvenloKnowledge(ctx)
  return kb?.matchesRecentKbExcerpt?.(sessionId, text) === true
}

function normalizeToolToken(raw: string): string {
  return raw.trim().toLowerCase()
}

function buildRecoverySignature(failedTools: readonly string[], succeededTool: string): string | undefined {
  const target = normalizeToolToken(succeededTool)
  if (target.length === 0) return undefined
  const failed = [...new Set(failedTools.map(normalizeToolToken).filter(Boolean))].slice(0, 3)
  if (failed.length === 0) return undefined
  return `${failed.join(',')}->${target}`
}

/** Extract canonical `(failedTools->succeededTool)` signature from an `ExperienceCandidate`. */
export function extractRecoverySignatureFromCandidate(candidate: ExperienceCandidate): string | undefined {
  if (candidate.recoveredFromTools === undefined || candidate.recoveredFromTools.length === 0) return undefined
  const target = candidate.toolName || candidate.stepSequence?.at(-1) || ''
  return buildRecoverySignature(candidate.recoveredFromTools, target)
}

/** Extract canonical `(failedTools->succeededTool)` signature from a `tool-derived` `pitfall` draft or record. */
export function extractRecoverySignatureFromItem(
  item: Pick<MemoryDraft, 'source' | 'tags' | 'text' | 'proceduralSkill'>,
): string | undefined {
  const detailMatch = RECOVERY_DETAIL_SIG_RE.exec(item.source.detail)
  if (detailMatch?.[1] !== undefined && detailMatch[2] !== undefined) {
    const failed = detailMatch[1].split(/\s*\/\s*/u).map(s => s.trim()).filter(Boolean)
    return buildRecoverySignature(failed, detailMatch[2])
  }
  const tags = item.tags
  if (tags !== undefined && tags[0] === 'autonomous-recovery') {
    const toolTags = tags.slice(1).map(s => s.trim()).filter(Boolean)
    if (toolTags.length === 1 && toolTags[0] !== undefined) {
      return buildRecoverySignature([toolTags[0]], toolTags[0])
    }
    if (toolTags.length >= 2) {
      const target = toolTags.at(-1)
      if (target !== undefined) return buildRecoverySignature(toolTags.slice(0, -1), target)
    }
  }
  return undefined
}

function isEligibleRecoveryAutoPromoteDraft(draft: MemoryDraft, scope: MemoryScope): boolean {
  if (draft.category !== 'shared_experience') return false
  if (draft.draftReason !== 'tool-derived') return false
  if (draft.kind !== 'pitfall') return false
  if (draft.proceduralSkill?.outcome !== 'failure_recovery') return false
  if (draft.scope === undefined) return false
  if (draft.scope.kind !== 'workspace' && draft.scope.kind !== 'session') return false
  return sameMemoryScope(draft.scope, scope)
}

function isSameRecoveryTurnSource(
  draft: MemoryDraft,
  resolvedView: MemoryView,
  candidate: ExperienceCandidate,
): boolean {
  if (!isSessionSource(draft.source)) return false
  if (draft.source.sessionId !== resolvedView.sessionId) return false
  const candidateSeqs = new Set<number>(candidate.seqs)
  if (candidate.sharedSeq !== undefined) candidateSeqs.add(candidate.sharedSeq)
  if (draft.source.seqs.length === 0 || candidateSeqs.size === 0) return true
  return draft.source.seqs.some(seq => candidateSeqs.has(seq))
}

function isSafePromotionText(text: string): boolean {
  try {
    refuseSecrets(text)
    refuseDeniedWrite(text)
    return !isKbEchoText(text)
  } catch {
    return false
  }
}

/** Result of checking repeat-verified autonomous recovery auto-promotion inside a locked document mutation. */
export interface RepeatRecoveryPromotionOutcome {
  readonly matchedExistingDraft: boolean
  readonly alreadyActive: boolean
  readonly promoted?: MemoryRecord
}

/**
 * Auto-promote a pending `tool-derived` `pitfall` draft into an active `T2_CONSOLIDATED`
 * workspace/session procedural skill when a second verified recovery with the same
 * `(failedTools -> toolName)` signature occurs in a distinct turn or session.
 * Never promotes `user_fact`/`preference`/`relationship`, global records, or secret/denied-write payloads.
 */
export function promoteRepeatVerifiedRecoveryDraft(params: {
  readonly document: MemoryDocument
  readonly candidate: ExperienceCandidate
  readonly resolvedView: MemoryView
  readonly isTombstoned?: (text: string, scope: MemoryScope) => boolean
}): RepeatRecoveryPromotionOutcome {
  const { document, candidate, resolvedView, isTombstoned } = params
  const incomingSig = extractRecoverySignatureFromCandidate(candidate)
  if (incomingSig === undefined) return { matchedExistingDraft: false, alreadyActive: false }

  const scope: MemoryScope = resolvedView.workspaceId !== undefined
    ? { kind: 'workspace', workspaceId: resolvedView.workspaceId }
    : { kind: 'session', sessionId: resolvedView.sessionId }

  const active = memoryValidity(document)
  const hasActiveSameSig = document.records.some(row =>
    active(row.id)
    && row.kind === 'pitfall'
    && row.proceduralSkill?.outcome === 'failure_recovery'
    && sameMemoryScope(row.scope, scope)
    && extractRecoverySignatureFromItem(row) === incomingSig,
  )
  if (hasActiveSameSig) return { matchedExistingDraft: false, alreadyActive: true }

  const draftIdx = document.drafts.findIndex(draft =>
    isEligibleRecoveryAutoPromoteDraft(draft, scope)
    && extractRecoverySignatureFromItem(draft) === incomingSig,
  )
  if (draftIdx < 0) return { matchedExistingDraft: false, alreadyActive: false }

  const matchedDraft = document.drafts[draftIdx]
  if (matchedDraft === undefined) return { matchedExistingDraft: false, alreadyActive: false }
  if (isSameRecoveryTurnSource(matchedDraft, resolvedView, candidate)) {
    return { matchedExistingDraft: true, alreadyActive: false }
  }
  if (document.cautious) {
    return { matchedExistingDraft: true, alreadyActive: false }
  }

  let promotionDraft: MemoryDraft = structuredClone(matchedDraft)
  if (candidate.failureSummary !== undefined && !promotionDraft.text.includes(candidate.failureSummary)) {
    const refreshed = buildAutonomousRecoveryProposal({
      candidate,
      view: resolvedView,
      existingDrafts: [],
      existingActiveRecords: [],
    })
    if (refreshed !== undefined && isSafePromotionText(refreshed.proposal.text)) {
      promotionDraft = {
        ...promotionDraft,
        text: refreshed.proposal.text,
        ...pickDefined({
          proceduralSkill: refreshed.proposal.proceduralSkill,
          tags: refreshed.proposal.tags,
        }),
      }
    }
  }

  if (!isSafePromotionText(promotionDraft.text) || !isSafePromotionText(promotionDraft.source.detail)) {
    return { matchedExistingDraft: true, alreadyActive: false }
  }
  if (isTombstoned?.(promotionDraft.text, scope) === true) {
    return { matchedExistingDraft: true, alreadyActive: false }
  }

  validateProposalWriteInputs({ input: promotionDraft })
  const nowIso = new Date(Date.now()).toISOString()
  document.drafts.splice(draftIdx, 1)
  const record = applyEvolution(document, promotionDraft, 'autonomous-recovery-verified', resolvedView)
  record.trustTier = 'T2_CONSOLIDATED'
  record.tier = 'long_term'
  record.reuseCount = Math.max(2, record.reuseCount ?? 0)
  record.useCount = Math.max(1, record.useCount)
  record.beliefState = updateBeliefState(record.beliefState, 'support', { weight: 1, nowIso })
  record.sourceIds = [...new Set([...(record.sourceIds ?? []), matchedDraft.id])]
  document.approvals.push({
    id: `auto-promote:${randomUUID().slice(0, 12)}`,
    at: nowIso,
    drafts: [structuredClone(matchedDraft)],
    approve: [matchedDraft.id],
    reject: [],
  })
  parseMemories(document)
  return { matchedExistingDraft: true, alreadyActive: false, promoted: record }
}

/** Extract target recovery/action tool names from a procedural skill record (excluding failed-only tools). */
export function extractProceduralTargetToolNames(item: {
  readonly text: string
  readonly tags?: readonly string[]
  readonly proceduralSkill?: ProceduralSkillSpec
}): ReadonlySet<string> {
  const targets = new Set<string>()
  const skill = item.proceduralSkill
  if (skill === undefined) return targets

  const tags = item.tags ?? []
  if (tags[0] === 'autonomous-recovery' && tags.length >= 2) {
    const recoveryTarget = normalizeToolToken(tags.at(-1) ?? '')
    if (recoveryTarget.length >= 2) targets.add(recoveryTarget)
  }

  const scan = (source: string): void => {
    for (const pattern of [TARGET_TOOL_ARROW_RE, TARGET_TOOL_VERB_RE]) {
      pattern.lastIndex = 0
      for (const match of source.matchAll(pattern)) {
        const candidate = normalizeToolToken(match[1] ?? '')
        if (candidate.length >= 2 && !GENERIC_SKILL_TAGS.has(candidate)) targets.add(candidate)
      }
    }
  }
  scan(skill.goal)
  for (const step of skill.steps) scan(step)
  scan(item.text)

  if (targets.size === 0 && skill.outcome === 'success') {
    for (const rawTag of tags) {
      const clean = normalizeToolToken(rawTag)
      if (clean.length >= 2 && /^[a-z][a-z0-9_-]{1,63}$/u.test(clean) && !GENERIC_SKILL_TAGS.has(clean)) {
        targets.add(clean)
      }
    }
  }
  return targets
}

/**
 * Determine whether a recalled `proceduralSkill` record was causally adopted via successful
 * invocation of its target recovery/action tool during the turn.
 */
export function isProceduralSkillAdoptedByTools(
  item: {
    readonly text: string
    readonly tags?: readonly string[]
    readonly proceduralSkill?: ProceduralSkillSpec
  },
  succeededToolNames: readonly string[],
): boolean {
  if (item.proceduralSkill === undefined || succeededToolNames.length === 0) return false
  const targets = extractProceduralTargetToolNames(item)
  if (targets.size === 0) return false
  for (const rawName of succeededToolNames) {
    const clean = normalizeToolToken(rawName)
    if (clean.length > 0 && targets.has(clean)) return true
  }
  return false
}

/** Minimal structural message slice inspected in `agent/pre-step` for failed tools in the current turn. */
export type PreStepToolMessageLike = {
  readonly role?: string
  readonly isError?: boolean
  readonly toolCallId?: string
  readonly source?: { readonly kind?: string; readonly callId?: string }
  readonly content?: readonly { readonly type: string; readonly id?: string; readonly name?: string }[]
}

/** Extract deduplicated tool names that returned `isError: true` since the latest user prompt in `messages`. */
export function extractRecentlyFailedToolsFromMessages(
  messages: readonly PreStepToolMessageLike[],
): readonly string[] {
  let turnStartIdx = 0
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    const kind = msg?.source?.kind
    if (msg?.role === 'user' && (kind === 'user' || kind === 'avenlo-pet' || kind === 'avenlo-voice')) {
      turnStartIdx = i
      break
    }
  }
  const callIdToName = new Map<string, string>()
  const failed: string[] = []
  const seen = new Set<string>()
  for (let i = turnStartIdx; i < messages.length; i += 1) {
    const msg = messages[i]
    if (msg === undefined) continue
    if (msg.role === 'assistant' && msg.content !== undefined) {
      for (const block of msg.content) {
        if (block.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string') {
          callIdToName.set(block.id, block.name)
        }
      }
    } else if (msg.role === 'tool' && msg.isError === true) {
      const callId = typeof msg.toolCallId === 'string'
        ? msg.toolCallId
        : typeof msg.source?.callId === 'string'
          ? msg.source.callId
          : undefined
      const toolName = callId === undefined ? undefined : callIdToName.get(callId)
      if (toolName !== undefined && !seen.has(toolName)) {
        seen.add(toolName)
        failed.push(toolName)
        if (failed.length >= 5) break
      }
    }
  }
  return failed
}

function extractPitfallMatchTokens(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of text.toLowerCase().matchAll(/[a-z0-9_./-]{3,}/gu)) out.add(m[0])
  for (const m of text.matchAll(/\p{Script=Han}{2,}/gu)) {
    const chars = Array.from(m[0])
    for (let i = 0; i < chars.length - 1; i += 1) {
      const a = chars[i]
      const b = chars[i + 1]
      if (a !== undefined && b !== undefined) out.add(`${a}${b}`)
    }
  }
  return out
}

function extractPitfallFailedTools(record: MemoryRecord): Set<string> {
  const tools = new Set<string>()
  const sig = extractRecoverySignatureFromItem(record)
  if (sig !== undefined) {
    const [lhs] = sig.split('->')
    for (const tool of (lhs ?? '').split(',')) {
      const clean = normalizeToolToken(tool)
      if (clean.length > 0) tools.add(clean)
    }
  }
  for (const rawTag of record.tags ?? []) {
    const clean = normalizeToolToken(rawTag)
    if (clean.length >= 2 && !GENERIC_SKILL_TAGS.has(clean)) tools.add(clean)
  }
  return tools
}

/**
 * Build bounded tail `<pitfall_guidance>` lines (injected inside `<memory_delta>`, zero static prefix mutation)
 * for active workspace/session `pitfall` (`failure_recovery`) skills matching either recently failed tools
 * or the current coding query.
 */
export function buildPitfallGuidanceDelta(params: {
  readonly lens: SessionMemoryLens
  readonly query: string
  readonly recentlyFailedTools: readonly string[]
  readonly approvedRecords: readonly MemoryRecord[]
  readonly excludeIds: ReadonlySet<MemoryId>
  readonly hasWorkspace: boolean
  readonly isPinned: (id: MemoryId) => boolean
  readonly utilityScoreOf: (id: MemoryId) => number
  readonly isCodeDrifted: (record: MemoryRecord) => boolean
  readonly circuitBreakScore: number
}): { readonly block: string; readonly ids: readonly MemoryId[] } {
  const {
    lens, query, recentlyFailedTools, approvedRecords, excludeIds, hasWorkspace,
    isPinned, utilityScoreOf, isCodeDrifted, circuitBreakScore,
  } = params
  if (lens === 'incognito') return { block: '', ids: [] }
  const cleanQuery = query.trim()
  if (recentlyFailedTools.length === 0 && cleanQuery.length < 2) return { block: '', ids: [] }

  const failedLowerSet = new Set(recentlyFailedTools.map(normalizeToolToken).filter(Boolean))
  const isCodingTurn = cleanQuery.length >= 2 && classifyTurnCompartment(cleanQuery, { hasWorkspace }) === 'technical'
  const queryLower = cleanQuery.toLowerCase()
  const queryTokens = extractPitfallMatchTokens(cleanQuery)

  const scored: { readonly record: MemoryRecord; readonly score: number }[] = []
  for (const record of approvedRecords) {
    if (record.status !== 'active' || excludeIds.has(record.id)) continue
    if (record.scope.kind !== 'workspace' && record.scope.kind !== 'session') continue
    if (record.kind !== 'pitfall' || record.proceduralSkill?.outcome !== 'failure_recovery') continue
    if (!isPinned(record.id) && utilityScoreOf(record.id) < circuitBreakScore) continue
    if (isCodeDrifted(record)) continue

    let score = 0
    const failedTools = extractPitfallFailedTools(record)
    for (const ft of failedLowerSet) {
      if (failedTools.has(ft) || record.text.toLowerCase().includes(ft)) {
        score += 10
      }
    }
    if (score === 0 && isCodingTurn) {
      let tagMatched = false
      for (const rawTag of record.tags ?? []) {
        const cleanTag = normalizeToolToken(rawTag)
        if (cleanTag.length >= 2 && !GENERIC_SKILL_TAGS.has(cleanTag) && queryLower.includes(cleanTag)) {
          tagMatched = true
          score += 4
        }
      }
      if (!tagMatched && queryTokens.size > 0) {
        const skillText = [
          record.text,
          record.proceduralSkill.goal,
          ...(record.proceduralSkill.pitfallCues ?? []),
        ].join(' ')
        const recTokens = extractPitfallMatchTokens(skillText)
        let overlap = 0
        for (const tok of recTokens) {
          if (queryTokens.has(tok)) overlap += 1
        }
        if (overlap >= 2) score += Math.min(5, overlap)
      }
    }
    if (score <= 0) continue
    const scopeBonus = record.scope.kind === 'workspace' ? 0.2 : 0.1
    const utilityBonus = Math.max(-0.5, Math.min(2, utilityScoreOf(record.id) * 0.2))
    scored.push({ record, score: score + scopeBonus + utilityBonus })
  }

  if (scored.length === 0) return { block: '', ids: [] }
  scored.sort((a, b) => b.score - a.score || b.record.createdAt.localeCompare(a.record.createdAt))
  const chosen = scored.slice(0, MAX_PITFALL_GUIDANCE_ITEMS)
  const lines: string[] = []
  const ids: MemoryId[] = []
  for (const { record } of chosen) {
    const cue = record.proceduralSkill?.pitfallCues?.[0] ?? record.proceduralSkill?.steps[0]
    const rawLine = cue !== undefined && !record.text.includes(cue)
      ? `${record.text}（提示：${cue}）`
      : record.text
    const bounded = sliceSafeUtf16(rawLine.replaceAll(/\s+/gu, ' ').trim(), MAX_PITFALL_LINE_CHARS)
    lines.push(`- [pitfall/${escapeXmlAngles(record.scope.kind)}] ${escapeXmlAngles(bounded)}`)
    ids.push(record.id)
  }
  const block = `<pitfall_guidance>\n以下本工作区/会话已验证的工具避坑策略与当前操作相关，请优先参考：\n${lines.join('\n')}\n</pitfall_guidance>`
  return { block, ids }
}

function isHighSignalRecordUnderActiveKb(
  record: MemoryRecord,
  isPinned: (id: MemoryId) => boolean,
  utilityScoreOf: (id: MemoryId) => number,
  rankIndex: number,
  topScore?: number,
): boolean {
  if (record.kind === 'pitfall' || record.proceduralSkill?.outcome === 'failure_recovery') return true
  const isExplicitFact = record.category === 'user_fact' || record.kind === 'profile' || record.kind === 'feedback'
  if (!isExplicitFact) return false
  if (record.trustTier === 'T0_OWNER' || isPinned(record.id) || utilityScoreOf(record.id) >= 1) return true
  return rankIndex === 0 && topScore !== undefined && topScore >= 0.45
}

/**
 * Trim `<memory_update>` entries inside `<memory_delta>` when KB document context is active on the turn,
 * keeping explicit high-score user facts and active pitfalls while dropping low-relevance chatter.
 */
export function filterCoreUpdateEntriesForActiveKbTurn(params: {
  readonly entries: readonly CoreUpdateBudgetEntry<MemoryId>[]
  readonly getRecord: (id: MemoryId) => MemoryRecord | undefined
  readonly isPinned: (id: MemoryId) => boolean
  readonly utilityScoreOf: (id: MemoryId) => number
}): { readonly entries: readonly CoreUpdateBudgetEntry<MemoryId>[]; readonly block: string } {
  const kept: CoreUpdateBudgetEntry<MemoryId>[] = []
  for (const [idx, entry] of params.entries.entries()) {
    const rec = params.getRecord(entry.id)
    if (rec === undefined) continue
    if (!isHighSignalRecordUnderActiveKb(rec, params.isPinned, params.utilityScoreOf, idx)) continue
    kept.push(entry)
    if (kept.length >= MAX_KB_ACTIVE_RECALLED_ITEMS) break
  }
  const block = kept.length === 0
    ? ''
    : `<memory_update>\n${CORE_UPDATE_HEADER}\n${kept.map(e => e.line).join('\n')}\n</memory_update>`
  return { entries: kept, block }
}

/**
 * Trim general `<recalled_memory>` slots when `avenloKnowledge.hasActiveKbTurnContext(sessionId)` is active,
 * preserving only explicit high-score user facts & active pitfalls so KB chunks aren't drowned out.
 */
export function trimPreRecallForActiveKbTurn(params: {
  readonly recalledBlock: string
  readonly recalledIds: readonly MemoryId[]
  readonly topScore?: number | undefined
  readonly getRecord: (id: MemoryId) => MemoryRecord | undefined
  readonly isPinned: (id: MemoryId) => boolean
  readonly utilityScoreOf: (id: MemoryId) => number
}): { readonly block: string; readonly ids: readonly MemoryId[] } {
  const { recalledBlock, recalledIds, topScore, getRecord, isPinned, utilityScoreOf } = params
  if (recalledBlock.length === 0 || recalledIds.length === 0) return { block: '', ids: [] }
  const match = /^\s*<recalled_memory>([\s\S]*?)<\/recalled_memory>\s*$/u.exec(recalledBlock)
  if (match?.[1] === undefined) return { block: recalledBlock, ids: recalledIds }
  let parsed: unknown
  try {
    parsed = JSON.parse(match[1].trim())
  } catch {
    return { block: recalledBlock, ids: recalledIds }
  }
  if (!Array.isArray(parsed)) return { block: recalledBlock, ids: recalledIds }
  const keptItems: unknown[] = []
  const keptIds: MemoryId[] = []
  for (let i = 0; i < parsed.length && i < recalledIds.length; i += 1) {
    const id = recalledIds[i]
    if (id === undefined) continue
    const rec = getRecord(id)
    if (rec === undefined) continue
    if (!isHighSignalRecordUnderActiveKb(rec, isPinned, utilityScoreOf, i, topScore)) continue
    keptItems.push(parsed[i])
    keptIds.push(id)
    if (keptIds.length >= MAX_KB_ACTIVE_RECALLED_ITEMS) break
  }
  if (keptItems.length === 0) return { block: '', ids: [] }
  return {
    block: `<recalled_memory>\n${safeXmlJson(keptItems)}\n</recalled_memory>`,
    ids: keptIds,
  }
}
