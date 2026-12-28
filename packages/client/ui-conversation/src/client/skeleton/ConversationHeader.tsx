/** Resident conversation navigation and Session-specific header content. */
import clsx from 'clsx'
import type { ConversationHeaderProps } from '../contract/slots.ts'
import type { ConversationSnapshot } from '../contract/snapshot.ts'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import css from './ConversationRoot.module.css'

const selectSessionMissing = (s: SessionSnapshot | undefined): boolean => s === undefined
const selectSessionBlank = (s: SessionSnapshot | undefined): boolean => s?.blank ?? true
const selectSessionAwaitingFirstTurn = (s: SessionSnapshot | undefined): boolean => s?.awaitingFirstTurn ?? false
const selectSessionRunning = (s: SessionSnapshot | undefined): boolean => s?.running ?? false
const selectSessionPromptAttempted = (s: SessionSnapshot | undefined): boolean => s?.promptAttempted ?? false
const selectConvMissing = (s: ConversationSnapshot | undefined): boolean => s === undefined
const selectConvActiveTargets = (s: ConversationSnapshot | undefined): boolean => (s?.activeTargets.size ?? 0) > 0

/**
 * Keeps global navigation available before a Session exists.
 * @param props - Optional Session sources and authorized header slots.
 * @returns The persistent header with any selected Session's title and views.
 */
export function ConversationHeader({ sessionId, useSession, useConversation, renderSlot }: ConversationHeaderProps) {
  const sessionMissing = useSession(selectSessionMissing) ?? true
  const sessionBlank = useSession(selectSessionBlank) ?? true
  const sessionAwaitingFirstTurn = useSession(selectSessionAwaitingFirstTurn) ?? false
  const sessionRunning = useSession(selectSessionRunning) ?? false
  const sessionPromptAttempted = useSession(selectSessionPromptAttempted) ?? false
  const conversationMissing = useConversation(selectConvMissing) ?? true
  const hasActiveTargets = useConversation(selectConvActiveTargets) ?? false
  const phaseActive = hasActiveTargets || (!sessionBlank && !sessionAwaitingFirstTurn) || sessionRunning
  const blank = sessionMissing
    || conversationMissing
    || (sessionBlank && !phaseActive && !sessionPromptAttempted)
  return (
    <header className={clsx(css.header, blank && css.headerBlank, sessionId === undefined && css.headerSessionless)} data-window-drag>
      <div className={css.headerLeading} data-conversation-header-leading="">
        {renderSlot('conversation.header.leading', {})}
      </div>
      {sessionId === undefined
        ? <div className={css.titleRow} />
        : renderSlot('conversation.session.header', { hideChrome: blank })}
    </header>
  )
}
