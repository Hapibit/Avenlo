/**
 * ACE (Agentic Context Engineering) Delta-Curator & MaTTS Contrastive Strategy Distiller.
 *
 * Prevents Brevity Bias and Context Collapse during memory merging by preserving
 * high-signal anchors (file paths, error codes, numeric thresholds, CLI flags,
 * and boundary/negation clauses) via structured delta operations, and distills
 * failed-vs-succeeded execution traces into contrastive procedural skills with
 * calibrated initial belief states — all in 0-LLM deterministic local code.
 *
 * Strictly acyclic leaf module: depends only on `./authority.ts`, `./belief-engine.ts`,
 * `./evolution.ts`, and `./types.ts`.
 * @module @deepseek-ai/dsh-avenlo-memory/ace-curator
 */

import { refuseDeniedWrite } from './authority.ts'
import { createInitialBeliefState } from './belief-engine.ts'
import { refuseSecrets } from './evolution.ts'
import { pickDefined } from './internal-helpers.ts'
import type { MemoryBeliefState, MemoryRecord, ProceduralSkillSpec } from './types.ts'

/** Maximum UTF-8 bytes allowed for an ACE-curated merged memory string. */
const MAX_ACE_MERGED_BYTES = 4096

/** One structured ACE delta curation operation applied during merge/consolidation. */
export interface AceDeltaOp {
  readonly kind: 'keep' | 'add_clause' | 'split_condition' | 'reinforce'
  readonly clause: string
  readonly anchor?: string
}

/** Outcome returned by {@link curateAceDeltaMerge}. */
export interface AceDeltaMergeResult {
  readonly mergedText: string
  readonly preservedAnchors: readonly string[]
  readonly addedDeltaClauses: readonly string[]
  readonly collapsePrevented: boolean
  readonly deltaOps: readonly AceDeltaOp[]
}

/** Contrastive failure-vs-success strategy pair synthesized by MaTTS distillation. */
export interface ContrastiveStrategyResult {
  readonly whyFailed: string
  readonly whatWorked: string
  readonly applicabilityGuard: string
  readonly summaryText: string
  readonly proceduralSkill: ProceduralSkillSpec
  readonly beliefState: MemoryBeliefState
}

const FILE_PATH_ANCHOR_RE = /(?<![a-zA-Z0-9_])(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,8}\b/gu
const ERROR_CODE_ANCHOR_RE = /\b[A-Z][A-Z0-9]{1,10}(?:_[A-Z0-9]{2,16})+\b/gu
const CLI_FLAG_ANCHOR_RE = /--[a-z][a-z0-9-]{1,28}\b/gu
const NUMERIC_THRESHOLD_ANCHOR_RE = /(?:>=|<=|>|<|=)?\s*-?\d+(?:\.\d+)?(?:%|ms|s|KB|MB|GB|B|x|×)\b/gu
const EXCEPTION_CLAUSE_RE = /(?:除非|严禁|禁止|切忌|绝不|不得|不要|避免|不可|\b(?:except|unless|never|must\s+not|do\s+not|avoid|only\s+when)\b)/iu
const CLAUSE_BOUNDARY_RE = /[。；;！!\n，]+/u

function splitSourceClauses(text: string): string[] {
  return text
    .split(CLAUSE_BOUNDARY_RE)
    .map(part => part.replace(/\s+/gu, ' ').trim())
    .filter(part => part.length >= 4)
}

function isSafeAceText(text: string): boolean {
  try {
    refuseSecrets(text)
    refuseDeniedWrite(text)
    return true
  } catch {
    return false
  }
}

/**
 * Extract high-signal technical and guardrail anchors from memory text that
 * naive summarization frequently drops (file paths, error codes, CLI flags,
 * numeric thresholds/units).
 * @param text - source memory text.
 * @returns deduplicated anchor tokens in encounter order.
 */
export function extractHighSignalAnchors(text: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  const collect = (pattern: RegExp): void => {
    pattern.lastIndex = 0
    for (const match of text.matchAll(pattern)) {
      const value = match[0].trim()
      const key = value.toLowerCase()
      if (value.length < 2 || seen.has(key)) continue
      seen.add(key)
      found.push(value)
    }
  }
  collect(FILE_PATH_ANCHOR_RE)
  collect(ERROR_CODE_ANCHOR_RE)
  collect(CLI_FLAG_ANCHOR_RE)
  collect(NUMERIC_THRESHOLD_ANCHOR_RE)
  return found
}

function truncateToUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  let bytes = 0
  let out = ''
  let sawLoneSurrogate = false
  let endIndex = 0
  for (const ch of text) {
    const codePoint = ch.codePointAt(0) ?? 0
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      if (!sawLoneSurrogate) {
        out = text.slice(0, endIndex)
        sawLoneSurrogate = true
      }
      endIndex += ch.length
      continue
    }
    const charBytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
    if (bytes + charBytes > maxBytes) {
      return (sawLoneSurrogate ? out : text.slice(0, endIndex)).trimEnd()
    }
    bytes += charBytes
    if (sawLoneSurrogate) out += ch
    endIndex += ch.length
  }
  return sawLoneSurrogate ? out : text
}

/**
 * Curate a merge of duplicate or related memory records using ACE Delta Operations,
 * preventing Brevity Bias and Context Collapse by detecting and preserving any
 * dropped high-signal technical anchors or exception/boundary clauses.
 * @param records - active source records being merged.
 * @param suggestedMergedText - candidate merged text produced by clustering/summarization.
 * @param maxBytes - optional UTF-8 byte ceiling (default `4096`).
 * @returns curated merged text, delta operations, and whether collapse was prevented.
 */
export function curateAceDeltaMerge(
  records: readonly Pick<MemoryRecord, 'text'>[],
  suggestedMergedText: string,
  maxBytes = MAX_ACE_MERGED_BYTES,
): AceDeltaMergeResult {
  const baseText = suggestedMergedText.replace(/\s+/gu, ' ').trim()
  const deltaOps: AceDeltaOp[] = baseText.length > 0 ? [{ kind: 'keep', clause: baseText }] : []
  const preservedAnchors: string[] = []
  const addedDeltaClauses: string[] = []
  const seenAnchorKeys = new Set<string>()
  const seenClauseKeys = new Set<string>()

  let working = baseText
  const lowerBase = () => working.toLowerCase()

  const tryAppendClause = (
    clause: string,
    kind: 'add_clause' | 'split_condition',
    anchor?: string,
  ): boolean => {
    const clean = clause.replace(/\s+/gu, ' ').trim()
    const key = clean.toLowerCase()
    if (clean.length < 4 || seenClauseKeys.has(key) || lowerBase().includes(key)) return false
    if (!isSafeAceText(clean)) return false
    const sep = working.length === 0 ? '' : /[。；;！!.]$/u.test(working) ? ' ' : '；'
    const candidate = `${working}${sep}${clean}`
    if (Buffer.byteLength(candidate, 'utf8') > maxBytes) return false
    working = candidate
    seenClauseKeys.add(key)
    addedDeltaClauses.push(clean)
    deltaOps.push({ kind, clause: clean, ...pickDefined({ anchor }) })
    return true
  }

  for (const record of records) {
    const clauses = splitSourceClauses(record.text)
    for (const anchor of extractHighSignalAnchors(record.text)) {
      const anchorKey = anchor.toLowerCase()
      if (seenAnchorKeys.has(anchorKey)) continue
      seenAnchorKeys.add(anchorKey)
      preservedAnchors.push(anchor)
      if (!lowerBase().includes(anchorKey)) {
        const owningClause = clauses.find(c => c.toLowerCase().includes(anchorKey)) ?? anchor
        const boundedClause = truncateToUtf8Bytes(owningClause, 240)
        tryAppendClause(boundedClause, 'add_clause', anchor)
      }
    }
    for (const clause of clauses) {
      if (!EXCEPTION_CLAUSE_RE.test(clause)) continue
      const boundedClause = truncateToUtf8Bytes(clause, 240)
      const tokens = boundedClause
        .toLowerCase()
        .split(/[^a-z0-9\p{Script_Extensions=Han}]+/u)
        .filter(tok => tok.length >= 2)
      const existingLower = lowerBase()
      const missingKeyTokens = tokens.filter(tok => !existingLower.includes(tok))
      if (tokens.length > 0 && missingKeyTokens.length / tokens.length >= 0.45) {
        tryAppendClause(boundedClause, 'split_condition')
      }
    }
  }

  return {
    mergedText: truncateToUtf8Bytes(working, maxBytes),
    preservedAnchors,
    addedDeltaClauses,
    collapsePrevented: addedDeltaClauses.length > 0,
    deltaOps,
  }
}

/** Input describing one failed-vs-succeeded execution contrast for MaTTS strategy distillation. */
export interface ContrastiveStrategyInput {
  readonly failedTools: readonly string[]
  readonly succeededTool: string
  readonly failedReason?: string | undefined
  readonly winningApproach?: string | undefined
  readonly scopeHint?: string | undefined
  readonly verificationPassed?: boolean | undefined
  readonly nowIso?: string | undefined
}

function cleanSingleLine(raw: string | undefined, maxChars: number): string | undefined {
  if (raw === undefined) return undefined
  const collapsed = raw.replaceAll(/<\/?[\w:-]+[^>]*>/gu, ' ').replaceAll(/\s+/gu, ' ').trim()
  if (collapsed.length === 0) return undefined
  const clipped = collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1)}…` : collapsed
  return isSafeAceText(clipped) ? clipped : undefined
}

/**
 * ReasoningBank / MaTTS 0-LLM contrastive strategy distiller: synthesizes a reusable
 * procedural skill card + calibrated belief state from contrasting failed and verified
 * winning execution paths (strictly sanitized; returns `undefined` on unsafe or empty inputs).
 * @param input - failed tools/reason contrasted with the verified winning tool/approach.
 * @returns structured contrastive strategy, skill card, and initial belief state, or `undefined`.
 */
export function distillContrastiveStrategy(
  input: ContrastiveStrategyInput,
): ContrastiveStrategyResult | undefined {
  const succeededTool = cleanSingleLine(input.succeededTool, 64)
  if (succeededTool === undefined) return undefined
  const failedTools: string[] = []
  const seen = new Set<string>()
  for (const raw of input.failedTools) {
    const clean = cleanSingleLine(raw, 64)
    if (clean === undefined || seen.has(clean)) continue
    seen.add(clean)
    failedTools.push(clean)
    if (failedTools.length >= 4) break
  }
  if (failedTools.length === 0) return undefined

  const failedLabel = failedTools.join(' / ')
  const cleanFailedReason = cleanSingleLine(input.failedReason, 120)
  const cleanWinningApproach = cleanSingleLine(input.winningApproach, 120)
  const cleanScopeHint = cleanSingleLine(input.scopeHint, 100)

  const whyFailed = cleanFailedReason !== undefined
    ? `${failedLabel} 失败原因：${cleanFailedReason}`
    : `直接沿用 ${failedLabel} 未校验前置条件或参数导致失败`
  const whatWorked = cleanWinningApproach !== undefined
    ? `改用 ${succeededTool}（${cleanWinningApproach}）并完成独立核验`
    : `修正前置条件后切至 ${succeededTool} 并独立核验结果`
  const applicabilityGuard = cleanScopeHint !== undefined
    ? `适用语境：${cleanScopeHint}；当 ${failedLabel} 受阻时采用`
    : `当 ${failedLabel} 执行报错或受阻时，优先切换至 ${succeededTool} 路径`

  const summaryText = truncateToUtf8Bytes(
    `对比避坑（${failedLabel} -> ${succeededTool}）：失败根因=${whyFailed}；有效策略=${whatWorked}。`,
    280,
  )
  if (!isSafeAceText(summaryText)) return undefined

  const proceduralSkill: ProceduralSkillSpec = {
    goal: truncateToUtf8Bytes(
      cleanFailedReason !== undefined
        ? `对比恢复：避开 ${failedLabel}（${cleanFailedReason}）失误并改用 ${succeededTool} 闭环`
        : `对比恢复：避开 ${failedLabel} 失误并改用 ${succeededTool} 闭环`,
      180,
    ),
    applicability: truncateToUtf8Bytes(applicabilityGuard, 180),
    steps: [
      truncateToUtf8Bytes(`核查前置失误：${whyFailed}`, 200),
      truncateToUtf8Bytes(`执行有效替代：${whatWorked}`, 200),
      input.verificationPassed === true
        ? '独立验证已通过（仍需在下次同场景复核最终产出）'
        : `完成 ${succeededTool} 后必须运行独立验证检查确认无回归`,
    ],
    pitfallCues: [
      truncateToUtf8Bytes(`反例警示：${whyFailed}`, 200),
      truncateToUtf8Bytes(`优先替代：${whatWorked}`, 200),
    ],
    outcome: 'failure_recovery',
  }

  const beliefState = createInitialBeliefState({
    trustTier: input.verificationPassed === true ? 'T1_CONFIRMED' : 'T2_CONSOLIDATED',
    kind: 'pitfall',
    conditions: cleanScopeHint !== undefined ? [cleanScopeHint] : undefined,
    nowIso: input.nowIso,
  })

  return {
    whyFailed,
    whatWorked,
    applicabilityGuard,
    summaryText,
    proceduralSkill,
    beliefState,
  }
}
