// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQqTranslator } from '../src/client/qq/locales.ts'
import {
  createQqMemoriesTranslator,
  createQqProactiveTranslator,
  translateExtractMemoryReason,
  translateProactiveReason,
} from '../src/client/qq/locales/proactive.ts'
import type {
  QqCompanionUiOverview,
  QqCompanionUiRemote,
  QqConversationSummary,
  QqLearnedMemoryItem,
  QqLoginStateSnapshot,
  QqProactiveReachoutReceipt,
  QqProactiveReachoutStatus,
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

const SAMPLE_TIME_MS = new Date(2026, 11, 24, 19, 45, 0).getTime()

function makeProactiveStatus(overrides: Partial<QqProactiveReachoutStatus> = {}): QqProactiveReachoutStatus {
  return {
    enabled: false,
    tension: 42,
    threshold: 85,
    ratePerMin: 0.75,
    minIntervalMinutes: 90,
    quietStartHour: 23,
    quietEndHour: 8,
    inQuietHours: false,
    lastSentAtMs: null,
    lastReason: null,
    ...overrides,
  }
}

function makeOverview(overrides: Partial<QqCompanionUiOverview> = {}): QqCompanionUiOverview {
  return {
    availability: 'available',
    revision: 6,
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
    proactiveReachoutEnabled: false,
    proactiveMinIntervalMinutes: 90,
    proactiveQuietStartHour: 23,
    proactiveQuietEndHour: 8,
    proactiveThreshold: 85,
    proactiveRate: 0.75,
    proactiveStatus: makeProactiveStatus(),
    ...overrides,
  }
}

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
      nickname: '小鱼分身',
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

function makeMemories(): QqLearnedMemoryItem[] {
  return [
    {
      id: 101,
      scopeKey: 'owner_main',
      scopeType: 'owner_main',
      displayName: '主人小明',
      content: '主人最近晚上喜欢喝无糖乌龙茶，写代码时不太爱被打断。',
      originTrust: 'owner_trusted',
      tags: ['饮食', '习惯'],
      bridgedToCore: true,
      createdAtMs: SAMPLE_TIME_MS,
    },
    {
      id: 102,
      scopeKey: 'social_dm:qq:334455',
      scopeType: 'social_dm',
      displayName: '阿晴',
      content: '阿晴周末计划去爬莫干山，问过登山鞋推荐。',
      originTrust: 'untrusted_social',
      tags: ['旅行'],
      bridgedToCore: false,
      createdAtMs: SAMPLE_TIME_MS - 3_600_000,
    },
    {
      id: 103,
      scopeKey: 'social_group:qq:880011',
      scopeType: 'social_group',
      displayName: '摸鱼小分队',
      content: '群里周五晚八点经常一起约玩合作解谜游戏。',
      originTrust: 'untrusted_social',
      tags: ['游戏'],
      bridgedToCore: false,
      createdAtMs: SAMPLE_TIME_MS - 7_200_000,
    },
  ]
}

function makeConversations(): QqConversationSummary[] {
  return [
    {
      scopeKey: 'owner_main',
      targetType: 'private',
      targetId: '56789012',
      displayName: '主人小明',
      trustStatus: 'allowlisted',
      lastMessage: '刚泡了一壶乌龙茶',
      lastAt: SAMPLE_TIME_MS,
      messageCount: 15,
      isOwner: true,
    },
    {
      scopeKey: 'social_group:qq:880011',
      targetType: 'group',
      targetId: '880011',
      displayName: '摸鱼小分队',
      trustStatus: 'known',
      lastMessage: '今晚还开黑吗',
      lastAt: SAMPLE_TIME_MS - 60_000,
      messageCount: 8,
    },
  ]
}

function makeRemote(
  overrides: Partial<QqCompanionUiRemote> = {},
  options: {
    readonly overview?: Partial<QqCompanionUiOverview>
    readonly memories?: QqLearnedMemoryItem[]
    readonly conversations?: QqConversationSummary[]
  } = {},
): QqCompanionUiRemote {
  let currentOv = makeOverview(options.overview)
  let memoryRows = [...(options.memories ?? makeMemories())]
  const convos = options.conversations ?? makeConversations()
  const loginState = makeLoginState()

  return {
    getOverview: vi.fn(async () => ({ ok: true as const, value: currentOv })),
    getLoginState: vi.fn(async () => ({ ok: true as const, value: loginState })),
    performLoginAction: vi.fn(async () => ({ ok: true as const, value: loginState })),
    importLocalNapCat: vi.fn(async () => ({ ok: true as const, value: loginState })),
    triggerSurfNow: vi.fn(async () => ({
      ok: true as const,
      value: { surfed: false, reason: 'no_unseen_popular_video', surfStatus: currentOv.surfStatus },
    })),
    saveSettings: vi.fn(async (input: QqSettingsSaveRequest) => {
      currentOv = {
        ...currentOv,
        revision: input.expectedRevision + 1,
        proactiveReachoutEnabled: input.proactiveReachoutEnabled ?? currentOv.proactiveReachoutEnabled,
        proactiveMinIntervalMinutes: input.proactiveMinIntervalMinutes ?? currentOv.proactiveMinIntervalMinutes,
        proactiveQuietStartHour: input.proactiveQuietStartHour ?? currentOv.proactiveQuietStartHour,
        proactiveQuietEndHour: input.proactiveQuietEndHour ?? currentOv.proactiveQuietEndHour,
        proactiveThreshold: input.proactiveThreshold ?? currentOv.proactiveThreshold,
        proactiveRate: input.proactiveRate ?? currentOv.proactiveRate,
      }
      return { ok: true as const, value: currentOv }
    }),
    auditionVoice: vi.fn(async () => ({
      ok: true as const,
      value: { durationMs: 300, mimeType: 'audio/wav' as const, audioBase64: 'UklGRg==' },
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
        triggeredAtMs: SAMPLE_TIME_MS,
        elapsedMs: 1,
        eventName: 'avenlo/silent-changed' as const,
      },
    })),
    listConversations: vi.fn(async () => ({ ok: true as const, value: convos })),
    listMessages: vi.fn(async () => ({ ok: true as const, value: [] })),
    syncContacts: vi.fn(async () => ({
      ok: true as const,
      value: { friendsCount: 1, groupsCount: 1, syncedAt: SAMPLE_TIME_MS, conversations: convos },
    })),
    sendManualMessage: vi.fn(async () => ({
      ok: false as const,
      code: 'UNAVAILABLE' as const,
      message: 'unused',
    })),
    setContactTrust: vi.fn(async (input: { readonly scopeKey: string; readonly trustStatus: 'known' | 'allowlisted' | 'blocked' }) => ({
      ok: true as const,
      value: input,
    })),
    pushTestNudge: vi.fn(async () => ({
      ok: true as const,
      value: { delivered: true, reason: 'delivered', targetQq: '56****78', sentAt: SAMPLE_TIME_MS },
    })),
    triggerProactiveReachoutNow: vi.fn(async () => ({
      ok: true as const,
      value: {
        sent: true,
        reason: 'sent',
        text: '忙完啦？记得喝口温水呀',
        sentAtMs: SAMPLE_TIME_MS + 1000,
        status: makeProactiveStatus({ enabled: true, tension: 12, lastSentAtMs: SAMPLE_TIME_MS + 1000, lastReason: 'sent' }),
      },
    })),
    listQqMemories: vi.fn(async () => ({ ok: true as const, value: memoryRows })),
    deleteQqMemory: vi.fn(async ({ id }: { readonly id: number }) => {
      const before = memoryRows.length
      memoryRows = memoryRows.filter(item => item.id !== id)
      return { ok: true as const, value: { deleted: memoryRows.length < before } }
    }),
    extractQqMemoriesNow: vi.fn(async ({ scopeKey }: { readonly scopeKey: string }) => {
      const added: QqLearnedMemoryItem = {
        id: 201,
        scopeKey,
        scopeType: scopeKey === 'owner_main' ? 'owner_main' : scopeKey.startsWith('social_group:') ? 'social_group' : 'social_dm',
        displayName: scopeKey === 'social_group:qq:880011' ? '摸鱼小分队' : '主人小明',
        content: '刚从这段对话提炼出的新习惯：周末喜欢早起喝手冲。',
        originTrust: scopeKey === 'owner_main' ? 'owner_trusted' : 'untrusted_social',
        tags: ['新提炼'],
        bridgedToCore: scopeKey === 'owner_main',
        createdAtMs: SAMPLE_TIME_MS + 5000,
      }
      memoryRows = [added, ...memoryRows]
      return { ok: true as const, value: { extracted: 1, items: [added], reason: 'extracted' } }
    }),
    cancelOwnerAgentTask: vi.fn(async () => ({
      ok: true as const,
      value: { cancelled: false, reason: 'idle', task: { status: 'idle' as const } },
    })),
    ...overrides,
  }
}

describe('Wave 3 25-method descriptor & bridge parity', () => {
  it('declares all 25 avenloQq methods with strict Zod codecs and forwards 0/1-arg bridge calls cleanly', async () => {
    expect(QQ_TYPERT_REMOTE.descriptors).toHaveLength(25)

    const triggerDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'triggerProactiveReachoutNow')
    expect(triggerDesc?.parameters).toEqual([])
    if (triggerDesc?.result.mode === 'strict') {
      const receipt: QqProactiveReachoutReceipt = {
        sent: true,
        reason: 'sent',
        text: '想你啦',
        sentAtMs: SAMPLE_TIME_MS,
        status: makeProactiveStatus({ enabled: true, tension: 0 }),
      }
      expect(triggerDesc.result.create().parse({ ok: true, value: receipt })).toEqual({ ok: true, value: receipt })
    }

    const listDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'listQqMemories')
    expect(listDesc?.parameters).toHaveLength(1)
    expect(listDesc?.parameters[0]?.acceptsUndefined).toBe(true)
    if (listDesc?.parameters[0]?.codec.mode === 'strict') {
      const schema = listDesc.parameters[0].codec.create()
      expect(schema.parse(undefined)).toBeUndefined()
      expect(schema.parse({ scopeKey: 'owner_main', query: '乌龙茶', limit: 20 })).toEqual({
        scopeKey: 'owner_main',
        query: '乌龙茶',
        limit: 20,
      })
    }
    if (listDesc?.result.mode === 'strict') {
      const sample = makeMemories()
      expect(listDesc.result.create().parse({ ok: true, value: sample })).toEqual({ ok: true, value: sample })
    }

    const deleteDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'deleteQqMemory')
    if (deleteDesc?.parameters[0]?.codec.mode === 'strict') {
      const schema = deleteDesc.parameters[0].codec.create()
      expect(schema.parse({ id: 101 })).toEqual({ id: 101 })
      expect(() => schema.parse({})).toThrow()
      expect(() => schema.parse({ id: '101' })).toThrow()
    }

    const extractDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'extractQqMemoriesNow')
    if (extractDesc?.parameters[0]?.codec.mode === 'strict') {
      const schema = extractDesc.parameters[0].codec.create()
      expect(schema.parse({ scopeKey: 'owner_main' })).toEqual({ scopeKey: 'owner_main' })
      expect(() => schema.parse({})).toThrow()
    }

    const saveDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'saveSettings')
    if (saveDesc?.parameters[0]?.codec.mode === 'strict') {
      const schema = saveDesc.parameters[0].codec.create()
      expect(schema.parse({
        expectedRevision: 6,
        proactiveReachoutEnabled: true,
        proactiveMinIntervalMinutes: 120,
        proactiveQuietStartHour: 22,
        proactiveQuietEndHour: 7,
        proactiveThreshold: 75,
        proactiveRate: 1.25,
      })).toMatchObject({
        proactiveReachoutEnabled: true,
        proactiveMinIntervalMinutes: 120,
        proactiveQuietStartHour: 22,
        proactiveQuietEndHour: 7,
        proactiveThreshold: 75,
        proactiveRate: 1.25,
      })
    }

    const ovDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'getOverview')
    if (ovDesc?.result.mode === 'strict') {
      const sampleOv = makeOverview()
      expect(ovDesc.result.create().parse({ ok: true, value: sampleOv })).toEqual({ ok: true, value: sampleOv })
    }

    // Bridge preserves 0-arg triggerProactiveReachoutNow and 0/1-arg listQqMemories arity.
    const ctx = new Context()
    const bridge = createQqRemoteBridge(ctx)!
    const listSpy = vi.fn(async (..._args: unknown[]) => ({
      ok: true as const,
      value: { ok: true as const, value: makeMemories() },
    }))
    const triggerSpy = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true as const,
        value: {
          sent: false,
          reason: 'quiet_hours_active',
          status: makeProactiveStatus({ inQuietHours: true }),
        },
      },
    }))
    const deleteSpy = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true as const, value: { deleted: true } },
    }))
    const extractSpy = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true as const, value: { extracted: 0, items: [], reason: 'empty_extraction' } },
    }))

    ctx.provide('remote:avenloQq', {
      getOverview: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, value: makeOverview() } })),
      triggerProactiveReachoutNow: triggerSpy,
      listQqMemories: listSpy,
      deleteQqMemory: deleteSpy,
      extractQqMemoriesNow: extractSpy,
    } as never)

    expect(await bridge.triggerProactiveReachoutNow()).toMatchObject({ ok: true, value: { reason: 'quiet_hours_active' } })
    expect(triggerSpy).toHaveBeenCalledWith()
    expect(await bridge.listQqMemories()).toMatchObject({ ok: true })
    expect(listSpy.mock.calls[0]).toEqual([undefined])
    await bridge.listQqMemories({ scopeKey: 'owner_main', query: '乌龙茶' })
    expect(listSpy.mock.calls[1]).toEqual([{ scopeKey: 'owner_main', query: '乌龙茶' }])
    expect(await bridge.deleteQqMemory({ id: 101 })).toEqual({ ok: true, value: { deleted: true } })
    expect(deleteSpy).toHaveBeenCalledWith({ id: 101 })
    expect(await bridge.extractQqMemoriesNow({ scopeKey: 'owner_main' })).toMatchObject({
      ok: true,
      value: { extracted: 0, reason: 'empty_extraction' },
    })
  })
})

describe('QqProactiveSection controls, progress bar, save/discard & triggerProactiveReachoutNow', () => {
  it('renders tension progress, saves all 6 proactive fields, discards cleanly, and surfaces sent vs failed receipts', async () => {
    const zhT = createQqTranslator('zh')
    const proT = createQqProactiveTranslator('zh')
    const triggerProactiveReachoutNow = vi.fn()
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          sent: true,
          reason: 'sent',
          text: '忙完啦？记得喝口温水呀',
          sentAtMs: SAMPLE_TIME_MS + 1000,
          status: makeProactiveStatus({ enabled: true, tension: 10, lastSentAtMs: SAMPLE_TIME_MS + 1000, lastReason: 'sent' }),
        },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          sent: false,
          reason: 'missing_verified_owner',
          status: makeProactiveStatus({ enabled: true, tension: 10, lastReason: 'missing_verified_owner' }),
        },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          sent: false,
          reason: 'panic_silent_active',
          status: makeProactiveStatus({ enabled: true, tension: 10, lastReason: 'panic_silent_active' }),
        },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          sent: false,
          reason: 'llm_unavailable',
          status: makeProactiveStatus({ enabled: true, tension: 10, lastReason: 'llm_unavailable' }),
        },
      })

    const remote = makeRemote({ triggerProactiveReachoutNow })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    // Verify heading, natural subtitle, and top-level switch sit outside <details> without raw tension jargon or redundant "已关闭".
    const proHeading = screen.getByRole('heading', { name: proT.sectionTitle })
    expect(proHeading.closest('details')).toBeNull()
    expect(screen.getByText(proT.sectionSubtitle)).toBeTruthy()
    const enableSwitch = screen.getByRole('switch', { name: proT.enableCheck })
    expect(enableSwitch.closest('details')).toBeNull()
    expect(enableSwitch.getAttribute('aria-checked')).toBe('false')
    expect(screen.queryByRole('progressbar', { name: proT.tensionProgressAria })).toBeNull()
    expect(screen.queryByText(proT.tensionLabel)).toBeNull()
    expect(screen.queryByText('42 / 85')).toBeNull()
    expect(screen.queryByText(proT.statusDisabled)).toBeNull()
    const topLevelTriggerBtn = screen.getByRole('button', { name: proT.triggerNowButton })
    expect(topLevelTriggerBtn.closest('details')).toBeNull()

    // Toggle top-level switch directly -> progress bar appears cleanly without exposing raw "触发值 42 / 85" jargon.
    fireEvent.click(enableSwitch)
    expect(enableSwitch.getAttribute('aria-checked')).toBe('true')
    const progressEl = screen.getByRole('progressbar', { name: proT.tensionProgressAria })
    expect(progressEl.closest('details')).toBeNull()
    expect(progressEl.getAttribute('value')).toBe('42')
    expect(progressEl.getAttribute('max')).toBe('85')
    expect(screen.queryByText(proT.tensionLabel)).toBeNull()
    expect(screen.queryByText('42 / 85')).toBeNull()
    expect(screen.getByText(proT.ownerAddressSyncNote)).toBeTruthy()
    expect(proT.ownerAddressSyncNote).toContain('「你的 QQ 号」')
    expect(proT.ownerAddressSyncNote).not.toContain('主人验证 QQ 号')

    // Edit remaining 5 proactive fields and save.
    fireEvent.change(screen.getByRole('slider', { name: proT.thresholdLabel }), { target: { value: '70' } })
    fireEvent.change(screen.getByRole('slider', { name: proT.rateLabel }), { target: { value: '1.2' } })
    fireEvent.change(screen.getByRole('spinbutton', { name: proT.minIntervalLabel }), { target: { value: '120' } })
    fireEvent.change(screen.getByRole('combobox', { name: proT.quietStartAria }), { target: { value: '22' } })
    fireEvent.change(screen.getByRole('combobox', { name: proT.quietEndAria }), { target: { value: '7' } })

    expect(screen.getByText(zhT.phaseDraft)).toBeTruthy()
    const saveSettingsSpy = vi.spyOn(remote, 'saveSettings')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zhT.saveSettingsButton }))
    })
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    expect(saveSettingsSpy).toHaveBeenCalledTimes(1)
    expect(saveSettingsSpy.mock.calls[0]?.[0]).toMatchObject({
      expectedRevision: 6,
      proactiveReachoutEnabled: true,
      proactiveThreshold: 70,
      proactiveRate: 1.2,
      proactiveMinIntervalMinutes: 120,
      proactiveQuietStartHour: 22,
      proactiveQuietEndHour: 7,
    })

    // Equal quiet hours show the "no quiet hours" hint, and Discard resets back to saved baseline.
    fireEvent.change(screen.getByRole('combobox', { name: proT.quietEndAria }), { target: { value: '22' } })
    expect(screen.getByText(proT.quietEqualHint)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zhT.discardDraftButton }))
    expect(screen.getByRole('combobox', { name: proT.quietEndAria })).toHaveProperty('value', '7')

    // Click 现在就让她找我 -> sent preview text + updated tension bar (10 / 70).
    const triggerBtn = screen.getByRole('button', { name: proT.triggerNowButton })
    await act(async () => { fireEvent.click(triggerBtn) })
    expect(triggerProactiveReachoutNow).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/已主动发给你：「忙完啦？记得喝口温水呀」/)).toBeTruthy()
    const tensionBar = screen.getByRole('progressbar', { name: proT.tensionProgressAria })
    expect(tensionBar.getAttribute('value')).toBe('10')
    expect(tensionBar.getAttribute('max')).toBe('70')
    expect(tensionBar.getAttribute('aria-valuetext')).toBe(proT.tensionProgressText(10, 70))

    // Localized failure reasons: missing_verified_owner, panic_silent_active, llm_unavailable.
    await act(async () => { fireEvent.click(triggerBtn) })
    expect(screen.getByText(/本次未发送：还没有填写并保存「你的 QQ 号」/)).toBeTruthy()

    await act(async () => { fireEvent.click(triggerBtn) })
    expect(screen.getByText(/本次未发送：当前处于免打扰模式/)).toBeTruthy()

    await act(async () => { fireEvent.click(triggerBtn) })
    expect(screen.getByText(/本次未发送：当前对话模型暂不可用/)).toBeTruthy()

    // Quiet hours status readout renders warning label cleanly.
    for (const code of ['quiet_hours_active', 'gateway_not_connected', 'rate_limited', 'llm_unavailable', 'llm_failed:DeepSeek Messages transport failed']) {
      expect(/[\u3400-\u9fff]/u.test(translateProactiveReason(code, 'zh'))).toBe(true)
      expect(/[\u3400-\u9fff]/u.test(translateProactiveReason(code, 'en'))).toBe(false)
    }
    expect(translateProactiveReason('llm_failed:DeepSeek Messages transport failed', 'zh')).not.toContain('llm_failed:')
    expect(translateProactiveReason('llm_failed:DeepSeek Messages transport failed', 'zh')).not.toMatch(/DeepSeek Messages|transport failed/i)
    expect(translateProactiveReason('llm_failed:DeepSeek Messages transport failed', 'en')).not.toMatch(/llm_failed:|DeepSeek Messages|transport failed/i)
    for (const rawCode of [
      'llm_failed:HTTP 401 unauthorized',
      'llm_failed:402 insufficient balance',
      'llm_failed:429 rate limit exceeded',
      'llm_failed:ERR_INVALID_URL',
      'llm_failed:ECONNREFUSED',
      'llm_failed:EAI_AGAIN',
      'llm_failed:fetch failed',
    ]) {
      const zhMsg = translateProactiveReason(rawCode, 'zh')
      const enMsg = translateProactiveReason(rawCode, 'en')
      expect(/[\u3400-\u9fff]/u.test(zhMsg), `expected CJK for ${rawCode}: ${zhMsg}`).toBe(true)
      expect(zhMsg).not.toMatch(/llm_failed:|DeepSeek Messages|ERR_INVALID_URL|ECONNREFUSED|EAI_AGAIN|fetch failed/i)
      expect(enMsg).not.toMatch(/llm_failed:|ERR_INVALID_URL|ECONNREFUSED|EAI_AGAIN/i)
      expect(enMsg).not.toContain('—')
    }
  })
})

describe('QqMemoriesCard listing, filtering, deletion & extraction', () => {
  it('shows speaker and voice as metadata, keeps the source intact and searches beyond the preview', async () => {
    const t = createQqTranslator('zh')
    const mem = createQqMemoriesTranslator('zh')
    const source = '[assistant] <voice>早上好</voice> 今天天晴。'
    const memories = Array.from({ length: 8 }, (_, i) => ({
      ...makeMemories()[0]!, id: 200 + i, displayName: '小满（主人）', content: i === 0 ? source : `第${i}项`,
    }))
    render(<QqCompanionPane remote={makeRemote({}, { memories })} active sampleTabLabel="QQ 分身" />)
    await screen.findByText(t.phaseSaved)
    fireEvent.click(screen.getByRole('tab', { name: t.tabLedger(0) }))
    const rows = within(await screen.findByRole('list', { name: mem.listAria }))
    expect(rows.getAllByRole('listitem')).toHaveLength(6)
    expect(rows.getByText('早上好 今天天晴。')).toBeTruthy()
    expect(rows.getByText(mem.assistantLabel)).toBeTruthy()
    expect(rows.getByText(mem.voiceLabel)).toBeTruthy()
    expect(rows.queryByText(/（主人）（主人）/u)).toBeNull()
    expect(memories[0]!.content).toBe(source)
    fireEvent.click(screen.getByRole('button', { name: t.expandList(2) }))
    expect(rows.getAllByRole('listitem')).toHaveLength(8)
    fireEvent.click(screen.getByRole('button', { name: t.collapseList }))
    fireEvent.change(screen.getByRole('searchbox', { name: mem.searchLabel }), { target: { value: '第7项' } })
    expect(rows.getByText('第7项')).toBeTruthy()
  })

  it('lists QQ memories with bridgedToCore readout, filters by scope & search, deletes, and extracts with list refresh', async () => {
    const zhT = createQqTranslator('zh')
    const memT = createQqMemoriesTranslator('zh')
    const remote = makeRemote()

    document.documentElement.setAttribute('data-theme', 'dark')
    const view = render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    fireEvent.click(screen.getByRole('tab', { name: zhT.tabLedger(0) }))
    const memList = await screen.findByRole('list', { name: memT.listAria })
    expect(within(memList).getAllByRole('listitem')).toHaveLength(3)

    // Owner memory displays bridgedToCore readout (`已同步桌面记忆本`) without nested parens; social rows do not.
    const ownerRow = within(memList).getByText(/无糖乌龙茶/).closest('li')!
    expect(ownerRow.textContent).toContain('主人小明（主人）')
    expect(ownerRow.textContent).not.toContain('（我（主人））')
    expect(ownerRow.textContent).toContain(memT.bridgedToCoreLabel)
    const dmRow = within(memList).getByText(/莫干山/).closest('li')!
    expect(dmRow.textContent).toContain('阿晴（好友私聊）')
    expect(dmRow.textContent).not.toContain(memT.bridgedToCoreLabel)

    // Scope filter uses SegmentedControl (tablist/tab) accurately with clean single-row labels.
    const scopeGroup = screen.getByRole('tablist', { name: memT.scopeFilterAria })
    expect(within(scopeGroup).getByRole('tab', { name: '主人 1' })).toBeTruthy()
    expect(within(scopeGroup).getByRole('tab', { name: '私聊 1' })).toBeTruthy()
    fireEvent.click(within(scopeGroup).getByRole('tab', { name: '群聊 1' }))
    expect(within(screen.getByRole('list', { name: memT.listAria })).getAllByRole('listitem')).toHaveLength(1)
    expect(screen.getByText(/合作解谜游戏/)).toBeTruthy()

    // Search filter + clear filter recovery.
    fireEvent.click(within(scopeGroup).getByRole('tab', { name: '全部 3' }))
    const searchBox = screen.getByRole('searchbox', { name: memT.searchLabel })
    fireEvent.change(searchBox, { target: { value: '乌龙茶' } })
    expect(within(screen.getByRole('list', { name: memT.listAria })).getAllByRole('listitem')).toHaveLength(1)
    fireEvent.change(searchBox, { target: { value: '不存在的关键词' } })
    expect(screen.getByText(memT.emptyFilteredBody)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: memT.clearFilterButton }))
    expect(within(screen.getByRole('list', { name: memT.listAria })).getAllByRole('listitem')).toHaveLength(3)

    const deleteQqMemorySpy = vi.spyOn(remote, 'deleteQqMemory')
    const extractQqMemoriesNowSpy = vi.spyOn(remote, 'extractQqMemoriesNow')

    // Delete friend DM memory -> calls deleteQqMemory({ id: 102 }) and removes it from list.
    const targetDmRow = within(screen.getByRole('list', { name: memT.listAria })).getByText(/莫干山/).closest('li')!
    await act(async () => {
      fireEvent.click(within(targetDmRow).getByRole('button', { name: memT.deleteButton }))
    })
    expect(deleteQqMemorySpy).toHaveBeenCalledWith({ id: 102 })
    expect(screen.queryByText(/莫干山/)).toBeNull()
    expect(screen.getByText(memT.deleteSuccessStatus)).toBeTruthy()

    // Extract from selected group scope -> calls extractQqMemoriesNow, refreshes list, and shows count feedback.
    const extractSelect = screen.getByRole('combobox', { name: memT.extractScopeLabel })
    fireEvent.change(extractSelect, { target: { value: 'social_group:qq:880011' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: memT.extractButton }))
    })
    expect(extractQqMemoriesNowSpy).toHaveBeenCalledWith({ scopeKey: 'social_group:qq:880011' })
    expect(screen.getByText(memT.extractSuccessStatus(1))).toBeTruthy()
    expect(screen.getByText(/周末喜欢早起喝手冲/)).toBeTruthy()
    view.unmount()

    // Empty state + English locale in Light theme.
    document.documentElement.setAttribute('data-theme', 'light')
    const enT = createQqTranslator('en')
    const enMem = createQqMemoriesTranslator('en')
    render(<QqCompanionPane remote={makeRemote({}, { memories: [] })} active sampleTabLabel="QQ Companion" />)
    await waitFor(() => { expect(screen.getByText(enT.phaseSaved)).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: enT.tabLedger(0) }))
    await waitFor(() => { expect(screen.getByText(enMem.emptyTitle)).toBeTruthy() })
    expect(screen.getByRole('button', { name: enMem.extractButton })).toBeTruthy()
  })
})

describe('Wave 3 CSS token purity & EN em-dash hygiene', () => {
  it('enforces 100% --dsw-* token purity across all QQ CSS modules and zero EN em-dashes in proactive/memory locales', () => {
    const qqDir = resolve(import.meta.dirname, '../src/client/qq')
    const cssFiles = readdirSync(qqDir).filter(name => name.endsWith('.module.css'))
    expect(cssFiles).toContain('QqProactiveAndMemories.module.css')
    for (const cssFile of cssFiles) {
      const cssText = readFileSync(resolve(qqDir, cssFile), 'utf8')
      expect(cssText, `${cssFile} must not contain hardcoded hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(cssText, `${cssFile} must not contain hardcoded rgb/rgba`).not.toMatch(/\brgba?\s*\(/i)
      expect(cssText, `${cssFile} must not use backdrop-filter`).not.toMatch(/backdrop-filter/i)
      expect(cssText, `${cssFile} must not use transition: all`).not.toMatch(/transition:\s*all\b/i)
    }

    const proCssText = readFileSync(resolve(qqDir, 'QqProactiveAndMemories.module.css'), 'utf8')
    const paneCssText = readFileSync(resolve(qqDir, 'QqCompanionPane.module.css'), 'utf8')
    expect(proCssText).toContain('.proactiveTitleGroup')
    expect(proCssText).toContain('.sectionHeading')
    expect(proCssText).toContain('repeat(2, minmax(0, 1fr))')
    expect(proCssText).toContain('max-width: 160px')
    expect(proCssText).toContain('border-inline-start: 2px solid')
    expect(proCssText).toContain('corner-shape: round')
    expect(proCssText).toContain('> span:not(:last-child)::after')
    expect(proCssText).not.toContain('> span + span::before')
    expect(proCssText).toContain('flex-wrap: nowrap')
    expect(proCssText).toContain('min-height: 36px')
    expect(proCssText).toContain('::-webkit-progress-value')
    expect(proCssText).toContain('::-moz-progress-bar')
    expect(proCssText).toContain('font-variant-numeric: tabular-nums')
    expect(proCssText).toContain('@media (hover: hover)')
    expect(proCssText).toContain('@media (prefers-reduced-motion: reduce)')
    expect(proCssText).toContain(':focus-visible')
    expect(paneCssText).toMatch(/\.loggedInBanner\s*\{[^}]*border:\s*0;/s)

    const enPro = createQqProactiveTranslator('en')
    const enMem = createQqMemoriesTranslator('en')
    const enSamples: readonly string[] = [
      ...Object.values<unknown>({ ...enPro }).filter((v): v is string => typeof v === 'string'),
      ...Object.values<unknown>({ ...enMem }).filter((v): v is string => typeof v === 'string'),
      enPro.tensionReadout(42, 85),
      enPro.tensionProgressText(42, 85),
      enPro.rateValueText(0.75),
      enPro.hourOptionLabel(23),
      enPro.sentReceipt('Hey there'),
      enPro.skippedReceipt('Quiet hours'),
      enMem.countReadout(5, 2, true),
      enMem.scopeFilterLabel('owner_main', 2),
      enMem.scopeTargetMeta('Alex', 'social_dm'),
      enMem.extractOptionLabel('Team Chat', 'social_group'),
      enMem.extractSuccessStatus(2),
      enMem.extractSkippedStatus('No recent messages'),
      translateProactiveReason('quiet_hours_active', 'en'),
      translateProactiveReason('missing_verified_owner', 'en'),
      translateProactiveReason('gateway_not_connected', 'en'),
      translateProactiveReason('panic_silent_active', 'en'),
      translateProactiveReason('rate_limited', 'en'),
      translateProactiveReason('llm_unavailable', 'en'),
      translateExtractMemoryReason('no_recent_messages', 'en'),
      translateExtractMemoryReason('empty_extraction', 'en'),
      translateExtractMemoryReason('llm_unavailable', 'en'),
    ]
    for (const sample of enSamples) {
      expect(sample).not.toContain('—')
    }
  })

  it('exhaustively translates every backend proactive reachout and memory extraction reason code in zh and en', () => {
    const proactiveCodes = [
      'already_running',
      'disposed',
      'panic_silent_active',
      'missing_verified_owner',
      'gateway_not_connected',
      'reachout_disabled',
      'quiet_hours_active',
      'min_interval_not_met',
      'below_tension_threshold',
      'rate_limited',
      'rate_limited:min_gap',
      'llm_unavailable',
      'owner_rebound',
      'llm_empty_reply',
      'llm_failed:network timeout',
      'send_failed:socket closed',
      'sent_before_owner_rebound',
      'sent',
    ] as const
    for (const code of proactiveCodes) {
      const zh = translateProactiveReason(code, 'zh')
      const en = translateProactiveReason(code, 'en')
      expect(zh, `zh proactive missing for ${code}`).toBeTruthy()
      expect(en, `en proactive missing for ${code}`).toBeTruthy()
      expect(zh).not.toBe(code)
      expect(en).not.toBe(code)
      expect(/[\u3400-\u9fff]/u.test(zh), `zh proactive must contain CJK for ${code}: ${zh}`).toBe(true)
      expect(/[\u3400-\u9fff]/u.test(en), `en proactive must not leak CJK for ${code}: ${en}`).toBe(false)
      expect(en).not.toContain('—')
    }
    expect(translateProactiveReason('already_running', 'zh')).not.toContain('看视频')
    expect(translateProactiveReason('already_running', 'en')).not.toContain('video browse')

    const extractCodes = [
      'disposed',
      'missing_verified_owner',
      'no_chat_messages',
      'llm_unavailable',
      'llm_failed:provider 503',
      'owner_rebound',
      'extracted',
      'no_new_memories',
    ] as const
    for (const code of extractCodes) {
      const zh = translateExtractMemoryReason(code, 'zh')
      const en = translateExtractMemoryReason(code, 'en')
      expect(zh, `zh extract missing for ${code}`).toBeTruthy()
      expect(en, `en extract missing for ${code}`).toBeTruthy()
      expect(zh).not.toBe(code)
      expect(en).not.toBe(code)
      expect(/[\u3400-\u9fff]/u.test(zh), `zh extract must contain CJK for ${code}: ${zh}`).toBe(true)
      expect(/[\u3400-\u9fff]/u.test(en), `en extract must not leak CJK for ${code}: ${en}`).toBe(false)
      expect(zh).not.toContain('llm_failed:')
      expect(en).not.toContain('llm_failed:')
      expect(en).not.toContain('—')
    }
  })
})
