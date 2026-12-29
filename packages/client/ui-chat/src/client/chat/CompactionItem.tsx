// A compaction marker does not replace shadowed transcript rows. It expands inline
// while the current window includes its cited summary; an older checkpoint still
// opens the Sidebar preview when the preview service is available.

import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  IconApiOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  MarkdownText,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import type { CompactionSummaryNode } from '../contract/snapshot.ts'
import { markdownLabels } from '../markdown-labels.ts'
import css from './MessageItem.module.css'

/** Session-bound checkpoint navigation for manual and automatic compaction rows. */
export interface CompactionRowInjected {
  hooks: { compactionPreview: ObservableSnapshot<boolean> }
  openCompaction: (seq: number, signal: AbortSignal) => Promise<string | null>
}

interface CompactionItemProps {
  openCompaction: CompactionRowInjected['openCompaction'] | undefined
  node: CompactionSummaryNode
  /** Optional command title for a manual compaction folded into this marker. */
  title?: string
  /** Command settlement text used when structured compaction counts are unavailable. */
  fallbackSummary?: string | null
  /** The owning view's locale seat. */
  t: ChatViewSlotProps['t']
}

/**
 * Renders the model-history compaction marker.
 * @param props - the marker node off the snapshot cache and the Sidebar opener.
 * @returns the marker row, with the summary disclosure when one is available.
 */
export const CompactionItem = memo(function CompactionItem({
  node,
  openCompaction,
  title,
  fallbackSummary,
  t,
}: CompactionItemProps) {
  const [expanded, setExpanded] = useState(false)
  const labels = useMemo(() => markdownLabels(t), [t])
  const summarySeq = node.summaryEventSeq
  const inline = node.summary !== null
  const sidebarAvailable = openCompaction !== undefined && summarySeq !== null
  const available = inline || sidebarAvailable
  const pending = useRef<AbortController | null>(null)
  const [opening, setOpening] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  useEffect(() => {
    pending.current = null
    setOpening(false)
    setFailure(null)
    return () => { pending.current?.abort() }
  }, [node.seq, summarySeq, openCompaction])
  const openSidebar = async (): Promise<void> => {
    if (!sidebarAvailable || pending.current !== null) return
    const controller = new AbortController()
    pending.current = controller
    setOpening(true)
    setFailure(null)
    try {
      const result = await openCompaction(summarySeq, controller.signal)
      if (!controller.signal.aborted) setFailure(result)
    } catch (error) {
      if (!controller.signal.aborted) setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      if (pending.current === controller) pending.current = null
      if (!controller.signal.aborted) setOpening(false)
    }
  }
  const summary = node.shadowedItemCount !== null && node.shadowedTokenCount !== null
    ? t('message.compaction.completed', {
      items: node.shadowedItemCount,
      tokens: node.shadowedTokenCount,
    })
    : fallbackSummary
      ?? (inline
        ? t('message.compaction.expand')
        : sidebarAvailable ? t('message.compaction.open') : t('message.compaction.unavailable'))
  return (
    <div className={css.compactionRow} data-expanded={inline && expanded ? '' : undefined}>
      <div className={css.compactionHeader}>
        <button
          type="button"
          className={css.compactionButton}
          disabled={!available || (!inline && opening)}
          aria-expanded={inline ? expanded : undefined}
          aria-busy={inline ? undefined : opening}
          data-compaction-seq={node.seq}
          onClick={() => {
            if (inline) setExpanded(value => !value)
            else void openSidebar()
          }}
        >
          <span className={css.compactionLeading} aria-hidden>
            <span className={css.compactionContextIcon} data-compaction-icon="context">
              <IconApiOutlineRegular />
            </span>
            <span
              className={css.compactionDisclosureIcon}
              data-compaction-disclosure={inline ? (expanded ? 'expanded' : 'collapsed') : 'sidebar'}
            >
              {inline && expanded ? <IconChevronDownOutlineRegular /> : <IconChevronRightOutlineRegular />}
            </span>
          </span>
          <span className={css.compactionTitle}>{title ?? t('message.compaction')}</span>
          <span className={css.compactionSep} aria-hidden />
          <span className={css.compactionSummary}>{summary}</span>
        </button>
        {inline && sidebarAvailable && (
          <Tooltip label={t('message.compaction.open')} side="top" portal delayMs={200}>
            <button
              type="button"
              className={css.compactionSidebarButton}
              aria-label={t('message.compaction.open')}
              aria-busy={opening}
              disabled={opening}
              onClick={() => { void openSidebar() }}
            >
              <IconChevronRightOutlineRegular />
            </button>
          </Tooltip>
        )}
      </div>
      {inline && expanded && node.summary !== null && (
        <div className={css.compactionBody}><MarkdownText text={node.summary} labels={labels} /></div>
      )}
      {failure !== null && <p role="alert">{failure}</p>}
    </div>
  )
})
