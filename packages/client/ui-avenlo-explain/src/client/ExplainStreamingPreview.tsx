/**
 * Live streaming preview card for `avenlo_explain_widget` during `preparing` / `start` phases.
 * Renders arrived HTML/CSS/SVG incrementally inside the exact offline security shell with
 * `--avenlo-explain-*` + `[data-ds-dark-theme]` theme synchronization and ~150ms throttling.
 *
 * @module @deepseek-ai/dsh-client-ui-avenlo-explain/client/ExplainStreamingPreview
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import type { ExplainTranslate, SharedHostThemeSnapshot } from './explain-card-runtime.ts'
import css from './ExplainWidgetCard.module.css'
import {
  EXPLAIN_FRAME_SANDBOX,
  EXPLAIN_HEIGHT_WIRE_KIND,
  EXPLAIN_STREAM_UPDATE_WIRE_KIND,
} from './frame.ts'
import {
  buildExplainStreamingPreviewDoc,
  clampStreamingPreviewHeight,
  STREAMING_PREVIEW_DEFAULT_HEIGHT_PX,
  STREAMING_PREVIEW_MAX_HEIGHT_PX,
  STREAMING_PREVIEW_THROTTLE_MS,
} from './streaming-preview.ts'

/** Props for {@link ExplainStreamingPreview}. */
export interface ExplainStreamingPreviewProps {
  readonly callId: string
  readonly title?: string | undefined
  readonly summary?: string | undefined
  readonly previewHtml: string
  readonly themeBundle: SharedHostThemeSnapshot
  readonly t: ExplainTranslate
}

function useThrottledStreamingHtml(value: string, intervalMs: number): string {
  const [shown, setShown] = useState(value)
  const lastFlushRef = useRef(0)

  useEffect(() => {
    const now = Date.now()
    const elapsed = now - lastFlushRef.current
    if (lastFlushRef.current === 0 || elapsed >= intervalMs) {
      lastFlushRef.current = now
      setShown(value)
      return
    }
    const timer = setTimeout(() => {
      lastFlushRef.current = Date.now()
      setShown(value)
    }, intervalMs - elapsed)
    return () => { clearTimeout(timer) }
  }, [value, intervalMs])

  return shown
}

/**
 * Sandboxed incremental preview card mounted while `avenlo_explain_widget` HTML is still streaming.
 * Unmounts cleanly once the settled `ExplainWidgetMeta` arrives.
 */
export const ExplainStreamingPreview = memo(function ExplainStreamingPreview({
  callId,
  title,
  summary,
  previewHtml,
  themeBundle,
  t,
}: ExplainStreamingPreviewProps): React.JSX.Element {
  const throttledHtml = useThrottledStreamingHtml(previewHtml, STREAMING_PREVIEW_THROTTLE_MS)
  const previewToken = `stream:${callId}`
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const latestThemeRef = useRef(themeBundle)
  latestThemeRef.current = themeBundle
  const latestHtmlRef = useRef(throttledHtml)
  latestHtmlRef.current = throttledHtml
  const lastSyncedThemeJsonRef = useRef('')
  const loadedRef = useRef(false)
  const [layout, setLayout] = useState<{ readonly height: number; readonly scrollable: boolean }>({
    height: STREAMING_PREVIEW_DEFAULT_HEIGHT_PX,
    scrollable: false,
  })

  const srcDoc = useMemo(() => {
    const initial = latestThemeRef.current
    lastSyncedThemeJsonRef.current = initial.payloadJson
    loadedRef.current = false
    return buildExplainStreamingPreviewDoc({
      theme: initial.theme,
      token: previewToken,
    })
  }, [previewToken])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onMessage = (event: MessageEvent): void => {
      const iframeWin = iframeRef.current?.contentWindow
      if (iframeWin === null || iframeWin === undefined || event.source !== iframeWin) return
      const data: unknown = event.data
      if (data === null || typeof data !== 'object' || Array.isArray(data)) return
      const record = data as Record<string, unknown>
      if (record['type'] !== EXPLAIN_HEIGHT_WIRE_KIND || record['token'] !== previewToken) return
      const reported = record['height']
      if (typeof reported !== 'number' || !Number.isFinite(reported)) return
      const clamped = clampStreamingPreviewHeight(reported)
      const scrollable = reported > STREAMING_PREVIEW_MAX_HEIGHT_PX
      setLayout(prev => (prev.height === clamped && prev.scrollable === scrollable
        ? prev
        : { height: clamped, scrollable }))
    }
    window.addEventListener('message', onMessage)
    return () => { window.removeEventListener('message', onMessage) }
  }, [previewToken])

  const pushStreamHtml = useCallback((html: string): void => {
    iframeRef.current?.contentWindow?.postMessage({
      type: EXPLAIN_STREAM_UPDATE_WIRE_KIND,
      html,
    }, '*')
  }, [])

  useEffect(() => {
    if (!loadedRef.current) return
    pushStreamHtml(throttledHtml)
  }, [pushStreamHtml, throttledHtml])

  useEffect(() => {
    if (!loadedRef.current) return
    if (themeBundle.payloadJson === lastSyncedThemeJsonRef.current) return
    lastSyncedThemeJsonRef.current = themeBundle.payloadJson
    iframeRef.current?.contentWindow?.postMessage(themeBundle.payload, '*')
  }, [themeBundle])

  const handleLoad = useCallback((): void => {
    loadedRef.current = true
    const currentTheme = latestThemeRef.current
    if (currentTheme.payloadJson !== lastSyncedThemeJsonRef.current) {
      lastSyncedThemeJsonRef.current = currentTheme.payloadJson
      iframeRef.current?.contentWindow?.postMessage(currentTheme.payload, '*')
    }
    pushStreamHtml(latestHtmlRef.current)
  }, [pushStreamHtml])

  const displayTitle = title !== undefined && title.trim().length > 0 ? title.trim() : t('fallbackTitle')

  return (
    <div
      className={css.card}
      data-avenlo-explain-card="streaming"
      aria-busy="true"
    >
      <div className={`${css.header} ${css.streamingHeader}`}>
        <div className={css.titleGroup}>
          <span className={css.cardHeading}>{displayTitle}</span>
          {summary !== undefined && summary.trim().length > 0 && (
            <span className={css.cardCaption}>{summary.trim()}</span>
          )}
        </div>
        <span
          className={css.streamingBadge}
          role="status"
          data-avenlo-explain-streaming-badge=""
        >
          <span className={css.streamingDot} aria-hidden="true" />
          {t('streamingPreviewBadge')}
        </span>
      </div>
      <div className={css.stageSlot} style={{ height: `${String(layout.height)}px` }}>
        <iframe
          key={previewToken}
          ref={iframeRef}
          className={css.frame}
          sandbox={EXPLAIN_FRAME_SANDBOX}
          srcDoc={srcDoc}
          onLoad={handleLoad}
          style={{
            height: `${String(layout.height)}px`,
            colorScheme: themeBundle.theme.colorScheme,
          }}
          title={t('streamingPreviewFrameLabel', { name: displayTitle })}
          aria-label={t('streamingPreviewFrameLabel', { name: displayTitle })}
        />
      </div>
      {layout.scrollable && (
        <div className={css.streamingScrollHint} data-avenlo-explain-streaming-scroll-hint="">
          {t('streamingPreviewScrollHint')}
        </div>
      )}
    </div>
  )
})
