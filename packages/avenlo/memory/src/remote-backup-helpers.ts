/** Remote 适配器的备份导入校验、巩固调度、实验台反馈桥接与作用域核对辅助逻辑。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isStudyReactionOutcome, STUDY_FIELD_LIMITS } from '@deepseek-ai/dsh-avenlo-contracts'
import type { MemoryHost } from './approval.ts'
import { refuseDeniedWrite } from './authority.ts'
import { isPetEphemeralSession, voiceOriginSessionId } from './cues.ts'
import { parseScope } from './durable.ts'
import { defaultScope, defaultScopeKind, needsSensitiveConfirmation, refuseSecrets } from './evolution.ts'
import { isPlainRecord, pickDefined, sliceSafeUtf16, stripUnsafeControlChars } from './internal-helpers.ts'
import { consolidateCues, isSignalAborted, type ObserveSessionEvents } from './remote-ops.ts'
import type { MemoryStore } from './store.ts'
import { boundedText } from './store-evolution.ts'
import { normalizeMemoryExpiryInput, validateMemoryMetadataInput } from './store-lifecycle-helpers.ts'
import {
  findMatchingStudyRecord, sanitizeAndValidateStudySourceRef, sanitizeStudyErrorTag,
} from './study-overview.ts'
import { isLiveNonSubagentRoot, listLiveRootAgents } from './subagent-bridge.ts'
import type {
  ExplainStructuredReactionPayload, MemoryBackupImportInput, MemoryCategory, MemoryId, MemoryKind,
  MemoryOwnerBackupImportInput, MemoryOwnerCommand, MemoryProposal, MemoryRecallStrategy, MemoryRecord,
  MemoryScope, MemoryView, MemoryWriteResult,
} from './types.ts'

const ALLOWED_IMPORT_CATEGORIES: readonly string[] = ['user_fact', 'ai_background', 'shared_experience']
const ALLOWED_IMPORT_SCOPES: readonly string[] = ['global', 'workspace', 'session']
const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) return false
  }
  return true
}

/** 核对工作区与会话作用域之间是否存在成员归属重叠。 */
export function checkOwnerScopeOverlap(ctx: Context, first: MemoryScope, second: MemoryScope): boolean {
  let workspace: Extract<MemoryScope, { kind: 'workspace' }> | undefined
  if (first.kind === 'workspace') workspace = first
  else if (second.kind === 'workspace') workspace = second
  let session: Extract<MemoryScope, { kind: 'session' }> | undefined
  if (first.kind === 'session') session = first
  else if (second.kind === 'session') session = second
  const registry = ctx.get('workspaceRegistry')
  if (workspace === undefined || session === undefined || registry === undefined) {
    throw new Error('memory: 无法核对工作区成员关系。')
  }
  const memberships = registry.list().filter(w => w.sessionIds.includes(session.sessionId))
  if (memberships.length > 1) throw new Error('memory: 当前会话具有多个工作区成员关系。')
  const target = registry.list().find(w => w.id === workspace.workspaceId)
  if (target === undefined) throw new Error('memory: 原工作区不存在，无法核对成员关系。')
  return target.sessionIds.includes(session.sessionId)
}

/** 校验 Owner 指定的目标作用域是否在当前存储或存活会话/工作区注册表中真实存在。 */
export function assertOwnerScopeKnown(ctx: Context, store: MemoryStore, scope: MemoryScope | undefined): void {
  if (scope === undefined) return
  if (!isSafePlainRecord(scope)) throw new Error('memory: invalid scope')
  const parsed = parseScope(scope)
  if (store.ownerScopeKnown(parsed)) return
  const agents = ctx.get('agents')
  const known = parsed.kind === 'session'
    ? listLiveRootAgents(agents).some(a => a.session.id === parsed.sessionId && isLiveNonSubagentRoot(agents, a))
    : parsed.kind === 'workspace' && ctx.get('workspaceRegistry')?.list().some(w => w.id === parsed.workspaceId)
  if (!known) throw new Error('memory: 请选择已存在的真实范围。')
}

async function applyImportedPinnedPreference(
  store: MemoryStore,
  record: MemoryRecord,
  pinned: boolean | undefined,
  signal: AbortSignal,
  view?: MemoryView,
): Promise<void> {
  if (pinned !== true) return
  const existing = store.ownerOverview('all', 0, 0, 0, 0).preferences
    ?.find(pref => pref.factId === record.factId) ?? null
  if (existing?.pinned === true) return
  await store.setOwnerPreference(record.id, { pinned: true }, existing, signal, view)
}

function validateCommonImportFields(item: MemoryBackupImportInput | MemoryOwnerBackupImportInput) {
  if (!isSafePlainRecord(item)) throw new Error('memory: invalid import item')
  if (typeof item.text !== 'string' || item.text.trim().length === 0) {
    throw new Error('memory: invalid nonempty string')
  }
  boundedText(item.text, 4096, 'memory text')
  if (!ALLOWED_IMPORT_CATEGORIES.includes(item.category)) {
    throw new Error('memory: invalid category')
  }
  const meta = validateMemoryMetadataInput({
    domain: item.domain,
    kind: item.kind,
    topic: item.topic,
    tags: item.tags,
    pinned: item.pinned,
  })
  const cleanExpiresAt = normalizeMemoryExpiryInput(item.expiresAt)
  if (
    cleanExpiresAt !== undefined
    && (!Number.isFinite(Date.parse(cleanExpiresAt)) || new Date(cleanExpiresAt).toISOString() !== cleanExpiresAt)
  ) {
    throw new Error('memory: invalid ISO timestamp')
  }
  return { meta, cleanExpiresAt }
}

/** 会话侧导入单条备份记忆的边界校验、写入与置顶偏好恢复。 */
export async function executeSessionBackupImport(params: {
  readonly agent: Agent
  readonly item: MemoryBackupImportInput
  readonly view: MemoryView
  readonly combined: AbortSignal
  readonly store: MemoryStore
  readonly host: MemoryHost
  readonly resolveScope: (kind: MemoryScope['kind'], view: MemoryView) => MemoryScope
  readonly buildInput: (
    agent: Agent, text: string, category: MemoryCategory, scope: MemoryScope, expiresAt?: string,
  ) => MemoryProposal
}): Promise<MemoryWriteResult | { cancelled: true }> {
  const { agent, item, view, combined, store, host, resolveScope, buildInput } = params
  const { meta, cleanExpiresAt } = validateCommonImportFields(item)
  if (item.scopeKind !== undefined && !ALLOWED_IMPORT_SCOPES.includes(item.scopeKind)) {
    throw new Error('memory: invalid scope')
  }
  const inferredKind = defaultScopeKind(item.text, cleanExpiresAt)
  const selected = item.scopeKind === undefined
    ? defaultScope(item.text, view, cleanExpiresAt)
    : resolveScope(item.scopeKind, view)
  const proposal: MemoryProposal = {
    ...buildInput(agent, item.text, item.category, selected, cleanExpiresAt),
    ...pickDefined({
      domain: meta.domain,
      kind: meta.kind,
      topic: meta.topic,
      tags: meta.tags === undefined ? undefined : [...meta.tags],
    }),
  }
  const written = await host.write(
    proposal,
    view,
    { agent, signal: combined, view },
    needsSensitiveConfirmation(item.text) || (item.scopeKind === 'global' && inferredKind !== 'global'),
  )
  if (!('cancelled' in written) && written.state === 'active' && written.record !== undefined) {
    await applyImportedPinnedPreference(store, written.record, meta.pinned, combined, view)
  }
  return written
}

/** Owner 全局视角导入单条备份记忆的边界校验、预览提交与置顶偏好恢复。 */
export async function executeOwnerBackupImport(params: {
  readonly ctx: Context
  readonly store: MemoryStore
  readonly item: MemoryOwnerBackupImportInput
  readonly combined: AbortSignal
  readonly overlap: (first: MemoryScope, second: MemoryScope) => boolean
}): Promise<MemoryWriteResult | { cancelled: true }> {
  const { ctx, store, item, combined, overlap } = params
  const { meta, cleanExpiresAt } = validateCommonImportFields(item)
  if (item.scope === undefined || !isSafePlainRecord(item.scope)) {
    throw new Error('memory: invalid scope')
  }
  const validatedScope = parseScope(item.scope)
  assertOwnerScopeKnown(ctx, store, validatedScope)
  const command: Extract<MemoryOwnerCommand, { kind: 'remember' }> = {
    kind: 'remember',
    category: item.category,
    text: item.text,
    scope: validatedScope,
    ...pickDefined({ expiresAt: cleanExpiresAt }),
  }
  const plan = store.prepareOwner(
    command,
    combined,
    overlap,
    pickDefined({
      domain: meta.domain,
      memoryKind: meta.kind,
      topic: meta.topic,
      tags: meta.tags === undefined ? undefined : [...meta.tags],
    }),
  )
  const committed = await store.commitOwner(plan.id, combined)
  const write = committed.write
  if (write === undefined) return { cancelled: true }
  if (write.state === 'active' && write.record !== undefined) {
    await applyImportedPinnedPreference(store, write.record, meta.pinned, combined)
  }
  return write
}

/** 在指定主会话及待巩固桌宠会话上执行海马体记忆巩固提取。 */
export async function executeConsolidateNow(params: {
  readonly ctx: Context
  readonly store: MemoryStore
  readonly sessionId: string
  readonly trigger?: 'manual' | 'compaction'
  readonly combined: AbortSignal
  readonly observe?: ObserveSessionEvents
  readonly getRecallStrategy?: () => MemoryRecallStrategy
  readonly trackBackgroundTask?: <T>(task: Promise<T>) => Promise<T>
}): Promise<{
  committed: { id: string; text: string; sourceRefs: string[] }[]
  drafts: { id: string; text: string; reason: string }[]
  skippedReason?: string
}> {
  const { ctx, store, sessionId, trigger, combined, observe, getRecallStrategy, trackBackgroundTask } = params
  const effectiveTrigger = trigger === 'compaction' ? 'compaction' : 'manual'
  const runTrackedConsolidation = (targetId: string, observeFn?: ObserveSessionEvents) => {
    const task = consolidateCues({
      ctx, store, sessionId: targetId, trigger: effectiveTrigger, signal: combined,
      ...pickDefined({ observe: observeFn, recallStrategy: getRecallStrategy?.(), trackBackgroundTask }),
    })
    return trackBackgroundTask === undefined ? task : trackBackgroundTask(task)
  }
  const primary = await runTrackedConsolidation(sessionId, observe)
  const callerSession = sessionId.trim()
  if (isPetEphemeralSession(callerSession) || isSignalAborted(combined)) return primary
  const petSessionIds = store.listPendingPetSessionIds().filter((id) => {
    const origin = voiceOriginSessionId(id); return origin === undefined || origin === callerSession
  })
  if (petSessionIds.length === 0) return primary
  const committed = [...primary.committed], drafts = [...primary.drafts]
  let petConsolidatedAny = false
  for (const petSessionId of petSessionIds) {
    if (isSignalAborted(combined)) break
    const petResult = await runTrackedConsolidation(petSessionId)
    if (petResult.committed.length > 0 || petResult.drafts.length > 0) {
      petConsolidatedAny = true; committed.push(...petResult.committed); drafts.push(...petResult.drafts)
    }
  }
  return petConsolidatedAny ? { committed, drafts } : primary
}

/** 安全解析子代理提案载荷中的脱敏文本预览。 */
export function parseSubagentPreviewText(ctx: Context, payloadJson: string): string {
  try {
    const parsed: unknown = JSON.parse(payloadJson)
    if (isSafePlainRecord(parsed) && typeof parsed['text'] === 'string') {
      return parsed['text'].replaceAll(/[\x00-\x1f\x7f]/gu, ' ').replaceAll(/\s+/gu, ' ').trim().slice(0, 120)
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      ctx.logger.debug('memory: unexpected subagent proposal payloadJson parse failure: %s', error)
    }
  }
  return ''
}

function resolveReactionFsrsRating(payload: ExplainStructuredReactionPayload): 1 | 2 | 3 | 4 {
  if (payload.escapeHatch === true) return 1
  if (isStudyReactionOutcome(payload.outcome)) {
    switch (payload.outcome) {
      case 'correct': return 4
      case 'partial': return 3
      case 'wrong': return 1
      case 'skipped': return 2
    }
  }
  if (payload.kind === 'confused') return 1
  return 3
}

/** 桥接交互实验台顿悟/困惑与结构化自测反馈进入学习域 FSRS-6 与记忆存储。 */
export async function executeExplainReaction(params: {
  readonly agent: Agent
  readonly payload: ExplainStructuredReactionPayload
  readonly view: MemoryView
  readonly combined: AbortSignal
  readonly store: MemoryStore
}): Promise<{ readonly updatedRecordId?: MemoryId; readonly queuedCue: boolean }> {
  const { agent, payload, view, combined, store } = params
  const rawKind: unknown = payload.kind
  if (rawKind !== 'aha' && rawKind !== 'confused' && rawKind !== 'explored') {
    return { queuedCue: false }
  }
  const hasOutcome = isStudyReactionOutcome(payload.outcome)
  if (payload.kind === 'explored' && !hasOutcome && payload.escapeHatch !== true) {
    return { queuedCue: false }
  }
  const cleanTitle = typeof payload.title === 'string'
    ? stripUnsafeControlChars(payload.title).replaceAll(/\s+/gu, ' ').trim()
    : ''
  const cleanTopic = typeof payload.topic === 'string'
    ? stripUnsafeControlChars(payload.topic).replaceAll(/\s+/gu, ' ').trim()
    : ''
  const label = cleanTitle || cleanTopic
  if (label.length === 0) return { queuedCue: false }
  refuseSecrets(label)
  refuseDeniedWrite(label)

  let cleanDetail: string | undefined
  if (typeof payload.detail === 'string') {
    const trimmedDetail = stripUnsafeControlChars(payload.detail).replaceAll(/\s+/gu, ' ').trim()
    if (trimmedDetail.length > 0) {
      refuseSecrets(trimmedDetail)
      refuseDeniedWrite(trimmedDetail)
      cleanDetail = sliceSafeUtf16(trimmedDetail, STUDY_FIELD_LIMITS.detailMaxChars).trim()
    }
  }
  const cleanErrorTag = sanitizeStudyErrorTag(payload.errorTag)
  const cleanSourceRef = sanitizeAndValidateStudySourceRef(payload.sourceRef, {
    graphFilePath: payload.graphFilePath,
    sourceDoc: payload.sourceDoc,
  })

  const conceptId = typeof payload.conceptId === 'string' && payload.conceptId.trim().length > 0
    ? payload.conceptId.trim()
    : undefined
  if (payload.escapeHatch === true) {
    const escapeInput = {
      topic: label,
      ...pickDefined({
        detail: cleanDetail,
        conceptId,
        errorTag: cleanErrorTag,
        sourceRef: cleanSourceRef,
      }),
    }
    const escaped = await store.enqueueStudyEscapeHatch(escapeInput, combined)
    return { updatedRecordId: escaped.recordId, queuedCue: false }
  }
  const existing = findMatchingStudyRecord({
    records: store.listApproved(view),
    topic: label,
    conceptId,
    errorTag: cleanErrorTag,
  })

  const isMisconceptionSignal = (payload.kind === 'confused' || payload.outcome === 'wrong') && cleanErrorTag !== undefined
  if (existing !== undefined) {
    const rating = resolveReactionFsrsRating(payload)
    const reviewMeta = pickDefined({
      errorTag: cleanErrorTag,
      sourceRef: cleanSourceRef,
      promoteToMisconception: isMisconceptionSignal ? true : undefined,
    })
    await store.recordStudyReview(
      existing.id, rating, view, combined, undefined,
      Object.keys(reviewMeta).length > 0 ? reviewMeta : undefined,
    )
    return { updatedRecordId: existing.id, queuedCue: false }
  }

  const isWeakSignal = payload.kind === 'confused'
    || payload.outcome === 'wrong'
    || payload.outcome === 'skipped'
  const kind: MemoryKind = isMisconceptionSignal
    ? 'misconception'
    : (isWeakSignal ? 'weak_concept' : 'reviewed_concept')
  const mastery = kind === 'reviewed_concept' ? 'reviewing' : 'weak'
  const suffix = cleanDetail !== undefined ? `（${cleanDetail}）` : ''
  const text = kind === 'misconception'
    ? `对 ${label} 存在概念误区（${cleanErrorTag ?? ''}）${suffix}`
    : kind === 'weak_concept'
      ? `对 ${label} 存在薄弱理解或卡点${suffix}`
      : `已初步理解 ${label}${suffix}，待后续间隔复测巩固`
  const detailLabel = kind === 'reviewed_concept'
    ? '交互实验台顿悟反馈'
    : (kind === 'misconception' ? '交互实验台错因误区反馈' : '交互实验台困惑反馈')
  const written = await store.remember({
    category: 'user_fact',
    text,
    scope: { kind: 'global' },
    domain: 'study',
    kind,
    topic: sliceSafeUtf16(label, STUDY_FIELD_LIMITS.topicMaxChars).trim(),
    mastery,
    trustTier: 'T1_CONFIRMED',
    ...pickDefined({
      errorTag: cleanErrorTag,
      sourceRef: cleanSourceRef,
    }),
    source: { sessionId: agent.session.id, seqs: [], detail: detailLabel, nature: 'reported' },
  }, view, combined, { approval: 'explain-reaction' })
  return { ...pickDefined({ updatedRecordId: written.record?.id }), queuedCue: written.state === 'draft' }
}
