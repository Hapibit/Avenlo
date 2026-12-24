/**
 * 跨端成长演化的只读素材采集、提示词构造、QQ 主人私聊轮数统计与候选解析辅助：
 * - 严格执行 `im_identities.is_owner = 1` 的 QQ 主人身份墙与无痕会话隔离；
 * - 保留活跃全局主人记忆（含 `qq-owner:*`）的真实 `memoryId` 供 `evidenceMemoryIds` 溯源核验。
 */
import type { StatementSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { clipBoundedText } from './generation-silent-helpers.ts'
import { checkGrowthRetention, checkNoCredentialRetention, checkRetentionConsent, growthCandidate } from './growth-retention.ts'
import { isValidGrowthLayer, isValidGrowthStream, sanitizeEvidenceMemoryIds } from './persona-tree.ts'
import { inspectCompanionSession } from './session-evidence.ts'
import { isLiveRootAgent, isRecord, isSafeRoleText, pickDefined, readMemorySessionLens } from './shared.ts'
import type { CompanionStore } from './store.ts'
import type { GrowthNodeLayer, GrowthStreamKind } from './types.ts'

const INSPECTED_GROWTH_TABLES_SQL =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('im_identities', 'qq_chat_messages', 'memories')"
const SESSION_ONLY_RE = /仅本会话/u
const HTML_TAG_RE = /<\/?[\w:-]+>/gu
const SECRET_LIKE_RE = new RegExp(
  [
    '\\bsk-[A-Za-z0-9_-]{16,}\\b',
    '|\\bgh[pousr]_[A-Za-z0-9]{20,}\\b',
    '|\\bAKIA[0-9A-Z]{16}\\b',
    '|-----BEGIN\\s+[A-Z0-9\\s-]*PRIVATE\\s+KEY-----',
    '|\\bBearer\\s+[A-Za-z0-9._~+/=-]{8,}\\b',
    '|(?:api[_-]?key|password|passwd|secret|access[_-]?token)\\s*[:=：]\\s*\\S{8,}',
  ].join(''),
  'iu',
)

const MAX_QQ_TURNS = 24
const MAX_MEMORIES_TOTAL = 24
const MAX_MEMORIES_PER_SURFACE = 12
const MAX_DESKTOP_TURNS = 16
const MAX_TRAITS_PER_EVOLUTION = 3
export const MAX_CROSS_SURFACE_ITEM_CHARS = 140

export interface CrossSurfaceMemoryEvidence {
  readonly id: string
  readonly text: string
  readonly isQq: boolean
  readonly category: string
}

export interface DesktopSessionSnippetBucket {
  readonly lines: string[]
  lastAt: number
}

export interface CrossSurfaceGrowthMaterial {
  readonly qqMessages: readonly string[]
  readonly memories: readonly CrossSurfaceMemoryEvidence[]
  readonly desktopSnippets: readonly string[]
  readonly allowedMemoryIds: ReadonlySet<string>
  readonly sourceLabel: string
  readonly surfaceDesc: string
  readonly latestQqMessageId: number | undefined
}

export interface ParsedGrowthProposal {
  readonly text: string
  readonly layer: GrowthNodeLayer
  readonly stream: GrowthStreamKind
  readonly weight: number
  readonly evidenceMemoryIds?: readonly string[]
}

function collapseCleanText(raw: string): string {
  const withoutTags = raw.replaceAll(HTML_TAG_RE, ' ')
  let cleaned = ''
  for (let i = 0; i < withoutTags.length; i += 1) {
    const code = withoutTags.charCodeAt(i)
    cleaned += code <= 0x1f || code === 0x7f ? ' ' : (withoutTags[i] ?? '')
  }
  return cleaned.replaceAll(/\s+/gu, ' ').trim()
}

function passesRetentionConsent(text: string): boolean {
  try {
    checkRetentionConsent([text])
    return true
  } catch (error: unknown) {
    if (!(error instanceof Error)) throw error
    return false
  }
}

export function sanitizeCrossSurfaceSnippet(raw: unknown, maxChars: number, checkConsent: boolean): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (SESSION_ONLY_RE.test(trimmed) || SECRET_LIKE_RE.test(trimmed)) return undefined
  if (!isSafeRoleText([trimmed])) return undefined
  if (checkConsent && !passesRetentionConsent(trimmed)) return undefined
  const collapsed = collapseCleanText(trimmed)
  if (collapsed.length === 0 || SESSION_ONLY_RE.test(collapsed) || SECRET_LIKE_RE.test(collapsed)) return undefined
  if (!isSafeRoleText([collapsed])) return undefined
  const bounded = clipBoundedText(collapsed, maxChars)
  return bounded.length > 0 ? bounded : undefined
}

export function extractSessionBlockText(content: readonly { readonly type: string; readonly text?: unknown }[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
      parts.push(block.text.trim())
    }
  }
  return parts.join(' ').trim()
}

function formatClockHm(epochMs: number): string {
  const date = new Date(epochMs)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function isTimestampPassed(value: unknown, nowMs: number): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && value <= nowMs
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed <= nowMs
  }
  return false
}

function isTimestampInFuture(value: unknown, nowMs: number): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && value > nowMs
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed > nowMs
  }
  return false
}

function inspectGrowthTables(prepare: (sql: string) => StatementSync): Set<string> {
  const rows = prepare(INSPECTED_GROWTH_TABLES_SQL).all()
  const tables = new Set<string>()
  for (const row of rows) {
    if (isRecord(row) && typeof row['name'] === 'string') tables.add(row['name'])
  }
  return tables
}

function hasVerifiedQqOwner(prepare: (sql: string) => StatementSync, tables: ReadonlySet<string>): boolean {
  if (!tables.has('im_identities') || !tables.has('qq_chat_messages')) return false
  const verified = prepare(
    "SELECT 1 AS verified FROM im_identities WHERE platform = 'qq' AND is_owner = 1 LIMIT 1",
  ).get()
  return verified !== undefined
}

/** 在当前事务中统计自 `lastCountedId` 以来新增的已验证 QQ 主人私聊入站消息数及最新 ID。 */
export function countNewQqOwnerInboundInTx(
  prepare: (sql: string) => StatementSync,
  lastCountedId: number,
): { readonly count: number; readonly maxId: number | undefined } {
  const tables = inspectGrowthTables(prepare)
  if (!hasVerifiedQqOwner(prepare, tables)) return { count: 0, maxId: undefined }
  const row = prepare(
    'SELECT COUNT(1) AS cnt, MAX(id) AS max_id FROM qq_chat_messages '
    + "WHERE scope_key = 'owner_main' AND direction = 'in' AND LENGTH(TRIM(text)) > 0 AND id > ?",
  ).get(lastCountedId) as { cnt?: unknown; max_id?: unknown } | undefined
  const count = typeof row?.cnt === 'number' && Number.isFinite(row.cnt) && row.cnt > 0 ? Math.trunc(row.cnt) : 0
  const maxId = typeof row?.max_id === 'number' && Number.isSafeInteger(row.max_id) && row.max_id > 0
    ? row.max_id
    : undefined
  return { count, maxId }
}

function readVerifiedQqMessages(
  prepare: (sql: string) => StatementSync,
  tables: ReadonlySet<string>,
): { readonly messages: readonly string[]; readonly latestQqMessageId: number | undefined } {
  if (!hasVerifiedQqOwner(prepare, tables)) return { messages: [], latestQqMessageId: undefined }
  const maxRow = prepare(
    "SELECT MAX(id) AS max_id FROM qq_chat_messages WHERE scope_key = 'owner_main' AND direction = 'in'",
  ).get() as { max_id?: unknown } | undefined
  const latestQqMessageId = typeof maxRow?.max_id === 'number' && Number.isSafeInteger(maxRow.max_id) && maxRow.max_id > 0
    ? maxRow.max_id
    : undefined
  const rows = prepare(
    "SELECT direction, text, created_at FROM qq_chat_messages WHERE scope_key = 'owner_main' ORDER BY created_at DESC, id DESC LIMIT 36",
  ).all()
  const desc: string[] = []
  for (const row of rows) {
    if (desc.length >= MAX_QQ_TURNS || !isRecord(row)) continue
    const direction = row['direction']
    if (direction !== 'in' && direction !== 'out') continue
    const createdAt = row['created_at']
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) continue
    const speaker = direction === 'in' ? '主人' : '我'
    const prefix = `${formatClockHm(createdAt)} ${speaker}: `
    const maxLen = Math.max(1, MAX_CROSS_SURFACE_ITEM_CHARS - Array.from(prefix).length)
    const clean = sanitizeCrossSurfaceSnippet(row['text'], maxLen, direction === 'in')
    if (clean === undefined) continue
    desc.push(`${prefix}${clean}`)
  }
  return { messages: desc.reverse(), latestQqMessageId }
}

function readGlobalActiveMemories(
  prepare: (sql: string) => StatementSync,
  tables: ReadonlySet<string>,
  nowMs: number,
  logDebug: (msg: string, err: unknown) => void,
): readonly CrossSurfaceMemoryEvidence[] {
  if (!tables.has('memories')) return []
  const rows = prepare(
    `SELECT id, category, text, valid_from, valid_to, updated_at, payload_json
     FROM memories
     WHERE status = 'active' AND scope_kind = 'global' AND category != 'ai_background'
     ORDER BY updated_at DESC
     LIMIT 80`,
  ).all()
  const qqItems: CrossSurfaceMemoryEvidence[] = []
  const desktopItems: CrossSurfaceMemoryEvidence[] = []
  const seenIds = new Set<string>()
  for (const row of rows) {
    if (!isRecord(row) || typeof row['id'] !== 'string') continue
    const id = row['id'].trim()
    if (id.length === 0 || seenIds.has(id)) continue
    if (isTimestampInFuture(row['valid_from'], nowMs) || isTimestampPassed(row['valid_to'], nowMs)) continue
    let isQq = id.startsWith('qq-owner:')
    let textCandidate: unknown = row['text']
    if (typeof row['payload_json'] === 'string' && row['payload_json'].trim().length > 0) {
      try {
        const parsed: unknown = JSON.parse(row['payload_json'])
        if (isRecord(parsed)) {
          if (parsed['category'] === 'ai_background') continue
          const src = parsed['source']
          if (isRecord(src) && src['nature'] === 'fictional') continue
          if (isTimestampPassed(parsed['expiresAt'], nowMs)) continue
          if (isTimestampInFuture(parsed['validFrom'], nowMs) || isTimestampPassed(parsed['validTo'], nowMs)) continue
          const tags = parsed['tags']
          if (Array.isArray(tags) && tags.includes('qq_owner_dm')) isQq = true
          if (typeof textCandidate !== 'string' || textCandidate.trim().length === 0) textCandidate = parsed['text']
        }
      } catch (error: unknown) {
        logDebug('companion: cross-surface growth skipped malformed memory payload: %s', error)
        continue
      }
    }
    const clean = sanitizeCrossSurfaceSnippet(textCandidate, MAX_CROSS_SURFACE_ITEM_CHARS, false)
    if (clean === undefined) continue
    seenIds.add(id)
    const category = typeof row['category'] === 'string' && row['category'].trim().length > 0 ? row['category'].trim() : 'user_fact'
    const item: CrossSurfaceMemoryEvidence = { id, text: clean, isQq, category }
    if (isQq) qqItems.push(item)
    else desktopItems.push(item)
  }
  const picked: CrossSurfaceMemoryEvidence[] = []
  const qqPrimary = qqItems.slice(0, MAX_MEMORIES_PER_SURFACE)
  const desktopPrimary = desktopItems.slice(0, MAX_MEMORIES_PER_SURFACE)
  picked.push(...qqPrimary, ...desktopPrimary)
  if (picked.length < MAX_MEMORIES_TOTAL) {
    const overflow = [...qqItems.slice(qqPrimary.length), ...desktopItems.slice(desktopPrimary.length)]
    for (const extra of overflow) {
      if (picked.length >= MAX_MEMORIES_TOTAL) break
      picked.push(extra)
    }
  }
  return picked
}

function extractSnippetsFromEvents(events: readonly SessionEvent[]): readonly string[] {
  const localDesc: string[] = []
  for (let idx = events.length - 1; idx >= 0 && localDesc.length < 8; idx -= 1) {
    const ev = events[idx]
    if (ev === undefined) continue
    if (ev.type === 'user/message' && ev.data.source.kind === 'user') {
      const clean = sanitizeCrossSurfaceSnippet(extractSessionBlockText(ev.data.content), MAX_CROSS_SURFACE_ITEM_CHARS - 6, true)
      if (clean !== undefined) localDesc.push(`主人: ${clean}`)
    } else if (ev.type === 'assistant/message') {
      const clean = sanitizeCrossSurfaceSnippet(extractSessionBlockText(ev.data.message.content), MAX_CROSS_SURFACE_ITEM_CHARS - 4, false)
      if (clean !== undefined) localDesc.push(`我: ${clean}`)
    }
  }
  return localDesc.reverse()
}

async function readLiveDesktopRootSnippets(
  ctx: Context,
  recentBuckets: ReadonlyMap<string, DesktopSessionSnippetBucket>,
  signal: AbortSignal,
): Promise<readonly string[]> {
  const agents = ctx.get('agents')
  if (agents === undefined) return []
  const liveRoots = agents.roots().filter(
    root => isLiveRootAgent(ctx, root) && readMemorySessionLens(ctx, root.session.id) !== 'incognito',
  )
  if (liveRoots.length === 0) return []
  const ranked = liveRoots
    .map(root => ({
      root,
      lastTime: recentBuckets.get(root.session.id)?.lastAt ?? root.session.header.createdAt,
    }))
    .sort((a, b) => b.lastTime - a.lastTime)
    .slice(0, 4)

  const snippets: string[] = []
  const hasSessionQuery = ctx.get('sessionQuery') !== undefined
  for (const { root } of ranked) {
    if (snippets.length >= MAX_DESKTOP_TURNS) break
    signal.throwIfAborted()
    let lines: readonly string[] = recentBuckets.get(root.session.id)?.lines ?? []
    if (lines.length === 0 && hasSessionQuery) {
      try {
        lines = await inspectCompanionSession(root, signal, events => extractSnippetsFromEvents(events))
      } catch (error: unknown) {
        signal.throwIfAborted()
        ctx.logger.debug('companion: desktop session snippet query skipped for %s: %s', root.session.id, error)
      }
    }
    for (const line of lines.slice(-8)) {
      if (snippets.length >= MAX_DESKTOP_TURNS) break
      snippets.push(line)
    }
  }
  return snippets
}

/** 只读采集 QQ 主人私聊、全局活跃主人记忆与非无痕活体桌面根会话的跨端成长素材。 */
export async function collectCrossSurfaceGrowthMaterial(
  ctx: Context,
  store: CompanionStore,
  recentBuckets: ReadonlyMap<string, DesktopSessionSnippetBucket>,
  signal: AbortSignal,
  nowMs: number,
): Promise<CrossSurfaceGrowthMaterial> {
  const logDebug = (msg: string, err: unknown): void => { ctx.logger.debug(msg, err) }
  const emptyDbData: {
    readonly qqMessages: readonly string[]
    readonly latestQqMessageId: number | undefined
    readonly memories: readonly CrossSurfaceMemoryEvidence[]
  } = { qqMessages: [], latestQqMessageId: undefined, memories: [] }
  const dbData = store.coreDb().withRead((_db, prepare) => {
    const tables = inspectGrowthTables(prepare)
    const qq = readVerifiedQqMessages(prepare, tables)
    const memories = readGlobalActiveMemories(prepare, tables, nowMs, logDebug)
    return { qqMessages: qq.messages, latestQqMessageId: qq.latestQqMessageId, memories }
  }, emptyDbData)

  const desktopSnippets = await readLiveDesktopRootSnippets(ctx, recentBuckets, signal)
  const allowedMemoryIds = new Set(dbData.memories.map(item => item.id))
  const hasQq = dbData.qqMessages.length > 0 || dbData.memories.some(item => item.isQq)
  const hasDesktop = desktopSnippets.length > 0 || dbData.memories.some(item => !item.isQq)
  const sourceLabel = hasQq && hasDesktop
    ? '跨端相处演化（QQ + 电脑）'
    : hasQq
      ? '跨端相处演化（QQ 主人私聊）'
      : '跨端相处演化（电脑全局相处）'
  const surfaceDesc = hasQq && hasDesktop ? 'QQ + 电脑' : hasQq ? 'QQ 主人私聊' : '电脑全局相处'
  return {
    qqMessages: dbData.qqMessages,
    memories: dbData.memories,
    desktopSnippets,
    allowedMemoryIds,
    sourceLabel,
    surfaceDesc,
    latestQqMessageId: dbData.latestQqMessageId,
  }
}

function tokenizeOverlap(text: string): Set<string> {
  const norm = text.normalize('NFKC').toLowerCase()
  const tokens = new Set<string>()
  for (const ascii of norm.split(/[^a-z0-9_]+/u)) {
    if (ascii.length >= 3) tokens.add(ascii)
  }
  const hanRuns = norm.match(/[\u4e00-\u9fff]{2,}/gu) ?? []
  for (const run of hanRuns) {
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.add(run.slice(i, i + 2))
    }
  }
  return tokens
}

function inferSupportingMemoryIds(
  traitText: string,
  memories: readonly CrossSurfaceMemoryEvidence[],
): readonly string[] {
  if (memories.length === 0) return []
  const traitTokens = tokenizeOverlap(traitText)
  if (traitTokens.size === 0) return []
  const scored: { readonly id: string; readonly hits: number }[] = []
  for (const mem of memories) {
    const memTokens = tokenizeOverlap(mem.text)
    let hits = 0
    for (const token of traitTokens) {
      if (memTokens.has(token)) hits += 1
    }
    if (hits >= 2) scored.push({ id: mem.id, hits })
  }
  scored.sort((a, b) => b.hits - a.hits)
  return scored.slice(0, 2).map(entry => entry.id)
}

/** 构造跨端成长演化结构化提示词。 */
export function buildCrossSurfaceGrowthPrompt(
  store: CompanionStore,
  material: CrossSurfaceGrowthMaterial,
): string {
  const persona = store.persona()
  const existing = persona.growth.map(item => clipBoundedText(item.text, 90)).filter(Boolean)
  const memoryLines = material.memories.map(item => (
    `- [memory_id=${item.id}] (${item.isQq ? 'QQ主人记忆' : '电脑全局记忆'}) ${item.text}`
  ))
  return [
    `你是用户的 AI 搭子「${persona.name}」，基础人设：${clipBoundedText(persona.description, 420)}`,
    persona.style.custom.trim().length > 0 ? `表达风格约定：${clipBoundedText(persona.style.custom, 180)}` : '',
    existing.length > 0 ? `当前已有成长特征（请勿生成同义重复条目）：\n- ${existing.join('\n- ')}` : '当前尚无任何成长特征。',
    material.qqMessages.length > 0 ? `近期 QQ 与主人私聊互动（真实发生）：\n- ${material.qqMessages.join('\n- ')}` : '',
    memoryLines.length > 0
      ? `主人跨端全局活跃记忆（每条附带真实 memory_id，若某条成长特征源于下列记忆，必须在 evidenceMemoryIds 中填写对应的精确 memory_id）：\n${memoryLines.join('\n')}`
      : '',
    material.desktopSnippets.length > 0 ? `近期电脑桌面会话互动摘录：\n- ${material.desktopSnippets.join('\n- ')}` : '',
    '任务：基于上方跨端真实相处线索，提炼最多 3 条「搭子自身的模拟成长特征或相处规律」。',
    '严格边界：',
    '1. 只描述搭子自身的表达习惯、回应节奏、协作方式或相处默契（3–90字），严禁写成“主人/用户喜欢/偏好/住在/生病...”等客观用户事实；',
    '2. 严禁复制凭据、密钥、隐私或编造未发生的共同经历，不得与基础人设冲突；',
    '3. 若依据来自上方带 memory_id 的记忆，请务必在 evidenceMemoryIds 中填入精确 memory_id（严禁捏造不存在的 ID）；',
    '4. 若素材中没有值得沉淀的新变化或已有同义特征，请返回空数组 "traits": [] 并如实说明原因。',
    '请只输出一个合法 JSON 对象，不要包含 markdown 代码块或额外解释：',
    '{"traits":[{"text":"搭子自身的表达或相处规律(3-90字)","layer":"trait","stream":"subjective_insight","evidenceMemoryIds":["memory_id"],"weight":1}],"summary":"一句话说明本次跨端演化结果(<=80字)"}',
  ].filter(Boolean).join('\n\n')
}

/** 校验并规范化模型输出的成长候选列表与真实 `evidenceMemoryIds` 溯源绑定。 */
export function parseCrossSurfaceProposals(
  parsed: Record<string, unknown>,
  material: CrossSurfaceGrowthMaterial,
): { readonly proposals: readonly ParsedGrowthProposal[]; readonly modelSummary: string | undefined } {
  const rawTraits = Array.isArray(parsed['traits']) ? parsed['traits'] : []
  const proposals: ParsedGrowthProposal[] = []
  for (const entry of rawTraits) {
    if (proposals.length >= MAX_TRAITS_PER_EVOLUTION) break
    let rawText: unknown
    let rawLayer: unknown
    let rawStream: unknown
    let rawWeight: unknown
    let rawEvidence: unknown
    if (typeof entry === 'string') {
      rawText = entry
    } else if (isRecord(entry)) {
      rawText = entry['text']
      rawLayer = entry['layer']
      rawStream = entry['stream']
      rawWeight = entry['weight']
      rawEvidence = entry['evidenceMemoryIds']
    } else {
      continue
    }
    if (typeof rawText !== 'string') continue
    let cleanText: string
    try {
      cleanText = growthCandidate(rawText)
      checkGrowthRetention([cleanText], cleanText)
    } catch (error: unknown) {
      if (!(error instanceof Error)) throw error
      continue
    }
    const layer: GrowthNodeLayer = isValidGrowthLayer(rawLayer) ? rawLayer : 'trait'
    const stream: GrowthStreamKind = isValidGrowthStream(rawStream) ? rawStream : 'trait'
    const weight = typeof rawWeight === 'number' && Number.isFinite(rawWeight)
      ? Math.max(0.5, Math.min(3, Math.round(rawWeight * 10) / 10))
      : 1
    const citedIds = Array.isArray(rawEvidence)
      ? rawEvidence
        .filter((id): id is string => typeof id === 'string' && material.allowedMemoryIds.has(id.trim()))
        .map(id => id.trim())
      : []
    const resolvedIds = citedIds.length > 0 ? citedIds : inferSupportingMemoryIds(cleanText, material.memories)
    let evidenceMemoryIds: readonly string[] | undefined
    if (resolvedIds.length > 0) {
      try {
        evidenceMemoryIds = sanitizeEvidenceMemoryIds(resolvedIds)
      } catch (error: unknown) {
        if (!(error instanceof Error)) throw error
        evidenceMemoryIds = undefined
      }
    }
    proposals.push({
      text: cleanText,
      layer,
      stream,
      weight,
      ...pickDefined({ evidenceMemoryIds }),
    })
  }
  const rawSummary = typeof parsed['summary'] === 'string' ? clipBoundedText(parsed['summary'], 140) : ''
  let modelSummary: string | undefined
  if (rawSummary.length > 0 && isSafeRoleText([rawSummary])) {
    try {
      checkNoCredentialRetention([rawSummary])
      modelSummary = rawSummary
    } catch (error: unknown) {
      if (!(error instanceof Error)) throw error
      modelSummary = undefined
    }
  }
  return { proposals, modelSummary }
}
