/**
 * Persistent root `shell.overlay` host for direct Knowledge citation previews.
 * Allows Study Workbench, Memory Book, and Graph deep links to open source excerpts
 * even when no Conversation `KnowledgeEntry` header capsule is mounted.
 */
import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import type * as React from 'react'
import type { CitationPreviewRequest } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import {
  AVENLO_OPEN_KNOWLEDGE_EVENT,
  pickDefined,
  sanitizeClientStudySourceRef,
  type StudyOpenKnowledgeDetail,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { parseDeepLinkCitationPreview, type DeepLinkCitationPreview } from './deep-link-citation.ts'
import type { PrefillKnowledgeDraft } from './KnowledgeCitations.tsx'
import type { NS } from './locales.ts'
import type { ReadCitationPreview } from './remote.ts'

const LazyCitationPreviewModal = lazy(() =>
  import('./CitationPreviewModal.tsx').then(module => ({ default: module.CitationPreviewModal })),
)

/** Injected capabilities backing {@link KnowledgeCitationOverlay}. */
export interface KnowledgeCitationOverlayInjected {
  readonly readCitationPreview?: ReadCitationPreview
  readonly prefillDraft?: PrefillKnowledgeDraft
  readonly onResync?: (request: CitationPreviewRequest, sessionId?: string) => Promise<void> | void
  readonly getActiveSessionId?: () => string | undefined
  readonly getActiveWorkspaceId?: () => string | undefined
}

/** Props passed to {@link KnowledgeCitationOverlay}. */
export type KnowledgeCitationOverlayProps =
  PropsLocale<typeof NS>
  & InjectFace<KnowledgeCitationOverlayInjected>

interface ActiveOverlayPreview extends DeepLinkCitationPreview {
  readonly seq: number
  readonly sessionId?: string
}

/**
 * Listen globally for `AVENLO_OPEN_KNOWLEDGE_EVENT` deep links with a valid relative path,
 * cancel the event so `KnowledgeEntry` does not open a duplicate modal, and render
 * `CitationPreviewModal` at the root overlay layer.
 * @param props - Locale translator and optional citation preview / resync / draft-prefill callbacks.
 * @returns Lazy citation modal portal when active, or `null` when idle.
 */
export function KnowledgeCitationOverlay({
  readCitationPreview,
  prefillDraft,
  onResync,
  getActiveSessionId,
  getActiveWorkspaceId,
  t,
}: KnowledgeCitationOverlayProps): React.JSX.Element | null {
  const [activePreview, setActivePreview] = useState<ActiveOverlayPreview | null>(null)

  const handleClose = useCallback((): void => {
    setActivePreview(null)
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onOpenKnowledge = (event: Event): void => {
      if (event.defaultPrevented) return
      const detail = (event as CustomEvent<StudyOpenKnowledgeDetail | undefined>).detail
      if (detail?.open === false) {
        setActivePreview(null)
        return
      }
      if (readCitationPreview === undefined) return
      const explicitWorkspaceId = sanitizeClientStudySourceRef(detail)?.workspaceId
      const fallbackWorkspaceId = explicitWorkspaceId ?? (detail?.libraryId === undefined ? getActiveWorkspaceId?.() : undefined)
      const deepLink = parseDeepLinkCitationPreview(detail, fallbackWorkspaceId)
      if (deepLink === null) return
      event.preventDefault()
      const explicitSession = typeof detail?.sessionId === 'string' && detail.sessionId.trim() !== ''
        ? detail.sessionId.trim()
        : undefined
      setActivePreview(prev => ({
        ...deepLink,
        seq: (prev?.seq ?? 0) + 1,
        ...pickDefined({ sessionId: explicitSession }),
      }))
    }
    window.addEventListener(AVENLO_OPEN_KNOWLEDGE_EVENT, onOpenKnowledge)
    return () => { window.removeEventListener(AVENLO_OPEN_KNOWLEDGE_EVENT, onOpenKnowledge) }
  }, [getActiveWorkspaceId, readCitationPreview])

  const handleResync = useCallback(async (): Promise<void> => {
    if (onResync === undefined || activePreview === null) return
    await onResync(activePreview.request, activePreview.sessionId ?? getActiveSessionId?.())
  }, [activePreview, getActiveSessionId, onResync])

  if (activePreview === null || readCitationPreview === undefined) return null

  const resolvedSessionId = activePreview.sessionId ?? getActiveSessionId?.()

  return (
    <Suspense fallback={null}>
      <LazyCitationPreviewModal
        key={activePreview.seq}
        request={activePreview.request}
        {...pickDefined({
          title: activePreview.title,
          sessionId: resolvedSessionId,
          prefillDraft,
          onResync: onResync === undefined ? undefined : handleResync,
        })}
        readCitationPreview={readCitationPreview}
        onClose={handleClose}
        t={t}
      />
    </Suspense>
  )
}
