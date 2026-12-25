/**
 * 跨面素材脱敏、时钟格式化与核心 SQLite 表/QQ 主人身份探测叶模块：
 * 严禁引入任何 Host-only 依赖（如 `session-evidence.ts`、`@deepseek-ai/dsh-session`），
 * 确保 `life-store.ts -> generation.ts -> daily-cross-surface-digest.ts` 的客户端类型检查边界绝对纯净。
 */
import type { StatementSync } from 'node:sqlite'
import { clipBoundedText } from './generation-silent-helpers.ts'
import { checkRetentionConsent } from './growth-retention.ts'
import { looksLikeSecretCredential, SECRET_CREDENTIAL_RE } from './owner-promise-extract.ts'
import { isRecord, isSafeRoleText } from './shared.ts'

/** 仅本会话隔离标记正则。 */
export const SESSION_ONLY_RE = /仅本会话/u

/** 需剥离的 HTML/XML 标签正则。 */
export const HTML_TAG_RE = /<\/?[\w:-]+>/gu

/** 常见密钥、令牌与私密字段兜底过滤正则（复用 `owner-promise-extract.ts` 增强规则）。 */
export const SECRET_LIKE_RE = SECRET_CREDENTIAL_RE

/** 跨面片段脱敏可选控制参数。 */
export interface SanitizeCrossSurfaceSnippetOptions {
  /** 是否执行明确拒绝保留指令检查（默认 `false`）。 */
  readonly checkConsent?: boolean
  /** 角色文本安全守卫回调（默认使用 `isSafeRoleText`）。 */
  readonly isSafeText?: (texts: readonly (string | undefined)[]) => boolean
  /** 可选附加来源上下文，与主文本联合进行禁词及安全守卫核验。 */
  readonly extraContext?: string | undefined
}

function hasForbiddenCrossSurfaceText(text: string): boolean {
  return SESSION_ONLY_RE.test(text) || looksLikeSecretCredential(text)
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

/** 剥离 HTML 标签与 ASCII 控制字符并规整连续空白。 */
export function collapseCleanText(raw: string): string {
  const withoutTags = raw.replaceAll(HTML_TAG_RE, ' ')
  let cleaned = ''
  for (let i = 0; i < withoutTags.length; i += 1) {
    const code = withoutTags.charCodeAt(i)
    cleaned += code <= 0x1f || code === 0x7f ? ' ' : (withoutTags[i] ?? '')
  }
  return cleaned.replaceAll(/\s+/gu, ' ').trim()
}

/**
 * 清洗并按 Unicode 码点安全裁剪跨面素材片段：
 * 拦截 `仅本会话` 标记、密钥样文本、角色安全守卫拒绝文本及可选拒绝保留指令。
 */
export function sanitizeCrossSurfaceSnippet(
  raw: unknown,
  maxChars: number,
  options: boolean | SanitizeCrossSurfaceSnippetOptions = false,
): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const checkConsent = typeof options === 'boolean' ? options : (options.checkConsent ?? false)
  const isSafeText = typeof options === 'boolean' ? isSafeRoleText : (options.isSafeText ?? isSafeRoleText)
  const extraContext = typeof options === 'boolean' ? undefined : options.extraContext
  if (hasForbiddenCrossSurfaceText(trimmed)) return undefined
  if (extraContext !== undefined && hasForbiddenCrossSurfaceText(extraContext)) return undefined
  if (!isSafeText(extraContext === undefined ? [trimmed] : [trimmed, extraContext])) return undefined
  if (checkConsent && !passesRetentionConsent(trimmed)) return undefined
  const collapsed = collapseCleanText(trimmed)
  if (collapsed.length === 0 || hasForbiddenCrossSurfaceText(collapsed)) return undefined
  if (!isSafeText([collapsed])) return undefined
  const bounded = clipBoundedText(collapsed, maxChars)
  return bounded.length > 0 ? bounded : undefined
}

/** 将本地毫秒时间戳格式化为 `HH:MM`。 */
export function formatClockHm(epochMs: number): string {
  const date = new Date(epochMs)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 在当前 SQLite 连接中只读探测白名单表集合是否存在。 */
export function inspectCoreTables(
  prepare: (sql: string) => StatementSync,
  tableNames: readonly string[],
): Set<string> {
  if (tableNames.length === 0) return new Set<string>()
  const placeholders = tableNames.map(() => '?').join(', ')
  const rows = prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`,
  ).all(...tableNames)
  const tables = new Set<string>()
  for (const row of rows) {
    if (isRecord(row) && typeof row['name'] === 'string') tables.add(row['name'])
  }
  return tables
}

/** 检查共享核心库中是否存在已验证的 QQ 主人身份（`platform = 'qq' AND is_owner = 1`）。 */
export function hasVerifiedQqOwner(
  prepare: (sql: string) => StatementSync,
  tables: ReadonlySet<string>,
): boolean {
  if (!tables.has('im_identities') || !tables.has('qq_chat_messages')) return false
  const verified = prepare(
    "SELECT 1 AS verified FROM im_identities WHERE platform = 'qq' AND is_owner = 1 LIMIT 1",
  ).get()
  return verified !== undefined
}
