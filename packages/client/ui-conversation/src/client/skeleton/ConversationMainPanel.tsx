import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ConversationSlotProps } from '../contract/slots.ts'
import type { ConversationSnapshot } from '../contract/snapshot.ts'
import { ConversationWidthControls } from './ConversationWidthControls.tsx'
import { SessionAggregateCard } from './SessionAggregateCard.tsx'
import css from './ConversationRoot.module.css'

const CONTENT_SLOTS = { widthControls: ConversationWidthControls }
const selectSessionMissing = (s: SessionSnapshot | undefined): boolean => s === undefined
const selectSessionBlank = (s: SessionSnapshot | undefined): boolean => s?.blank ?? true
const selectSessionAwaitingFirstTurn = (s: SessionSnapshot | undefined): boolean => s?.awaitingFirstTurn ?? false
const selectSessionRunning = (s: SessionSnapshot | undefined): boolean => s?.running ?? false
const selectSessionPromptAttempted = (s: SessionSnapshot | undefined): boolean => s?.promptAttempted ?? false
const selectSessionOpenState = (s: SessionSnapshot | undefined) => s?.openState
const selectParentAvailabilityPending = (s: SessionSnapshot | undefined): boolean =>
  s?.subagent?.address.mode === 'continuable' && s.subagent.treeRootAvailable === undefined
const selectConvMissing = (s: ConversationSnapshot | undefined): boolean => s === undefined
const selectConvActiveTargets = (s: ConversationSnapshot | undefined): boolean => (s?.activeTargets.size ?? 0) > 0

/**
 * Render the existing main Conversation frame around the extracted content.
 * @param props - the original `main.conversation` Slot props.
 * @returns the unchanged root, Header, content, and width-control subtree.
 */
export function ConversationMainPanel(props: ConversationSlotProps) {
  const { sessionId, useSession, useSessions, useSessionStatus, useConversation, renderSlot, renderFactorySlot, openWorkspace } = props
  const sessionMissing = useSession(selectSessionMissing)
  const sessionBlank = useSession(selectSessionBlank)
  const sessionAwaitingFirstTurn = useSession(selectSessionAwaitingFirstTurn)
  const sessionRunning = useSession(selectSessionRunning)
  const sessionPromptAttempted = useSession(selectSessionPromptAttempted)
  const openState = useSession(selectSessionOpenState)
  const parentAvailabilityPending = useSession(selectParentAvailabilityPending) === true
  const conversationMissing = useConversation(selectConvMissing)
  const hasActiveTargets = useConversation(selectConvActiveTargets)
  const shellPhase = sessionMissing || conversationMissing
    ? 'blank'
    : (hasActiveTargets || (!sessionBlank && !sessionAwaitingFirstTurn) || sessionRunning)
      ? 'active'
      : sessionPromptAttempted
        ? 'engaging'
        : 'blank'
  const summaryBlank = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.blank)

  // While a session is still replaying (loading + blank) the hero/docked
  // choice is unknowable — render the composer hidden instead of flashing
  // the centered hero and snapping to the docked bar (or vice versa).
  // Exemption: a session the list summary already proves blank can only
  // land on the hero, so hiding would blank the column for the whole
  // history round-trip (the startup auto-selection flash) for nothing.
  // The exemption is deliberately open-state-wide, not loading-only: a
  // summary-blank session is the hero before its open starts (`cold`) and
  // after one fails (`error`) for the same reason — there is no history.
  // A restored continuable subagent waits for the Host to resolve whether its
  // subagent tree root is live; this keeps the composer hidden instead of
  // briefly rendering the parent-offline takeover.
  const settling = sessionId !== undefined && (
    (shellPhase === 'blank' && openState === 'loading' && summaryBlank !== true)
    || parentAvailabilityPending
  )
  const hero = sessionId === undefined
    || (shellPhase === 'blank' && (openState === 'open' || summaryBlank === true))
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'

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
        {phase === 'active' && sessionId !== undefined && (
          <SessionAggregateCard
            sessionId={sessionId}
            useConversation={useConversation}
            useSessions={useSessions}
            useSessionStatus={useSessionStatus}
          />
        )}
      </div>
    </div>
  )
}
