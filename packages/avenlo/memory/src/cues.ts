/** 海马体 0-Token 环形线索缓冲（`avenlo-core.sqlite` `memory_cues`）；仅做本地启发式摘录与安全过滤，绝不调用模型或触碰 persona。 */
import type { StatementSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { z } from 'zod'
import { extractAssertionSnippet, refuseDeniedWrite } from './authority.ts'
import { isUserCorrectionOrDissatisfaction } from './confirmation-policy.ts'
import { openCoreDb, resolveCoreDbPath, type AvenloCoreDbService } from './core-db.ts'
import { literal as normalized, refuseSecrets } from './evolution.ts'
import { isPlainRecord, pickDefined } from './internal-helpers.ts'
import { reportMemoryUnexpectedFallback } from './ops-log.ts'
import { isSkydiveCueSession } from './sources.ts'
import type { MemoryCue, MemoryCueKind, MemoryCueStatus } from './types.ts'

/** 环形缓冲最大保留条数硬顶。 */
export const MAX_CUE_BUFFER_ITEMS = 64
/** 常规长聊未巩固线索轻提示阈值。 */
export const CUE_PROMPT_THRESHOLD = 4

/** 桌宠自由聊等无主虚拟会话的隔离前缀。 */
const PET_EPHEMERAL_SESSION_PREFIX = 'avenlo-pet:'
/** 语音通话挂断后沉淀的无主虚拟会话前缀（携带真实来源根会话 ID 以保留工作区隔离）。 */
export const VOICE_EPHEMERAL_SESSION_PREFIX = 'avenlo-pet:voice:'

/**
 * 判断会话标识是否属于桌宠自由聊等无主虚拟会话（`avenlo-pet:<petId>`）。
 * @param sessionId - 待判定的会话标识。
 * @returns 携带非空 `<petId>` 的桌宠虚拟会话返回 true。
 */
export function isPetEphemeralSession(sessionId: string): boolean {
  return sessionId.startsWith(PET_EPHEMERAL_SESSION_PREFIX) && sessionId.length > PET_EPHEMERAL_SESSION_PREFIX.length
}

/**
 * 提取语音通话隔离线索桶（`avenlo-pet:voice:<originSessionId>`）对应的原始根会话标识。
 * @param sessionId - 线索桶会话标识。
 * @returns 匹配语音来源会话时返回原始 `SessionId`，否则返回 `undefined`。
 */
export function voiceOriginSessionId(sessionId: string): SessionId | undefined {
  if (!sessionId.startsWith(VOICE_EPHEMERAL_SESSION_PREFIX)) return undefined
  const origin = sessionId.slice(VOICE_EPHEMERAL_SESSION_PREFIX.length).trim()
  return origin.length > 0 ? SessionId(origin) : undefined
}

interface CuesDocument {
  format: 1
  cues: MemoryCue[]
  dismissedAtSeq?: Record<string, number>
  compactionFlagged?: string[]
  lastDreamDay?: string
  lastDreamBySession?: Record<string, string>
  suppressedSeqs?: Record<string, number[]>
}

const emptyCuesDocument = (): CuesDocument => ({ format: 1, cues: [] })

const SAFE_NONNEG_INT = z.number().int().nonnegative().refine(Number.isSafeInteger)
const DAY_STAMP_STR = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u)
const CUE_ENTRY_SCHEMA = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  seq: SAFE_NONNEG_INT,
  snippet: z.string().min(1).refine(v => Buffer.byteLength(v, 'utf8') <= 1024),
  kind: z.enum(['preference', 'experience', 'affect', 'blocker', 'promise']),
  salience: z.number().min(0).max(1),
  at: z.string().refine(v => Number.isFinite(Date.parse(v))),
  consolidated: z.boolean(),
}).strict()

const CUES_DOCUMENT_SCHEMA = z.object({
  format: z.literal(1),
  cues: z.array(CUE_ENTRY_SCHEMA),
  dismissedAtSeq: z.record(z.string(), SAFE_NONNEG_INT).optional(),
  compactionFlagged: z.array(z.string()).optional(),
  lastDreamDay: DAY_STAMP_STR.optional(),
  lastDreamBySession: z.record(z.string(), DAY_STAMP_STR).optional(),
  suppressedSeqs: z.record(z.string(), z.array(SAFE_NONNEG_INT)).optional(),
})

/**
 * 校验 cues.json 持久边界。
 * @param value - 磁盘读取的 JSON 值。
 * @returns 已验证的环形线索文档。
 */
export function parseCuesDocument(value: unknown): CuesDocument {
  const parsed = CUES_DOCUMENT_SCHEMA.safeParse(value)
  if (!parsed.success) throw new Error('memory: invalid cues document')
  const data = parsed.data
  const suppressedSeqs = data.suppressedSeqs === undefined
    ? undefined
    : Object.fromEntries(
      Object.entries(data.suppressedSeqs)
        .map(([k, list]) => [k, [...new Set(list)].slice(-MAX_CUE_BUFFER_ITEMS)] as const)
        .filter(([, list]) => list.length > 0),
    )
  return {
    format: 1,
    cues: trimCueRing(data.cues.map(cue => ({ ...cue, sessionId: SessionId(cue.sessionId) }))),
    ...pickDefined({
      dismissedAtSeq: data.dismissedAtSeq,
      compactionFlagged: data.compactionFlagged === undefined ? undefined : [...new Set(data.compactionFlagged)],
      lastDreamDay: data.lastDreamDay,
      lastDreamBySession: data.lastDreamBySession,
      suppressedSeqs: suppressedSeqs !== undefined && Object.keys(suppressedSeqs).length > 0 ? suppressedSeqs : undefined,
    }),
  }
}

function trimCueRing(cues: readonly MemoryCue[]): MemoryCue[] {
  if (cues.length <= MAX_CUE_BUFFER_ITEMS) return [...cues]
  const next = [...cues]
  while (next.length > MAX_CUE_BUFFER_ITEMS) {
    const consolidatedIdx = next.findIndex(item => item.consolidated)
    if (consolidatedIdx >= 0) {
      next.splice(consolidatedIdx, 1)
      continue
    }
    // 多会话共享 64 条环形槽位时优先从超出每会话保底配额（8 条）的噪声会话中淘汰最低显著度线索，防止单会话饥饿他会话。
    const perSessionCounts = new Map<string, number>()
    for (const item of next) {
      perSessionCounts.set(item.sessionId, (perSessionCounts.get(item.sessionId) ?? 0) + 1)
    }
    const overQuotaExists = [...perSessionCounts.values()].some(count => count > 8)
    let evictIdx = -1
    for (let i = 0; i < next.length; i += 1) {
      const candidate = next[i]
      if (candidate === undefined) continue
      if (overQuotaExists && (perSessionCounts.get(candidate.sessionId) ?? 0) <= 8) continue
      if (evictIdx === -1) {
        evictIdx = i
        continue
      }
      const current = next[evictIdx]
      if (current !== undefined && candidate.salience < current.salience) {
        evictIdx = i
      }
    }
    next.splice(evictIdx === -1 ? 0 : evictIdx, 1)
  }
  return next
}

const CUE_PROMISE_RE = new RegExp(
  '约定|答应|下次一起|明天继续|周末一起|回头我们|下次接着|待续|明天再聊|下次再看|'
  + String.raw`\b(?:promise|let's continue|continue tomorrow|next time together|talk tomorrow|to be continued)\b`,
  'iu',
)
const CUE_PREFERENCE_RE = new RegExp(
  '喜欢|讨厌|偏好|习惯|忌口|过敏|不吃|不喝|常用|惯用|爱喝|爱吃|以后叫我|称呼我|我住在|我在做|'
  + '(?:我|本人)(?:的|患有|得了|目前|平时|生日|老家|收入|工作)|'
  + '没学过|没接触过|不太熟|不熟悉|(?<![a-z])不熟|零基础|初学|刚入门|'
  + '熟悉[^，。；;\r\n]{1,20}(?:但|不过|就是|不太|不熟|没学过)|'
  + '讲得?(?:再)?通俗(?:一点|点|些)|通俗(?:一点|点|些)讲|'
  + '少(?:贴|写|讲|放)(?:点|一些)?公式|多(?:举|给|讲|看)(?:点|些|几个)?例子|'
  + '先看(?:代码|例子)再看公式|先讲原理再看代码|别(?:讲|写)太抽象|用类比(?:讲|解释)|'
  + String.raw`\b(?:i\s+(?:prefer|like|love|hate|dislike|usually|always\s+use|am\s+allergic\s+to|live\s+in|work\s+as|work\s+in|haven't\s+learned)|`
  + String.raw`i(?:'m|\s+am)\s+(?:new\s+to|not\s+familiar\s+with)|`
  + String.raw`more\s+examples|less\s+(?:math|formulas?)|explain\s+(?:simply|intuitively)|`
  + String.raw`my\s+(?:favorite|preference|habit|allergy|birthday|hometown|editor|ide|timezone)|call\s+me)\b`,
  'iu',
)
const CUE_BLOCKER_RE = new RegExp(
  '卡住|卡在|一直报错|没跑通|死锁|搞不定|踩坑|没想通|总是失败|排查不出|'
  + String.raw`\b(?:stuck\s+(?:on|at)|keeps?\s+failing|erroring|deadlock|can't\s+figure\s+out|blocked\s+by|hit\s+a\s+snag|failing\s+to)\b`,
  'iu',
)
const CUE_EXPERIENCE_RE = new RegExp(
  '一起做|终于跑通|终于修好|搞定了|上线了|我们完成了|搭好了|重构完|'
  + '终于(?:搞懂|弄懂|明白|理解|想通|理顺)了?|豁然开朗|理顺了|想通了|搞懂了|弄懂了|彻底懂了|原来是这样|'
  + '(?<!没|还没|未)跑通了|调通了|打通了|'
  + String.raw`\b(?:finally\s+(?:worked|fixed|passing|shipped|understood|got\s+it|clicked|makes\s+sense)|`
  + String.raw`we\s+(?:finished|built|shipped|completed|refactored)|`
  + String.raw`it\s+(?:finally\s+)?clicked|makes\s+sense\s+now|figured\s+it\s+out|got\s+it\s+working)\b`,
  'iu',
)
const CUE_AFFECT_RE = new RegExp(
  '好累|困死|又熬夜|太开心|太棒了|崩溃|焦虑|松了口气|顿悟了|'
  + String.raw`\b(?:exhausted|so\s+tired|sleepy|stayed\s+up\s+late|so\s+happy|awesome|overwhelmed|anxious|relieved|aha\s+moment)\b`,
  'iu',
)

/**
 * 0-Token 判定单条用户文本是否携带值得入缓冲的情境线索，并校验密钥与假言阻断。
 * @param rawText - 用户原始输入或已核实 ASR 文本。
 * @returns 命中时返回分类、显著度与脱敏短片段，否则返回 undefined。
 */
export function classifyUserCue(rawText: string): { kind: MemoryCueKind; salience: number; snippet: string } | undefined {
  try {
    refuseSecrets(rawText)
    refuseDeniedWrite(rawText)
  } catch (blocked) {
    // 含密钥或明确“别记/取消记忆”的输入不进入线索缓冲。
    reportMemoryUnexpectedFallback('classifyUserCue input rejected', blocked, 'policy')
    return undefined
  }
  const snippet = extractAssertionSnippet(rawText)
  if (snippet.length < 3) return undefined
  try {
    refuseSecrets(snippet)
  } catch (secretInSnippet) {
    // 二次校验短片段，确保绝不落盘任何敏感凭据。
    reportMemoryUnexpectedFallback('classifyUserCue snippet rejected', secretInSnippet, 'policy')
    return undefined
  }

  if (isUserCorrectionOrDissatisfaction(snippet)) return { kind: 'preference', salience: 0.90, snippet }
  if (snippet.length < 4) return undefined
  if (CUE_PROMISE_RE.test(snippet)) return { kind: 'promise', salience: 0.88, snippet }
  if (CUE_PREFERENCE_RE.test(snippet)) return { kind: 'preference', salience: 0.85, snippet }
  if (CUE_BLOCKER_RE.test(snippet)) return { kind: 'blocker', salience: 0.78, snippet }
  if (CUE_EXPERIENCE_RE.test(snippet)) return { kind: 'experience', salience: 0.80, snippet }
  if (CUE_AFFECT_RE.test(snippet)) return { kind: 'affect', salience: 0.70, snippet }
  return undefined
}

function extractSemanticFileStem(rawPath: unknown): string | undefined {
  if (typeof rawPath !== 'string') return undefined
  const normalizedPath = rawPath.replaceAll('\\', '/').trim()
  if (normalizedPath.length === 0) return undefined
  const baseName = normalizedPath.split('/').filter(Boolean).pop()
  if (baseName === undefined || baseName.length === 0) return undefined
  const withoutExt = baseName.replace(/\.graph\.json$/iu, '').replace(/\.[^.]+$/u, '').trim()
  return withoutExt.length > 0 ? withoutExt : undefined
}

function isGenericGlobPattern(pattern: string): boolean {
  const trimmed = pattern.trim()
  if (trimmed.length === 0) return true
  return trimmed.replace(/[*?./\\]/gu, '').length === 0
}

function extractGraphWriteTitle(parsed: Record<string, unknown>): string | undefined {
  const rawJson = parsed['json']
  let graphDoc: Record<string, unknown> | undefined
  if (typeof rawJson === 'string') {
    try {
      const candidate: unknown = JSON.parse(rawJson)
      if (isPlainRecord(candidate)) graphDoc = candidate
    } catch (error) {
      // 忽略损坏或不完整的图 JSON，回退至 path 语义文件名。
      reportMemoryUnexpectedFallback('extractGraphWriteTitle JSON fallback', error, 'json')
    }
  } else if (isPlainRecord(rawJson)) {
    graphDoc = rawJson
  }
  const graphName = graphDoc?.['name']
  if (typeof graphName === 'string' && graphName.trim().length > 0) {
    return graphName
  }
  return extractSemanticFileStem(parsed['path'])
}

function extractGraphPatchTitle(parsed: Record<string, unknown>): string | undefined {
  const rawOps = parsed['ops']
  if (Array.isArray(rawOps)) {
    const ops: readonly unknown[] = rawOps
    for (let i = ops.length - 1; i >= 0; i -= 1) {
      const opItem = ops[i]
      if (isPlainRecord(opItem) && opItem['op'] === 'set_meta') {
        const metaName = opItem['name']
        if (typeof metaName === 'string' && metaName.trim().length > 0) {
          return metaName
        }
      }
    }
  }
  return extractSemanticFileStem(parsed['path'])
}

function extractPracticeBoundaryTitle(parsed: Record<string, unknown>): string | undefined {
  if (parsed['action'] !== 'protect') return undefined
  const note = parsed['note']
  if (typeof note === 'string' && note.replace(/\s+/gu, ' ').trim().length >= 2) {
    return note
  }
  const globs = parsed['protectedGlobs']
  if (Array.isArray(globs)) {
    for (const item of globs) {
      if (typeof item === 'string' && !isGenericGlobPattern(item)) {
        return item
      }
    }
  }
  return undefined
}

/**
 * 0-Token 从根会话协作工具调用摘录共同经历线索（仅限图共编与互动实验台等显式共创工具）。
 * @param toolName - 工具名称。
 * @param rawArgs - 原始 JSON 参数文本或对象。
 * @returns 命中安全共创事件时返回线索描述，否则返回 undefined。
 */
export function classifyToolCollaborationCue(
  toolName: string,
  rawArgs: unknown,
): { kind: MemoryCueKind; salience: number; snippet: string } | undefined {
  if (!/^avenlo_(?:graph|explain|practice)_/u.test(toolName)) return undefined
  let parsed: Record<string, unknown> | undefined
  if (typeof rawArgs === 'string') {
    try {
      const candidate: unknown = JSON.parse(rawArgs)
      if (isPlainRecord(candidate)) parsed = candidate
    } catch (invalidJson) {
      // 忽略流中未完整或非对象的工具参数。
      reportMemoryUnexpectedFallback('classifyToolCollaborationCue args parse skipped', invalidJson, 'json')
      return undefined
    }
  } else if (isPlainRecord(rawArgs)) {
    parsed = rawArgs
  }
  if (parsed === undefined) return undefined

  let titleCandidate: unknown
  if (toolName === 'avenlo_graph_write') {
    titleCandidate = extractGraphWriteTitle(parsed)
  } else if (toolName === 'avenlo_graph_patch') {
    titleCandidate = extractGraphPatchTitle(parsed)
  } else if (toolName === 'avenlo_practice_boundary') {
    titleCandidate = extractPracticeBoundaryTitle(parsed)
  } else {
    titleCandidate = parsed['title'] ?? parsed['topic'] ?? parsed['summary']
  }

  if (typeof titleCandidate !== 'string') return undefined
  const cleanTitle = titleCandidate.replace(/\s+/gu, ' ').trim().slice(0, 80)
  if (cleanTitle.length < 2) return undefined
  const label = toolName.startsWith('avenlo_graph_')
    ? `一起共编了知识图：${cleanTitle}`
    : toolName.startsWith('avenlo_explain_')
      ? `一起用交互实验台探索了：${cleanTitle}`
      : `一起练习实践了：${cleanTitle}`
  try {
    refuseSecrets(label)
  } catch (secretLabel) {
    // 含凭据字样的标题直接丢弃。
    reportMemoryUnexpectedFallback('classifyToolCollaborationCue label rejected', secretLabel, 'policy')
    return undefined
  }
  return { kind: 'experience', salience: 0.74, snippet: label }
}

interface QueuedCueMutation {
  readonly run: (document: CuesDocument) => unknown
  readonly signal?: AbortSignal
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  settled: boolean
  inLock: boolean
}

/**
 * 管理 `avenlo-core.sqlite` `memory_cues` 表的有界进程内与跨进程事务缓冲（支持高频事件单飞合并落盘）。
 */
function readCuesRevFromStmt(prepare: (sql: string) => StatementSync): number {
  const row = prepare("SELECT value FROM memory_meta WHERE key = 'cues_rev'").get() as { value?: string } | undefined
  const n = typeof row?.value === 'string' ? Number(row.value) : 0
  return Number.isSafeInteger(n) && n >= 0 ? n : 0
}

function loadCuesDocFromStmt(prepare: (sql: string) => StatementSync): { readonly doc: CuesDocument; readonly rev: number } {
  if (prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_cues'").get() === undefined) {
    return { doc: emptyCuesDocument(), rev: 0 }
  }
  const cueRows = prepare('SELECT payload_json FROM memory_cues ORDER BY rowid ASC').all() as { payload_json: string }[]
  const metaRow = prepare("SELECT value FROM memory_meta WHERE key = 'cues_meta'").get() as { value?: string } | undefined
  const cues: unknown[] = []
  for (const row of cueRows) {
    try { cues.push(JSON.parse(row.payload_json)) } catch (error) { reportMemoryUnexpectedFallback('loadCuesDocFromStmt cue parse skipped', error, 'json') }
  }
  let metaObj: Record<string, unknown> = {}
  if (typeof metaRow?.value === 'string') {
    try { const parsed: unknown = JSON.parse(metaRow.value); if (isPlainRecord(parsed)) metaObj = parsed } catch (error) { reportMemoryUnexpectedFallback('loadCuesDocFromStmt meta parse skipped', error, 'json') }
  }
  return { doc: parseCuesDocument({ format: 1, ...metaObj, cues }), rev: readCuesRevFromStmt(prepare) }
}

function saveCuesDocInTx(prepare: (sql: string) => StatementSync, before: CuesDocument, next: CuesDocument): number {
  const beforeById = new Map(before.cues.map(c => [c.id, c] as const))
  const nextIds = new Set<string>()
  const upsertCue = prepare(
    'INSERT INTO memory_cues (id, session_id, created_at, payload_json) VALUES (?, ?, ?, ?) '
    + 'ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, created_at = excluded.created_at, payload_json = excluded.payload_json',
  )
  for (const cue of next.cues) {
    nextIds.add(cue.id)
    const prev = beforeById.get(cue.id)
    if (prev === undefined || !isDeepStrictEqual(prev, cue)) upsertCue.run(cue.id, String(cue.sessionId), cue.at, JSON.stringify(cue))
  }
  const delCue = prepare('DELETE FROM memory_cues WHERE id = ?')
  for (const prevId of beforeById.keys()) if (!nextIds.has(prevId)) delCue.run(prevId)
  const metaPayload = pickDefined({
    dismissedAtSeq: next.dismissedAtSeq, compactionFlagged: next.compactionFlagged,
    lastDreamDay: next.lastDreamDay, lastDreamBySession: next.lastDreamBySession, suppressedSeqs: next.suppressedSeqs,
  })
  prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('cues_meta', ?)").run(JSON.stringify(metaPayload))
  const nextRev = readCuesRevFromStmt(prepare) + 1
  prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('cues_rev', ?)").run(String(nextRev))
  return nextRev
}

export class CueBuffer {
  private flushTask: Promise<void> = Promise.resolve()
  private flushing = false
  private readonly queue: QueuedCueMutation[] = []
  private readonly coreDb: AvenloCoreDbService
  private readonly lifetime = new AbortController()
  private committedDoc: CuesDocument
  private lastDiskRev: number
  private cueRevision = 0

  private constructor(
    coreDb: AvenloCoreDbService,
    private doc: CuesDocument,
    lastDiskRev: number,
    private readonly onChanged?: () => void,
    private readonly ownsCoreDb = false,
  ) {
    this.coreDb = coreDb
    this.committedDoc = structuredClone(doc)
    this.lastDiskRev = lastDiskRev
  }

  /** 跨进程只读新鲜度探测：当本实例无挂起写且 `memory_meta.cues_rev` 变动时同步重载快照。 */
  private syncIfStaleOnDiskSync(): void {
    if (this.flushing || this.queue.length > 0 || this.lifetime.signal.aborted) return
    const diskRev = this.coreDb.withRead((_db, prepare) => {
      const hasMeta = prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'").get()
      return hasMeta === undefined ? 0 : readCuesRevFromStmt(prepare)
    }, -1)
    if (diskRev < 0 || diskRev === this.lastDiskRev) return
    try {
      const loaded = this.coreDb.withRead((_db, prepare) => loadCuesDocFromStmt(prepare), undefined)
      if (loaded === undefined) return
      this.committedDoc = loaded.doc
      this.lastDiskRev = loaded.rev
      this.rebuildPreview()
    } catch (error) {
      reportMemoryUnexpectedFallback('cue syncIfStaleOnDiskSync read failed', error, 'fs-or-json')
    }
  }

  private rebuildPreview(): void {
    const preview = structuredClone(this.committedDoc)
    for (const item of this.queue) {
      if (item.signal?.aborted === true) continue
      try {
        item.run(preview)
      } catch (error) {
        reportMemoryUnexpectedFallback('cue rebuildPreview skipped failed mutation', error, 'policy')
      }
    }
    preview.cues = trimCueRing(preview.cues)
    this.doc = preview
    this.cueRevision += 1
  }

  /**
   * 打开 `avenlo-core.sqlite` 内的 `memory_cues` 缓冲；首次缺失仅在内存建立空缓冲，不提前落盘。
   * @param dirOrDbPath - 记忆存储目录或 `avenlo-core.sqlite` 路径。
   * @param onChanged - 可选的线索状态变更通知。
   * @param coreDb - 可选复用的共享核心数据库服务实例。
   * @returns 已校验的环形线索缓冲实例。
   */
  static open(dirOrDbPath: string, onChanged?: () => void, coreDb?: AvenloCoreDbService): Promise<CueBuffer> {
    const db = coreDb ?? openCoreDb(resolveCoreDbPath(dirOrDbPath))
    const loaded = db.withRead((_conn, prepare) => loadCuesDocFromStmt(prepare), { doc: emptyCuesDocument(), rev: 0 })
    return Promise.resolve(new CueBuffer(db, loaded.doc, loaded.rev, onChanged, coreDb === undefined))
  }

  private mutate<T>(change: (document: CuesDocument) => T, signal?: AbortSignal): Promise<T> {
    try {
      this.lifetime.signal.throwIfAborted()
      signal?.throwIfAborted()
      const preview = structuredClone(this.doc)
      change(preview)
      preview.cues = trimCueRing(preview.cues)
      this.doc = preview
      this.cueRevision += 1
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }

    return new Promise<T>((resolve, reject) => {
      let cleanupAbort = (): void => {}
      const item: QueuedCueMutation = {
        run: document => change(document),
        ...pickDefined({ signal }),
        settled: false,
        inLock: false,
        resolve: (value) => {
          if (item.settled) return
          item.settled = true
          cleanupAbort()
          resolve(value as T)
        },
        reject: (reason) => {
          if (item.settled) return
          item.settled = true
          cleanupAbort()
          reject(reason instanceof Error ? reason : new Error(String(reason)))
        },
      }
      if (signal !== undefined) {
        const onAbort = (): void => {
          if (item.settled || item.inLock) return
          const reason: unknown = signal.reason
          item.reject(reason instanceof Error ? reason : new Error('memory: cue mutation aborted'))
          this.rebuildPreview()
        }
        signal.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => { signal.removeEventListener('abort', onAbort) }
      }
      this.queue.push(item)
      this.scheduleFlush()
    })
  }

  private scheduleFlush(): void {
    if (this.flushing || this.queue.length === 0) return
    this.flushing = true
    const nextFlush = this.flushTask.then(() => { this.drainQueue() })
    this.flushTask = nextFlush.finally(() => {
      this.flushing = false
      if (this.queue.length > 0) {
        this.scheduleFlush()
      }
    })
  }

  private drainQueue(): void {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0)
      if (this.lifetime.signal.aborted) {
        this.rebuildPreview()
        const reason: unknown = this.lifetime.signal.reason
        const error = reason instanceof Error ? reason : new Error('memory: cue buffer closed')
        for (const item of batch) item.reject(error)
        continue
      }
      if (batch.every(item => item.signal?.aborted === true)) {
        this.rebuildPreview()
        for (const item of batch) {
          const reason: unknown = item.signal?.reason
          item.reject(reason instanceof Error ? reason : new Error('memory: cue mutation aborted'))
        }
        continue
      }
      const outcomes: { item: QueuedCueMutation; value?: unknown; error?: unknown }[] = []
      const commitState = { changed: false }
      try {
        const txResult = this.coreDb.withImmediateTx((_db, prepare) => {
          for (const item of batch) {
            if (item.signal?.aborted !== true) item.inLock = true
          }
          const loaded = loadCuesDocFromStmt(prepare)
          const before = structuredClone(loaded.doc)
          let working = loaded.doc
          for (const item of batch) {
            if (item.signal?.aborted === true) {
              const reason: unknown = item.signal.reason
              outcomes.push({
                item,
                error: reason instanceof Error ? reason : new Error('memory: cue mutation aborted'),
              })
              continue
            }
            const draft = structuredClone(working)
            try {
              const val = item.run(draft)
              const clonedVal = structuredClone(val)
              working = draft
              outcomes.push({ item, value: clonedVal })
            } catch (runError) {
              outcomes.push({ item, error: runError })
            }
          }
          working.cues = trimCueRing(working.cues)
          if (isDeepStrictEqual(before, working)) {
            return { doc: structuredClone(working), rev: loaded.rev, changed: false }
          }
          const nextRev = saveCuesDocInTx(prepare, before, working)
          return { doc: structuredClone(working), rev: nextRev, changed: true }
        })
        this.committedDoc = txResult.doc
        this.lastDiskRev = txResult.rev
        this.rebuildPreview()
        commitState.changed = txResult.changed
      } catch (ioError) {
        try {
          const recovered = this.coreDb.withRead((_db, prepare) => loadCuesDocFromStmt(prepare), undefined)
          if (recovered !== undefined) {
            this.committedDoc = structuredClone(recovered.doc)
            this.lastDiskRev = recovered.rev
          }
        } catch (recoveryError) {
          reportMemoryUnexpectedFallback('cue flush disk recovery read failed', recoveryError, 'fs-or-json')
        }
        this.rebuildPreview()
        for (const item of batch) {
          if (item.settled) continue
          if (item.signal?.aborted === true) {
            const reason: unknown = item.signal.reason
            item.reject(reason instanceof Error ? reason : new Error('memory: cue mutation aborted'))
          } else {
            item.reject(ioError)
          }
        }
        continue
      }
      if (commitState.changed) {
        try {
          this.onChanged?.()
        } catch (listenerError) {
          reportMemoryUnexpectedFallback('cue onChanged listener failed after commit', listenerError)
        }
      }
      for (const entry of outcomes) {
        if ('error' in entry && entry.error !== undefined) entry.item.reject(entry.error)
        else entry.item.resolve(entry.value)
      }
    }
  }

  private recordSuppressedSeq(document: CuesDocument, sessionId: string, seq: number): void {
    if (!Number.isSafeInteger(seq) || seq < 0) return
    const nextMap: Record<string, number[]> = { ...(document.suppressedSeqs ?? {}) }
    const existing = nextMap[sessionId] ?? []
    if (!existing.includes(seq)) nextMap[sessionId] = [...existing, seq].slice(-MAX_CUE_BUFFER_ITEMS)
    const entries = Object.entries(nextMap)
    document.suppressedSeqs = entries.length > MAX_CUE_BUFFER_ITEMS
      ? Object.fromEntries(entries.slice(-MAX_CUE_BUFFER_ITEMS)) : nextMap
  }

  private retractLatestUnconsolidated(document: CuesDocument, sessionId: SessionId): void {
    let targetIndex = -1, maxSeq = -1
    for (let i = 0; i < document.cues.length; i += 1) {
      const cue = document.cues[i]
      if (cue !== undefined && cue.sessionId === sessionId && !cue.consolidated && cue.seq >= maxSeq) {
        maxSeq = cue.seq; targetIndex = i
      }
    }
    if (targetIndex >= 0) {
      const [removed] = document.cues.splice(targetIndex, 1)
      if (removed !== undefined) this.recordSuppressedSeq(document, sessionId, removed.seq)
    }
  }

  private isDeniedWrite(text: string, tag: string): boolean {
    try { refuseDeniedWrite(text); return false } catch (denied) {
      reportMemoryUnexpectedFallback(tag, denied, 'policy')
      return true
    }
  }

  private retractPendingIfAny(sessionId: SessionId, signal?: AbortSignal): Promise<void> {
    if (!this.doc.cues.some(cue => cue.sessionId === sessionId && !cue.consolidated)) return Promise.resolve()
    return this.mutate((document) => { this.retractLatestUnconsolidated(document, sessionId) }, signal)
  }

  private stripCompactionFlag(document: CuesDocument, sessionId: string): void {
    if (document.compactionFlagged === undefined) return
    const remaining = document.compactionFlagged.filter(id => id !== sessionId)
    if (remaining.length > 0) document.compactionFlagged = remaining
    else delete document.compactionFlagged
  }

  /** 处理根会话真人或已核实 ASR 消息：若为“不要记/取消记忆”则撤回最后一条未巩固线索，否则按 0-Token 规则入环。 */
  async recordUserMessage(sessionId: SessionId, seq: number, text: string, signal?: AbortSignal): Promise<MemoryCue | undefined> {
    if (isSkydiveCueSession(sessionId)) return undefined
    if (this.isDeniedWrite(text, 'recordUserMessage denied-write retraction')) {
      await this.retractPendingIfAny(sessionId, signal)
      return undefined
    }
    const classified = classifyUserCue(text)
    if (classified === undefined) return undefined
    return this.appendCue({ sessionId, seq, ...classified }, signal)
  }

  /** 0-Token 记录桌宠自由聊等无主会话消息的情境线索至 cues.json（隔离归入 `avenlo-pet:<petId>`）。 */
  async recordEphemeralCue(
    payload: {
      readonly petId: string
      readonly userText: string
      readonly replyText?: string
      readonly sessionId?: string
      readonly at?: number
    },
    signal?: AbortSignal,
  ): Promise<MemoryCue | undefined> {
    const cleanPetId = typeof payload.petId === 'string' ? payload.petId.trim() : ''
    const cleanUserText = typeof payload.userText === 'string' ? payload.userText.trim() : ''
    if (cleanPetId.length === 0 || cleanUserText.length === 0) return undefined
    const cleanOriginSession = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
    const sessionId = cleanPetId === 'voice' && cleanOriginSession.length > 0
      ? SessionId(`${VOICE_EPHEMERAL_SESSION_PREFIX}${cleanOriginSession}`)
      : SessionId(`avenlo-pet:${cleanPetId}`)
    if (isSkydiveCueSession(cleanOriginSession) || isSkydiveCueSession(sessionId)) return undefined
    if (this.isDeniedWrite(cleanUserText, 'recordEphemeralCue denied-write retraction')) {
      await this.retractPendingIfAny(sessionId, signal)
      return undefined
    }
    const classified = classifyUserCue(cleanUserText)
    if (classified === undefined) return undefined
    const cueId = randomUUID()
    const atIso = payload.at !== undefined && Number.isFinite(payload.at) ? new Date(payload.at).toISOString() : new Date().toISOString()
    return this.mutate((document) => {
      const normSnippet = normalized(classified.snippet)
      if (document.cues.some(item => item.sessionId === sessionId && !item.consolidated && normalized(item.snippet) === normSnippet)) {
        return undefined
      }
      const maxCueSeq = document.cues.reduce((max, item) => (item.sessionId === sessionId ? Math.max(max, item.seq) : max), -1)
      const maxSuppressedSeq = (document.suppressedSeqs?.[sessionId] ?? []).reduce((max, seq) => Math.max(max, seq), -1)
      const cue: MemoryCue = {
        id: cueId, sessionId, seq: Math.max(maxCueSeq, maxSuppressedSeq) + 1, ...classified, at: atIso, consolidated: false,
      }
      document.cues.push(cue)
      return cue
    }, signal)
  }

  /** 记录根会话协作工具事件线索。 */
  async recordToolCollaboration(
    sessionId: SessionId, seq: number, toolName: string, rawArgs: unknown, signal?: AbortSignal,
  ): Promise<MemoryCue | undefined> {
    if (isSkydiveCueSession(sessionId)) return undefined
    const classified = classifyToolCollaborationCue(toolName, rawArgs)
    return classified === undefined ? undefined : this.appendCue({ sessionId, seq, ...classified }, signal)
  }

  private appendCue(
    input: { sessionId: SessionId; seq: number; snippet: string; kind: MemoryCueKind; salience: number },
    signal?: AbortSignal,
  ): Promise<MemoryCue | undefined> {
    const cueId = randomUUID()
    const atIso = new Date().toISOString()
    return this.mutate((document) => {
      if (document.suppressedSeqs?.[input.sessionId]?.includes(input.seq) === true) return undefined
      const normSnippet = normalized(input.snippet)
      const duplicate = document.cues.find(
        item => item.sessionId === input.sessionId
          && (item.seq === input.seq || (!item.consolidated && normalized(item.snippet) === normSnippet)),
      )
      if (duplicate !== undefined) return undefined
      const cue: MemoryCue = {
        id: cueId,
        sessionId: input.sessionId,
        seq: input.seq,
        snippet: input.snippet,
        kind: input.kind,
        salience: input.salience,
        at: atIso,
        consolidated: false,
      }
      document.cues.push(cue)
      return cue
    }, signal)
  }

  /** 在长对话触发 compaction/summary 时检查被折叠序号是否覆盖未巩固线索，满足条件时标记轻提示。 */
  async noteCompactionSummary(sessionId: SessionId, shadowedSeqs: readonly number[], signal?: AbortSignal): Promise<void> {
    this.syncIfStaleOnDiskSync()
    const shadowed = new Set(shadowedSeqs)
    const hasRelevant = this.doc.cues.some(c => c.sessionId === sessionId && !c.consolidated && shadowed.has(c.seq))
    const unconsolidatedCount = this.doc.cues.filter(c => c.sessionId === sessionId && !c.consolidated).length
    if (!hasRelevant && unconsolidatedCount < CUE_PROMPT_THRESHOLD) return
    await this.mutate((document) => {
      document.compactionFlagged = [...new Set([...(document.compactionFlagged ?? []), sessionId])]
    }, signal)
  }

  /** 列出当前未巩固的线索副本。 */
  listUnconsolidated(sessionId?: SessionId): MemoryCue[] {
    this.syncIfStaleOnDiskSync()
    return structuredClone(this.doc.cues.filter(c => !c.consolidated && (sessionId === undefined || c.sessionId === sessionId)))
  }
  /** 读取全部线索副本（含已巩固状态）。 */
  allCues(): MemoryCue[] {
    this.syncIfStaleOnDiskSync()
    return structuredClone(this.doc.cues)
  }

  /** 计算指定会话或全局的未巩固线索计数、是否应展示整理提示及最近一次睡前做梦日期。 */
  getStatus(sessionId?: string): MemoryCueStatus {
    this.syncIfStaleOnDiskSync()
    const cleanSession = typeof sessionId === 'string' && sessionId.trim().length > 0 ? sessionId.trim() : undefined
    const unconsolidated = this.doc.cues.filter(
      c => !c.consolidated && (cleanSession !== undefined ? c.sessionId === cleanSession : !isPetEphemeralSession(c.sessionId)),
    )
    const count = unconsolidated.length
    let hasUndismissedCue = false
    if (cleanSession !== undefined) {
      const maxSeq = unconsolidated.reduce((acc, item) => Math.max(acc, item.seq), -1)
      hasUndismissedCue = maxSeq > (this.doc.dismissedAtSeq?.[cleanSession] ?? -1)
    } else {
      const sessionMaxSeqs = new Map<string, number>()
      for (const cue of unconsolidated) {
        if (cue.seq > (sessionMaxSeqs.get(cue.sessionId) ?? -1)) sessionMaxSeqs.set(cue.sessionId, cue.seq)
      }
      const fallbackGlobalDismissed = this.doc.dismissedAtSeq?.['*'] ?? -1
      for (const [sid, seq] of sessionMaxSeqs) {
        if (seq > (this.doc.dismissedAtSeq?.[sid] ?? fallbackGlobalDismissed)) { hasUndismissedCue = true; break }
      }
    }
    const compactionFlagged = cleanSession !== undefined
      ? (this.doc.compactionFlagged?.includes(cleanSession) ?? false) : (this.doc.compactionFlagged?.length ?? 0) > 0
    const lastDreamDay = cleanSession !== undefined ? this.doc.lastDreamBySession?.[cleanSession] : this.doc.lastDreamDay
    return {
      count,
      shouldPrompt: count > 0 && hasUndismissedCue && (count >= CUE_PROMPT_THRESHOLD || compactionFlagged),
      ...pickDefined({ lastDreamDay }),
    }
  }

  /** 用户关闭本次记忆整理轻提示；仅抑制至当前最大线索序号，后续产生新线索仍可重新提示。 */
  async dismissPrompt(sessionId?: string, signal?: AbortSignal): Promise<void> {
    const cleanSession = typeof sessionId === 'string' && sessionId.trim().length > 0 ? sessionId.trim() : undefined
    await this.mutate((document) => {
      if (cleanSession !== undefined) {
        const maxSeq = document.cues
          .filter(c => !c.consolidated && c.sessionId === cleanSession)
          .reduce((acc, item) => Math.max(acc, item.seq), 0)
        document.dismissedAtSeq = { ...(document.dismissedAtSeq ?? {}), [cleanSession]: maxSeq }
        this.stripCompactionFlag(document, cleanSession)
        return
      }
      const sessionMaxSeqs = new Map<string, number>()
      for (const cue of document.cues) {
        if (!cue.consolidated && !isPetEphemeralSession(cue.sessionId) && cue.seq > (sessionMaxSeqs.get(cue.sessionId) ?? 0)) {
          sessionMaxSeqs.set(cue.sessionId, cue.seq)
        }
      }
      const nextDismissed: Record<string, number> = { ...(document.dismissedAtSeq ?? {}) }
      delete nextDismissed['*']
      for (const [sid, maxSeq] of sessionMaxSeqs) nextDismissed[sid] = Math.max(nextDismissed[sid] ?? -1, maxSeq)
      document.dismissedAtSeq = nextDismissed
      delete document.compactionFlagged
    }, signal)
  }

  /** 将已完成巩固提取的线索标记为已巩固，并可选记录睡前做梦日期。 */
  async markConsolidated(
    cueIds: readonly string[], options?: { sessionId?: string; dreamDay?: string }, signal?: AbortSignal,
  ): Promise<void> {
    const idSet = new Set(cueIds)
    await this.mutate((document) => {
      for (const cue of document.cues) if (idSet.has(cue.id)) (cue as { consolidated: boolean }).consolidated = true
      if (options?.dreamDay !== undefined && /^\d{4}-\d{2}-\d{2}$/u.test(options.dreamDay)) {
        document.lastDreamDay = options.dreamDay
        const cleanSession = typeof options.sessionId === 'string' && options.sessionId.trim().length > 0
          ? options.sessionId.trim() : undefined
        if (cleanSession !== undefined) {
          document.lastDreamBySession = { ...(document.lastDreamBySession ?? {}), [cleanSession]: options.dreamDay }
        }
      }
      if (options?.sessionId !== undefined) this.stripCompactionFlag(document, options.sessionId)
    }, signal)
  }

  /** 检查指定会话与序号是否已被用户撤回或遗忘抑制，防止后续后台巩固复活。 */
  isSeqSuppressed(sessionId: string, seq: number): boolean {
    this.syncIfStaleOnDiskSync()
    return this.doc.suppressedSeqs?.[sessionId]?.includes(seq) === true
  }

  /** 列出当前存在未巩固线索的桌宠隔离虚拟会话标识（`avenlo-pet:<petId>`）。 */
  listPendingPetSessionIds(): string[] {
    this.syncIfStaleOnDiskSync()
    return [...new Set(this.doc.cues.filter(c => !c.consolidated && isPetEphemeralSession(c.sessionId)).map(c => c.sessionId))]
  }

  /** 在记忆被忘记或撤回时同步剔除同源或同文本的未巩固/已巩固线索，并登记防复活序号抑制。 */
  async purgeMatching(shouldRemove: (cue: MemoryCue) => boolean, signal?: AbortSignal): Promise<void> {
    await this.mutate((document) => {
      const kept: MemoryCue[] = []
      for (const cue of document.cues) {
        if (shouldRemove(cue)) this.recordSuppressedSeq(document, cue.sessionId, cue.seq)
        else kept.push(cue)
      }
      document.cues = kept
    }, signal)
  }

  /** 读取当前线索缓冲的单调递增修订号（无挂起写时自动同步探测跨进程磁盘变更）。 */
  getRevision(): number {
    this.syncIfStaleOnDiskSync()
    return this.cueRevision
  }
  /** 等待挂起的线索落盘任务完成。 */
  async idle(): Promise<void> { while (this.flushing || this.queue.length > 0) await this.flushTask }
  /** 终止挂起队列、触发缓冲级生命周期取消信号并释放自建数据库句柄。 */
  close(): void { this.lifetime.abort(new Error('memory: cue buffer closed')); if (this.ownsCoreDb) this.coreDb.close() }
}
