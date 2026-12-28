import { lazy, Suspense } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { ConversationSlotProps } from '../contract/slots.ts'
import { conversationPhase } from '../contract/snapshot.ts'
import {
  useSessionAggregateCardOpen,
  useSidebarRightOpen,
  useViewportWide,
} from '../session-aggregate-ui-store.ts'
import { ConversationWidthControls } from './ConversationWidthControls.tsx'
import css from './ConversationRoot.module.css'

const CONTENT_SLOTS = { widthControls: ConversationWidthControls }
const LazySessionAggregateCard = lazy(() =>
  import('./SessionAggregateCard.tsx')
    .then(mod => ({ default: mod.SessionAggregateCard }))
    .catch((error: unknown) => {
      console.warn('Conversation summary unavailable', error)
      return { default: () => null }
    }),
)

/**
 * Render the existing main Conversation frame around the extracted content.
 * @param props - the original `main.conversation` Slot props.
 * @returns the unchanged root, Header, content, and width-control subtree.
 */
export function ConversationMainPanel(props: ConversationSlotProps) {
  const { sessionId, useSession, useSessions, useSessionStatus, useConversation, renderSlot, renderFactorySlot, openWorkspace } = props
  const session = useSession(s => s)
  const conversation = useConversation(s => s)
  const shellPhase = session === undefined || conversation === undefined
    ? 'blank'
    : conversationPhase(session, conversation)
  const openState = session?.openState
  const summaryBlank = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.blank)

  // Hide the composer while replay could still switch between hero and docked layouts. A summary that
  // already establishes a blank Session can show the hero even before opening or after an open
  // failure.
  const settling = sessionId !== undefined && shellPhase === 'blank' && openState === 'loading' && summaryBlank !== true
  const hero = sessionId === undefined
    || (shellPhase === 'blank' && (openState === 'open' || summaryBlank === true))
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'
  const wide = useViewportWide()
  const sidebarRightOpen = useSidebarRightOpen(sessionId)
  const aggregateOpen = useSessionAggregateCardOpen(sessionId, wide, sidebarRightOpen)

  return (
    <div className={css.root} data-phase={phase}>
      {renderSlot('conversation.header', {})}
      <div className={css.mainArea}>
        {renderFactorySlot('conversation.content', {
          variant: 'main',
          phase,
          hero,
          onWorkspaceSelected: openWorkspace,
        }, {
          slots: CONTENT_SLOTS,
        })}
        {phase === 'active' && sessionId !== undefined && aggregateOpen && (
          <Suspense fallback={null}>
            <LazySessionAggregateCard
              sessionId={sessionId}
              useConversation={useConversation}
              useSessions={useSessions}
              useSessionStatus={useSessionStatus}
            />
          </Suspense>
        )}
      </div>
    </div>
  )
}
