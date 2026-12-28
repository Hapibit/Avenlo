/** Script execution `tool.call.toolview` card for `avenlo_readonly_ptc`. */
import { memo } from 'react'
import {
  AvenloScriptCard,
  extractFirstTextContent,
  isPlainRecord,
  parseToolJsonObject,
  resolveAvenloToolStatus,
  stripOpaqueIds,
  truncateInline,
  type AvenloToolStatus,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { IconCodeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { ExplainUiKey, NS } from './locales.ts'

/** Wire name registered on `'tool.call.toolview'` for the read-only PTC script card. */
export const READONLY_PTC_TOOL_NAME = 'avenlo_readonly_ptc'

/** Complete props supplied by `ui-tool` and `locale` to {@link ReadonlyPtcToolCard}. */
export type ReadonlyPtcToolCardProps = ToolCallViewProps & PropsLocale<typeof NS>

const MAX_OUTPUT_CHARS = 8000
const MAX_ERROR_CHARS = 1200

const EMPTY_PTC_SENTINEL_RE = /^\(avenlo_readonly_ptc\s+执行完成，无输出\)$/u
const PTC_ENVELOPE_KEYS = new Set(['ok', 'toolCalls', 'subCallCount', 'availableTools', 'truncated', 'sandbox'])

function isControlOnlyEnvelope(parsed: Record<string, unknown>): boolean {
  if (parsed.ok !== true) return false
  const keys = Object.keys(parsed)
  return keys.length > 0 && keys.every(key => PTC_ENVELOPE_KEYS.has(key))
}

const STATUS_LOCALE_KEYS: Readonly<Record<AvenloToolStatus, ExplainUiKey>> = {
  preparing: 'ptcPreparing',
  running: 'ptcRunning',
  done: 'ptcDone',
  error: 'ptcError',
  stopped: 'ptcStopped',
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

function readJsonTextField(parsed: Record<string, unknown> | null, ...keys: readonly string[]): string | undefined {
  if (parsed === null) return undefined
  for (const key of keys) {
    const value = parsed[key]
    if (typeof value === 'string') return value.trim()
  }
  return undefined
}

function truncateMultiline(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false }
  let end = maxChars
  const lastUnit = text.charCodeAt(end - 1)
  if (lastUnit >= 0xD800 && lastUnit <= 0xDBFF) end -= 1
  return { text: `${text.slice(0, end).trimEnd()}\n…`, truncated: true }
}

function sanitizeErrorText(text: string): string | undefined {
  const cleaned = stripOpaqueIds(text)
    .replace(/[ \t]{2,}/gu, ' ')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n[ \t]+/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
  return cleaned.length > 0 ? cleaned : undefined
}

function extractSafeErrorText(raw: string, preParsed?: Record<string, unknown> | null): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const parsed = preParsed === undefined ? parseToolJsonObject(trimmed) : preParsed
  if (parsed !== null) {
    const jsonMessage = nonEmptyString(parsed.error) ?? nonEmptyString(parsed.message)
    if (jsonMessage === undefined) return undefined
    return sanitizeErrorText(jsonMessage)
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return undefined
  return sanitizeErrorText(trimmed)
}

function readPtcArgs(props: ReadonlyPtcToolCardProps): { readonly purpose?: string; readonly code: string } {
  const fromReaderPurpose = nonEmptyString(props.block.args.text('purpose'))
  const fromReaderCode = props.block.args.text('code')
  if (props.phase === 'preparing') {
    return {
      ...(fromReaderPurpose === undefined ? {} : { purpose: fromReaderPurpose }),
      code: fromReaderCode ?? '',
    }
  }
  const rawArgs = props.phase === 'start' ? props.block.argsRaw : props.block.call?.argsRaw
  const parsed = typeof rawArgs === 'string' ? parseToolJsonObject(rawArgs) : null
  const purpose = fromReaderPurpose ?? (parsed === null ? undefined : nonEmptyString(parsed.purpose))
  const parsedCode = parsed !== null && typeof parsed.code === 'string' ? parsed.code : undefined
  return {
    ...(purpose === undefined ? {} : { purpose }),
    code: fromReaderCode ?? parsedCode ?? '',
  }
}

interface SettledPtcOutcome {
  readonly subCallCount?: number
  readonly outputText?: string
  readonly errorText?: string
}

function extractSettledOutcome(
  props: Extract<ReadonlyPtcToolCardProps, { readonly phase: 'result' }>,
  status: AvenloToolStatus,
): SettledPtcOutcome {
  const { block, t } = props
  const rawText = extractFirstTextContent(block.content).trim()
  const parsedJson = parseToolJsonObject(rawText)
  const metaRecord = isPlainRecord(block.meta) ? block.meta : null

  const metaCalls = metaRecord === null
    ? undefined
    : (nonNegativeInt(metaRecord.toolCalls) ?? nonNegativeInt(metaRecord.subCallCount))
  const jsonCalls = parsedJson === null ? undefined : nonNegativeInt(parsedJson.toolCalls)
  const childCalls = block.subCalls.length > 0 ? block.subCalls.length : undefined
  const subCallCount = metaCalls ?? jsonCalls ?? childCalls

  if (status === 'error' || status === 'stopped') {
    const reason = nonEmptyString(block.error?.reason)
    const safeReason = reason === undefined ? undefined : extractSafeErrorText(reason)
    const safeContentError = extractSafeErrorText(rawText, parsedJson)
    const rawFailure = safeReason ?? safeContentError
    let errorText: string | undefined
    if (rawFailure !== undefined) {
      errorText = truncateMultiline(rawFailure, MAX_ERROR_CHARS).text
    } else if (status === 'error') {
      errorText = t('unknownFailure')
    }
    return {
      ...(subCallCount === undefined ? {} : { subCallCount }),
      ...(errorText === undefined ? {} : { errorText }),
    }
  }

  const metaOutput = metaRecord !== null && typeof metaRecord.output === 'string' ? metaRecord.output.trim() : undefined
  const jsonOutput = readJsonTextField(parsedJson, 'output', 'message')
  const rawBaseOutput = metaOutput
    ?? jsonOutput
    ?? (parsedJson !== null && isControlOnlyEnvelope(parsedJson) ? '' : rawText)
  const baseOutput = EMPTY_PTC_SENTINEL_RE.test(rawBaseOutput) ? '' : rawBaseOutput
  const metaTruncated = metaRecord !== null && metaRecord.truncated === true
  const jsonTruncated = parsedJson !== null && parsedJson.truncated === true
  const isTruncated = metaTruncated || jsonTruncated
  const sandboxDenied = (metaRecord !== null && isPlainRecord(metaRecord.sandbox) && metaRecord.sandbox.denied === true)
    || (parsedJson !== null && isPlainRecord(parsedJson.sandbox) && parsedJson.sandbox.denied === true)

  const parts: string[] = []
  if (baseOutput.length > 0) {
    const bounded = truncateMultiline(baseOutput, MAX_OUTPUT_CHARS)
    parts.push(bounded.text)
    if (bounded.truncated || isTruncated) parts.push(`[${t('ptcTruncatedHint')}]`)
  } else if (isTruncated) {
    parts.push(`[${t('ptcTruncatedHint')}]`)
  }
  if (sandboxDenied) parts.push(t('ptcSandboxDenied'))

  const outputText = parts.length > 0 ? parts.join('\n') : undefined
  return {
    ...(subCallCount === undefined ? {} : { subCallCount }),
    ...(outputText === undefined ? {} : { outputText }),
  }
}

/**
 * Render a clean Shiki-highlighted script tool card for `avenlo_readonly_ptc`, displaying
 * the human-readable `purpose`, sub-tool call count pill, formatted JavaScript `code`, and
 * bounded stdout/diagnostics/error output without raw escaped JSON dumps.
 * @param props - Atomic tool call stage props, disclosure hook, inspector callback, and localized copy.
 * @returns Memoized read-only PTC script card element.
 */
export const ReadonlyPtcToolCard = memo(function ReadonlyPtcToolCard(props: ReadonlyPtcToolCardProps) {
  const { expanded, toggle } = props.useDisclosure()
  const { inspect, t } = props
  const status = resolveAvenloToolStatus(props.phase, props.phase === 'result' ? props.block : undefined)
  const { purpose, code } = readPtcArgs(props)
  const summaryPurpose = purpose === undefined ? t('ptcFallbackPurpose') : truncateInline(purpose, 96)

  const settledOutcome: SettledPtcOutcome = props.phase === 'result'
    ? extractSettledOutcome(props, status)
    : {}
  const subCallCount = settledOutcome.subCallCount
  let metaLabel: string | undefined
  if (subCallCount !== undefined && subCallCount > 0) {
    metaLabel = subCallCount === 1 ? t('ptcCallCountOne') : t('ptcCallsCount', { count: subCallCount })
  }

  return (
    <AvenloScriptCard
      toolName={READONLY_PTC_TOOL_NAME}
      icon={<IconCodeOutlineRegular size={14} />}
      title={t('ptcTitle')}
      purpose={summaryPurpose}
      metaLabel={metaLabel}
      status={status}
      statusLabel={t(STATUS_LOCALE_KEYS[status])}
      code={code}
      language="javascript"
      streaming={props.phase === 'preparing'}
      lineNumbers
      copyLabel={t('ptcCopyCode')}
      copiedLabel={t('ptcCopiedCode')}
      outputLabel={t('ptcOutputLabel')}
      outputText={settledOutcome.outputText}
      errorText={settledOutcome.errorText}
      inspect={inspect}
      inspectLabel={t('inspectCall')}
      open={expanded}
      onToggle={toggle}
    />
  )
})
