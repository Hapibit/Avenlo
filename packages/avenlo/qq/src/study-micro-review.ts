/**
 * QQ owner-only study micro-review command parser, prompt expander, and proactive micro-nudge dispatcher.
 *
 * Security boundaries:
 * - Slash commands (`/复习`, `/复测`, `/study`) expand ONLY for authenticated `owner_main` private DMs
 *   (`lens === 'owner_main'`, `batchTrust === 'owner_trusted'`, `isVerifiedOwner === true`, zero non-owner senders).
 *   Group chats and stranger DMs never trigger study expansion (preserving 3-tier MemoryLens isolation).
 * - Outbound proactive micro-nudges scrub credentials/JSON before sending and route exclusively through
 *   `QqProactiveDeliveryController.deliverProactiveNudge` so `qq_delivery_leases`, silent latch,
 *   L0 coding-flow protection, and active voice-call guards apply automatically.
 *
 * @module packages/avenlo/qq/src/study-micro-review.ts
 */

import { sanitizeStudyEventId, scrubStudyOutboundText, utcDay } from '@deepseek-ai/dsh-avenlo-contracts'
import { sanitizeSocialText } from './memory-lens-policy.ts'
import type { ProactiveNudgeResult, QqProactiveDeliveryController } from './proactive-delivery.ts'
import {
  sliceUtf16Safe,
  type AttentionFocusState,
  type InboundQqMessage,
  type QqTurnPrincipal,
  type QqUserId,
} from './types.ts'

const QQ_STUDY_COMMAND_RE = /^\/(?:复习|复测|study)(?:(?:\s+|[:：]\s*)([\s\S]*))?$/iu
const MAX_TOPIC_FILTER_CHARS = 80
const MAX_NUDGE_TOPIC_CHARS = 36
const MAX_NUDGE_TAG_CHARS = 24
const MAX_NUDGE_TEXT_CHARS = 140
const FALLBACK_QQ_STUDY_NUDGE = '顺手来一道 30 秒微复测：回我 /复习 挑一道今日到期的知识点巩固一下吧~'

/** Parsed result of an owner QQ study slash command (`/复习`, `/复测`, `/study`). */
export type QqStudyCommandParseResult =
  | { readonly matched: true; readonly topicFilter?: string }
  | { readonly matched: false }

/** Due study item payload queued for a daily-deduped QQ owner DM micro-review nudge. */
export interface QqStudyMicroNudgeCandidate {
  readonly id: string
  readonly topic: string
  readonly errorTag?: string | undefined
  readonly nowMs?: number | undefined
  readonly focusState?: AttentionFocusState | undefined
  readonly afkMinutes?: number | undefined
  readonly hasActiveVoiceCall?: boolean | undefined
}

function scrubStudyText(raw: string, maxChars: number): string {
  const sanitized = sanitizeSocialText(raw, Math.max(maxChars * 4, 512)).text
  const cleaned = scrubStudyOutboundText(sanitized, Math.max(maxChars * 4, 512))
    .replaceAll('[REDACTED]', ' ')
    .replace(/[「」{}[\]]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!cleaned) return ''
  return sliceUtf16Safe(cleaned, maxChars).trim()
}

/**
 * Parse owner QQ study micro-review commands (`/复习`, `/复测`, `/study`) with an optional topic filter.
 * Rejects non-command text and prefix collisions such as `/studying` or `/复习一下`.
 * @param text - Raw inbound message text.
 * @returns Matched result with optional sanitized `topicFilter`, or `{ matched: false }`.
 */
export function parseQqStudyCommand(text: string): QqStudyCommandParseResult {
  const trimmed = text.trim()
  if (!trimmed) return { matched: false }
  const match = QQ_STUDY_COMMAND_RE.exec(trimmed)
  if (!match) return { matched: false }
  const rawFilter = match[1] ?? ''
  const topicFilter = scrubStudyText(rawFilter, MAX_TOPIC_FILTER_CHARS)
  return topicFilter.length > 0 ? { matched: true, topicFilter } : { matched: true }
}

/**
 * Expand a matched owner QQ study slash command into a crisp mobile-chat micro-review instruction.
 * Guides the QQ owner session agent to query due FSRS-6 items via `avenlo_memory_search({ due_study_only: true })`,
 * ask 1 concise active-recall question, evaluate honestly without sycophancy on reply,
 * and persist the FSRS-6 rating via `avenlo_memory_study_review`.
 * @param topicFilter - Optional sanitized topic filter supplied after the slash command.
 * @returns Owner micro-review instruction prompt.
 */
export function formatQqStudyMicroPrompt(topicFilter?: string): string {
  const cleanTopic = topicFilter !== undefined ? scrubStudyText(topicFilter, MAX_TOPIC_FILTER_CHARS) : ''
  const escapedTopic = cleanTopic.replace(/["\\]/gu, '')

  if (cleanTopic.length > 0) {
    return [
      `[QQ 手机端微复测] 主人请求复习主题「${cleanTopic}」。`,
      `1. 请先调用 \`avenlo_memory_search({ query: "${escapedTopic}", due_study_only: true, topic: "${escapedTopic}", limit: 5 })\` 查询当前到期的 FSRS-6 学习复测队列（若该主题暂无到期条目，可再以 \`query: "${escapedTopic}", domain: "study", limit: 5\` 查找近期薄弱点）。`,
      '2. 挑出 1 条紧迫度最高的学习条目，用适合手机聊天的简短中文提出 1 个主动回忆/费曼复述问题（1–2 句，不要剧透答案）。',
      '3. 待主人回复后，诚实核对准确度、直指概念混淆或遗漏前提，严禁迎合或无脑夸赞；必要时简短纠偏，并调用 `avenlo_memory_study_review({ id, rating })` 记录本次 FSRS-6 评分（1=Again / 2=Hard / 3=Good / 4=Easy）。',
    ].join('\n')
  }

  return [
    '[QQ 手机端微复测] 主人请求进行一次到期学习复测。',
    '1. 请先调用 `avenlo_memory_search({ query: "", due_study_only: true, limit: 5 })` 查询当前到期的 FSRS-6 学习复测队列。',
    '2. 挑出 1 条紧迫度最高的学习条目，用适合手机聊天的简短中文提出 1 个主动回忆/费曼复述问题（1–2 句，不要剧透答案）；若当前没有到期条目，简短告知主人今日暂无到期复习并可发 `/复习 主题` 指定范围。',
    '3. 待主人回复后，诚实核对准确度、直指概念混淆或遗漏前提，严禁迎合或无脑夸赞；必要时简短纠偏，并调用 `avenlo_memory_study_review({ id, rating })` 记录本次 FSRS-6 评分（1=Again / 2=Hard / 3=Good / 4=Easy）。',
  ].join('\n')
}

/**
 * Format a matched owner QQ study slash command for the tool-less fallback pipeline
 * (when no desktop root session is attached and memory tools are unavailable).
 * Uses already-recalled plain-text owner study context and explicitly instructs the model
 * NOT to call `avenlo_memory_*` tools, noting FSRS-6 write-back requires a desktop session.
 * @param topicFilter - Optional sanitized topic filter supplied after the slash command.
 * @returns Tool-less owner micro-review prompt.
 */
export function formatQqStudyToollessPrompt(topicFilter?: string): string {
  const cleanTopic = topicFilter !== undefined ? scrubStudyText(topicFilter, MAX_TOPIC_FILTER_CHARS) : ''
  const header = cleanTopic.length > 0
    ? `[QQ 手机端微复测（无工具回退）] 主人请求复习主题「${cleanTopic}」。`
    : '[QQ 手机端微复测（无工具回退）] 主人请求进行一次学习微复测。'

  return [
    header,
    '1. 当前未连接桌面会话，本通道没有记忆或学习工具，严禁尝试调用任何外部工具；请仅基于上方已召回的主人学习记忆纯文本上下文进行复测。',
    cleanTopic.length > 0
      ? `2. 若上下文中有「${cleanTopic}」相关知识点或易错点，挑 1 条用简短中文提出 1 个主动回忆/费曼复述问题（1–2 句，不要剧透答案）；若暂无匹配记录，可基于该主题核心概念出一道轻量回忆题并坦诚说明未查到历史错题。`
      : '2. 若上下文中有近期薄弱点或学习记忆，挑 1 条用简短中文提出 1 个主动回忆/费曼复述问题（1–2 句，不要剧透答案）；若暂无记录，请简短告知主人当前未查到学习记录，并提示可发 `/复习 主题` 指定范围。',
    '3. 待主人回复后，诚实核对准确度、直指概念混淆或遗漏前提，严禁迎合或无脑夸赞；同时简短提醒：FSRS-6 复习队列与评分写回需连接桌面会话，请在电脑端打开一个对话后再发 `/复习` 以同步进度。',
  ].join('\n')
}

/**
 * Check whether an inbound QQ batch is an authenticated `owner_main` DM containing a study slash command
 * and expand it into a micro-review prompt. Strictly returns `null` for group chats, stranger DMs,
 * unverified owners, or mixed batches to preserve 3-tier MemoryLens isolation.
 * @param input - Inbound QQ message batch, resolved turn principal, verified owner QQ ID, and optional prompt mode.
 * @returns Expanded study micro-review prompt and optional topic filter, or `null` when ineligible.
 */
export function expandAuthenticatedOwnerStudyBatch(input: {
  readonly batch: readonly InboundQqMessage[]
  readonly principal: QqTurnPrincipal
  readonly verifiedOwnerQqId: QqUserId | null
  readonly mode?: 'agent-tools' | 'toolless-fallback'
}): { readonly prompt: string; readonly topicFilter?: string } | null {
  const { batch, principal, verifiedOwnerQqId, mode = 'agent-tools' } = input
  if (
    !verifiedOwnerQqId
    || principal.scopeKey !== 'owner_main'
    || principal.surface !== 'qq_dm'
    || principal.lens !== 'owner_main'
    || principal.batchTrust !== 'owner_trusted'
    || principal.isVerifiedOwner !== true
    || principal.containsNonOwner
    || principal.primarySenderId !== verifiedOwnerQqId
    || batch.length === 0
    || !batch.every(m => m.surface === 'qq_dm' && m.senderId === verifiedOwnerQqId)
  ) {
    return null
  }
  const combined = batch.map(m => m.text.trim()).filter(Boolean).join('\n').trim()
  const parsed = parseQqStudyCommand(combined)
  if (!parsed.matched) return null
  return {
    prompt: mode === 'toolless-fallback'
      ? formatQqStudyToollessPrompt(parsed.topicFilter)
      : formatQqStudyMicroPrompt(parsed.topicFilter),
    ...(parsed.topicFilter === undefined ? {} : { topicFilter: parsed.topicFilter }),
  }
}

/**
 * Route a daily-deduped 1-question micro-review nudge through {@link QqProactiveDeliveryController}.
 * Uses `eventKey: 'qq-study-review:<day>:<id>'` and `category: 'study-review'` so `qq_delivery_leases`,
 * silent latch, L0 flow protection, and active voice-call guards all apply automatically.
 * @param controller - QQ proactive delivery controller owning lease and silence guards.
 * @param candidate - Due study item metadata and optional clock/focus overrides.
 * @returns Structured proactive delivery result.
 */
export async function deliverQqStudyMicroNudge(
  controller: QqProactiveDeliveryController,
  candidate: QqStudyMicroNudgeCandidate,
): Promise<ProactiveNudgeResult> {
  const nowMs = candidate.nowMs !== undefined && Number.isFinite(candidate.nowMs)
    ? candidate.nowMs
    : Date.now()
  const day = utcDay(nowMs)
  const eventId = sanitizeStudyEventId(candidate.id, 64) || 'unknown'
  const eventKey = `qq-study-review:${day}:${eventId}`
  const cleanTopic = scrubStudyText(candidate.topic, MAX_NUDGE_TOPIC_CHARS)
  const cleanTag = candidate.errorTag !== undefined
    ? scrubStudyText(candidate.errorTag, MAX_NUDGE_TAG_CHARS)
    : ''

  let rawText: string
  if (cleanTopic.length > 0 && cleanTag.length > 0 && cleanTag !== cleanTopic) {
    rawText = `顺手来一道 30 秒微复测：用你自己的话讲讲「${cleanTopic}」里「${cleanTag}」最容易混淆的点是什么？（回我一句就行）`
  } else if (cleanTopic.length > 0) {
    rawText = `顺手来一道 30 秒微复测：用你自己的话讲讲「${cleanTopic}」的核心思路是什么？（回我一句就行，也可发 /复习 换题）`
  } else {
    rawText = FALLBACK_QQ_STUDY_NUDGE
  }

  const text = rawText.length <= MAX_NUDGE_TEXT_CHARS
    ? rawText
    : `${sliceUtf16Safe(rawText, MAX_NUDGE_TEXT_CHARS - 1).trimEnd()}…`

  return controller.deliverProactiveNudge({
    eventKey,
    category: 'study-review',
    text,
    nowMs,
    ...(candidate.focusState === undefined ? {} : { focusState: candidate.focusState }),
    ...(candidate.afkMinutes === undefined ? {} : { afkMinutes: candidate.afkMinutes }),
    ...(candidate.hasActiveVoiceCall === undefined ? {} : { hasActiveVoiceCall: candidate.hasActiveVoiceCall }),
  })
}
