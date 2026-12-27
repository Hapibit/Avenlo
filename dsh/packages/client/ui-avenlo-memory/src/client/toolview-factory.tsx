/** Shared key-value `tool.call.toolview` card factory and value-extraction helpers (`ui-avenlo-memory`). */
import { memo, useMemo, type ComponentType, type ReactNode } from 'react'
import {
  AvenloKeyValueCard,
  extractFirstTextContent,
  parseToolJsonObject,
  type AvenloKeyValueField,
  type AvenloKeyValueListItem,
  type AvenloToolStatus,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  detectToolViewLocale,
  extractToolErrorMessage,
  lifecycleStatusLabel,
  resolveBaseToolStatus,
  translateToolView,
  useSafeToolDisclosure,
  type AvenloToolViewProps,
  type ToolBlockLike,
  type ToolViewLocale,
  type ToolViewLocaleKey,
} from './toolview-locales.ts'

/** Declarative view model returned by a toolview card builder. */
export interface ToolViewSpec {
  readonly title: string
  readonly summary?: string | undefined
  readonly status?: AvenloToolStatus | undefined
  readonly statusLabel?: string | undefined
  readonly fields?: readonly AvenloKeyValueField[] | undefined
  readonly items?: readonly AvenloKeyValueListItem[] | undefined
  readonly note?: string | undefined
  readonly errorText?: string | undefined
}

/** Normalized inputs passed into a key-value toolview card builder. */
export interface ToolViewBuildContext {
  readonly block: ToolBlockLike
  readonly status: AvenloToolStatus
  readonly locale: ToolViewLocale
  readonly parsed: Record<string, unknown> | null
  readonly rawText: string
}

/** Return a trimmed non-empty string, or `undefined`. */
export const strVal = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined)

/** Return a finite number, or `undefined`. */
export const numVal = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** Extract a localized error or stopped fallback message for a tool block. */
function errorFor(status: AvenloToolStatus, block: ToolBlockLike, locale: ToolViewLocale): string | undefined {
  if (status !== 'error' && status !== 'stopped') return undefined
  return extractToolErrorMessage(block, translateToolView(locale, status === 'stopped' ? 'stoppedDetailFallback' : 'errorDetailFallback'))
}

/** Map a wire enum token through a toolview locale key dictionary. */
export function lookupLabel(map: Readonly<Record<string, ToolViewLocaleKey>>, raw: unknown, locale: ToolViewLocale): string {
  if (typeof raw !== 'string') return ''
  const key = map[raw]
  return key !== undefined ? translateToolView(locale, key) : ''
}

/**
 * Create a memoized `AvenloKeyValueCard` toolview component from a declarative builder.
 * @param icon - Leading icon rendered in the tool card header.
 * @param build - Pure builder deriving card fields and status from parsed tool output.
 * @returns Memoized toolview component ready for `tool.call.toolview` slot registration.
 */
export function createKeyValueToolView(
  icon: ReactNode,
  build: (ctx: ToolViewBuildContext) => ToolViewSpec,
): ComponentType<AvenloToolViewProps> {
  return memo(function AvenloMemoryKeyValueToolView(props: AvenloToolViewProps) {
    const disclosure = useSafeToolDisclosure(props.useDisclosure)
    const locale = useMemo(() => detectToolViewLocale(props.t('close')), [props.t])
    const baseStatus = resolveBaseToolStatus(props.phase, props.block)
    const spec = useMemo(() => {
      const rawText = baseStatus === 'done' ? extractFirstTextContent(props.block.content) : ''
      const parsed = rawText.length > 0 ? parseToolJsonObject(rawText) : null
      return build({ block: props.block, status: baseStatus, locale, parsed, rawText })
    }, [props.block, baseStatus, locale])
    const effectiveStatus = spec.status ?? baseStatus
    return (
      <AvenloKeyValueCard
        toolName={props.toolName}
        icon={icon}
        title={spec.title}
        summary={spec.summary}
        status={effectiveStatus}
        statusLabel={spec.statusLabel ?? lifecycleStatusLabel(locale, effectiveStatus)}
        fields={spec.fields}
        items={spec.items}
        note={spec.note}
        errorText={spec.errorText ?? errorFor(baseStatus, props.block, locale)}
        open={disclosure.expanded}
        onToggle={disclosure.toggle}
        inspect={props.inspect}
        inspectLabel={translateToolView(locale, 'inspectCall')}
      />
    )
  })
}
