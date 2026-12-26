/**
 * Compact 1-line `tool.call.toolview` receipt rendered inside the collapsed `已调用工具` group
 * while the interactive `ExplainWidgetCard` itself stands promoted on the main Chat flow.
 */

import type * as React from 'react'
import { DisclosureRow, IconDeliverDocRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import css from './ExplainToolRow.module.css'
import { parseExplainWidgetMeta, readStreamedWidgetTitle } from './frame.ts'
import type { NS } from './locales.ts'
import {
  extractPartialExplainArgs,
  readPartialArgsFromPreparingBlock,
} from './streaming-preview.ts'

/** Complete props passed to {@link ExplainToolRow}. */
export type ExplainToolRowProps = ToolCallViewProps & PropsLocale<typeof NS>

/* v8 ignore next -- Non-expandable receipt rows never fire DisclosureRow's toggle callback. */
const noop = (): void => undefined

/**
 * Render a 1-line tool-call receipt for `avenlo_explain_widget` inside `ToolCallTree`.
 * @param props - Atomic tool call stage props and localized copy.
 * @returns Single-line status receipt row.
 */
export function ExplainToolRow(props: ExplainToolRowProps): React.JSX.Element {
  if (props.phase === 'preparing') {
    const partial = readPartialArgsFromPreparingBlock(props.block.args)
    const hasStreamedHtml = partial.html !== undefined && partial.html.trim().length > 0
    const statusText = partial.action === 'update'
      ? props.t('toolRowUpdating')
      : hasStreamedHtml
        ? props.t('toolRowStreaming')
        : undefined
    const showSummary = statusText !== undefined || (partial.title !== undefined && partial.title.length > 0)
    return (
      <div
        role="status"
        data-tool="avenlo_explain_widget"
        data-avenlo-explain-tool-row="preparing"
        aria-label={props.t('toolRowPreparing')}
      >
        <DisclosureRow
          title={props.t('toolRowTitle')}
          icon={<IconDeliverDocRegular size={14} />}
          open={false}
          expandable={false}
          onToggle={noop}
          running
          collapsedContent={showSummary
            ? (
              <span className={css.summary}>
                {statusText !== undefined && <span className={css.stateText}>{statusText}</span>}
                {partial.title !== undefined && partial.title.length > 0 && (
                  <span className={css.widgetTitle}>{partial.title}</span>
                )}
              </span>
            )
            : undefined}
        />
      </div>
    )
  }

  const { block, inspect, t } = props
  const settled = 'kind' in block
  const state = !settled
    ? 'running'
    : block.error?.code === 'interrupted'
      ? 'stopped'
      : block.isError
        ? 'error'
        : 'done'
  const settledMeta = settled && !block.isError ? parseExplainWidgetMeta(block.meta) : null
  const rawArgs = settled ? block.call?.argsRaw : block.argsRaw
  const partialArgs = settled ? {} : extractPartialExplainArgs(rawArgs)
  const widgetTitle = settledMeta?.title ?? partialArgs.title ?? readStreamedWidgetTitle(rawArgs, '')
  const statusLabel = state === 'running'
    ? (partialArgs.action === 'update' ? t('toolRowUpdating') : t('toolRowRunning'))
    : state === 'stopped'
      ? t('toolRowStopped')
      : state === 'error'
        ? t('toolRowError')
        : t('toolRowDone')

  return (
    <div data-tool="avenlo_explain_widget" data-avenlo-explain-tool-row={state}>
      <DisclosureRow
        title={t('toolRowTitle')}
        icon={<IconDeliverDocRegular size={14} />}
        open={false}
        expandable={false}
        onToggle={noop}
        running={state === 'running'}
        collapsedContent={(
          <span className={css.summary}>
            <span className={css.stateText}>{statusLabel}</span>
            {widgetTitle.length > 0 && <span className={css.widgetTitle}>{widgetTitle}</span>}
            {inspect !== undefined && (
              <button
                type="button"
                className={css.inspectBtn}
                onClick={(event) => {
                  event.stopPropagation()
                  inspect()
                }}
              >
                {t('inspectCall')}
              </button>
            )}
          </span>
        )}
      />
    </div>
  )
}
