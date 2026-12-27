/** Pure allowlist parsers and sanitizers for Avenlo knowledge `tool.call.toolview` cards. */
import type {
  PreparingToolCall,
  StartedToolCall,
  ToolResultNode,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import {
  extractFirstTextContent,
  formatCompactTime,
  isPlainRecord,
  parseToolJsonObject,
  truncateInline,
  type AvenloKeyValueListItem,
  type AvenloToolStatus,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { KNOWLEDGE_TOOLVIEW_NS } from './knowledge-toolview-locales.ts'

/** Stage-specific tool block supplied by `ui-tool` on `'tool.call.toolview'`. */
export type KnowledgeToolPhaseProps =
  | { readonly phase: 'preparing'; readonly block: PreparingToolCall }
  | { readonly phase: 'start'; readonly block: StartedToolCall }
  | { readonly phase: 'result'; readonly block: ToolResultNode }

/** Locale translator bound to {@link KNOWLEDGE_TOOLVIEW_NS}. */
export type KnowledgeToolTranslate = PropsLocale<typeof KNOWLEDGE_TOOLVIEW_NS>['t']

const SHA256_RE = /\b[0-9a-fA-F]{64}\b/gu
const REVISION_RE = /\brev_[A-Za-z0-9_-]{12,}\b/gu

/** Strip accidental SHA-256 hashes or revision tokens and collapse inline whitespace. */
export function sanitizeToolText(raw: string): string {
  return raw.replace(SHA256_RE, '').replace(REVISION_RE, '').replace(/\s+/gu, ' ').trim()
}

/** Strip internal identifiers while preserving line breaks, truncating surrogate-safely at `maxChars`. */
export function sanitizeToolMultiline(
  raw: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const cleaned = raw.replace(SHA256_RE, '').replace(REVISION_RE, '').trim()
  if (cleaned.length <= maxChars) return { text: cleaned, truncated: false }
  let end = maxChars - 1
  const code = cleaned.charCodeAt(end - 1)
  if (code >= 0xD800 && code <= 0xDBFF) end -= 1
  return { text: `${cleaned.slice(0, end).trimEnd()}…`, truncated: true }
}

/** Return a trimmed non-empty string, or `undefined`. */
export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Return a truncated finite integer, or `undefined`. */
export function finiteInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined
}

/** Return a finite positive integer (`>= 1`), or `undefined`. */
export function positiveInt(value: unknown): number | undefined {
  const n = finiteInt(value)
  return n !== undefined && n >= 1 ? n : undefined
}

/** Map a tool phase and settled block into {@link AvenloToolStatus}. */
export function resolveKnowledgeToolStatus(props: KnowledgeToolPhaseProps): AvenloToolStatus {
  if (props.phase === 'preparing') return 'preparing'
  if (props.phase === 'start') return 'running'
  if (props.block.error?.code === 'interrupted') return 'stopped'
  return props.block.isError ? 'error' : 'done'
}

/** Resolve localized status pill text for an {@link AvenloToolStatus}. */
export function knowledgeStatusPillLabel(status: AvenloToolStatus, t: KnowledgeToolTranslate): string {
  if (status === 'preparing') return t('statusPreparing')
  if (status === 'running') return t('statusRunning')
  if (status === 'error') return t('statusError')
  if (status === 'stopped') return t('statusStopped')
  return t('statusDone')
}

/** Parse tool call JSON arguments when available in `start` or `result` phase. */
export function readToolArgsObject(props: KnowledgeToolPhaseProps): Record<string, unknown> | null {
  if (props.phase === 'start') return parseToolJsonObject(props.block.argsRaw)
  if (props.phase === 'result' && props.block.call !== null) return parseToolJsonObject(props.block.call.argsRaw)
  return null
}

/** Read the first non-empty string argument across parsed JSON and streaming partial args. */
export function readToolArgString(props: KnowledgeToolPhaseProps, ...keys: readonly string[]): string | undefined {
  const parsed = readToolArgsObject(props)
  for (const key of keys) {
    const fromParsed = nonEmptyString(parsed?.[key])
    if (fromParsed !== undefined) return fromParsed
    const fromPartial = nonEmptyString(props.block.args.text(key))
    if (fromPartial !== undefined) return fromPartial
  }
  return undefined
}

/** Parse the JSON object payload of a settled tool result, or `null`. */
export function readToolResultPayload(props: KnowledgeToolPhaseProps): Record<string, unknown> | null {
  if (props.phase !== 'result') return null
  return parseToolJsonObject(extractFirstTextContent(props.block.content))
}

/** Extract sanitized user-facing error copy without leaking raw JSON or SHA-256 digests. */
export function extractSafeToolError(
  props: KnowledgeToolPhaseProps,
  status: AvenloToolStatus,
  t: KnowledgeToolTranslate,
): string | undefined {
  if (props.phase !== 'result' || (status !== 'error' && status !== 'stopped')) return undefined
  const reason = nonEmptyString(props.block.error?.reason)
  if (reason !== undefined) {
    const clean = truncateInline(sanitizeToolText(reason), 220)
    if (clean.length > 0) return clean
  }
  const raw = extractFirstTextContent(props.block.content).trim()
  if (raw.length > 0 && !raw.startsWith('{') && !raw.startsWith('[')) {
    const clean = truncateInline(sanitizeToolText(raw), 220)
    if (clean.length > 0) return clean
  }
  return status === 'stopped' ? t('stoppedFallback') : t('errorFallback')
}

/** Format page, worksheet/section, and line-range locators into one compact string. */
export function formatKnowledgeLocator(
  t: KnowledgeToolTranslate,
  loc: {
    readonly page?: number | undefined
    readonly endPage?: number | undefined
    readonly sheet?: string | undefined
    readonly section?: string | undefined
    readonly startLine?: number | undefined
    readonly endLine?: number | undefined
  },
): string {
  const parts: string[] = []
  if (loc.page !== undefined) {
    parts.push(
      loc.endPage !== undefined && loc.endPage > loc.page
        ? t('readPageRangeLabel', { start: loc.page, end: loc.endPage })
        : t('readPageLabel', { page: loc.page }),
    )
  }
  if (loc.sheet !== undefined) {
    parts.push(t('readSheetLabel', { sheet: truncateInline(sanitizeToolText(loc.sheet), 48) }))
  } else if (loc.section !== undefined) {
    parts.push(truncateInline(sanitizeToolText(loc.section), 48))
  }
  if (loc.startLine !== undefined) {
    parts.push(
      loc.endLine !== undefined && loc.endLine > loc.startLine
        ? t('readLineRangeLabel', { start: loc.startLine, end: loc.endLine })
        : t('readLineSingleLabel', { line: loc.startLine }),
    )
  }
  return parts.join(' · ')
}

/** Format an ISO-8601 timestamp using compact `HH:MM:SS` clock notation or localized never-synced copy. */
export function formatKnowledgeSyncClock(iso: unknown, t: KnowledgeToolTranslate): string {
  const raw = nonEmptyString(iso)
  if (raw === undefined) return t('neverSynced')
  const formatted = formatCompactTime(Date.parse(raw))
  return formatted.length > 0 ? formatted : t('neverSynced')
}

/** Extract bounded sanitized diagnostic list items for OCR-pending or error files. */
export function collectDiagnosticItems(list: unknown, tone: 'warn' | 'error', limit: number): AvenloKeyValueListItem[] {
  if (!Array.isArray(list)) return []
  const items: AvenloKeyValueListItem[] = []
  for (const entry of list) {
    if (items.length >= limit || !isPlainRecord(entry)) continue
    const path = nonEmptyString(entry.path)
    if (path === undefined) continue
    const diag = nonEmptyString(entry.diagnostic)
    items.push({
      title: path,
      tone,
      ...(diag === undefined ? {} : { detail: truncateInline(sanitizeToolText(diag), 96) }),
    })
  }
  return items
}
