import type React from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type SyntheticEvent } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isImeComposing, useAvenloVirtualizer } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { HomeCard } from '../HomeCard.tsx'
import { translateQqErrorCode, type QqLocale } from './locales.ts'
import {
  createQqChatTranslator,
  formatQqChatTime,
  translateTestPushReason,
} from './qq-chat-locales.ts'
import type {
  QqChatMessageItem,
  QqCompanionUiRemote,
  QqContactTrustStatus,
  QqConversationSummary,
  QqGatewayStatus,
  QqTestPushReceipt,
} from './qq-contract.ts'
import chatCss from './QqChatPanel.module.css'
import qqCss from './QqCompanionPane.module.css'
import { SelectChevron } from './SelectChevron.tsx'

const MESSAGE_FETCH_LIMIT = 60
const CONVERSATION_VIRTUAL_THRESHOLD = 40
const CONVERSATION_ROW_ESTIMATE_PX = 88
const CONVERSATION_VIEWPORT_HEIGHT_PX = 430
const MESSAGE_VIRTUAL_THRESHOLD = 40
const MESSAGE_ROW_ESTIMATE_PX = 74
const MESSAGE_VIEWPORT_HEIGHT_PX = 380

interface VirtualPosition {
  readonly index: number
  readonly start: number
}

function normalizeTrustValue(raw: string): QqContactTrustStatus | null {
  if (raw === 'known' || raw === 'allowlisted' || raw === 'blocked') return raw
  return null
}

/** Props accepted by `QqChatPanel`. */
export interface QqChatPanelProps {
  readonly panelId: string
  readonly tabId: string
  readonly remote?: QqCompanionUiRemote | undefined
  readonly locale: QqLocale
  readonly gatewayStatus: QqGatewayStatus
  readonly isLoggedIn: boolean
  readonly onNavigateToGateway?: (() => void) | undefined
}

/**
 * Render the 2-pane QQ Chats & Contacts workbench: contact/group sync, trust controls,
 * recent message thread with quote previews, direct message composer, and owner test push.
 * @param props - Tabpanel IDs, Remote bridge, locale, gateway status, login flag, and optional gateway navigation callback.
 * @returns Chats and contacts tabpanel element.
 */
export function QqChatPanel(props: QqChatPanelProps): React.JSX.Element {
  const { panelId, tabId, remote, locale, gatewayStatus, isLoggedIn, onNavigateToGateway } = props
  const copy = useMemo(() => createQqChatTranslator(locale), [locale])
  const searchInputId = useId()
  const composerInputId = useId()

  const [conversations, setConversations] = useState<readonly QqConversationSummary[]>([])
  const [selectedScopeKey, setSelectedScopeKey] = useState<string | null>(null)
  const [messages, setMessages] = useState<readonly QqChatMessageItem[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [syncCounts, setSyncCounts] = useState<{ readonly friends: number; readonly groups: number } | null>(null)
  const [loadingConversations, setLoadingConversations] = useState(false)
  const [loadingMessages, setLoadingMessages] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [sending, setSending] = useState(false)
  const [testingPush, setTestingPush] = useState(false)
  const [busyTrustScopes, setBusyTrustScopes] = useState<ReadonlySet<string>>(() => new Set())
  const [composerText, setComposerText] = useState('')
  const [errorText, setErrorText] = useState<string | null>(null)
  const [statusBanner, setStatusBanner] = useState<string | null>(null)
  const [testPushReceipt, setTestPushReceipt] = useState<QqTestPushReceipt | null>(null)

  const mountedRef = useRef(true)
  const convoReqSeq = useRef(0)
  const msgReqSeq = useRef(0)
  const syncingRef = useRef(false)
  const sendingRef = useRef(false)
  const testingPushRef = useRef(false)
  const busyTrustRef = useRef<Set<string>>(new Set())
  const composingRef = useRef(false)
  const selectedScopeKeyRef = useRef<string | null>(null)
  selectedScopeKeyRef.current = selectedScopeKey
  const prevScopeKeyRef = useRef<string | null>(null)
  const conversationScrollRef = useRef<HTMLDivElement | null>(null)
  const messageScrollRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const selectScopeKey = useCallback((nextScope: string | null): void => {
    if (selectedScopeKeyRef.current !== nextScope) {
      msgReqSeq.current += 1
      setMessages([])
      setTestPushReceipt(null)
      setErrorText(null)
    }
    selectedScopeKeyRef.current = nextScope
    setSelectedScopeKey(nextScope)
  }, [])

  const applyConversations = useCallback((nextList: readonly QqConversationSummary[]): void => {
    setConversations(nextList)
    setSelectedScopeKey((prev) => {
      const next = prev && nextList.some(item => item.scopeKey === prev)
        ? prev
        : (nextList[0]?.scopeKey ?? null)
      selectedScopeKeyRef.current = next
      return next
    })
  }, [])

  const loadConversations = useCallback(async (): Promise<void> => {
    if (!remote) return
    const seq = ++convoReqSeq.current
    setLoadingConversations(true)
    try {
      const res = await remote.listConversations()
      if (!mountedRef.current || seq !== convoReqSeq.current) return
      if (res.ok) {
        applyConversations(res.value)
        setErrorText(null)
      } else {
        setErrorText(translateQqErrorCode(res.message || res.code, locale))
      }
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== convoReqSeq.current) return
      const raw = err instanceof Error ? err.message : 'qq.err.chat_load_failed'
      setErrorText(translateQqErrorCode(raw, locale))
    } finally {
      if (mountedRef.current && seq === convoReqSeq.current) setLoadingConversations(false)
    }
  }, [remote, locale, applyConversations])

  const loadMessages = useCallback(async (scopeKey: string): Promise<void> => {
    if (!remote) return
    const seq = ++msgReqSeq.current
    setLoadingMessages(true)
    try {
      const res = await remote.listMessages({ scopeKey, limit: MESSAGE_FETCH_LIMIT })
      if (!mountedRef.current || seq !== msgReqSeq.current) return
      if (res.ok) {
        setMessages(res.value)
        setErrorText(null)
      } else {
        setErrorText(translateQqErrorCode(res.message || res.code, locale))
      }
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== msgReqSeq.current) return
      const raw = err instanceof Error ? err.message : 'qq.err.chat_messages_failed'
      setErrorText(translateQqErrorCode(raw, locale))
    } finally {
      if (mountedRef.current && seq === msgReqSeq.current) setLoadingMessages(false)
    }
  }, [remote, locale])

  useEffect(() => {
    void loadConversations()
  }, [loadConversations])

  useEffect(() => {
    const scopeChanged = prevScopeKeyRef.current !== selectedScopeKey
    prevScopeKeyRef.current = selectedScopeKey
    if (scopeChanged) {
      msgReqSeq.current += 1
      setMessages([])
      setTestPushReceipt(null)
      setErrorText(null)
    }
    if (!selectedScopeKey) {
      setMessages([])
      setLoadingMessages(false)
      return
    }
    void loadMessages(selectedScopeKey)
  }, [selectedScopeKey, loadMessages])

  const selectedConversation = useMemo(
    () => conversations.find(item => item.scopeKey === selectedScopeKey) ?? null,
    [conversations, selectedScopeKey],
  )

  const filteredConversations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return conversations
    return conversations.filter(item =>
      item.displayName.toLowerCase().includes(q)
      || item.targetId.toLowerCase().includes(q)
      || item.lastMessage.toLowerCase().includes(q),
    )
  }, [conversations, searchQuery])

  const selectedConversationIndices = useMemo<readonly number[]>(() => {
    if (selectedScopeKey === null) return []
    const idx = filteredConversations.findIndex(item => item.scopeKey === selectedScopeKey)
    return idx >= 0 ? [idx] : []
  }, [filteredConversations, selectedScopeKey])

  const getConversationScrollElement = useCallback(() => conversationScrollRef.current, [])
  const estimateConversationSize = useCallback(() => CONVERSATION_ROW_ESTIMATE_PX, [])
  const conversationVirtualizer = useAvenloVirtualizer({
    count: filteredConversations.length,
    getScrollElement: getConversationScrollElement,
    estimateSize: estimateConversationSize,
    threshold: CONVERSATION_VIRTUAL_THRESHOLD,
    overscan: 8,
    initialViewportHeight: CONVERSATION_VIEWPORT_HEIGHT_PX,
    keepMountedIndices: selectedConversationIndices,
  })
  const rawMeasureConversation = conversationVirtualizer.measureElement
  const measureConversationRow = useCallback((node: Element | null): void => {
    if (node !== null && node.getBoundingClientRect().height <= 0) return
    rawMeasureConversation(node)
  }, [rawMeasureConversation])

  const getMessageScrollElement = useCallback(() => messageScrollRef.current, [])
  const estimateMessageSize = useCallback(() => MESSAGE_ROW_ESTIMATE_PX, [])
  const messageVirtualizer = useAvenloVirtualizer({
    count: messages.length,
    getScrollElement: getMessageScrollElement,
    estimateSize: estimateMessageSize,
    threshold: MESSAGE_VIRTUAL_THRESHOLD,
    overscan: 8,
    initialViewportHeight: MESSAGE_VIEWPORT_HEIGHT_PX,
  })
  const rawMeasureMessage = messageVirtualizer.measureElement
  const measureMessageRow = useCallback((node: Element | null): void => {
    if (node !== null && node.getBoundingClientRect().height <= 0) return
    rawMeasureMessage(node)
  }, [rawMeasureMessage])

  const lastMessageId = messages.length > 0 ? (messages[messages.length - 1]?.id ?? null) : null
  const scrollMessagesToIndex = messageVirtualizer.scrollToIndex
  const messagesVirtualized = messageVirtualizer.enabled
  useEffect(() => {
    if (messages.length === 0 || lastMessageId === null) return
    if (messagesVirtualized) {
      scrollMessagesToIndex(messages.length - 1, { align: 'end' })
      return
    }
    const scrollEl = messageScrollRef.current
    if (scrollEl !== null) {
      scrollEl.scrollTop = scrollEl.scrollHeight
    }
  }, [lastMessageId, messages.length, messagesVirtualized, scrollMessagesToIndex, selectedScopeKey])

  const derivedCounts = useMemo(() => {
    if (syncCounts) return syncCounts
    let friends = 0
    let groups = 0
    for (const item of conversations) {
      if (item.targetType === 'group') groups += 1
      else friends += 1
    }
    return { friends, groups }
  }, [syncCounts, conversations])

  const handleSyncContacts = useCallback(async (): Promise<void> => {
    if (!remote || syncingRef.current) return
    syncingRef.current = true
    setSyncing(true)
    setErrorText(null)
    try {
      const res = await remote.syncContacts()
      if (!mountedRef.current) return
      if (res.ok) {
        setSyncCounts({ friends: res.value.friendsCount, groups: res.value.groupsCount })
        applyConversations(res.value.conversations)
        setStatusBanner(copy.syncSuccessStatus(res.value.friendsCount, res.value.groupsCount))
      } else {
        setErrorText(translateQqErrorCode(res.message || res.code, locale))
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return
      const raw = err instanceof Error ? err.message : 'qq.err.chat_sync_failed'
      setErrorText(translateQqErrorCode(raw, locale))
    } finally {
      syncingRef.current = false
      if (mountedRef.current) setSyncing(false)
    }
  }, [applyConversations, copy, locale, remote])

  const handleSyncContactsClick = useCallback(() => {
    void handleSyncContacts()
  }, [handleSyncContacts])

  const handleRefreshActive = useCallback((): void => {
    void loadConversations()
    if (selectedScopeKey) void loadMessages(selectedScopeKey)
  }, [loadConversations, loadMessages, selectedScopeKey])

  const handleTrustChange = async (item: QqConversationSummary, nextStatus: QqContactTrustStatus): Promise<void> => {
    if (!remote || busyTrustRef.current.has(item.scopeKey) || item.trustStatus === nextStatus) return
    busyTrustRef.current.add(item.scopeKey)
    setBusyTrustScopes(new Set(busyTrustRef.current))
    setErrorText(null)
    try {
      const res = await remote.setContactTrust({ scopeKey: item.scopeKey, trustStatus: nextStatus })
      if (!mountedRef.current) return
      if (res.ok) {
        setConversations(prev =>
          prev.map(row => (row.scopeKey === res.value.scopeKey ? { ...row, trustStatus: res.value.trustStatus } : row)),
        )
        setStatusBanner(copy.trustUpdatedStatus(item.displayName, copy.trustLabel(res.value.trustStatus)))
      } else {
        setErrorText(translateQqErrorCode(res.message || res.code, locale))
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return
      const raw = err instanceof Error ? err.message : 'qq.err.chat_trust_failed'
      setErrorText(translateQqErrorCode(raw, locale))
    } finally {
      busyTrustRef.current.delete(item.scopeKey)
      if (mountedRef.current) setBusyTrustScopes(new Set(busyTrustRef.current))
    }
  }

  const handleTestPush = useCallback(async (): Promise<void> => {
    if (!remote || testingPushRef.current) return
    testingPushRef.current = true
    setTestingPush(true)
    setErrorText(null)
    try {
      const res = await remote.pushTestNudge()
      if (!mountedRef.current) return
      if (res.ok) {
        setTestPushReceipt(res.value)
      } else {
        setErrorText(translateQqErrorCode(res.message || res.code, locale))
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return
      const raw = err instanceof Error ? err.message : 'qq.err.chat_nudge_failed'
      setErrorText(translateQqErrorCode(raw, locale))
    } finally {
      testingPushRef.current = false
      if (mountedRef.current) setTestingPush(false)
    }
  }, [locale, remote])

  const handleTestPushClick = useCallback(() => {
    void handleTestPush()
  }, [handleTestPush])

  const sendDraftMessage = useCallback(async (): Promise<void> => {
    if (composingRef.current || !remote || !selectedConversation || sendingRef.current) return
    const clean = composerText.trim()
    if (!clean) return

    const targetConversation = selectedConversation
    const sentScopeKey = targetConversation.scopeKey
    const sentClean = clean
    sendingRef.current = true
    setSending(true)
    setErrorText(null)
    try {
      const res = await remote.sendManualMessage({
        targetType: targetConversation.targetType,
        targetId: targetConversation.targetId,
        text: sentClean,
      })
      if (!mountedRef.current) return
      if (res.ok) {
        setComposerText(prev => (selectedScopeKeyRef.current === sentScopeKey && prev.trim() === sentClean ? '' : prev))
        const sentItem: QqChatMessageItem = {
          id: res.value.messageId,
          scopeKey: res.value.scopeKey,
          direction: 'out',
          senderId: 'self',
          senderName: copy.selfSenderFallback,
          text: sentClean,
          createdAt: res.value.sentAt,
        }
        if (selectedScopeKeyRef.current === res.value.scopeKey) {
          setMessages(prev => (prev.some(m => m.id === sentItem.id) ? prev : [...prev, sentItem]))
        }
        setConversations(prev =>
          prev.map(row => (row.scopeKey === targetConversation.scopeKey
            ? { ...row, lastMessage: sentClean, lastAt: res.value.sentAt, messageCount: row.messageCount + 1 }
            : row)),
        )
        setStatusBanner(copy.sendSuccessStatus(targetConversation.displayName))
      } else {
        setErrorText(translateQqErrorCode(res.message || res.code, locale))
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return
      const raw = err instanceof Error ? err.message : 'qq.err.chat_send_failed'
      setErrorText(translateQqErrorCode(raw, locale))
    } finally {
      sendingRef.current = false
      if (mountedRef.current) setSending(false)
    }
  }, [composerText, copy, locale, remote, selectedConversation])

  const submitManualMessage = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault()
    void sendDraftMessage()
  }

  const onComposerKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter') return
    if (isImeComposing(event) || composingRef.current) {
      event.preventDefault()
      return
    }
    if (!event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault()
      void sendDraftMessage()
    }
  }, [sendDraftMessage])

  const handleSearchChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    setSearchQuery(event.currentTarget.value)
  }, [])
  const handleClearSearch = useCallback(() => { setSearchQuery('') }, [])
  const handleComposerCompositionStart = useCallback(() => { composingRef.current = true }, [])
  const handleComposerCompositionEnd = useCallback(() => { composingRef.current = false }, [])
  const handleComposerChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    setComposerText(event.currentTarget.value)
    setErrorText(prev => (prev ? null : prev))
  }, [])

  const gatewayDisconnected = gatewayStatus !== 'connected' && !isLoggedIn
  const showDisconnectedGuide = gatewayDisconnected && conversations.length === 0 && messages.length === 0
  const showDisconnectedBanner = gatewayDisconnected && !showDisconnectedGuide
  const disconnectedGuideCopy = locale === 'en'
    ? 'Scan to sign in with QQ to sync friends and groups, view recent threads, and send direct messages.'
    : '完成 QQ 扫码登录后，即可在此同步好友与群聊、查看消息记录并直接发送。'
  const connectQqButtonLabel = locale === 'en' ? 'Connect QQ' : '前往连接 QQ'
  let testPushText: string | null = null
  if (testPushReceipt !== null) {
    testPushText = testPushReceipt.delivered
      ? copy.testPushDelivered(testPushReceipt.targetQq, formatQqChatTime(testPushReceipt.sentAt))
      : copy.testPushSkipped(
        translateTestPushReason(testPushReceipt.reason, locale),
        formatQqChatTime(testPushReceipt.sentAt),
      )
  }

  const renderConversationItem = (
    item: QqConversationSummary,
    virtualRow?: VirtualPosition,
  ): React.JSX.Element => {
    const selected = item.scopeKey === selectedScopeKey
    const trustBusy = busyTrustScopes.has(item.scopeKey)
    const timeLabel = formatQqChatTime(item.lastAt)
    const itemClassName = virtualRow !== undefined
      ? `${chatCss.conversationItem ?? ''} ${chatCss.conversationItemVirtual ?? ''}`
      : chatCss.conversationItem
    let dataLast: 'true' | 'false' | undefined
    if (virtualRow !== undefined) {
      dataLast = virtualRow.index === filteredConversations.length - 1 ? 'true' : 'false'
    }
    return (
      <li
        key={item.scopeKey}
        className={itemClassName}
        data-selected={selected ? 'true' : 'false'}
        data-index={virtualRow?.index}
        data-last={dataLast}
        ref={virtualRow !== undefined ? measureConversationRow : undefined}
        style={virtualRow !== undefined ? { transform: `translateY(${String(virtualRow.start)}px)` } : undefined}
      >
        <button
          type="button"
          className={chatCss.conversationTrigger}
          aria-pressed={selected}
          onClick={() => { selectScopeKey(item.scopeKey) }}
        >
          <span className={chatCss.conversationTopRow}>
            <span className={chatCss.conversationName} title={item.displayName}>
              {item.displayName}
            </span>
            {timeLabel && <span className={chatCss.conversationTime}>{timeLabel}</span>}
          </span>
          <span className={chatCss.dotMeta}>
            <span>{item.targetType === 'group' ? copy.targetGroup : copy.targetPrivate}</span>
            {item.isOwner === true && <span className={chatCss.ownerInk}>{copy.ownerMarker}</span>}
            {item.messageCount > 0 && <span>{copy.messageCountMeta(item.messageCount)}</span>}
          </span>
          <span className={chatCss.conversationPreview} title={item.lastMessage || copy.noPreviewMessage}>
            {item.lastMessage || copy.noPreviewMessage}
          </span>
        </button>

        <div className={chatCss.conversationControls}>
          <span className={chatCss.selectWrap}>
            <select
              className={chatCss.trustSelect}
              aria-label={copy.trustSelectAria(item.displayName)}
              data-trust={item.trustStatus}
              value={item.trustStatus}
              disabled={!remote || trustBusy || item.isOwner === true}
              onChange={(e) => {
                const next = normalizeTrustValue(e.currentTarget.value)
                if (next) void handleTrustChange(item, next)
              }}
            >
              <option value="known">{copy.trustKnown}</option>
              <option value="allowlisted">{copy.trustAllowlisted}</option>
              <option value="blocked">{copy.trustBlocked}</option>
            </select>
            <SelectChevron className={chatCss.selectChevron} />
          </span>
        </div>
      </li>
    )
  }

  const renderMessageItem = (
    msg: QqChatMessageItem,
    virtualRow?: VirtualPosition,
  ): React.JSX.Element => {
    const sender = msg.senderName.trim()
      || (msg.direction === 'out' ? copy.selfSenderFallback : copy.peerSenderFallback)
    const clock = formatQqChatTime(msg.createdAt)
    const quote = msg.quoteText?.trim()
    const itemClassName = virtualRow !== undefined
      ? `${chatCss.messageItem ?? ''} ${chatCss.messageItemVirtual ?? ''}`
      : chatCss.messageItem
    return (
      <li
        key={msg.id}
        className={itemClassName}
        data-direction={msg.direction}
        data-index={virtualRow?.index}
        ref={virtualRow !== undefined ? measureMessageRow : undefined}
        style={virtualRow !== undefined ? { transform: `translateY(${String(virtualRow.start)}px)` } : undefined}
      >
        <div className={chatCss.messageMeta}>
          <span>{sender}</span>
          {clock && <span>{clock}</span>}
        </div>
        <div className={chatCss.messageBubble}>
          {quote && (
            <blockquote className={chatCss.quoteBlock}>
              {copy.quotePrefix} {quote}
            </blockquote>
          )}
          <p className={chatCss.messageText}>{msg.text}</p>
        </div>
      </li>
    )
  }

  let contactsBody: React.JSX.Element
  if (loadingConversations && conversations.length === 0) {
    contactsBody = (
      <div className={chatCss.railEmpty}>
        <p className={chatCss.railEmptyCopy}>{copy.loadingConversations}</p>
      </div>
    )
  } else if (conversations.length === 0) {
    contactsBody = (
      <div className={chatCss.railEmpty}>
        <h3 className={chatCss.railEmptyTitle}>
          {gatewayDisconnected ? copy.emptyNotConnectedTitle : copy.emptyNoConversationsTitle}
        </h3>
        <p className={chatCss.railEmptyCopy}>
          {gatewayDisconnected ? copy.emptyNotConnectedBody : copy.emptyNoConversationsBody}
        </p>
      </div>
    )
  } else if (filteredConversations.length === 0) {
    contactsBody = (
      <div className={chatCss.railEmpty}>
        <p className={chatCss.railEmptyCopy}>{copy.emptySearchBody}</p>
        <Button size="sm" variant="outline" onClick={handleClearSearch}>
          {copy.clearSearchButton}
        </Button>
      </div>
    )
  } else if (conversationVirtualizer.enabled) {
    contactsBody = (
      <div ref={conversationScrollRef} className={chatCss.conversationScroll}>
        <ul
          className={chatCss.conversationListVirtual}
          role="list"
          aria-label={copy.contactsListAria}
          style={{ height: conversationVirtualizer.totalSize, position: 'relative' }}
        >
          {conversationVirtualizer.virtualItems.map((virtualRow) => {
            const item = filteredConversations[virtualRow.index]
            if (!item) return null
            return renderConversationItem(item, virtualRow)
          })}
        </ul>
      </div>
    )
  } else {
    contactsBody = (
      <ul className={chatCss.conversationList} role="list" aria-label={copy.contactsListAria}>
        {filteredConversations.map(item => renderConversationItem(item))}
      </ul>
    )
  }

  let messagesBody: React.JSX.Element
  if (!selectedConversation) {
    messagesBody = (
      <div className={chatCss.threadEmpty}>
        <p>{gatewayDisconnected ? copy.emptyNotConnectedBody : copy.emptySelectConversation}</p>
      </div>
    )
  } else if (loadingMessages && messages.length === 0) {
    messagesBody = (
      <div className={chatCss.threadEmpty}>
        <p>{copy.loadingMessages}</p>
      </div>
    )
  } else if (messages.length === 0) {
    messagesBody = (
      <div className={chatCss.threadEmpty}>
        <p>{copy.emptyMessagesNote}</p>
      </div>
    )
  } else if (messageVirtualizer.enabled) {
    messagesBody = (
      <ol
        className={chatCss.messageListVirtual}
        aria-label={copy.messagesListAria}
        style={{ height: messageVirtualizer.totalSize, position: 'relative' }}
      >
        {messageVirtualizer.virtualItems.map((virtualRow) => {
          const msg = messages[virtualRow.index]
          if (!msg) return null
          return renderMessageItem(msg, virtualRow)
        })}
      </ol>
    )
  } else {
    messagesBody = (
      <ol className={chatCss.messageList} aria-label={copy.messagesListAria}>
        {messages.map(msg => renderMessageItem(msg))}
      </ol>
    )
  }

  return (
    <div id={panelId} role="tabpanel" aria-labelledby={tabId} className={chatCss.chatHost}>
      <HomeCard
        {...(chatCss.chatCard ? { className: chatCss.chatCard } : {})}
        title={copy.cardTitle}
        subtitle={copy.cardSubtitle}
        extra={showDisconnectedGuide ? undefined : (
          <span className={chatCss.cardHeaderActions}>
            <span className={chatCss.railSummary}>
              {copy.syncedSummary(derivedCounts.friends, derivedCounts.groups)}
            </span>
          </span>
        )}
      >
        {(showDisconnectedBanner || statusBanner || errorText) && (
          <div className={chatCss.bannerArea}>
            {showDisconnectedBanner && (
              <p className={chatCss.statusStrip} data-tone="warning">
                <span>{copy.gatewayDisconnectedBanner}</span>
              </p>
            )}
            {statusBanner && (
              <p role="status" className={chatCss.statusStrip} data-tone="success">
                <span>{statusBanner}</span>
              </p>
            )}
            {errorText && (
              <p role="alert" className={qqCss.errorCallout}>
                {errorText}
              </p>
            )}
          </div>
        )}

        {showDisconnectedGuide ? (
          <div className={chatCss.disconnectedGuide}>
            {loadingConversations ? (
              <p className={chatCss.disconnectedGuideCopy}>{copy.loadingConversations}</p>
            ) : (
              <>
                <h3 className={chatCss.disconnectedGuideTitle}>{copy.emptyNotConnectedTitle}</h3>
                <p className={chatCss.disconnectedGuideCopy}>{disconnectedGuideCopy}</p>
                {onNavigateToGateway && (
                  <div className={chatCss.disconnectedGuideAction}>
                    <Button variant="primary" onClick={onNavigateToGateway}>
                      {connectQqButtonLabel}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        ) : (
          <div className={chatCss.splitPane}>
            <div className={chatCss.contactsRail}>
              <div className={chatCss.railToolbar}>
                <div className={chatCss.railHeaderRow}>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!remote || syncing}
                    onClick={handleSyncContactsClick}
                  >
                    {syncing ? copy.syncingButton : copy.syncButton}
                  </Button>
                  <span className={chatCss.railSummary}>
                    {copy.conversationCount(conversations.length)}
                  </span>
                </div>

                <div role="search" className={chatCss.searchForm}>
                  <label htmlFor={searchInputId} className={qqCss.srOnly}>{copy.searchLabel}</label>
                  <Input
                    id={searchInputId}
                    type="search"
                    className={chatCss.searchInput ?? ''}
                    placeholder={copy.searchPlaceholder}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={searchQuery}
                    onChange={handleSearchChange}
                  />
                </div>
              </div>

              {contactsBody}
            </div>

            <div className={chatCss.threadPane} role="region" aria-label={copy.messagesRegionLabel}>
              <div className={chatCss.threadHeader}>
                <div className={chatCss.threadIdentity}>
                  <h3 className={chatCss.threadTitle}>
                    {selectedConversation ? selectedConversation.displayName : copy.messagesRegionLabel}
                  </h3>
                  {selectedConversation && (
                    <div className={chatCss.dotMeta}>
                      <span>
                        {selectedConversation.targetType === 'group' ? copy.targetGroup : copy.targetPrivate}
                      </span>
                      {selectedConversation.isOwner === true && (
                        <span className={chatCss.ownerInk}>{copy.ownerMarker}</span>
                      )}
                      {selectedConversation.trustStatus !== 'known' && (
                        <span className={selectedConversation.trustStatus === 'blocked' ? chatCss.blockedInk : undefined}>
                          {copy.trustLabel(selectedConversation.trustStatus)}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <div className={chatCss.threadActions}>
                  <Button
                    size="sm"
                    variant="outline"
                    className={chatCss.threadActionBtn}
                    disabled={!remote || loadingConversations || loadingMessages}
                    onClick={handleRefreshActive}
                  >
                    {loadingMessages ? copy.refreshingButton : copy.refreshButton}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className={chatCss.threadActionBtn}
                    disabled={!remote || testingPush}
                    onClick={handleTestPushClick}
                  >
                    {testingPush ? copy.testPushingButton : copy.testPushButton}
                  </Button>
                </div>
              </div>

              {testPushText && testPushReceipt && (
                <div className={chatCss.threadInlineNotice}>
                  <p
                    role="status"
                    className={chatCss.statusStrip}
                    data-tone={testPushReceipt.delivered ? 'success' : 'warning'}
                  >
                    <span>{testPushText}</span>
                  </p>
                </div>
              )}

              {selectedConversation?.trustStatus === 'blocked' && (
                <div className={chatCss.threadInlineNotice}>
                  <p className={chatCss.statusStrip} data-tone="warning">
                    <span>{copy.blockedContactHint}</span>
                  </p>
                </div>
              )}

              <div ref={messageScrollRef} className={chatCss.messageScroll}>
                {messagesBody}
              </div>

              <div className={chatCss.composerDock}>
                <form className={chatCss.composerForm} onSubmit={submitManualMessage}>
                  <label htmlFor={composerInputId} className={qqCss.srOnly}>{copy.composerLabel}</label>
                  <div className={chatCss.composerField}>
                    <Input
                      id={composerInputId}
                      type="text"
                      className={chatCss.composerInput ?? ''}
                      placeholder={copy.composerPlaceholder}
                      enterKeyHint="send"
                      value={composerText}
                      disabled={!remote || !selectedConversation || sending}
                      onCompositionStart={handleComposerCompositionStart}
                      onCompositionEnd={handleComposerCompositionEnd}
                      onKeyDown={onComposerKeyDown}
                      onChange={handleComposerChange}
                    />
                  </div>
                  <Button
                    type="submit"
                    variant="primary"
                    className={chatCss.sendButton}
                    disabled={!remote || !selectedConversation || sending || composerText.trim().length === 0}
                  >
                    {sending ? copy.sendingButton : copy.sendButton}
                  </Button>
                </form>
              </div>
            </div>
          </div>
        )}
      </HomeCard>
    </div>
  )
}
