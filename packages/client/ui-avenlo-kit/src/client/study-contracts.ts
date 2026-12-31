/**
 * Avenlo 前端跨包共享学习事件与溯源契约（供 `ui-avenlo-{memory,graph,knowledge,explain}` 统一导入，零重复字符串）。
 */
import { isPlainRecord } from './dynamic-rpc.ts'

/** 独立顶级侧栏「学习」工作台面板 ID。 */
export const AVENLO_STUDY_PANEL_ID = 'avenlo-study'

/** 跨面板打开知识库条目的标准窗口事件名（支持精准页码/行号直开预览）。 */
export const AVENLO_OPEN_KNOWLEDGE_EVENT = 'avenlo:open-knowledge-entry'

/** 跨面板打开或筛选记忆本的标准窗口事件名。 */
export const AVENLO_OPEN_MEMORY_EVENT = 'avenlo:open-memory-entry'

/** 交互实验台向记忆与搭子桥接学习反馈的标准窗口事件名。 */
export const AVENLO_EXPLAIN_REACTION_EVENT = 'avenlo-explain:reaction'

/** 学习工作台/图谱向对话输入框发起伴学提问或抽查的标准窗口事件名。 */
export const AVENLO_STUDY_PROMPT_EVENT = 'avenlo:study-prompt'

/** 伴学脚手架互动模式枚举。 */
export const STUDY_PEDAGOGY_MODES = ['off', 'gentle-scaffold', 'strict-socratic'] as const

/** 伴学互动模式类型。 */
export type StudyPedagogyMode = typeof STUDY_PEDAGOGY_MODES[number]

/** 自测/变式题作答结果类型。 */
export type StudyReactionOutcome = 'correct' | 'partial' | 'wrong' | 'skipped'

/** 异步学习反馈持久化回执（用于向发起方 UI 汇报真实写入结果）。 */
export interface StudyReactionAckResult {
  readonly ok: boolean
  readonly error?: string
}

/** `avenlo-explain:reaction` 事件可选携带的异步回执登记回调。 */
export type StudyReactionAckCallback = (promise: Promise<StudyReactionAckResult>) => void

/** 浏览器端学习元数据与溯源锚点的共享长度与范围上限。 */
export const CLIENT_STUDY_FIELD_LIMITS = {
  topicMaxChars: 48,
  detailMaxChars: 160,
  errorTagMaxChars: 48,
  pathMaxChars: 240,
  titleMaxChars: 120,
  libraryIdMaxChars: 96,
  quoteMaxChars: 240,
  sha256MaxChars: 64,
  pageMax: 50_000,
  lineMax: 500_000,
} as const

/** 浏览器端学习来源精准锚点（与 `@deepseek-ai/dsh-avenlo-contracts` `StudySourceRef` 字段同构）。 */
export interface StudySourceRef {
  readonly libraryId?: string
  readonly workspaceId?: string
  readonly path?: string
  readonly title?: string
  readonly page?: number
  readonly startLine?: number
  readonly expectedSha256?: string
  readonly graphFilePath?: string
  readonly nodeId?: string
}

/** `avenlo:open-knowledge-entry` 窗口事件负载（支持精准页码/行号直开，缺省回退 `query`）。 */
export interface StudyOpenKnowledgeDetail {
  readonly sessionId?: string
  readonly open?: boolean
  readonly query?: string
  readonly libraryId?: string
  readonly workspaceId?: string
  readonly path?: string
  readonly title?: string
  readonly page?: number
  readonly startLine?: number
  readonly expectedSha256?: string
  readonly anchorRect?: { readonly left?: number; readonly top?: number }
}

/** `avenlo:open-memory-entry` 窗口事件负载（支持从学习工作台直跳并筛选学习域记忆）。 */
export interface StudyOpenMemoryDetail {
  readonly sessionId?: string
  readonly open?: boolean
  readonly domain?: 'study'
  readonly query?: string
  readonly recordId?: string
}

/** `avenlo:study-prompt` 窗口事件负载。 */
export interface StudyPromptEventDetail {
  readonly prompt: string
  readonly send?: boolean
  readonly sessionId?: string
  readonly agentPreset?: 'study-scaffold' | 'study-socratic'
  readonly conceptId?: string
  readonly topic?: string
  readonly sourceRef?: StudySourceRef
}

const CLIENT_WINDOWS_DEVICE_PREFIX_RE = /^(?:[\\/]{2}[?.][\\/]|[\\/]{1,2}[?]{2}[\\/]|[\\/][?][\\/])/u
const CLIENT_WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:/u
const CLIENT_URI_SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u
const CLIENT_SHA256_RE = /^[0-9a-f]{16,64}$/iu

/**
 * 校验未知值是否为合法的 {@link StudyPedagogyMode} 伴学模式。
 * @param value - 待校验的外部值。
 * @returns 若属于 `STUDY_PEDAGOGY_MODES` 则返回 `true`。
 */
export function isClientStudyPedagogyMode(value: unknown): value is StudyPedagogyMode {
  return typeof value === 'string' && (STUDY_PEDAGOGY_MODES as readonly string[]).includes(value)
}

/**
 * 校验未知值是否为合法的 {@link StudyReactionOutcome} 作答结果。
 * @param value - 待校验的外部值。
 * @returns 若为 `correct` / `partial` / `wrong` / `skipped` 之一则返回 `true`。
 */
export function isClientStudyReactionOutcome(value: unknown): value is StudyReactionOutcome {
  return value === 'correct' || value === 'partial' || value === 'wrong' || value === 'skipped'
}

/**
 * 按 UTF-16 代理对安全边界截断字符串，避免切出孤立代理字符。
 * @param value - 原始字符串。
 * @param maxCodeUnits - 最大 UTF-16 代码单元数。
 * @returns 不破坏代理对且长度不超过 `maxCodeUnits` 的子串。
 */
export function sliceClientUtf16Safe(value: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0) return ''
  if (value.length <= maxCodeUnits) return value
  let end = maxCodeUnits
  const lastCode = value.charCodeAt(end - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1
  return value.slice(0, end)
}

function hasControlOrLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

/**
 * 校验浏览器端传入的相对学习资料路径是否安全。
 * 在任何截断前先拒绝超长路径、空路径、NUL/控制字符、孤立 UTF-16 代理项、
 * Windows NT/DOS 设备前缀（`\\?\`、`\\.\`、`\??\`、`\\??\`、`/??/`、`//??/`、`\?\`）、
 * 前导斜杠、盘符、URI scheme 以及 `..` 路径穿越段。
 * @param rawPath - 未校验的原始相对路径字符串。
 * @returns 路径满足全部安全边界则返回 `true`。
 */
export function isSafeClientRelativeStudyPath(rawPath: string): boolean {
  if (rawPath.length > CLIENT_STUDY_FIELD_LIMITS.pathMaxChars) return false
  if (hasControlOrLoneSurrogate(rawPath)) return false
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) return false
  if (CLIENT_WINDOWS_DEVICE_PREFIX_RE.test(trimmed)) return false
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false
  if (CLIENT_WINDOWS_DRIVE_PREFIX_RE.test(trimmed) || CLIENT_URI_SCHEME_PREFIX_RE.test(trimmed)) return false
  return trimmed.split(/[\\/]+/u).every(segment => segment !== '..')
}

function cleanClientString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return sliceClientUtf16Safe(trimmed, maxLen)
}

function cleanClientSafePath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (!isSafeClientRelativeStudyPath(value)) return undefined
  return value.trim()
}

function cleanClientSafeId(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen) return undefined
  if (trimmed.includes('/') || trimmed.includes('\\')) return undefined
  return isSafeClientRelativeStudyPath(trimmed) ? trimmed : undefined
}

function cleanClientPosInt(value: unknown, maxVal: number): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maxVal) return undefined
  return value
}

/**
 * 校验并裁剪浏览器端传递的 `StudySourceRef`（阻断设备前缀、控制字符、孤立代理、超长路径、路径穿越与 URI scheme）。
 * @param raw - 外部传入的未校验来源锚点对象。
 * @returns 至少包含 1 个有效字段的干净 `StudySourceRef`，否则返回 `undefined`。
 */
export function sanitizeClientStudySourceRef(raw: unknown): StudySourceRef | undefined {
  if (!isPlainRecord(raw)) return undefined
  const libraryId = cleanClientString(raw['libraryId'], CLIENT_STUDY_FIELD_LIMITS.libraryIdMaxChars)
  const workspaceId = cleanClientSafeId(raw['workspaceId'], CLIENT_STUDY_FIELD_LIMITS.libraryIdMaxChars)
  const path = cleanClientSafePath(raw['path'])
  const title = cleanClientString(raw['title'], CLIENT_STUDY_FIELD_LIMITS.titleMaxChars)
  const page = cleanClientPosInt(raw['page'], CLIENT_STUDY_FIELD_LIMITS.pageMax)
  const startLine = cleanClientPosInt(raw['startLine'], CLIENT_STUDY_FIELD_LIMITS.lineMax)
  const rawSha = typeof raw['expectedSha256'] === 'string' ? raw['expectedSha256'].trim() : undefined
  const expectedSha256 = rawSha !== undefined
    && rawSha.length <= CLIENT_STUDY_FIELD_LIMITS.sha256MaxChars
    && CLIENT_SHA256_RE.test(rawSha)
    ? rawSha.toLowerCase()
    : undefined
  const graphFilePath = cleanClientSafePath(raw['graphFilePath'])
  const nodeId = cleanClientString(raw['nodeId'], CLIENT_STUDY_FIELD_LIMITS.libraryIdMaxChars)
  if (
    libraryId === undefined && workspaceId === undefined && path === undefined && title === undefined
    && page === undefined && startLine === undefined && expectedSha256 === undefined
    && graphFilePath === undefined && nodeId === undefined
  ) {
    return undefined
  }
  return {
    ...(libraryId === undefined ? {} : { libraryId }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(path === undefined ? {} : { path }),
    ...(title === undefined ? {} : { title }),
    ...(page === undefined ? {} : { page }),
    ...(startLine === undefined ? {} : { startLine }),
    ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
    ...(graphFilePath === undefined ? {} : { graphFilePath }),
    ...(nodeId === undefined ? {} : { nodeId }),
  }
}
