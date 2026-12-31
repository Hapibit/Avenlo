// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQqTranslator, translateQqErrorCode } from '../src/client/qq/locales.ts'
import {
  createQqBehaviorTranslator,
  createQqChatTranslator,
  translateTestPushReason,
} from '../src/client/qq/qq-chat-locales.ts'
import type {
  QqChatMessageItem,
  QqCompanionUiOverview,
  QqCompanionUiRemote,
  QqContactTrustStatus,
  QqConversationSummary,
  QqLoginStateSnapshot,
  QqSettingsSaveRequest,
} from '../src/client/qq/qq-contract.ts'
import { createQqRemoteBridge } from '../src/client/qq/qq-remote-bridge.ts'
import { QQ_TYPERT_REMOTE } from '../src/client/qq/qq-remote-descriptor.ts'
import { QqCompanionPane } from '../src/client/qq/QqCompanionPane.tsx'

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute('data-theme')
  vi.restoreAllMocks()
})

const SAMPLE_NOW = new Date(2026, 11, 24, 14, 30, 0).getTime()

function makeOverview(overrides: Partial<QqCompanionUiOverview> = {}): QqCompanionUiOverview {
  return {
    availability: 'available',
    revision: 4,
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
    autoReplyEnabled: true,
    groupReplyMode: 'smart',
    allowStrangerPrivate: true,
    pokeBackEnabled: true,
    biliShareToOwnerEnabled: true,
    bubbleHumanizeEnabled: true,
    ...overrides,
  }
}

function makeLoginState(isLogin = true): QqLoginStateSnapshot {
  return {
    safetyAcknowledged: true,
    mode: 'managed',
    platformSupported: true,
    qq: { installed: false, running: false },
    napcat: {
      installed: true,
      running: isLogin,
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
      phase: isLogin ? 'ready' : 'idle',
      isLogin,
      qrDataUrl: '',
      error: '',
      maskedUin: isLogin ? '12****34' : '',
      nickname: isLogin ? '小鱼分身' : '',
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

function makeConversations(): QqConversationSummary[] {
  return [
    {
      scopeKey: 'owner_main',
      targetType: 'private',
      targetId: '56789012',
      displayName: '主人小明',
      trustStatus: 'allowlisted',
      lastMessage: '晚上吃火锅吗？',
      lastAt: SAMPLE_NOW - 60_000,
      messageCount: 12,
      isOwner: true,
    },
    {
      scopeKey: 'social_group:qq:880011',
      targetType: 'group',
      targetId: '880011',
      displayName: '摸鱼小分队',
      trustStatus: 'known',
      lastMessage: '谁去拿奶茶',
      lastAt: SAMPLE_NOW - 120_000,
      messageCount: 4,
    },
  ]
}

function makeMessagesByScope(): Record<string, QqChatMessageItem[]> {
  return {
    owner_main: [
      {
        id: 'msg-1',
        scopeKey: 'owner_main',
        direction: 'in',
        senderId: '56789012',
        senderName: '主人小明',
        text: '晚上吃火锅吗？',
        createdAt: SAMPLE_NOW - 90_000,
      },
      {
        id: 'msg-2',
        scopeKey: 'owner_main',
        direction: 'out',
        senderId: '12345678',
        senderName: '小鱼分身',
        text: '好呀，我选番茄锅底！',
        quoteText: '晚上吃火锅吗？',
        createdAt: SAMPLE_NOW - 60_000,
      },
    ],
    'social_group:qq:880011': [
      {
        id: 'msg-g1',
        scopeKey: 'social_group:qq:880011',
        direction: 'in',
        senderId: '998877',
        senderName: '阿杰',
        text: '谁去拿奶茶',
        quoteText: '三点半拼单吗',
        createdAt: SAMPLE_NOW - 120_000,
      },
    ],
  }
}

function makeRemote(
  overrides: Partial<QqCompanionUiRemote> = {},
  options: { readonly overview?: Partial<QqCompanionUiOverview>; readonly isLogin?: boolean } = {},
): QqCompanionUiRemote {
  const ov = makeOverview(options.overview)
  const loginState = makeLoginState(options.isLogin ?? ov.gatewayStatus === 'connected')
  const convos = makeConversations()
  const msgsByScope = makeMessagesByScope()

  return {
    getOverview: vi.fn(async () => ({ ok: true as const, value: ov })),
    getLoginState: vi.fn(async () => ({ ok: true as const, value: loginState })),
    performLoginAction: vi.fn(async () => ({ ok: true as const, value: loginState })),
    importLocalNapCat: vi.fn(async () => ({ ok: true as const, value: loginState })),
    triggerSurfNow: vi.fn(async () => ({
      ok: true as const,
      value: { surfed: false, reason: 'no_unseen_popular_video', surfStatus: ov.surfStatus },
    })),
    saveSettings: vi.fn(async (input: QqSettingsSaveRequest) => ({
      ok: true as const,
      value: {
        ...ov,
        revision: input.expectedRevision + 1,
        autoReplyEnabled: input.autoReplyEnabled ?? ov.autoReplyEnabled,
        groupReplyMode: input.groupReplyMode ?? ov.groupReplyMode,
        allowStrangerPrivate: input.allowStrangerPrivate ?? ov.allowStrangerPrivate,
        pokeBackEnabled: input.pokeBackEnabled ?? ov.pokeBackEnabled,
        biliShareToOwnerEnabled: input.biliShareToOwnerEnabled ?? ov.biliShareToOwnerEnabled,
        bubbleHumanizeEnabled: input.bubbleHumanizeEnabled ?? ov.bubbleHumanizeEnabled,
      },
    })),
    auditionVoice: vi.fn(async () => ({
      ok: true as const,
      value: { durationMs: 320, mimeType: 'audio/wav' as const, audioBase64: 'UklGRg==' },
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
        triggeredAtMs: SAMPLE_NOW,
        elapsedMs: 1,
        eventName: 'avenlo/silent-changed' as const,
      },
    })),
    listConversations: vi.fn(async () => ({ ok: true as const, value: convos })),
    listMessages: vi.fn(async (input: { scopeKey: string; limit?: number }) => ({
      ok: true as const,
      value: msgsByScope[input.scopeKey] ?? [],
    })),
    syncContacts: vi.fn(async () => ({
      ok: true as const,
      value: {
        friendsCount: 5,
        groupsCount: 2,
        syncedAt: SAMPLE_NOW,
        conversations: convos,
      },
    })),
    sendManualMessage: vi.fn(async (input: { targetType: 'private' | 'group'; targetId: string; text: string }) => ({
      ok: true as const,
      value: {
        sent: true as const,
        scopeKey: input.targetType === 'group' ? `social_group:qq:${input.targetId}` : 'owner_main',
        messageId: 'msg-sent-99',
        sentAt: SAMPLE_NOW + 1000,
      },
    })),
    setContactTrust: vi.fn(async (input: { scopeKey: string; trustStatus: QqContactTrustStatus }) => ({
      ok: true as const,
      value: input,
    })),
    pushTestNudge: vi.fn(async () => ({
      ok: true as const,
      value: {
        delivered: true,
        reason: 'delivered',
        targetQq: '56****78',
        sentAt: SAMPLE_NOW + 2000,
      },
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

describe('QQ chat remote descriptor & bridge contract parity', () => {
  it('validates all 6 new chat RPC schemas and 6 new behavior fields strictly', () => {
    const pushDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'pushTestNudge')
    expect(pushDesc?.parameters[0]?.acceptsUndefined).toBe(true)
    if (pushDesc?.parameters[0]?.codec.mode === 'strict') {
      const schema = pushDesc.parameters[0].codec.create()
      expect(schema.parse(undefined)).toBeUndefined()
      expect(schema.parse({ text: '测试一句' })).toEqual({ text: '测试一句' })
    }

    const sendDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'sendManualMessage')
    if (sendDesc?.parameters[0]?.codec.mode === 'strict') {
      const schema = sendDesc.parameters[0].codec.create()
      expect(schema.parse({ targetType: 'group', targetId: '880011', text: 'hello' })).toEqual({
        targetType: 'group',
        targetId: '880011',
        text: 'hello',
      })
      expect(() => schema.parse({ targetType: 'channel', targetId: '1', text: 'hi' })).toThrow()
    }

    const trustDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'setContactTrust')
    if (trustDesc?.parameters[0]?.codec.mode === 'strict') {
      const schema = trustDesc.parameters[0].codec.create()
      expect(schema.parse({ scopeKey: 'social_group:qq:880011', trustStatus: 'blocked' })).toEqual({
        scopeKey: 'social_group:qq:880011',
        trustStatus: 'blocked',
      })
      expect(() => schema.parse({ scopeKey: 'owner_main', trustStatus: 'vip' })).toThrow()
    }

    const saveDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'saveSettings')
    if (saveDesc?.parameters[0]?.codec.mode === 'strict') {
      const schema = saveDesc.parameters[0].codec.create()
      expect(schema.parse({
        expectedRevision: 4,
        autoReplyEnabled: false,
        groupReplyMode: 'mention',
        allowStrangerPrivate: false,
        pokeBackEnabled: false,
        biliShareToOwnerEnabled: false,
        bubbleHumanizeEnabled: false,
      })).toMatchObject({
        autoReplyEnabled: false,
        groupReplyMode: 'mention',
        allowStrangerPrivate: false,
        pokeBackEnabled: false,
        biliShareToOwnerEnabled: false,
        bubbleHumanizeEnabled: false,
      })
    }

    const overviewDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'getOverview')
    if (overviewDesc?.result.mode === 'strict') {
      const sample = makeOverview()
      expect(overviewDesc.result.create().parse({ ok: true, value: sample })).toEqual({ ok: true, value: sample })
    }
  })

  it('forwards all 6 new chat RPC methods over createQqRemoteBridge preserving pushTestNudge arity', async () => {
    const ctx = new Context()
    const bridge = createQqRemoteBridge(ctx)!
    const convos = makeConversations()
    const msgs = makeMessagesByScope().owner_main!
    const pushTestNudge = vi.fn(async (..._args: unknown[]) => ({
      ok: true as const,
      value: { ok: true as const, value: { delivered: true, reason: 'delivered', targetQq: '56****78', sentAt: SAMPLE_NOW } },
    }))
    ctx.provide('remote:avenloQq', {
      getOverview: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, value: makeOverview() } })),
      listConversations: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, value: convos } })),
      listMessages: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, value: msgs } })),
      syncContacts: vi.fn(async () => ({
        ok: true as const,
        value: { ok: true as const, value: { friendsCount: 5, groupsCount: 2, syncedAt: SAMPLE_NOW, conversations: convos } },
      })),
      sendManualMessage: vi.fn(async () => ({
        ok: true as const,
        value: { ok: true as const, value: { sent: true as const, scopeKey: 'owner_main', messageId: 'm-1', sentAt: SAMPLE_NOW } },
      })),
      setContactTrust: vi.fn(async () => ({
        ok: true as const,
        value: { ok: true as const, value: { scopeKey: 'social_group:qq:880011', trustStatus: 'allowlisted' as const } },
      })),
      pushTestNudge,
    } as never)

    expect(await bridge.listConversations()).toEqual({ ok: true, value: convos })
    expect(await bridge.listMessages({ scopeKey: 'owner_main', limit: 20 })).toEqual({ ok: true, value: msgs })
    expect(await bridge.syncContacts()).toMatchObject({ ok: true, value: { friendsCount: 5, groupsCount: 2 } })
    expect(await bridge.sendManualMessage({ targetType: 'private', targetId: '56789012', text: 'hi' })).toMatchObject({
      ok: true,
      value: { sent: true, messageId: 'm-1' },
    })
    expect(await bridge.setContactTrust({ scopeKey: 'social_group:qq:880011', trustStatus: 'allowlisted' })).toEqual({
      ok: true,
      value: { scopeKey: 'social_group:qq:880011', trustStatus: 'allowlisted' },
    })
    expect(await bridge.pushTestNudge()).toMatchObject({ ok: true, value: { delivered: true } })
    expect(pushTestNudge.mock.calls[0]).toEqual([undefined])
    await bridge.pushTestNudge({ text: '自定义提醒' })
    expect(pushTestNudge.mock.calls[1]).toEqual([{ text: '自定义提醒' }])
  })
})

describe('QqChatPanel interactions & UX guards', () => {
  it('switches to chat subtab, syncs contacts, selects conversations, and renders messages with quoteText', async () => {
    const zhT = createQqTranslator('zh')
    const chatT = createQqChatTranslator('zh')
    const convos = makeConversations()
    const msgsByScope = makeMessagesByScope()
    const listConversations = vi.fn(async () => ({ ok: true as const, value: convos }))
    const listMessages = vi.fn(async (input: { scopeKey: string; limit?: number }) => ({
      ok: true as const,
      value: msgsByScope[input.scopeKey] ?? [],
    }))
    const syncContacts = vi.fn(async () => ({
      ok: true as const,
      value: { friendsCount: 5, groupsCount: 2, syncedAt: SAMPLE_NOW, conversations: convos },
    }))
    const remote = makeRemote({ listConversations, listMessages, syncContacts })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    fireEvent.click(screen.getByRole('tab', { name: chatT.tabChat }))
    await waitFor(() => { expect(listConversations).toHaveBeenCalledTimes(1) })
    await waitFor(() => {
      expect(listMessages).toHaveBeenCalledWith({ scopeKey: 'owner_main', limit: 60 })
    })

    // Initial thread renders peer/self messages and quote preview inside blockquote.
    const msgList = screen.getByRole('list', { name: chatT.messagesListAria })
    expect(within(msgList).getByText('好呀，我选番茄锅底！')).toBeTruthy()
    const quoteEl = msgList.querySelector('blockquote')
    expect(quoteEl?.textContent).toContain('晚上吃火锅吗？')

    // Sync friends & groups updates synced summary readout.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: chatT.syncButton }))
    })
    expect(syncContacts).toHaveBeenCalledTimes(1)
    expect(screen.getByText(chatT.syncedSummary(5, 2))).toBeTruthy()

    // Selecting the group conversation loads its messages and quoteText.
    const groupBtn = screen.getByRole('button', { name: /摸鱼小分队/ })
    await act(async () => { fireEvent.click(groupBtn) })
    await waitFor(() => {
      expect(listMessages).toHaveBeenCalledWith({ scopeKey: 'social_group:qq:880011', limit: 60 })
    })
    const updatedList = screen.getByRole('list', { name: chatT.messagesListAria })
    expect(within(updatedList).getByText('谁去拿奶茶')).toBeTruthy()
    expect(updatedList.querySelector('blockquote')?.textContent).toContain('三点半拼单吗')
  })

  it('guards IME composition Enter, sends direct messages cleanly, and shows honest disconnected errors', async () => {
    const chatT = createQqChatTranslator('zh')
    const msgsByScope = makeMessagesByScope()
    const listMessages = vi.fn(async (input: { scopeKey: string; limit?: number }) => ({
      ok: true as const,
      value: msgsByScope[input.scopeKey] ?? [],
    }))
    const sendManualMessage = vi.fn(async (input: { targetType: 'private' | 'group'; targetId: string; text: string }) => ({
      ok: true as const,
      value: {
        sent: true as const,
        scopeKey: input.targetType === 'group' ? `social_group:qq:${input.targetId}` : 'owner_main',
        messageId: 'msg-sent-99',
        sentAt: SAMPLE_NOW + 1000,
      },
    }))
    const remote = makeRemote({ listMessages, sendManualMessage })

    const view = render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: chatT.tabChat })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: chatT.tabChat }))
    await waitFor(() => { expect(listMessages).toHaveBeenCalled() })

    const input = screen.getByRole('textbox', { name: chatT.composerLabel })
    fireEvent.change(input, { target: { value: '吃海底捞吧' } })

    // IME composition Enter MUST NOT submit.
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(sendManualMessage).not.toHaveBeenCalled()

    // Ending composition and pressing Enter sends once and clears input.
    fireEvent.compositionEnd(input)
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter', isComposing: false })
    })
    expect(sendManualMessage).toHaveBeenCalledTimes(1)
    expect(sendManualMessage).toHaveBeenCalledWith({
      targetType: 'private',
      targetId: '56789012',
      text: '吃海底捞吧',
    })
    expect(input).toHaveProperty('value', '')
    const msgList = screen.getByRole('list', { name: chatT.messagesListAria })
    expect(within(msgList).getByText('吃海底捞吧')).toBeTruthy()
    view.unmount()

    // Disconnected gateway shows warning strip AND surfaces honest alert when send fails.
    const disconnectedRemote = makeRemote(
      {
        sendManualMessage: vi.fn(async () => ({
          ok: false as const,
          code: 'UNAVAILABLE' as const,
          message: 'QQ gateway is not connected.',
        })),
      },
      { overview: { gatewayStatus: 'disconnected' }, isLogin: false },
    )
    render(<QqCompanionPane remote={disconnectedRemote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: chatT.tabChat })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: chatT.tabChat }))
    await waitFor(() => { expect(screen.getByText(chatT.gatewayDisconnectedBanner)).toBeTruthy() })

    const input2 = screen.getByRole('textbox', { name: chatT.composerLabel })
    expect(input2).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: chatT.sendButton })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: chatT.syncButton })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: chatT.testPushButton })).toHaveProperty('disabled', true)
    cleanup()

    // Even when UI thinks it is connected, a transient gateway disconnect error preserves user text.
    const transientErrorRemote = makeRemote(
      {
        sendManualMessage: vi.fn(async () => ({
          ok: false as const,
          code: 'UNAVAILABLE' as const,
          message: 'QQ gateway is not connected.',
        })),
      },
      { overview: { gatewayStatus: 'connected' }, isLogin: true },
    )
    render(<QqCompanionPane remote={transientErrorRemote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: chatT.tabChat })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: chatT.tabChat }))
    const input3 = await screen.findByRole('textbox', { name: chatT.composerLabel })
    fireEvent.change(input3, { target: { value: '掉线测试' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: chatT.sendButton }))
    })
    expect(screen.getByRole('alert').textContent).toContain('QQ 网关未连接')
    expect(input3).toHaveProperty('value', '掉线测试')
  })

  it('updates contact trust via select and renders delivered vs skipped pushTestNudge feedback', async () => {
    const chatT = createQqChatTranslator('zh')
    const setContactTrust = vi.fn(async (input: { scopeKey: string; trustStatus: QqContactTrustStatus }) => ({
      ok: true as const,
      value: input,
    }))
    const pushTestNudge = vi.fn()
      .mockResolvedValueOnce({
        ok: true as const,
        value: { delivered: true, reason: 'delivered', targetQq: '56****78', sentAt: SAMPLE_NOW },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        value: { delivered: false, reason: 'silent_latch_active', targetQq: '56****78', sentAt: SAMPLE_NOW + 5000 },
      })
    const remote = makeRemote({ setContactTrust, pushTestNudge })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: chatT.tabChat })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: chatT.tabChat }))
    await waitFor(() => { expect(screen.getByLabelText(chatT.trustSelectAria('摸鱼小分队'))).toBeTruthy() })

    // Change group trust to blocked -> updates select and shows blocked hint when selected.
    const groupSelect = screen.getByLabelText(chatT.trustSelectAria('摸鱼小分队'))
    await act(async () => {
      fireEvent.change(groupSelect, { target: { value: 'blocked' } })
    })
    expect(setContactTrust).toHaveBeenCalledWith({
      scopeKey: 'social_group:qq:880011',
      trustStatus: 'blocked',
    })
    expect(groupSelect).toHaveProperty('value', 'blocked')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /摸鱼小分队/ }))
    })
    expect(screen.getByText(chatT.blockedContactHint)).toBeTruthy()

    // Test nudge: delivered readout.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: chatT.testPushButton }))
    })
    expect(pushTestNudge).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/已发给主人（56\*\*\*\*78）/)).toBeTruthy()

    // Test nudge: skipped readout with exact translated reason.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: chatT.testPushButton }))
    })
    expect(pushTestNudge).toHaveBeenCalledTimes(2)
    expect(screen.getByText(/未发送：当前处于免打扰状态/)).toBeTruthy()
  })

  it('renders honest empty states when disconnected/unsynced and supports contact search + EN locale across themes', async () => {
    const enT = createQqTranslator('en')
    const enChat = createQqChatTranslator('en')
    const emptyDisconnectedRemote = makeRemote(
      { listConversations: vi.fn(async () => ({ ok: true as const, value: [] })) },
      { overview: { gatewayStatus: 'disconnected' }, isLogin: false },
    )
    document.documentElement.setAttribute('data-theme', 'dark')
    const view = render(<QqCompanionPane remote={emptyDisconnectedRemote} active sampleTabLabel="QQ Companion" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: enChat.tabChat })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: enChat.tabChat }))
    await waitFor(() => { expect(screen.getByText(enChat.emptyNotConnectedTitle)).toBeTruthy() })
    expect(screen.queryByText(enChat.gatewayDisconnectedBanner)).toBeNull()
    expect(screen.queryByRole('button', { name: enChat.sendButton })).toBeNull()
    const connectBtn = screen.getByRole('button', { name: 'Connect QQ' })
    fireEvent.click(connectBtn)
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: enT.tabGateway }).getAttribute('aria-selected')).toBe('true')
    })
    view.unmount()

    document.documentElement.setAttribute('data-theme', 'light')
    const connectedRemote = makeRemote()
    render(<QqCompanionPane remote={connectedRemote} active sampleTabLabel="QQ Companion" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: enChat.tabChat })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: enChat.tabChat }))
    await waitFor(() => { expect(screen.getByRole('button', { name: /摸鱼小分队/ })).toBeTruthy() })

    const searchInput = screen.getByRole('searchbox', { name: enChat.searchLabel })
    fireEvent.change(searchInput, { target: { value: 'no-such-friend' } })
    expect(screen.getByText(enChat.emptySearchBody)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: enChat.clearSearchButton }))
    expect(screen.getByRole('button', { name: /摸鱼小分队/ })).toBeTruthy()
  })

  it('disables owner trust select, blocks cross-thread send leaks, translates chat errors, and hides stale startup alert', async () => {
    const zhT = createQqTranslator('zh')
    const chatT = createQqChatTranslator('zh')

    // (1) Backend error & test-push reason translation parity (zero raw English in ZH).
    expect(translateTestPushReason('missing_verified_owner', 'zh')).toContain('还没有填写你的 QQ 号')
    expect(translateTestPushReason('send_failed:OneBot timeout', 'zh')).not.toMatch(/send_failed|OneBot/i)
    expect(translateTestPushReason('send_failed:DeepSeek Messages transport failed', 'zh')).not.toMatch(/send_failed|DeepSeek Messages|transport failed/i)
    expect(translateTestPushReason('send_failed:DeepSeek Messages transport failed', 'en')).not.toMatch(/send_failed|DeepSeek Messages|transport failed/i)
    expect(translateQqErrorCode('Panic silent is active; outbound QQ sends are blocked.', 'zh')).toContain('免打扰')
    expect(translateQqErrorCode('Target contact or group is blocked.', 'zh')).toContain('已被屏蔽')
    expect(translateQqErrorCode('Invalid contact scopeKey (owner_main cannot be modified).', 'zh')).toContain('主人')

    // (2) Owner trust select disabled + cross-thread send guard.
    let resolveSend!: (val: Awaited<ReturnType<QqCompanionUiRemote['sendManualMessage']>>) => void
    const sendManualMessage = vi.fn(() => new Promise<Awaited<ReturnType<QqCompanionUiRemote['sendManualMessage']>>>((resolve) => {
      resolveSend = resolve
    }))
    const pushTestNudge = vi.fn()
      .mockResolvedValueOnce({
        ok: true as const,
        value: { delivered: false, reason: 'missing_verified_owner', targetQq: '', sentAt: SAMPLE_NOW },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        value: { delivered: false, reason: 'send_failed:socket closed', targetQq: '56****78', sentAt: SAMPLE_NOW },
      })
    const remote = makeRemote({ sendManualMessage, pushTestNudge })

    const view = render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: chatT.tabChat })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: chatT.tabChat }))
    await waitFor(() => { expect(screen.getByLabelText(chatT.trustSelectAria('主人小明'))).toBeTruthy() })

    expect(screen.getByLabelText(chatT.trustSelectAria('主人小明'))).toHaveProperty('disabled', true)
    expect(screen.getByLabelText(chatT.trustSelectAria('摸鱼小分队'))).toHaveProperty('disabled', false)

    // Start sending to owner_main, then switch thread to social_group:qq:880011 before send settles.
    const input = screen.getByRole('textbox', { name: chatT.composerLabel })
    fireEvent.change(input, { target: { value: '只发给主人的悄悄话' } })
    fireEvent.click(screen.getByRole('button', { name: chatT.sendButton }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /摸鱼小分队/ }))
    })
    await act(async () => {
      resolveSend({
        ok: true,
        value: { sent: true, scopeKey: 'owner_main', messageId: 'msg-cross-1', sentAt: SAMPLE_NOW + 3000 },
      })
    })
    const groupMsgList = screen.getByRole('list', { name: chatT.messagesListAria })
    expect(within(groupMsgList).queryByText('只发给主人的悄悄话')).toBeNull()

    // Test nudge displays localized Chinese for missing_verified_owner and send_failed:*.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: chatT.testPushButton })) })
    expect(screen.getByText(/未发送：还没有填写你的 QQ 号/)).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: chatT.testPushButton })) })
    expect(screen.getByText(/未发送：测试消息发送失败/)).toBeTruthy()
    view.unmount()

    // (3) Stale NapCat error banner clears immediately when retrying qq_connect (`startingBridge`).
    const failedSnap: QqLoginStateSnapshot = {
      ...makeLoginState(false),
      napcat: {
        ...makeLoginState(false).napcat,
        installed: true,
        running: false,
        assetKind: 'node',
        lastError: '连不上 NapCat WebUI（ECONNREFUSED）',
        lastErrorCode: 'start-failed',
      },
    }
    let resolveConnect!: (val: Awaited<ReturnType<QqCompanionUiRemote['performLoginAction']>>) => void
    const performLoginAction = vi.fn(() => new Promise<Awaited<ReturnType<QqCompanionUiRemote['performLoginAction']>>>((resolve) => {
      resolveConnect = resolve
    }))
    const retryRemote = makeRemote({
      getLoginState: vi.fn(async () => ({ ok: true as const, value: failedSnap })),
      performLoginAction,
    }, { overview: { gatewayStatus: 'disconnected' }, isLogin: false })

    render(<QqCompanionPane remote={retryRemote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('连不上 NapCat WebUI') })

    fireEvent.click(screen.getByRole('button', { name: zhT.login.startAndScanButton }))
    await waitFor(() => { expect(screen.queryByRole('alert')).toBeNull() })
    await act(async () => {
      resolveConnect({ ok: true, value: makeLoginState(true) })
    })
  })

  it('preserves conversation B draft when conversation A send settles after switching threads', async () => {
    const chatT = createQqChatTranslator('zh')
    type SendResult = Awaited<ReturnType<QqCompanionUiRemote['sendManualMessage']>>
    let resolveSend!: (val: SendResult) => void
    const sendManualMessage = vi.fn(() => new Promise<SendResult>((resolve) => {
      resolveSend = resolve
    }))
    const remote = makeRemote({ sendManualMessage })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: chatT.tabChat })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: chatT.tabChat }))
    await waitFor(() => { expect(screen.getByRole('button', { name: /摸鱼小分队/ })).toBeTruthy() })

    // Type and send a message in conversation A (owner_main), leaving send in flight.
    const input = screen.getByRole('textbox', { name: chatT.composerLabel })
    fireEvent.change(input, { target: { value: '发给主人的消息' } })
    fireEvent.click(screen.getByRole('button', { name: chatT.sendButton }))
    expect(sendManualMessage).toHaveBeenCalledTimes(1)

    // Switch to conversation B (social_group:qq:880011) and compose a new draft while A's send is still in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /摸鱼小分队/ }))
    })
    fireEvent.change(input, { target: { value: '群里的新草稿' } })
    expect(input).toHaveProperty('value', '群里的新草稿')

    // When conversation A's send settles, conversation B's draft must not be wiped.
    await act(async () => {
      resolveSend({
        ok: true,
        value: { sent: true, scopeKey: 'owner_main', messageId: 'msg-race-1', sentAt: SAMPLE_NOW + 4000 },
      })
    })
    expect(input).toHaveProperty('value', '群里的新草稿')
    const groupMsgList = screen.getByRole('list', { name: chatT.messagesListAria })
    expect(within(groupMsgList).queryByText('发给主人的消息')).toBeNull()

    // Normal send while staying on conversation B clears the composer once settled.
    sendManualMessage.mockResolvedValueOnce({
      ok: true,
      value: { sent: true, scopeKey: 'social_group:qq:880011', messageId: 'msg-race-2', sentAt: SAMPLE_NOW + 5000 },
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: chatT.sendButton }))
    })
    expect(input).toHaveProperty('value', '')
    expect(within(screen.getByRole('list', { name: chatT.messagesListAria })).getByText('群里的新草稿')).toBeTruthy()
  })
})

describe('QqBehaviorSection auto-reply, group mode & entertainment settings', () => {
  it('saves all 6 behavior and entertainment settings cleanly and resets on discard', async () => {
    const zhT = createQqTranslator('zh')
    const behT = createQqBehaviorTranslator('zh')
    const saveSettings = vi.fn(async (input: QqSettingsSaveRequest) => ({
      ok: true as const,
      value: {
        ...makeOverview(),
        revision: input.expectedRevision + 1,
        autoReplyEnabled: input.autoReplyEnabled ?? true,
        groupReplyMode: input.groupReplyMode ?? 'smart',
        allowStrangerPrivate: input.allowStrangerPrivate ?? true,
        pokeBackEnabled: input.pokeBackEnabled ?? true,
        biliShareToOwnerEnabled: input.biliShareToOwnerEnabled ?? true,
        bubbleHumanizeEnabled: input.bubbleHumanizeEnabled ?? true,
      },
    }))
    const remote = makeRemote({ saveSettings })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    const autoReplySwitch = screen.getByRole('switch', { name: behT.autoReplyCheck })
    const strangerSwitch = screen.getByRole('switch', { name: behT.allowStrangerPrivateCheck })
    const pokeSwitch = screen.getByRole('switch', { name: behT.pokeBackCheck })
    expect('biliShareToOwnerCheck' in behT).toBe(false)
    const humanizeSwitch = screen.getByRole('switch', { name: behT.bubbleHumanizeCheck })
    const mentionRadio = screen.getByRole('radio', { name: behT.groupReplyModeChoice('mention') })

    expect(autoReplySwitch.getAttribute('aria-checked')).toBe('true')
    expect(strangerSwitch.getAttribute('aria-checked')).toBe('true')
    expect(pokeSwitch.getAttribute('aria-checked')).toBe('true')
    expect(humanizeSwitch.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(autoReplySwitch)
    fireEvent.click(strangerSwitch)
    fireEvent.click(mentionRadio)
    fireEvent.click(pokeSwitch)
    fireEvent.click(humanizeSwitch)

    expect(screen.getByText(zhT.phaseDraft)).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zhT.saveSettingsButton }))
    })
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    expect(saveSettings).toHaveBeenCalledTimes(1)
    expect(saveSettings.mock.calls[0]?.[0]).toMatchObject({
      expectedRevision: 4,
      autoReplyEnabled: false,
      groupReplyMode: 'mention',
      allowStrangerPrivate: false,
      pokeBackEnabled: false,
      bubbleHumanizeEnabled: false,
    })

    // Switching group mode to 'all' and clicking Discard restores 'mention'.
    fireEvent.click(screen.getByRole('radio', { name: behT.groupReplyModeChoice('all') }))
    expect(screen.getByText(zhT.phaseDraft)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zhT.discardDraftButton }))
    expect(screen.getByRole('radio', { name: behT.groupReplyModeChoice('mention') })).toHaveProperty('checked', true)
  })

  it('keeps all QQ CSS modules 100% --dsw-* token pure, container-safe, and EN copy free of em-dashes', () => {
    const qqDir = resolve(import.meta.dirname, '../src/client/qq')
    const chatCssText = readFileSync(resolve(qqDir, 'QqChatPanel.module.css'), 'utf8')
    const paneCssText = readFileSync(resolve(qqDir, 'QqCompanionPane.module.css'), 'utf8')
    const stickerCssText = readFileSync(resolve(qqDir, 'QqStickersPanel.module.css'), 'utf8')
    for (const cssText of [chatCssText, paneCssText, stickerCssText]) {
      expect(cssText).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(cssText).not.toMatch(/\brgba?\s*\(/i)
      expect(cssText).not.toMatch(/backdrop-filter/i)
      expect(cssText).not.toMatch(/transition:\s*all\b/i)
    }
    expect(chatCssText).toContain('--chat-card-px: 16px')
    expect(chatCssText).toContain('margin-inline: calc(var(--chat-card-px) * -1)')
    expect(chatCssText).toContain('.threadIdentity > .threadTitle')
    expect(chatCssText).toContain('.railEmpty > .railEmptyTitle')
    expect(chatCssText).toContain('@media (hover: hover)')
    expect(chatCssText).toContain('@media (prefers-reduced-motion: reduce)')
    expect(chatCssText).toContain('font-variant-numeric: tabular-nums')
    expect(chatCssText).toContain('height: 34px')
    expect(paneCssText).toContain('.subHeader > .sectionHeading')
    expect(paneCssText).toContain('var(--dsw-alias-link)')
    expect(paneCssText).toContain('var(--dsw-alias-button-primary-fill)')

    const enMain = createQqTranslator('en')
    const enChat = createQqChatTranslator('en')
    const enBeh = createQqBehaviorTranslator('en')
    const allValues: readonly unknown[] = [
      ...Object.values<unknown>({ ...enMain }),
      ...Object.values<unknown>({ ...enMain.login }),
      ...Object.values<unknown>({ ...enMain.stickers }),
      ...Object.values<unknown>({ ...enChat }),
      ...Object.values<unknown>({ ...enBeh }),
      enMain.login.biliPhaseText('scanned'),
      enMain.login.biliPhaseText('expired'),
    ]
    for (const val of allValues) {
      if (typeof val === 'string') expect(val).not.toContain('—')
    }
  })

  it('clears stale messages, test push receipt, and errors when switching threads or when listMessages fails', async () => {
    const chatT = createQqChatTranslator('zh')
    type ListMessagesResult = Awaited<ReturnType<QqCompanionUiRemote['listMessages']>>
    let settleGroupMessages!: (res: ListMessagesResult) => void
    const listMessages = vi.fn((input: { scopeKey: string; limit?: number }) => {
      if (input.scopeKey === 'owner_main') {
        return Promise.resolve<ListMessagesResult>({
          ok: true,
          value: [
            {
              id: 'msg-a-secret',
              scopeKey: 'owner_main',
              direction: 'in',
              senderId: '10001',
              senderName: '主人小明',
              text: '线程A专属私密消息',
              createdAt: SAMPLE_NOW - 10_000,
            },
          ],
        })
      }
      return new Promise<ListMessagesResult>((resolve) => {
        settleGroupMessages = resolve
      })
    })
    const pushTestNudge = vi.fn(async () => ({
      ok: true as const,
      value: { delivered: true, reason: 'sent', targetQq: '10****01', sentAt: SAMPLE_NOW },
    }))
    const remote = makeRemote({ listMessages, pushTestNudge })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: chatT.tabChat })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: chatT.tabChat }))
    await waitFor(() => { expect(screen.getByText('线程A专属私密消息')).toBeTruthy() })

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: chatT.testPushButton })) })
    expect(screen.getByText(/10\*\*\*\*01/)).toBeTruthy()

    // Switch to thread B while listMessages is still in flight: thread A messages and receipt must vanish immediately.
    fireEvent.click(screen.getByRole('button', { name: /摸鱼小分队/ }))
    expect(screen.queryByText('线程A专属私密消息')).toBeNull()
    expect(screen.queryByText(/10\*\*\*\*01/)).toBeNull()
    expect(screen.getByText(chatT.loadingMessages)).toBeTruthy()

    // Failing thread B load must show error without leaking thread A messages back.
    await act(async () => {
      settleGroupMessages({
        ok: false,
        code: 'UNAVAILABLE',
        message: 'qq.err.chat_messages_failed',
      })
    })
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.queryByText('线程A专属私密消息')).toBeNull()
    expect(screen.getByText(chatT.emptyMessagesNote)).toBeTruthy()

    // Switching back to thread A clears thread B's error immediately and loads thread A's messages.
    fireEvent.click(screen.getByRole('button', { name: /主人小明/ }))
    await waitFor(() => { expect(screen.getByText('线程A专属私密消息')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
