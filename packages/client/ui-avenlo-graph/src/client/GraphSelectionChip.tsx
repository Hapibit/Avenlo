/** 输入区只读提示：当前会话图选区已同步给逻辑模型，并可从这里清除。 */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { GraphSelectionState } from '@deepseek-ai/dsh-avenlo-graph/types'
import type { GraphKey } from './locales.ts'
import { selectionResult, waitForRetry, type GraphSelectionRemote } from './selection-remote.ts'
import { reportOptionalGraphError } from './session-store-helpers.ts'
import css from './GraphSelectionChip.module.css'

/** 由图插件注册时注入；Remote 不可用时整个提示隐藏。 */
export interface GraphSelectionChipInjected {
  selection?: GraphSelectionRemote | undefined
  /** Transport reset resumes an exhausted subscription without polling indefinitely. */
  subscribeReconnect?: ((listener: () => void, sessionId: string) => () => void) | undefined
}

type Props = PropsRuntime<'conversation.input.left'> & PropsLocale<'avenloGraph'> & GraphSelectionChipInjected

const INITIAL_WATCH_RETRY_MS = 250
const MAX_WATCH_RETRY_MS = 2000

function counts(t: (key: GraphKey) => string, state: GraphSelectionState): string {
  const parts: string[] = []
  if (state.selection.nodeCount > 0) parts.push(t('selectionChipNodes').replace('{count}', String(state.selection.nodeCount)))
  if (state.selection.edgeCount > 0) parts.push(t('selectionChipEdges').replace('{count}', String(state.selection.edgeCount)))
  return parts.join(' · ')
}

/**
 * 订阅 Host 的会话选区域；首帧立即恢复已有提示，清除后自动隐藏。
 * 不在本地保存第二份真源，点击清除也只调用 Host。
 */
export function GraphSelectionChip({ t, sessionId, selection, subscribeReconnect }: Props): React.JSX.Element | null {
  const [entry, setEntry] = useState<{ sessionId: string; selection: GraphSelectionRemote; state: GraphSelectionState } | null>(null)
  const [watchGeneration, setWatchGeneration] = useState(0)
  const watchOwner = useRef<AbortController | undefined>(undefined)

  useEffect(() => subscribeReconnect?.(() => { setWatchGeneration(current => current + 1) }, sessionId), [subscribeReconnect, sessionId])

  useEffect(() => {
    if (selection === undefined) return
    void watchGeneration
    const controller = new AbortController()
    watchOwner.current = controller
    setEntry(null)
    void (async () => {
      let retryDelay = INITIAL_WATCH_RETRY_MS
      for (let retries = 0; retries < 5 && !controller.signal.aborted; retries++) {
        const attempt = new AbortController()
        const signal = AbortSignal.any([controller.signal, attempt.signal])
        try {
          for await (const next of selection.watch(sessionId, signal)) {
            if (signal.aborted) return
            setEntry(next === null ? null : { sessionId, selection, state: next })
          }
        } catch (error: unknown) {
          reportOptionalGraphError('selectionChipWatch', error, signal)
          if (!signal.aborted) setEntry(null)
        } finally {
          attempt.abort()
        }
        if (retries === 4 || !await waitForRetry(retryDelay, controller.signal)) return
        retryDelay = Math.min(retryDelay * 2, MAX_WATCH_RETRY_MS)
      }
    })()
    return () => { controller.abort() }
  }, [selection, sessionId, watchGeneration])

  if (entry === null || entry.selection !== selection || entry.sessionId !== sessionId) return null
  const { state } = entry
  const total = state.selection.nodeCount + state.selection.edgeCount
  if (total === 0) return null
  const countText = counts(t, state)
  const singleNodeLabel = state.selection.nodeCount === 1
    && state.selection.edgeCount === 0
    ? state.selection.nodes[0]?.label.trim()
    : undefined
  const graphLabel = state.graph.name || t('selectionChipTitle')
  const title = [t('selectionChipTitle'), graphLabel, singleNodeLabel ?? countText,
    state.graph.dirty ? t('selectionChipDirty') : undefined].filter(Boolean).join(' · ')
  return (
    <div className={css.chip} role="status" aria-live="polite" aria-label={title} title={title}>
      <span className={css.dot} aria-hidden="true" />
      {singleNodeLabel !== undefined && singleNodeLabel.length > 0 ? (
        <span className={css.text}>
          <span className={css.srOnly}>{`${graphLabel} · `}</span>
          <span className={css.name}>{singleNodeLabel}</span>
          {state.graph.dirty ? <span className={css.dirty} role="img" aria-label={t('selectionChipDirty')}>•</span> : null}
        </span>
      ) : (
        <span className={css.text}>
          <span className={css.name}>{graphLabel}</span>
          <span className={css.counts}>{countText}</span>
          {state.graph.dirty ? <span className={css.dirty} role="img" aria-label={t('selectionChipDirty')}>•</span> : null}
        </span>
      )}
      <button
        type="button"
        className={css.clear}
        aria-label={t('selectionChipClear')}
        title={t('selectionChipClear')}
        onMouseDown={(event) => { event.preventDefault() }}
        onClick={() => {
          const owner = watchOwner.current
          void selectionResult(selection.update(sessionId, {
            graph: state.graph,
            selection: { nodes: [], edges: [], nodeCount: 0, edgeCount: 0, truncated: false },
          }, owner?.signal)).catch((error: unknown) => {
            reportOptionalGraphError('selectionChipClear', error, owner?.signal)
            if (owner?.signal.aborted === false) setWatchGeneration(current => current + 1)
          })
        }}
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true" focusable="false">
          <path d="M12 4 4 12M4 4l8 8" />
        </svg>
      </button>
    </div>
  )
}
