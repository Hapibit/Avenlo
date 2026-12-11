/** 海马体 0-Token 环形线索缓冲（cues.json）；仅做本地启发式摘录与安全过滤，绝不调用模型或触碰 persona.json。 */
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { extractAssertionSnippet, refuseDeniedWrite } from './authority.ts'
import { isUserCorrectionOrDissatisfaction } from './confirmation-policy.ts'
import { readDocument } from './durable.ts'
import { literal as normalized, refuseSecrets } from './evolution.ts'
import type { MemoryCue, MemoryCueKind, MemoryCueStatus } from './types.ts'

/** 环形缓冲最大保留条数硬顶。 */
export const MAX_CUE_BUFFER_ITEMS = 64
/** 常规长聊未巩固线索轻提示阈值。 */
export const CUE_PROMPT_THRESHOLD = 4

/** 桌宠自由聊等无主虚拟会话的隔离前缀。 */
export const PET_EPHEMERAL_SESSION_PREFIX = 'avenlo-pet:'

/**
 * 判断会话标识是否属于桌宠自由聊等无主虚拟会话（`avenlo-pet:<petId>`）。
 * @param sessionId - 待判定的会话标识。
 * @returns 携带非空 `<petId>` 的桌宠虚拟会话返回 true。
 */
export function isPetEphemeralSession(sessionId: string): boolean {
  return sessionId.startsWith(PET_EPHEMERAL_SESSION_PREFIX) && sessionId.length > PET_EPHEMERAL_SESSION_PREFIX.length
}

const FILE_LOCK_WAIT_MS = 15_000
const lockOptions = (signal?: AbortSignal) => ({
  ...(signal === undefined ? {} : { signal }),
  waitMs: FILE_LOCK_WAIT_MS,
})

interface CuesDocument {
  format: 1
  cues: MemoryCue[]
  dismissedAtSeq?: Record<string, number>
  compactionFlagged?: string[]
  lastDreamDay?: string
  lastDreamBySession?: Record<string, string>
  suppressedSeqs?: Record<string, number[]>
}

const emptyCuesDocument = (): CuesDocument => ({
  format: 1,
  cues: [],
})

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCueKind(value: unknown): value is MemoryCueKind {
  return value === 'preference'
    || value === 'experience'
    || value === 'affect'
    || value === 'blocker'
    || value === 'promise'
}

function parseCue(value: unknown): MemoryCue {
  if (!isPlainObject(value)) throw new Error('memory: invalid cue entry')
  const { id, sessionId, seq, snippet, kind, salience, at, consolidated } = value
  if (typeof id !== 'string' || id.length === 0) throw new Error('memory: invalid cue id')
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('memory: invalid cue sessionId')
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) throw new Error('memory: invalid cue seq')
  if (typeof snippet !== 'string' || snippet.length === 0 || Buffer.byteLength(snippet, 'utf8') > 1024) {
    throw new Error('memory: invalid cue snippet')
  }
  if (!isCueKind(kind)) throw new Error('memory: invalid cue kind')
  if (typeof salience !== 'number' || !Number.isFinite(salience) || salience < 0 || salience > 1) {
    throw new Error('memory: invalid cue salience')
  }
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) throw new Error('memory: invalid cue timestamp')
  if (typeof consolidated !== 'boolean') throw new Error('memory: invalid cue consolidated flag')
  return {
    id,
    sessionId: SessionId(sessionId),
    seq,
    snippet,
    kind,
    salience,
    at,
    consolidated,
  }
}

/**
 * 校验 cues.json 持久边界。
 * @param value - 磁盘读取的 JSON 值。
 * @returns 已验证的环形线索文档。
 */
export function parseCuesDocument(value: unknown): CuesDocument {
  if (!isPlainObject(value) || value['format'] !== 1 || !Array.isArray(value['cues'])) {
    throw new Error('memory: invalid cues document')
  }
  const cues = value['cues'].map(parseCue)
  const rawDismissed = value['dismissedAtSeq']
  let dismissedAtSeq: Record<string, number> | undefined
  if (rawDismissed !== undefined) {
    if (!isPlainObject(rawDismissed)) throw new Error('memory: invalid cues dismissedAtSeq')
    const validated: Record<string, number> = {}
    for (const [key, seq] of Object.entries(rawDismissed)) {
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
        throw new Error('memory: invalid cues dismissed seq')
      }
      validated[key] = seq
    }
    dismissedAtSeq = validated
  }
  const rawFlagged = value['compactionFlagged']
  let compactionFlagged: string[] | undefined
  if (rawFlagged !== undefined) {
    if (!Array.isArray(rawFlagged) || !rawFlagged.every((item): item is string => typeof item === 'string')) {
      throw new Error('memory: invalid cues compactionFlagged')
    }
    compactionFlagged = [...new Set(rawFlagged)]
  }
  const rawDreamDay = value['lastDreamDay']
  if (rawDreamDay !== undefined && (typeof rawDreamDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(rawDreamDay))) {
    throw new Error('memory: invalid cues lastDreamDay')
  }
  const rawDreamBySession = value['lastDreamBySession']
  let lastDreamBySession: Record<string, string> | undefined
  if (rawDreamBySession !== undefined) {
    if (!isPlainObject(rawDreamBySession)) throw new Error('memory: invalid cues lastDreamBySession')
    const validated: Record<string, string> = {}
    for (const [sessionKey, day] of Object.entries(rawDreamBySession)) {
      if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) {
        throw new Error('memory: invalid cues lastDreamBySession entry')
      }
      validated[sessionKey] = day
    }
    lastDreamBySession = validated
  }
  const rawSuppressedSeqs = value['suppressedSeqs']
  let suppressedSeqs: Record<string, number[]> | undefined
  if (rawSuppressedSeqs !== undefined) {
    if (!isPlainObject(rawSuppressedSeqs)) throw new Error('memory: invalid cues suppressedSeqs')
    const validated: Record<string, number[]> = {}
    for (const [sessionKey, seqList] of Object.entries(rawSuppressedSeqs)) {
      if (!Array.isArray(seqList) || !seqList.every((seq): seq is number => typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0)) {
        throw new Error('memory: invalid cues suppressedSeqs entry')
      }
      const unique = [...new Set(seqList)].slice(-MAX_CUE_BUFFER_ITEMS)
      if (unique.length > 0) validated[sessionKey] = unique
    }
    if (Object.keys(validated).length > 0) suppressedSeqs = validated
  }
  return {
    format: 1,
    cues: trimCueRing(cues),
    ...(dismissedAtSeq === undefined ? {} : { dismissedAtSeq }),
    ...(compactionFlagged === undefined ? {} : { compactionFlagged }),
    ...(rawDreamDay === undefined ? {} : { lastDreamDay: rawDreamDay }),
    ...(lastDreamBySession === undefined ? {} : { lastDreamBySession }),
    ...(suppressedSeqs === undefined ? {} : { suppressedSeqs }),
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
    void blocked
    return undefined
  }
  const snippet = extractAssertionSnippet(rawText)
  if (snippet.length < 3) return undefined
  try {
    refuseSecrets(snippet)
  } catch (secretInSnippet) {
    // 二次校验短片段，确保绝不落盘任何敏感凭据。
    void secretInSnippet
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
      if (isPlainObject(candidate)) graphDoc = candidate
    } catch {
      // 忽略损坏或不完整的图 JSON，回退至 path 语义文件名。
    }
  } else if (isPlainObject(rawJson)) {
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
      if (isPlainObject(opItem) && opItem['op'] === 'set_meta') {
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
      if (isPlainObject(candidate)) parsed = candidate
    } catch (invalidJson) {
      // 忽略流中未完整或非对象的工具参数。
      void invalidJson
      return undefined
    }
  } else if (isPlainObject(rawArgs)) {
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
    void secretLabel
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
 * 管理 `$DSH_HOME/avenlo/memory/cues.json` 的有界进程内与跨进程文件锁缓冲（支持高频事件单飞合并落盘）。
 */
export class CueBuffer {
  private flushTask: Promise<void> = Promise.resolve()
  private flushing = false
  private readonly queue: QueuedCueMutation[] = []
  private readonly filePath: string
  private readonly lifetime = new AbortController()
  private onBatchSignalAborted: (() => void) | undefined = undefined
  private committedDoc: CuesDocument

  private constructor(
    directory: string,
    private doc: CuesDocument,
    private readonly onChanged?: () => void,
  ) {
    this.filePath = join(directory, 'cues.json')
    this.committedDoc = structuredClone(doc)
  }

  private rebuildPreview(): void {
    const preview = structuredClone(this.committedDoc)
    for (const item of this.queue) {
      if (item.signal?.aborted === true) continue
      try {
        item.run(preview)
      } catch {
        // Ignore failing mutations when rebuilding the optimistic in-memory view.
      }
    }
    preview.cues = trimCueRing(preview.cues)
    this.doc = preview
  }

  /**
   * 打开目录内的 cues.json；首次缺失仅在内存建立空缓冲，不提前落盘空文件。
   * @param directory - 记忆存储目录。
   * @param onChanged - 可选的线索状态变更通知。
   * @returns 已校验的环形线索缓冲实例。
   */
  static async open(directory: string, onChanged?: () => void): Promise<CueBuffer> {
    const doc = await readDocument(join(directory, 'cues.json'), parseCuesDocument, emptyCuesDocument)
    return new CueBuffer(directory, doc, onChanged)
  }

  private mutate<T>(change: (document: CuesDocument) => T, signal?: AbortSignal): Promise<T> {
    try {
      this.lifetime.signal.throwIfAborted()
      signal?.throwIfAborted()
      // 同步预演更新进程内只读视图，并合批在单次文件锁中原子提交。
      const preview = structuredClone(this.doc)
      change(preview)
      preview.cues = trimCueRing(preview.cues)
      this.doc = preview
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }

    return new Promise<T>((resolve, reject) => {
      let cleanupAbort = (): void => {}
      const item: QueuedCueMutation = {
        run: document => change(document),
        ...(signal === undefined ? {} : { signal }),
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
          this.onBatchSignalAborted?.()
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
    const nextFlush = this.flushTask.then(() => this.drainQueue())
    this.flushTask = nextFlush.finally(() => {
      this.flushing = false
      if (this.queue.length > 0) {
        this.scheduleFlush()
      }
    })
  }

  private async drainQueue(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0)
      if (this.lifetime.signal.aborted) {
        this.rebuildPreview()
        const reason: unknown = this.lifetime.signal.reason
        const error = reason instanceof Error ? reason : new Error('memory: cue buffer closed')
        for (const item of batch) {
          item.reject(error)
        }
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
      const batchIdleAbort = new AbortController()
      let lockCallbackEntered = false
      const abortIfAllCancelled = (): void => {
        if (!lockCallbackEntered && batch.every(item => item.signal?.aborted === true)) {
          batchIdleAbort.abort(new Error('memory: cue batch all aborted'))
        }
      }
      this.onBatchSignalAborted = abortIfAllCancelled
      const waitSignal = AbortSignal.any([this.lifetime.signal, batchIdleAbort.signal])
      const outcomes: { item: QueuedCueMutation; value?: unknown; error?: unknown }[] = []
      try {
        await withFileLock(this.filePath, async () => {
          lockCallbackEntered = true
          if (this.onBatchSignalAborted === abortIfAllCancelled) {
            this.onBatchSignalAborted = undefined
          }
          for (const item of batch) {
            if (item.signal?.aborted !== true) item.inLock = true
          }
          const current = await readDocument(this.filePath, parseCuesDocument, emptyCuesDocument)
          const before = structuredClone(current)
          for (const item of batch) {
            if (item.signal?.aborted === true) {
              const reason: unknown = item.signal.reason
              outcomes.push({
                item,
                error: reason instanceof Error ? reason : new Error('memory: cue mutation aborted'),
              })
              continue
            }
            try {
              const val = item.run(current)
              outcomes.push({ item, value: structuredClone(val) })
            } catch (runError) {
              outcomes.push({ item, error: runError })
            }
          }
          current.cues = trimCueRing(current.cues)
          if (isDeepStrictEqual(before, current)) {
            this.committedDoc = structuredClone(current)
            this.rebuildPreview()
            return
          }
          await writeFileAtomic(this.filePath, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
          this.committedDoc = structuredClone(current)
          this.rebuildPreview()
          this.onChanged?.()
        }, lockOptions(waitSignal))
      } catch (ioError) {
        try {
          const diskDoc = await readDocument(this.filePath, parseCuesDocument, emptyCuesDocument)
          this.committedDoc = structuredClone(diskDoc)
        } catch {
          // 磁盘恢复读取失败时退回最近一次已提交状态，确保撤回未落盘预演。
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
      } finally {
        if (this.onBatchSignalAborted === abortIfAllCancelled) {
          this.onBatchSignalAborted = undefined
        }
      }
      for (const entry of outcomes) {
        if ('error' in entry && entry.error !== undefined) {
          entry.item.reject(entry.error)
        } else {
          entry.item.resolve(entry.value)
        }
      }
    }
  }

  private recordSuppressedSeq(document: CuesDocument, sessionId: string, seq: number): void {
    if (!Number.isSafeInteger(seq) || seq < 0) return
    const nextMap: Record<string, number[]> = { ...(document.suppressedSeqs ?? {}) }
    const existing = nextMap[sessionId] ?? []
    if (!existing.includes(seq)) {
      nextMap[sessionId] = [...existing, seq].slice(-MAX_CUE_BUFFER_ITEMS)
    }
    const keys = Object.keys(nextMap)
    if (keys.length > MAX_CUE_BUFFER_ITEMS) {
      const keptKeys = new Set(keys.slice(keys.length - MAX_CUE_BUFFER_ITEMS))
      const trimmedMap: Record<string, number[]> = {}
      for (const [key, value] of Object.entries(nextMap)) {
        if (keptKeys.has(key)) trimmedMap[key] = value
      }
      document.suppressedSeqs = trimmedMap
      return
    }
    document.suppressedSeqs = nextMap
  }

  private retractLatestUnconsolidated(document: CuesDocument, sessionId: SessionId): void {
    let targetIndex = -1
    let maxSeq = -1
    for (let i = 0; i < document.cues.length; i += 1) {
      const cue = document.cues[i]
      if (cue !== undefined && cue.sessionId === sessionId && !cue.consolidated && cue.seq >= maxSeq) {
        maxSeq = cue.seq
        targetIndex = i
      }
    }
    if (targetIndex >= 0) {
      const removed = document.cues[targetIndex]
      document.cues.splice(targetIndex, 1)
      if (removed !== undefined) {
        this.recordSuppressedSeq(document, sessionId, removed.seq)
      }
    }
  }

  /**
   * 处理根会话真人或已核实 ASR 消息：若为“不要记/取消记忆”则仅撤除本会话最后一条未巩固线索，否则按 0-Token 规则入环。
   * @param sessionId - 根会话标识。
   * @param seq - 消息事件序号。
   * @param text - 真实用户文本。
   * @param signal - 可选取消信号。
   * @returns 新增的线索副本，未命中或被拒止时返回 undefined。
   */
  async recordUserMessage(
    sessionId: SessionId,
    seq: number,
    text: string,
    signal?: AbortSignal,
  ): Promise<MemoryCue | undefined> {
    try {
      refuseDeniedWrite(text)
    } catch (denied) {
      // 用户明确要求不要记或取消本次记录时，仅撤除同会话最后一条未巩固线索，保留较早线索。
      void denied
      const hasRecent = this.doc.cues.some(cue => cue.sessionId === sessionId && !cue.consolidated)
      if (hasRecent) {
        await this.mutate((document) => {
          this.retractLatestUnconsolidated(document, sessionId)
        }, signal)
      }
      return undefined
    }
    const classified = classifyUserCue(text)
    if (classified === undefined) return undefined
    return this.appendCue({
      sessionId,
      seq,
      snippet: classified.snippet,
      kind: classified.kind,
      salience: classified.salience,
    }, signal)
  }

  /**
   * 0-Token 记录桌宠自由聊等无主会话消息的情境线索至 cues.json（无论是否传入 sessionId，一律隔离归入 `avenlo-pet:<petId>`，绝不占用真实根会话 `seq` 空间）。
   * @param payload - 桌宠标识、用户输入文本及可选会话上下文。
   * @param signal - 可选取消信号。
   * @returns 新增线索副本；输入无效、含敏感密钥、触发拒写或未命中分类时返回 undefined。
   */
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
    const sessionId = SessionId(`avenlo-pet:${cleanPetId}`)
    try {
      refuseDeniedWrite(cleanUserText)
    } catch (denied) {
      void denied
      const hasRecent = this.doc.cues.some(cue => cue.sessionId === sessionId && !cue.consolidated)
      if (hasRecent) {
        await this.mutate((document) => {
          this.retractLatestUnconsolidated(document, sessionId)
        }, signal)
      }
      return undefined
    }
    const classified = classifyUserCue(cleanUserText)
    if (classified === undefined) return undefined
    const cueId = randomUUID()
    const atIso = payload.at !== undefined && Number.isFinite(payload.at)
      ? new Date(payload.at).toISOString()
      : new Date().toISOString()
    return this.mutate((document) => {
      const normSnippet = normalized(classified.snippet)
      const duplicate = document.cues.find(
        item => item.sessionId === sessionId
          && !item.consolidated
          && normalized(item.snippet) === normSnippet,
      )
      if (duplicate !== undefined) return undefined
      const maxCueSeq = document.cues.reduce(
        (max, item) => item.sessionId === sessionId ? Math.max(max, item.seq) : max,
        -1,
      )
      const maxSuppressedSeq = (document.suppressedSeqs?.[sessionId] ?? []).reduce(
        (max, seq) => Math.max(max, seq),
        -1,
      )
      const maxSeq = Math.max(maxCueSeq, maxSuppressedSeq)
      const cue: MemoryCue = {
        id: cueId,
        sessionId,
        seq: maxSeq + 1,
        snippet: classified.snippet,
        kind: classified.kind,
        salience: classified.salience,
        at: atIso,
        consolidated: false,
      }
      document.cues.push(cue)
      return cue
    }, signal)
  }

  /**
   * 记录根会话协作工具事件线索。
   * @param sessionId - 根会话标识。
   * @param seq - 事件序号。
   * @param toolName - 工具名称。
   * @param rawArgs - 工具参数。
   * @param signal - 可选取消信号。
   * @returns 新增线索或 undefined。
   */
  async recordToolCollaboration(
    sessionId: SessionId,
    seq: number,
    toolName: string,
    rawArgs: unknown,
    signal?: AbortSignal,
  ): Promise<MemoryCue | undefined> {
    const classified = classifyToolCollaborationCue(toolName, rawArgs)
    if (classified === undefined) return undefined
    return this.appendCue({
      sessionId,
      seq,
      snippet: classified.snippet,
      kind: classified.kind,
      salience: classified.salience,
    }, signal)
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

  /**
   * 在长对话触发 compaction/summary 时检查被折叠序号是否覆盖未巩固线索，满足条件时标记轻提示。
   * @param sessionId - 根会话标识。
   * @param shadowedSeqs - 被压缩折叠的事件序号列表。
   * @param signal - 可选取消信号。
   */
  async noteCompactionSummary(
    sessionId: SessionId,
    shadowedSeqs: readonly number[],
    signal?: AbortSignal,
  ): Promise<void> {
    const shadowed = new Set(shadowedSeqs)
    const hasRelevant = this.doc.cues.some(
      cue => cue.sessionId === sessionId && !cue.consolidated && shadowed.has(cue.seq),
    )
    const unconsolidatedCount = this.doc.cues.filter(cue => cue.sessionId === sessionId && !cue.consolidated).length
    if (!hasRelevant && unconsolidatedCount < CUE_PROMPT_THRESHOLD) return
    await this.mutate((document) => {
      const flagged = new Set(document.compactionFlagged ?? [])
      flagged.add(sessionId)
      document.compactionFlagged = [...flagged]
    }, signal)
  }

  /**
   * 列出当前未巩固的线索副本。
   * @param sessionId - 可选会话过滤；省略时返回全部会话未巩固线索。
   * @returns 按事件时间升序排列的未巩固线索列表。
   */
  listUnconsolidated(sessionId?: SessionId): MemoryCue[] {
    return structuredClone(
      this.doc.cues.filter(cue => !cue.consolidated && (sessionId === undefined || cue.sessionId === sessionId)),
    )
  }

  /**
   * 读取全部线索副本（含已巩固状态）。
   * @returns 当前环形缓冲完整列表副本。
   */
  allCues(): MemoryCue[] {
    return structuredClone(this.doc.cues)
  }

  /**
   * 计算指定会话或全局的未巩固线索计数、是否应展示整理提示及最近一次睡前做梦日期。
   * @param sessionId - 可选目标会话标识。
   * @returns 胶囊展示状态。
   */
  getStatus(sessionId?: string): MemoryCueStatus {
    const cleanSession = typeof sessionId === 'string' && sessionId.trim().length > 0 ? sessionId.trim() : undefined
    const unconsolidated = this.doc.cues.filter(
      cue => !cue.consolidated
        && (cleanSession !== undefined ? cue.sessionId === cleanSession : !isPetEphemeralSession(cue.sessionId)),
    )
    const count = unconsolidated.length
    let hasUndismissedCue = false
    if (cleanSession !== undefined) {
      const maxSeq = unconsolidated.reduce((acc, item) => Math.max(acc, item.seq), -1)
      const dismissedSeq = this.doc.dismissedAtSeq?.[cleanSession] ?? -1
      hasUndismissedCue = maxSeq > dismissedSeq
    } else {
      const sessionMaxSeqs = new Map<string, number>()
      for (const cue of unconsolidated) {
        const prev = sessionMaxSeqs.get(cue.sessionId) ?? -1
        if (cue.seq > prev) sessionMaxSeqs.set(cue.sessionId, cue.seq)
      }
      const fallbackGlobalDismissed = this.doc.dismissedAtSeq?.['*'] ?? -1
      for (const [sid, seq] of sessionMaxSeqs) {
        const dismissedSeq = this.doc.dismissedAtSeq?.[sid] ?? fallbackGlobalDismissed
        if (seq > dismissedSeq) {
          hasUndismissedCue = true
          break
        }
      }
    }
    const compactionFlagged = cleanSession !== undefined
      ? (this.doc.compactionFlagged?.includes(cleanSession) ?? false)
      : (this.doc.compactionFlagged?.length ?? 0) > 0
    const shouldPrompt = count > 0
      && hasUndismissedCue
      && (count >= CUE_PROMPT_THRESHOLD || compactionFlagged)
    const lastDreamDay = cleanSession !== undefined
      ? this.doc.lastDreamBySession?.[cleanSession]
      : this.doc.lastDreamDay
    return {
      count,
      shouldPrompt,
      ...(lastDreamDay === undefined ? {} : { lastDreamDay }),
    }
  }

  /**
   * 用户关闭本次记忆整理轻提示；仅抑制至当前最大线索序号，后续产生新线索仍可重新提示。
   * @param sessionId - 可选目标会话标识。
   * @param signal - 可选取消信号。
   */
  async dismissPrompt(sessionId?: string, signal?: AbortSignal): Promise<void> {
    const cleanSession = typeof sessionId === 'string' && sessionId.trim().length > 0 ? sessionId.trim() : undefined
    await this.mutate((document) => {
      if (cleanSession !== undefined) {
        const maxSeq = document.cues
          .filter(cue => !cue.consolidated && cue.sessionId === cleanSession)
          .reduce((acc, item) => Math.max(acc, item.seq), 0)
        document.dismissedAtSeq = {
          ...(document.dismissedAtSeq ?? {}),
          [cleanSession]: maxSeq,
        }
        if (document.compactionFlagged !== undefined) {
          const remaining = document.compactionFlagged.filter(id => id !== cleanSession)
          if (remaining.length > 0) document.compactionFlagged = remaining
          else delete document.compactionFlagged
        }
        return
      }
      const sessionMaxSeqs = new Map<string, number>()
      for (const cue of document.cues) {
        if (cue.consolidated || isPetEphemeralSession(cue.sessionId)) continue
        const prev = sessionMaxSeqs.get(cue.sessionId) ?? 0
        if (cue.seq > prev) sessionMaxSeqs.set(cue.sessionId, cue.seq)
      }
      const nextDismissed: Record<string, number> = { ...(document.dismissedAtSeq ?? {}) }
      delete nextDismissed['*']
      for (const [sid, maxSeq] of sessionMaxSeqs) {
        nextDismissed[sid] = Math.max(nextDismissed[sid] ?? -1, maxSeq)
      }
      document.dismissedAtSeq = nextDismissed
      delete document.compactionFlagged
    }, signal)
  }

  /**
   * 将已完成巩固提取的线索标记为已巩固，并可选记录睡前做梦日期。
   * @param cueIds - 本次已处理的线索 ID 集合。
   * @param options - 可选会话清理与做梦日期记录。
   * @param signal - 可选取消信号。
   */
  async markConsolidated(
    cueIds: readonly string[],
    options?: { sessionId?: string; dreamDay?: string },
    signal?: AbortSignal,
  ): Promise<void> {
    const idSet = new Set(cueIds)
    await this.mutate((document) => {
      for (const cue of document.cues) {
        if (idSet.has(cue.id)) {
          ;(cue as { consolidated: boolean }).consolidated = true
        }
      }
      if (options?.dreamDay !== undefined && /^\d{4}-\d{2}-\d{2}$/u.test(options.dreamDay)) {
        document.lastDreamDay = options.dreamDay
        const cleanSession = typeof options.sessionId === 'string' && options.sessionId.trim().length > 0
          ? options.sessionId.trim()
          : undefined
        if (cleanSession !== undefined) {
          document.lastDreamBySession = {
            ...(document.lastDreamBySession ?? {}),
            [cleanSession]: options.dreamDay,
          }
        }
      }
      if (options?.sessionId !== undefined && document.compactionFlagged !== undefined) {
        const remaining = document.compactionFlagged.filter(id => id !== options.sessionId)
        if (remaining.length > 0) document.compactionFlagged = remaining
        else delete document.compactionFlagged
      }
    }, signal)
  }

  /**
   * 检查指定会话与序号是否已被用户撤回或遗忘抑制，防止后续后台巩固复活。
   * @param sessionId - 目标会话标识。
   * @param seq - 消息事件序号。
   * @returns 已抑制时返回 true。
   */
  isSeqSuppressed(sessionId: string, seq: number): boolean {
    return this.doc.suppressedSeqs?.[sessionId]?.includes(seq) === true
  }

  /**
   * 列出当前存在未巩固线索的桌宠隔离虚拟会话标识（`avenlo-pet:<petId>`）。
   * @returns 去重后的桌宠虚拟会话标识列表。
   */
  listPendingPetSessionIds(): string[] {
    const ids = new Set<string>()
    for (const cue of this.doc.cues) {
      if (!cue.consolidated && isPetEphemeralSession(cue.sessionId)) {
        ids.add(cue.sessionId)
      }
    }
    return [...ids]
  }

  /**
   * 在记忆被忘记或撤回时同步剔除同源或同文本的未巩固/已巩固线索，并登记防复活序号抑制，杜绝桌宠摘要或巩固残留。
   * @param shouldRemove - 判定单条线索是否需要清理的谓词。
   * @param signal - 可选取消信号。
   */
  async purgeMatching(shouldRemove: (cue: MemoryCue) => boolean, signal?: AbortSignal): Promise<void> {
    await this.mutate((document) => {
      const kept: MemoryCue[] = []
      for (const cue of document.cues) {
        if (shouldRemove(cue)) {
          this.recordSuppressedSeq(document, cue.sessionId, cue.seq)
        } else {
          kept.push(cue)
        }
      }
      document.cues = kept
    }, signal)
  }

  /**
   * 等待挂起的线索落盘任务完成。
   * @returns 在队列清空时解析的 Promise。
   */
  async idle(): Promise<void> {
    while (this.flushing || this.queue.length > 0) {
      await this.flushTask
    }
  }

  /**
   * 终止挂起队列并触发缓冲级生命周期取消信号。
   */
  close(): void {
    this.lifetime.abort(new Error('memory: cue buffer closed'))
  }
}
