/**
 * Avenlo 个性化学习助手跨包共享契约（单一真相源）。
 * 统一定义伴学模式、原文/图谱溯源锚点与交互实验台结构化回传负载，消除跨包拷贝与鸭子探测。
 */
import { isPlainRecord, isSafeRelativeStudyPath, sliceUtf16Safe } from './guards.ts'

/** 原生双学习预设 ID 列表（引导伴学模式 / 苏格拉底模式）。 */
export const AVENLO_STUDY_PRESET_IDS = ['study-scaffold', 'study-socratic'] as const

/** 原生学习预设 ID 联合类型。 */
export type AvenloStudyPresetId = typeof AVENLO_STUDY_PRESET_IDS[number]

/**
 * 判断给定会话 `agentPreset` 是否为原生学习预设（`study-scaffold` 或 `study-socratic`）。
 * @param agentPreset - 会话头部的预设标识。
 * @returns 属于 `AvenloStudyPresetId` 时返回 `true`。
 */
export function isAvenloStudyPreset(agentPreset: string | undefined): agentPreset is AvenloStudyPresetId {
  return agentPreset === 'study-scaffold' || agentPreset === 'study-socratic'
}

/**
 * 判断给定会话 `agentPreset` 是否启用 Avenlo 搭子与多域工具集（`chat`、`super-agent` 与原生双学习预设）。
 * @param agentPreset - 会话头部的预设标识。
 * @returns 应挂载搭子与多域工具时返回 `true`。
 */
export function isAvenloCompanionCapablePreset(agentPreset: string | undefined): boolean {
  return agentPreset === 'chat' || agentPreset === 'super-agent' || isAvenloStudyPreset(agentPreset)
}

/** 伴学脚手架互动模式：关闭 / 温柔脚手架（默认）/ 严格苏格拉底。 */
export const STUDY_PEDAGOGY_MODES = ['off', 'gentle-scaffold', 'strict-socratic'] as const

/** 伴学互动模式类型。 */
export type StudyPedagogyMode = typeof STUDY_PEDAGOGY_MODES[number]

/** 开启伴学时的默认推荐模式（先直觉提示 + 随时一键逃生舱看解析并加入明日复习）。 */
export const DEFAULT_STUDY_PEDAGOGY_MODE: StudyPedagogyMode = 'gentle-scaffold'

/** 交互实验台/主动回忆自测结构化作答结果。 */
export const STUDY_REACTION_OUTCOMES = ['correct', 'partial', 'wrong', 'skipped'] as const

/** 结构化作答结果类型。 */
export type StudyReactionOutcome = typeof STUDY_REACTION_OUTCOMES[number]

/** 跨包共享的学习字段长度与数值硬边界（单一真相源）。 */
export const STUDY_FIELD_LIMITS = {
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

/** 后端统一计算的学习卡片保持率分档。 */
export type StudyRetentionBand = 'critical' | 'fading' | 'consolidating' | 'strong'

const INNERMOST_JSON_OBJECT_RE = /\{[^{}]*["'][^"'\r\n]+["']\s*:[^{}]*\}/gu
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/gu
const BEARER_TOKEN_RE = /\bBearer\s+[a-z0-9._~+/=-]{6,}/giu
const SECRET_KV_RE = new RegExp(
  String.raw`["']?(?:password|passwd|pwd|passphrase|secret[_-]?key|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|`
    + String.raw`authorization|bearer|cookie|session[_-]?id|credential|密钥|密码|口令)["']?\s*`
    + String.raw`(?:[:=：]|是|为|\bis\b)\s*(?:["'][^"'\r\n]*["']|\[REDACTED\]|[^\s,"'}\]]+)`,
  'giu',
)
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/giu
const STANDALONE_SECRET_TOKEN_RE = new RegExp(
  String.raw`\b(?:eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?|`
    + String.raw`sk[-_][A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{12,}|`
    + String.raw`glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{12,})\b`,
  'gu',
)
const JSON_STRIP_MAX_PASSES = 8

/** 学习概念或错因条目的精准原文/知识图谱溯源锚点。 */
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

/** 交互实验台向 `memory` / `companion` 回传的结构化学习反馈负载（向后兼容旧字段）。 */
export interface ExplainStructuredReactionPayload {
  readonly kind: 'explored' | 'aha' | 'confused'
  readonly topic?: string
  readonly title?: string
  readonly detail?: string
  readonly conceptId?: string
  readonly outcome?: StudyReactionOutcome
  readonly errorTag?: string
  readonly escapeHatch?: boolean
  readonly sourceRef?: StudySourceRef
  readonly graphFilePath?: string
  readonly sourceDoc?: string
}

/**
 * 运行时校验是否为合法伴学互动模式。
 * @param value - 待校验值。
 * @returns 属于 `StudyPedagogyMode` 时返回 `true`。
 */
export function isStudyPedagogyMode(value: unknown): value is StudyPedagogyMode {
  return value === 'off' || value === 'gentle-scaffold' || value === 'strict-socratic'
}

/**
 * 运行时校验是否为合法自测作答结果枚举。
 * @param value - 待校验值。
 * @returns 属于 `StudyReactionOutcome` 时返回 `true`。
 */
export function isStudyReactionOutcome(value: unknown): value is StudyReactionOutcome {
  return value === 'correct' || value === 'partial' || value === 'wrong' || value === 'skipped'
}

/**
 * 清洗外发学习文本：迭代剥离嵌套 JSON 对象，脱敏凭据键值对与常见令牌格式，
 * 折叠空白并按 UTF-16 代理安全边界截断。
 * @param raw - 原始待外发文本。
 * @param maxChars - 允许保留的最大 UTF-16 码元长度。
 * @returns 脱敏且有界的文本；为空时返回空字符串。
 */
export function scrubStudyOutboundText(raw: string, maxChars: number): string {
  if (typeof raw !== 'string') return ''
  let text = raw.toWellFormed().replaceAll(CONTROL_CHARS_RE, ' ')
  for (let pass = 0; pass < JSON_STRIP_MAX_PASSES; pass += 1) {
    const next = text.replace(INNERMOST_JSON_OBJECT_RE, ' ')
    if (next === text) break
    text = next
  }
  text = text
    .replace(PEM_PRIVATE_KEY_RE, '[REDACTED]')
    .replace(BEARER_TOKEN_RE, '[REDACTED]')
    .replace(SECRET_KV_RE, '[REDACTED]')
    .replace(STANDALONE_SECRET_TOKEN_RE, '[REDACTED]')
    .replace(/\s+/gu, ' ')
    .trim()
  if (text.length === 0) return ''
  return sliceUtf16Safe(text, maxChars).trim()
}

/**
 * 规范化学习事件标识符：仅保留安全 ASCII 标识字符并按 UTF-16 代理安全边界截断。
 * @param raw - 原始事件标识字符串。
 * @param maxChars - 允许保留的最大 UTF-16 码元长度（默认 `96`）。
 * @returns 清洗后的事件标识；无效或为空时返回空字符串。
 */
export function sanitizeStudyEventId(raw: string, maxChars = 96): string {
  if (typeof raw !== 'string') return ''
  const cleaned = raw.trim()
    .replace(/\.\.+/gu, '-')
    .replace(/[^a-zA-Z0-9._:-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  if (cleaned.length === 0) return ''
  return sliceUtf16Safe(cleaned, maxChars)
}

function cleanBoundedString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return sliceUtf16Safe(trimmed, maxLen)
}

function cleanSafePath(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen) return undefined
  return isSafeRelativeStudyPath(trimmed, maxLen) ? trimmed : undefined
}

function cleanSafeId(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen) return undefined
  if (trimmed.includes('/') || trimmed.includes('\\')) return undefined
  return isSafeRelativeStudyPath(trimmed, maxLen) ? trimmed : undefined
}

function cleanPositiveInt(value: unknown, maxVal: number): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maxVal) return undefined
  return value
}

/**
 * 清洗并校验外部传入的学习来源锚点，阻断 Windows 设备前缀、控制字符、孤立代理与超长路径并收敛字段长度。
 * @param raw - 原始未校验对象。
 * @returns 至少包含 1 个有效定位字段的干净 `StudySourceRef`，否则返回 `undefined`。
 */
export function sanitizeStudySourceRef(raw: unknown): StudySourceRef | undefined {
  if (!isPlainRecord(raw)) return undefined
  const libraryId = cleanBoundedString(raw['libraryId'], STUDY_FIELD_LIMITS.libraryIdMaxChars)
  const workspaceId = cleanSafeId(raw['workspaceId'], STUDY_FIELD_LIMITS.libraryIdMaxChars)
  const path = cleanSafePath(raw['path'], STUDY_FIELD_LIMITS.pathMaxChars)
  const title = cleanBoundedString(raw['title'], STUDY_FIELD_LIMITS.titleMaxChars)
  const page = cleanPositiveInt(raw['page'], STUDY_FIELD_LIMITS.pageMax)
  const startLine = cleanPositiveInt(raw['startLine'], STUDY_FIELD_LIMITS.lineMax)
  const rawSha = cleanBoundedString(raw['expectedSha256'], STUDY_FIELD_LIMITS.sha256MaxChars)
  const expectedSha256 = rawSha !== undefined && /^[0-9a-f]{16,64}$/iu.test(rawSha) ? rawSha.toLowerCase() : undefined
  const graphFilePath = cleanSafePath(raw['graphFilePath'], STUDY_FIELD_LIMITS.pathMaxChars)
  const nodeId = cleanBoundedString(raw['nodeId'], STUDY_FIELD_LIMITS.libraryIdMaxChars)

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
