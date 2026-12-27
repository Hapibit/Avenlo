// @vitest-environment jsdom
/** Virtualization tests for QQ chat, sticker gallery, learned memories, and surf/peer ledgers. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQqTranslator } from '../src/client/qq/locales.ts'
import { createQqMemoriesTranslator } from '../src/client/qq/locales/proactive.ts'
import { createQqSurfTranslator } from '../src/client/qq/locales/surf.ts'
import { createQqChatTranslator } from '../src/client/qq/qq-chat-locales.ts'
import type {
  QqChatMessageItem,
  QqCompanionUiOverview,
  QqCompanionUiRemote,
  QqContactTrustStatus,
  QqConversationSummary,
  QqLearnedMemoryItem,
  QqLoginStateSnapshot,
  QqPeerProfile,
  QqStickerRecord,
  QqSurfItem,
} from '../src/client/qq/qq-contract.ts'
import { QqChatPanel } from '../src/client/qq/QqChatPanel.tsx'
import { QqLedgerPanel } from '../src/client/qq/QqLedgerPanel.tsx'
import { QqMemoriesCard } from '../src/client/qq/QqMemoriesCard.tsx'
import { QqStickersPanel } from '../src/client/qq/QqStickersPanel.tsx'
import type { QqLoginSession } from '../src/client/qq/use-qq-login.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const BASE_TIME_MS = new Date(2026, 11, 24, 18, 0, 0).getTime()

function makeLoginState(): QqLoginStateSnapshot {
  return {
    safetyAcknowledged: true,
    mode: 'managed',
    platformSupported: true,
    qq: { installed: false, running: false },
    napcat: {
      installed: true,
      running: true,
      version: '4.18.42',
      assetKind: 'node',
      webuiPort: 6099,
      onebotPort: 3001,
      webuiUrl: '',
      mirrorBase: '',
      hasWebuiToken: false,
      lastError: '',
      lastErrorCode: '',
    },
    installJob: { state: 'done', stage: '', percent: 100, log: '' },
    login: {
      phase: 'ready',
      isLogin: true,
      qrDataUrl: '',
      error: '',
      maskedUin: '12****34',
      nickname: 'Avenlo',
      quickList: [],
    },
    bili: {
      loggedIn: false,
      maskedUid: '',
      uname: '',
      phase: 'idle',
      qrDataUrl: '',
      qrKey: '',
      error: '',
    },
  }
}

function makeOverview(): QqCompanionUiOverview {
  return {
    availability: 'available',
    revision: 1,
    gatewayStatus: 'connected',
    maskedBotQq: '12****34',
    maskedOwnerQq: '56****78',
    wsUrl: 'ws://127.0.0.1:3001',
    hasOneBotToken: true,
    activeDeliveryTarget: 'desktop_pet',
    silentLatchActive: false,
    ttsConfig: {
      backend: 'edge-whale',
      voiceId: 'zh-CN-XiaoyiNeural',
      speechRate: 1,
      hasApiKey: false,
    },
    surfConfig: {
      enabled: true,
      publicCommentLockedOff: true,
      biliPausedUntilMs: null,
      dailyTokensUsed: 0,
      dailyTokensCap: 12000,
      frameCount: 4,
    },
    surfStatus: {
      enabled: true,
      pausedUntilMs: null,
      lastSurfAt: null,
      lastReason: null,
      running: false,
    },
    counts: {
      stickersTotal: 0,
      peersTotal: 0,
      surfLogsToday: 0,
    },
  }
}

function makeLoginSession(): QqLoginSession {
  return {
    snapshot: makeLoginState(),
    qqBusyAction: null,
    importingLocal: false,
    biliBusyAction: null,
    qqError: null,
    localImportError: null,
    advancedError: null,
    biliError: null,
    mirrorBaseInput: '',
    setMirrorBaseInput: vi.fn(),
    clearLocalImportError: vi.fn(),
    refreshLoginState: vi.fn(async () => undefined),
    runQqAction: vi.fn(async () => true),
    importLocalNapCat: vi.fn(async () => true),
    runBiliAction: vi.fn(async () => true),
  }
}

function makeRemote(overrides: Partial<QqCompanionUiRemote> = {}): QqCompanionUiRemote {
  const overview = makeOverview()
  const loginState = makeLoginState()
  return {
    getOverview: vi.fn(async () => ({ ok: true as const, value: overview })),
    getLoginState: vi.fn(async () => ({ ok: true as const, value: loginState })),
    performLoginAction: vi.fn(async () => ({ ok: true as const, value: loginState })),
    importLocalNapCat: vi.fn(async () => ({ ok: true as const, value: loginState })),
    triggerSurfNow: vi.fn(async () => ({
      ok: true as const,
      value: { surfed: false, reason: 'no_unseen_popular_video', surfStatus: overview.surfStatus },
    })),
    saveSettings: vi.fn(async () => ({ ok: true as const, value: overview })),
    auditionVoice: vi.fn(async () => ({
      ok: true as const,
      value: { durationMs: 200, mimeType: 'audio/wav' as const, audioBase64: 'UklGRg==' },
    })),
    listStickers: vi.fn(async () => ({ ok: true as const, value: [] })),
    uploadSticker: vi.fn(async () => ({ ok: false as const, code: 'UNAVAILABLE' as const, message: 'unused' })),
    updateSticker: vi.fn(async () => ({ ok: false as const, code: 'NOT_FOUND' as const, message: 'unused' })),
    deleteSticker: vi.fn(async () => ({ ok: false as const, code: 'NOT_FOUND' as const, message: 'unused' })),
    listSurfAndSocialLedger: vi.fn(async () => ({
      ok: true as const,
      value: { surfItems: [], peerProfiles: [] },
    })),
    clearSocialScope: vi.fn(async (scopeKey: string) => ({
      ok: true as const,
      value: { clearedScopeKey: scopeKey, remainingPeers: 0 },
    })),
    triggerPanicSilent: vi.fn(async () => ({
      ok: true as const,
      value: {
        silent: true as const,
        activeDeliveryTarget: 'silent' as const,
        triggeredAtMs: BASE_TIME_MS,
        elapsedMs: 1,
        eventName: 'avenlo/silent-changed' as const,
      },
    })),
    listConversations: vi.fn(async () => ({ ok: true as const, value: [] })),
    listMessages: vi.fn(async () => ({ ok: true as const, value: [] })),
    syncContacts: vi.fn(async () => ({
      ok: true as const,
      value: { friendsCount: 0, groupsCount: 0, syncedAt: BASE_TIME_MS, conversations: [] },
    })),
    sendManualMessage: vi.fn(async () => ({
      ok: false as const,
      code: 'UNAVAILABLE' as const,
      message: 'unused',
    })),
    setContactTrust: vi.fn(async (input: { readonly scopeKey: string; readonly trustStatus: QqContactTrustStatus }) => ({
      ok: true as const,
      value: input,
    })),
    pushTestNudge: vi.fn(async () => ({
      ok: true as const,
      value: { delivered: true, reason: 'delivered', targetQq: '56****78', sentAt: BASE_TIME_MS },
    })),
    triggerProactiveReachoutNow: vi.fn(async () => ({
      ok: true as const,
      value: {
        sent: false,
        reason: 'disabled',
        status: {
          enabled: false,
          tension: 0,
          threshold: 85,
          ratePerMin: 0.75,
          minIntervalMinutes: 90,
          quietStartHour: 23,
          quietEndHour: 8,
          inQuietHours: false,
          lastSentAtMs: null,
          lastReason: 'disabled',
        },
      },
    })),
    listQqMemories: vi.fn(async () => ({ ok: true as const, value: [] })),
    deleteQqMemory: vi.fn(async () => ({ ok: true as const, value: { deleted: true } })),
    extractQqMemoriesNow: vi.fn(async () => ({
      ok: true as const,
      value: { extracted: 0, items: [], reason: 'no_recent_messages' },
    })),
    cancelOwnerAgentTask: vi.fn(async () => ({
      ok: true as const,
      value: { cancelled: false, reason: 'idle', task: { status: 'idle' as const } },
    })),
    ...overrides,
  }
}

function makeConversations(count: number): QqConversationSummary[] {
  return Array.from({ length: count }, (_, idx) => ({
    scopeKey: idx === 0 ? 'owner_main' : `social_dm:qq:${String(100000 + idx)}`,
    targetType: idx % 3 === 0 && idx > 0 ? 'group' : 'private',
    targetId: String(100000 + idx),
    displayName: `Contact-${String(idx).padStart(3, '0')}`,
    trustStatus: idx === 0 ? 'allowlisted' : 'known',
    lastMessage: `Preview message #${String(idx)}`,
    lastAt: BASE_TIME_MS - idx * 60_000,
    messageCount: idx + 1,
    ...(idx === 0 ? { isOwner: true } : {}),
  }))
}

function makeMessages(count: number, scopeKey: string): QqChatMessageItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `msg-${String(idx)}`,
    scopeKey,
    direction: idx % 2 === 0 ? 'in' : 'out',
    senderId: idx % 2 === 0 ? '56789012' : '12345678',
    senderName: idx % 2 === 0 ? 'Peer' : 'Self',
    text: `Thread message #${String(idx).padStart(3, '0')}`,
    createdAt: BASE_TIME_MS + idx * 1000,
  }))
}

function makeStickers(count: number): QqStickerRecord[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `st-${String(idx).padStart(3, '0')}`,
    caption: `Sticker #${String(idx).padStart(3, '0')}`,
    tags: ['happy'],
    sizeBytes: 1024 + idx,
    usageCount: idx,
    pinManual: idx === 0,
    noRandom: false,
    updatedAtMs: BASE_TIME_MS - idx * 60_000,
  }))
}

function makeMemories(count: number): QqLearnedMemoryItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: 1000 + idx,
    scopeKey: 'owner_main',
    scopeType: 'owner_main',
    displayName: 'Owner',
    content: `Memory item #${String(idx).padStart(3, '0')}`,
    originTrust: 'owner_trusted',
    tags: ['daily'],
    bridgedToCore: true,
    createdAtMs: BASE_TIME_MS - idx * 60_000,
  }))
}

function makeSurfItems(count: number): QqSurfItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `surf-${String(idx).padStart(3, '0')}`,
    platform: idx % 2 === 0 ? 'bilibili' : 'douyin',
    title: `Watched Video #${String(idx).padStart(3, '0')}`,
    summary: `Summary for video #${String(idx).padStart(3, '0')}`,
    moodTag: 'chill',
    createdAtMs: BASE_TIME_MS - idx * 60_000,
    tokensUsed: 40,
    simulatedSurf: true,
    publicCommentSent: false,
    watchMode: 'frames_vision',
    framesSampled: 4,
  }))
}

function makePeerProfiles(count: number): QqPeerProfile[] {
  return Array.from({ length: count }, (_, idx) => ({
    scopeKey: `social_dm:qq:${String(200000 + idx)}`,
    scopeType: idx % 2 === 0 ? 'social_dm' : 'social_group',
    maskedPeerId: `20****${String(idx % 100).padStart(2, '0')}`,
    displayName: `Peer-${String(idx).padStart(3, '0')}`,
    interactionCount: idx + 1,
    summaryNote: `Peer summary #${String(idx).padStart(3, '0')}`,
    lastActiveAtMs: BASE_TIME_MS - idx * 60_000,
    isolatedFromOwnerMain: true,
  }))
}

describe('QqChatPanel virtualization', () => {
  it('virtualizes 120 conversations, updates rows on scroll, and keeps selectedScopeKey at index 110 mounted', async () => {
    const chatT = createQqChatTranslator('en')
    const convos = makeConversations(120)
    const messages = makeMessages(80, 'owner_main')
    const remote = makeRemote({
      listConversations: vi.fn(async () => ({ ok: true as const, value: convos })),
      listMessages: vi.fn(async (input: { readonly scopeKey: string; readonly limit?: number }) => ({
        ok: true as const,
        value: input.scopeKey === 'owner_main' ? messages : makeMessages(2, input.scopeKey),
      })),
    })

    render(
      <QqChatPanel
        panelId="panel-chat"
        tabId="tab-chat"
        remote={remote}
        locale="en"
        gatewayStatus="connected"
        isLoggedIn
      />,
    )

    const convoList = await screen.findByRole('list', { name: chatT.contactsListAria })
    const initialRows = within(convoList).getAllByRole('listitem')
    expect(initialRows.length).toBeGreaterThan(0)
    expect(initialRows.length).toBeLessThan(40)
    expect(within(convoList).getByText('Contact-000')).toBeTruthy()
    expect(within(convoList).queryByText('Contact-110')).toBeNull()

    // Messages list with 80 messages also virtualizes to significantly fewer than 80 mounted rows.
    const messageList = await screen.findByRole('list', { name: chatT.messagesListAria })
    const messageRows = within(messageList).getAllByRole('listitem')
    expect(messageRows.length).toBeGreaterThan(0)
    expect(messageRows.length).toBeLessThan(40)

    const scrollContainer = convoList.parentElement
    expect(scrollContainer).not.toBeNull()
    if (scrollContainer === null) return

    // Scroll down to index 110 (110 * 88 = 9680px) and verify visible rows update.
    scrollContainer.scrollTop = 110 * 88
    fireEvent.scroll(scrollContainer)

    await waitFor(() => {
      expect(within(convoList).getByText('Contact-110')).toBeTruthy()
    })
    expect(within(convoList).queryByText('Contact-005')).toBeNull()

    // Select Contact-110 (index 110), then scroll back to the very top.
    fireEvent.click(within(convoList).getByRole('button', { name: /Contact-110/ }))
    await waitFor(() => {
      expect(within(convoList).getByRole('button', { name: /Contact-110/ }).getAttribute('aria-pressed')).toBe('true')
    })

    scrollContainer.scrollTop = 0
    fireEvent.scroll(scrollContainer)

    await waitFor(() => {
      expect(within(convoList).getByText('Contact-000')).toBeTruthy()
    })
    // Selected conversation at index 110 remains pinned in DOM while window stays small.
    expect(within(convoList).getByText('Contact-110')).toBeTruthy()
    expect(within(convoList).queryByText('Contact-060')).toBeNull()
    expect(within(convoList).getAllByRole('listitem').length).toBeLessThan(40)
  })
})

describe('QqStickersPanel virtualization', () => {
  it('virtualizes 90 stickers into windowed rows and keeps the edited sticker row mounted after scrolling away', async () => {
    const t = createQqTranslator('en')
    const stickers = makeStickers(90)
    const remote = makeRemote()

    const { container } = render(
      <QqStickersPanel
        panelId="panel-stickers"
        tabId="tab-stickers"
        remote={remote}
        locale="en"
        t={t}
        stickers={stickers}
        stickersTotal={stickers.length}
        stickerFilter={{}}
        busyStickerIds={new Set()}
        onSelectFilterTag={vi.fn()}
        onTogglePin={vi.fn()}
        onToggleNoRandom={vi.fn()}
        onDeleteSticker={vi.fn()}
        onStickerUpdated={vi.fn()}
        onStickerUploaded={vi.fn()}
        onUploadBatchComplete={vi.fn()}
      />,
    )

    const initialCards = container.querySelectorAll('[data-editing]')
    expect(initialCards.length).toBeGreaterThan(0)
    expect(initialCards.length).toBeLessThan(45)
    expect(screen.getByText('Sticker #000')).toBeTruthy()
    expect(screen.queryByText('Sticker #072')).toBeNull()

    const firstVirtualRow = container.querySelector('[data-index]')
    const scrollContainer = firstVirtualRow?.parentElement?.parentElement ?? null
    expect(scrollContainer).not.toBeNull()
    if (scrollContainer === null) return

    // Scroll down to row 24 (index 72 with 3 columns: 24 * 232 = 5568px).
    scrollContainer.scrollTop = 24 * 232
    fireEvent.scroll(scrollContainer)

    await waitFor(() => {
      expect(screen.getByText('Sticker #072')).toBeTruthy()
    })

    // Enter inline edit mode on Sticker #072.
    const card72 = screen.getByText('Sticker #072').closest('[data-editing]')
    expect(card72 instanceof HTMLElement).toBe(true)
    if (!(card72 instanceof HTMLElement)) return
    fireEvent.click(within(card72).getByRole('button', { name: t.stickers.editButton }))
    expect(screen.getByRole('form', { name: t.stickers.editFormAria })).toBeTruthy()

    // Scroll all the way back to top: row 0 renders AND row 24 stays mounted because it holds the active editor.
    scrollContainer.scrollTop = 0
    fireEvent.scroll(scrollContainer)

    await waitFor(() => {
      expect(screen.getByText('Sticker #000')).toBeTruthy()
    })
    expect(screen.getByRole('form', { name: t.stickers.editFormAria })).toBeTruthy()
    expect(container.querySelectorAll('[data-editing]').length).toBeLessThan(45)
  })

  it('keeps <= 36 stickers rendered in the flat grid without virtual rows', () => {
    const t = createQqTranslator('en')
    const stickers = makeStickers(20)
    const { container } = render(
      <QqStickersPanel
        panelId="panel-stickers-flat"
        tabId="tab-stickers-flat"
        remote={makeRemote()}
        locale="en"
        t={t}
        stickers={stickers}
        stickersTotal={stickers.length}
        stickerFilter={{}}
        busyStickerIds={new Set()}
        onSelectFilterTag={vi.fn()}
        onTogglePin={vi.fn()}
        onToggleNoRandom={vi.fn()}
        onDeleteSticker={vi.fn()}
        onStickerUpdated={vi.fn()}
        onStickerUploaded={vi.fn()}
        onUploadBatchComplete={vi.fn()}
      />,
    )

    expect(container.querySelectorAll('[data-editing]')).toHaveLength(20)
    expect(container.querySelector('[data-index]')).toBeNull()
  })
})

describe('QqMemoriesCard and QqLedgerPanel virtualization thresholds', () => {
  it('virtualizes QqMemoriesCard when expanded above 30 items and keeps <= 30 items flat', async () => {
    const t = createQqTranslator('en')
    const memT = createQqMemoriesTranslator('en')

    const largeRemote = makeRemote({
      listQqMemories: vi.fn(async () => ({ ok: true as const, value: makeMemories(80) })),
    })
    const largeView = render(<QqMemoriesCard remote={largeRemote} locale="en" />)
    const largeList = await screen.findByRole('list', { name: memT.listAria })
    expect(within(largeList).getAllByRole('listitem')).toHaveLength(6)

    fireEvent.click(screen.getByRole('button', { name: t.expandList(74) }))
    const virtualList = screen.getByRole('list', { name: memT.listAria })
    const virtualRows = within(virtualList).getAllByRole('listitem')
    expect(virtualRows.length).toBeGreaterThan(6)
    expect(virtualRows.length).toBeLessThan(40)
    expect(virtualRows[0]?.getAttribute('data-index')).toBe('0')

    const scrollContainer = virtualList.parentElement
    expect(scrollContainer).not.toBeNull()
    if (scrollContainer !== null) {
      scrollContainer.scrollTop = 65 * 84
      fireEvent.scroll(scrollContainer)
      await waitFor(() => {
        expect(within(virtualList).getByText('Memory item #065')).toBeTruthy()
      })
      expect(within(virtualList).queryByText('Memory item #000')).toBeNull()
    }
    largeView.unmount()

    // <= 30 items stays flat semantic DOM without virtual data-index positioning.
    const smallRemote = makeRemote({
      listQqMemories: vi.fn(async () => ({ ok: true as const, value: makeMemories(25) })),
    })
    render(<QqMemoriesCard remote={smallRemote} locale="en" />)
    await screen.findByRole('list', { name: memT.listAria })
    fireEvent.click(screen.getByRole('button', { name: t.expandList(19) }))
    const flatList = screen.getByRole('list', { name: memT.listAria })
    const flatRows = within(flatList).getAllByRole('listitem')
    expect(flatRows).toHaveLength(25)
    expect(flatRows[0]?.getAttribute('data-index')).toBeNull()
  })

  it('virtualizes QqLedgerPanel surf items (80) and peer profiles (80) while keeping <= 30 items flat', async () => {
    const t = createQqTranslator('en')
    const surfT = createQqSurfTranslator('en')
    const overview = makeOverview()
    const loginSession = makeLoginSession()

    const largeView = render(
      <QqLedgerPanel
        panelId="panel-ledger"
        tabId="tab-ledger"
        locale="en"
        t={t}
        loginSession={loginSession}
        overview={overview}
        surfItems={makeSurfItems(80)}
        peerProfiles={makePeerProfiles(80)}
        surfPillMeta={{ tone: 'info', label: 'Ready' }}
        surfSkipReason={null}
        savingSurf={false}
        triggeringPlatform={null}
        biliTriggerDisabled={false}
        biliTriggerTitle={undefined}
        douyinTriggerDisabled={false}
        douyinTriggerTitle={undefined}
        busyScopeKeys={new Set()}
        onToggleSurfEnabled={vi.fn()}
        onChangeSurfFrameCount={vi.fn()}
        onTriggerSurfNow={vi.fn()}
        onClearSocialScope={vi.fn()}
      />,
    )

    // Surf items start collapsed to 3, then virtualize when expanded to 80.
    const collapsedSurfList = screen.getByRole('list', { name: surfT.listAria })
    expect(within(collapsedSurfList).getAllByRole('listitem')).toHaveLength(3)
    fireEvent.click(screen.getByRole('button', { name: t.expandList(77) }))
    const virtualSurfList = screen.getByRole('list', { name: surfT.listAria })
    const virtualSurfRows = within(virtualSurfList).getAllByRole('listitem')
    expect(virtualSurfRows.length).toBeGreaterThan(3)
    expect(virtualSurfRows.length).toBeLessThan(40)
    expect(virtualSurfRows[0]?.getAttribute('data-index')).toBe('0')

    const surfScroll = virtualSurfList.parentElement
    expect(surfScroll).not.toBeNull()
    if (surfScroll !== null) {
      surfScroll.scrollTop = 60 * 72
      fireEvent.scroll(surfScroll)
      await waitFor(() => {
        expect(within(virtualSurfList).getByText('Watched Video #060')).toBeTruthy()
      })
    }

    // Peer profiles (80) virtualize immediately.
    const peerButtons = screen.getAllByRole('button', { name: t.clearScopeButton })
    expect(peerButtons.length).toBeGreaterThan(0)
    expect(peerButtons.length).toBeLessThan(40)
    const firstPeerRow = peerButtons[0]?.closest('[data-index]')
    expect(firstPeerRow?.getAttribute('data-index')).toBe('0')

    const peerScroll = firstPeerRow?.parentElement?.parentElement ?? null
    expect(peerScroll).not.toBeNull()
    if (peerScroll !== null) {
      peerScroll.scrollTop = 65 * 68
      fireEvent.scroll(peerScroll)
      await waitFor(() => {
        expect(screen.getByText(/Peer-065/)).toBeTruthy()
      })
    }
    largeView.unmount()

    // <= 30 surf items & <= 30 peer profiles render completely flat.
    render(
      <QqLedgerPanel
        panelId="panel-ledger-small"
        tabId="tab-ledger-small"
        locale="en"
        t={t}
        loginSession={loginSession}
        overview={overview}
        surfItems={makeSurfItems(25)}
        peerProfiles={makePeerProfiles(25)}
        surfPillMeta={{ tone: 'info', label: 'Ready' }}
        surfSkipReason={null}
        savingSurf={false}
        triggeringPlatform={null}
        biliTriggerDisabled={false}
        biliTriggerTitle={undefined}
        douyinTriggerDisabled={false}
        douyinTriggerTitle={undefined}
        busyScopeKeys={new Set()}
        onToggleSurfEnabled={vi.fn()}
        onChangeSurfFrameCount={vi.fn()}
        onTriggerSurfNow={vi.fn()}
        onClearSocialScope={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: t.expandList(22) }))
    const flatSurfList = screen.getByRole('list', { name: surfT.listAria })
    const flatSurfRows = within(flatSurfList).getAllByRole('listitem')
    expect(flatSurfRows).toHaveLength(25)
    expect(flatSurfRows[0]?.getAttribute('data-index')).toBeNull()

    const flatPeerButtons = screen.getAllByRole('button', { name: t.clearScopeButton })
    expect(flatPeerButtons).toHaveLength(25)
    expect(flatPeerButtons[0]?.closest('[data-index]')).toBeNull()
  })
})
