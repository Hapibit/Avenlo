// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQqTranslator, translateQqErrorCode } from '../src/client/qq/locales.ts'
import {
  createQqSurfTranslator,
  formatSurfDuration,
  formatSurfTimestamps,
  formatSurfWatchTime,
  translateSurfReason,
} from '../src/client/qq/locales/surf.ts'
import type {
  QqCompanionUiOverview,
  QqCompanionUiRemote,
  QqLoginStateSnapshot,
  QqSettingsSaveRequest,
  QqSurfItem,
  QqSurfTriggerInput,
} from '../src/client/qq/qq-contract.ts'
import { isSurfNonSkipReason, resolveSurfControlsView, toSafeHttpsUrl } from '../src/client/qq/qq-pane-helpers.ts'
import { createQqRemoteBridge } from '../src/client/qq/qq-remote-bridge.ts'
import { QQ_TYPERT_REMOTE } from '../src/client/qq/qq-remote-descriptor.ts'
import {
  buildSaveRequest,
  createInitialQqUiState,
  DEFAULT_SURF_FRAME_COUNT,
  draftFromOverview,
  reduceQqUiState,
} from '../src/client/qq/qq-ui-controller.ts'
import { QqCompanionPane } from '../src/client/qq/QqCompanionPane.tsx'

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute('data-theme')
  vi.restoreAllMocks()
})

const SAMPLE_WATCH_MS = new Date(2026, 11, 24, 21, 15, 0).getTime()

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
      dailyTokensUsed: 180,
      dailyTokensCap: 12000,
      frameCount: 4,
    },
    surfStatus: {
      enabled: true,
      pausedUntilMs: null,
      lastSurfAt: SAMPLE_WATCH_MS,
      lastReason: null,
      running: false,
    },
    counts: {
      stickersTotal: 0,
      peersTotal: 0,
      surfLogsToday: 2,
    },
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

function makeRichSurfItems(): QqSurfItem[] {
  return [
    {
      id: 'surf-bili-vision',
      platform: 'bilibili',
      title: '手工拉面师傅一小时还原老味道',
      summary: '画面里揉面和拉丝的节奏超治愈，深夜看真的会饿。',
      moodTag: '嘴馋',
      createdAtMs: SAMPLE_WATCH_MS,
      tokensUsed: 96,
      simulatedSurf: true,
      publicCommentSent: false,
      videoId: 'BV1xx411c7mD',
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      author: '老巷厨房',
      durationSec: 225,
      watchMode: 'frames_vision',
      framesSampled: 4,
      frameTimestampsSec: [18, 42, 65, 90],
      sharedToOwner: true,
    },
    {
      id: 'surf-bili-shot-only',
      platform: 'bilibili',
      title: '极简桌面理线全流程',
      summary: '只看了简介和采样帧元信息，理线思路很清爽。',
      moodTag: '舒适',
      createdAtMs: SAMPLE_WATCH_MS - 3_600_000,
      tokensUsed: 40,
      simulatedSurf: true,
      publicCommentSent: false,
      videoId: 'BV1yy411c8aB',
      url: 'javascript:alert(1)',
      author: '桌面实验员',
      durationSec: 120,
      watchMode: 'videoshot_only',
      framesSampled: 2,
      frameTimestampsSec: [15, 75],
      sharedToOwner: false,
    },
    {
      id: 'surf-douyin-chat',
      platform: 'douyin',
      title: '夜市铁板豆腐滋滋作响',
      summary: '主人发来的抖音链接，看标题简介就香迷糊了。',
      moodTag: '开心',
      createdAtMs: SAMPLE_WATCH_MS - 7_200_000,
      tokensUsed: 32,
      simulatedSurf: true,
      publicCommentSent: false,
      videoId: '7390001',
      url: 'https://www.douyin.com/video/7390001',
      author: '街头美食记',
      durationSec: 45,
      watchMode: 'chat_link',
      framesSampled: 0,
      sharedToOwner: false,
    },
    {
      id: 'surf-douyin-meta',
      platform: 'douyin',
      title: '雪天小橘猫踩脚印',
      summary: '仅按标题简介记录下来的可爱瞬间。',
      moodTag: '治愈',
      createdAtMs: SAMPLE_WATCH_MS - 10_800_000,
      tokensUsed: 20,
      simulatedSurf: true,
      publicCommentSent: false,
      url: 'http://insecure.example.com/video/1',
      watchMode: 'metadata_only',
      framesSampled: 0,
    },
  ]
}

function makeRemote(
  overrides: Partial<QqCompanionUiRemote> = {},
  options: { readonly overview?: Partial<QqCompanionUiOverview>; readonly surfItems?: QqSurfItem[] } = {},
): QqCompanionUiRemote {
  let currentOv = makeOverview(options.overview)
  const items = options.surfItems ?? makeRichSurfItems()
  const loginState = makeLoginState()

  return {
    getOverview: vi.fn(async () => ({ ok: true as const, value: currentOv })),
    getLoginState: vi.fn(async () => ({ ok: true as const, value: loginState })),
    performLoginAction: vi.fn(async () => ({ ok: true as const, value: loginState })),
    importLocalNapCat: vi.fn(async () => ({ ok: true as const, value: loginState })),
    triggerSurfNow: vi.fn(async (input?: QqSurfTriggerInput) => ({
      ok: true as const,
      value: {
        surfed: true,
        reason: input?.platform === 'douyin' ? 'surfed_popular_douyin' : 'surfed_popular_bilibili',
        entry: {
          id: `s-${input?.platform ?? 'auto'}`,
          platform: input?.platform === 'douyin' ? ('douyin' as const) : ('bilibili' as const),
          title: input?.platform === 'douyin' ? '热榜偶遇小柴犬' : '刚逛到的手工咖啡',
          summary: '随手逛到的好玩视频',
          moodTag: '放松',
          createdAtMs: SAMPLE_WATCH_MS + 60_000,
          tokensUsed: 50,
          simulatedSurf: true as const,
          publicCommentSent: false as const,
          url: input?.platform === 'douyin'
            ? 'https://www.douyin.com/video/7400001'
            : 'https://www.bilibili.com/video/BV1zz411c9zZ',
          watchMode: input?.platform === 'douyin' ? ('metadata_only' as const) : ('frames_vision' as const),
          framesSampled: input?.platform === 'douyin' ? 0 : 4,
          frameTimestampsSec: input?.platform === 'douyin' ? undefined : [12, 30, 50, 72],
        },
        surfStatus: {
          ...currentOv.surfStatus,
          lastSurfAt: SAMPLE_WATCH_MS + 60_000,
          lastReason: input?.platform === 'douyin' ? 'surfed_popular_douyin' : 'surfed_popular_bilibili',
          running: false,
        },
      },
    })),
    saveSettings: vi.fn(async (input: QqSettingsSaveRequest) => {
      const nextEnabled = input.surfEnabled ?? currentOv.surfConfig.enabled
      const nextFrameCount = input.surfFrameCount ?? currentOv.surfConfig.frameCount ?? DEFAULT_SURF_FRAME_COUNT
      currentOv = {
        ...currentOv,
        revision: input.expectedRevision + 1,
        surfConfig: {
          ...currentOv.surfConfig,
          enabled: nextEnabled,
          frameCount: nextFrameCount,
        },
        surfStatus: {
          ...currentOv.surfStatus,
          enabled: nextEnabled,
        },
      }
      return { ok: true as const, value: currentOv }
    }),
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
      value: { surfItems: items, peerProfiles: [] },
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
        triggeredAtMs: SAMPLE_WATCH_MS,
        elapsedMs: 1,
        eventName: 'avenlo/silent-changed' as const,
      },
    })),
    listConversations: vi.fn(async () => ({ ok: true as const, value: [] })),
    listMessages: vi.fn(async () => ({ ok: true as const, value: [] })),
    syncContacts: vi.fn(async () => ({
      ok: true as const,
      value: { friendsCount: 0, groupsCount: 0, syncedAt: SAMPLE_WATCH_MS, conversations: [] },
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
      value: { delivered: true, reason: 'delivered', targetQq: '56****78', sentAt: SAMPLE_WATCH_MS },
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

describe('QqLedgerPanel inline controls & surfFrameCount state parity', () => {
  it('toggles 开启闲时看视频 and changes 每次抽帧数 (0/2/4/6/8) directly via saveSettings without leaving the subtab', async () => {
    const zhT = createQqTranslator('zh')
    const surfT = createQqSurfTranslator('zh')
    const baseOff = makeOverview({
      revision: 4,
      surfConfig: {
        enabled: false,
        publicCommentLockedOff: true,
        biliPausedUntilMs: null,
        dailyTokensUsed: 0,
        dailyTokensCap: 12000,
        frameCount: 4,
      },
      surfStatus: {
        enabled: false,
        pausedUntilMs: null,
        lastSurfAt: null,
        lastReason: null,
        running: false,
      },
    })
    const remote = makeRemote({}, { overview: baseOff, surfItems: [] })
    const saveSettingsSpy = vi.spyOn(remote, 'saveSettings')

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    // Dirty an unrelated Tab 1 field to prove Tab 4 inline quick-saves do NOT wipe Tab 1 draft edits.
    const ownerInput = screen.getByRole('textbox', { name: zhT.ownerQqField })
    fireEvent.change(ownerInput, { target: { value: '99887766' } })
    expect(screen.getByText(zhT.phaseDraft)).toBeTruthy()

    // Switch to Tab 4 (动态与群友) and verify inline controls + disabled action buttons.
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabLedger(0) }))
    const enableBox = screen.getByRole('checkbox', { name: surfT.enableWatchCheck })
    const frameSelect = screen.getByRole('combobox', { name: surfT.frameCountLabel })
    expect(enableBox).toHaveProperty('checked', false)
    expect(frameSelect).toHaveProperty('value', '4')
    expect(screen.getByText(surfT.methodReadout(4))).toBeTruthy()

    const optionValues = Array.from(frameSelect.querySelectorAll('option')).map(opt => opt.value)
    expect(optionValues).toEqual(['0', '2', '4', '6', '8'])
    expect(screen.getByRole('button', { name: surfT.bilibiliTriggerButton })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: surfT.douyinTriggerButton })).toHaveProperty('disabled', true)

    // One-click enable saves surfEnabled directly and immediately unlocks both trigger buttons.
    await act(async () => { fireEvent.click(enableBox) })
    expect(saveSettingsSpy).toHaveBeenNthCalledWith(1, { expectedRevision: 4, surfEnabled: true })
    expect(enableBox).toHaveProperty('checked', true)
    expect(screen.getByRole('button', { name: surfT.bilibiliTriggerButton })).toHaveProperty('disabled', false)
    expect(screen.getByRole('button', { name: surfT.douyinTriggerButton })).toHaveProperty('disabled', false)

    // Switch frame count to 0 -> saves surfFrameCount: 0 and updates method readout to 0-frame mode.
    await act(async () => { fireEvent.change(frameSelect, { target: { value: '0' } }) })
    expect(saveSettingsSpy).toHaveBeenNthCalledWith(2, { expectedRevision: 5, surfFrameCount: 0 })
    expect(frameSelect).toHaveProperty('value', '0')
    expect(screen.getByText(surfT.methodReadout(0))).toBeTruthy()

    // Switch frame count to 8 -> saves surfFrameCount: 8 and updates method readout to 8 frames.
    await act(async () => { fireEvent.change(frameSelect, { target: { value: '8' } }) })
    expect(saveSettingsSpy).toHaveBeenNthCalledWith(3, { expectedRevision: 6, surfFrameCount: 8 })
    expect(frameSelect).toHaveProperty('value', '8')
    expect(screen.getByText(surfT.methodReadout(8))).toBeTruthy()

    // Verify Tab 1 unsaved ownerQq edit was preserved cleanly.
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabGateway }))
    expect(screen.getByRole('textbox', { name: zhT.ownerQqField })).toHaveProperty('value', '99887766')
  })

  it('wires surfFrameCount defaults (4), buildSaveRequest, and DISCARD_DRAFT cleanly in qq-ui-controller', () => {
    const ovWithoutFrameCount = makeOverview({
      surfConfig: {
        enabled: true,
        publicCommentLockedOff: true,
        biliPausedUntilMs: null,
        dailyTokensUsed: 0,
        dailyTokensCap: 12000,
      },
    })
    const draft = draftFromOverview(ovWithoutFrameCount)
    expect(draft.surfFrameCount).toBe(4)

    const req = buildSaveRequest(4, draft, { ...draft, surfFrameCount: 6 })
    expect(req.surfFrameCount).toBe(6)

    const loaded = reduceQqUiState(createInitialQqUiState(), {
      type: 'LOAD_SUCCESS',
      overview: ovWithoutFrameCount,
      stickers: [],
      surfItems: [],
      peerProfiles: [],
    })
    const patched = reduceQqUiState(loaded, { type: 'PATCH_DRAFT', patch: { surfFrameCount: 2 } })
    expect(patched.draft?.surfFrameCount).toBe(2)
    const discarded = reduceQqUiState(patched, { type: 'DISCARD_DRAFT' })
    expect(discarded.draft?.surfFrameCount).toBe(4)
  })
})

describe('QqLedgerPanel Bilibili & Douyin manual triggers and skip localization', () => {
  it('invokes triggerSurfNow({ platform: "bilibili" | "douyin" }) with isolated busy states and localizes douyin_anticrawl_blocked', async () => {
    const zhT = createQqTranslator('zh')
    const surfT = createQqSurfTranslator('zh')

    let resolveBili!: (val: Awaited<ReturnType<QqCompanionUiRemote['triggerSurfNow']>>) => void
    let resolveDouyin!: (val: Awaited<ReturnType<QqCompanionUiRemote['triggerSurfNow']>>) => void
    const triggerSurfNow = vi.fn((input?: QqSurfTriggerInput) => (
      new Promise<Awaited<ReturnType<QqCompanionUiRemote['triggerSurfNow']>>>((resolve) => {
        if (input?.platform === 'douyin') resolveDouyin = resolve
        else resolveBili = resolve
      })
    ))
    const remote = makeRemote({ triggerSurfNow }, { surfItems: [] })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabLedger(0) }))

    // Trigger Bilibili -> calls { platform: 'bilibili' } and shows Bilibili busy label only.
    fireEvent.click(screen.getByRole('button', { name: surfT.bilibiliTriggerButton }))
    expect(triggerSurfNow).toHaveBeenNthCalledWith(1, { platform: 'bilibili' })
    expect(screen.getByRole('button', { name: surfT.bilibiliTriggeringButton })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: surfT.douyinTriggerButton })).toHaveProperty('disabled', true)

    await act(async () => {
      resolveBili({
        ok: true,
        value: {
          surfed: true,
          reason: 'surfed_popular_bilibili',
          entry: {
            id: 's-bili-new',
            platform: 'bilibili',
            title: '新逛到的手冲咖啡指南',
            summary: '看了 4 帧手冲萃取，挺解压的。',
            moodTag: '放松',
            createdAtMs: SAMPLE_WATCH_MS,
            tokensUsed: 60,
            simulatedSurf: true,
            publicCommentSent: false,
            url: 'https://www.bilibili.com/video/BV1aa411c111',
            watchMode: 'frames_vision',
            framesSampled: 4,
            frameTimestampsSec: [10, 25, 45, 70],
          },
          surfStatus: {
            enabled: true,
            pausedUntilMs: null,
            lastSurfAt: SAMPLE_WATCH_MS,
            lastReason: 'surfed_popular_bilibili',
            running: false,
          },
        },
      })
      await Promise.resolve()
    })
    expect(screen.getByText('新逛到的手冲咖啡指南')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('逛完 B 站啦')

    // Trigger Douyin -> calls { platform: 'douyin' }, surfaces localized Chinese feedback on douyin_anticrawl_blocked.
    fireEvent.click(screen.getByRole('button', { name: surfT.douyinTriggerButton }))
    expect(triggerSurfNow).toHaveBeenNthCalledWith(2, { platform: 'douyin' })
    expect(screen.getByRole('button', { name: surfT.douyinTriggeringButton })).toHaveProperty('disabled', true)

    await act(async () => {
      resolveDouyin({
        ok: true,
        value: {
          surfed: false,
          reason: 'douyin_anticrawl_blocked',
          surfStatus: {
            enabled: true,
            pausedUntilMs: null,
            lastSurfAt: SAMPLE_WATCH_MS,
            lastReason: 'douyin_anticrawl_blocked',
            running: false,
          },
        },
      })
      await Promise.resolve()
    })

    const statusBanner = screen.getByRole('status').textContent ?? ''
    expect(statusBanner).toContain('抖音触发反爬验证')
    expect(statusBanner).not.toContain('douyin_anticrawl_blocked')

    // Verify all 6 required skip/anti-crawl reason codes map cleanly in ZH and EN.
    const reasons = [
      'douyin_anticrawl_blocked',
      'douyin_unavailable',
      'focus_state_blocked:L0_CODING_FLOW',
      'platform_risk_backoff_active',
      'daily_surf_token_budget_exhausted',
      'no_unseen_popular_video',
    ] as const
    for (const reason of reasons) {
      const zhReason = translateQqErrorCode(reason, 'zh')
      const enReason = translateQqErrorCode(reason, 'en')
      expect(zhReason).not.toBe(reason)
      expect(enReason).not.toBe(reason)
      expect(/[\u3400-\u9fff]/u.test(zhReason)).toBe(true)
      expect(/[\u3400-\u9fff]/u.test(enReason)).toBe(false)
    }
  })
})

describe('QqLedgerPanel transparent watched-video list, safe links & platform filter', () => {
  it('renders safe https links (blocking javascript:/http:), all 4 watch modes, timestamps, metadata, shared tag, and 3-way filter', async () => {
    const zhT = createQqTranslator('zh')
    const surfT = createQqSurfTranslator('zh')
    const remote = makeRemote()

    expect(toSafeHttpsUrl('https://www.bilibili.com/video/BV1xx411c7mD')).toBe('https://www.bilibili.com/video/BV1xx411c7mD')
    expect(toSafeHttpsUrl('javascript:alert(1)')).toBeNull()
    expect(toSafeHttpsUrl('http://example.com/v')).toBeNull()
    expect(toSafeHttpsUrl('data:text/html,<h1>x</h1>')).toBeNull()
    expect(formatSurfDuration(225)).toBe('3:45')
    expect(formatSurfDuration(3661)).toBe('1:01:01')
    expect(formatSurfTimestamps([18, 42, 65, 90])).toBe('0:18 · 0:42 · 1:05 · 1:30')
    expect(formatSurfWatchTime(SAMPLE_WATCH_MS)).toBe('12-24 21:15')

    document.documentElement.setAttribute('data-theme', 'dark')
    const view = render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabLedger(0) }))

    const list = screen.getByRole('list', { name: surfT.listAria })
    expect(within(list).getAllByRole('listitem')).toHaveLength(3)
    fireEvent.click(screen.getByRole('button', { name: zhT.expandList(1) }))
    const rows = within(list).getAllByRole('listitem')
    expect(rows).toHaveLength(4)

    // Row 1 (Bilibili frames_vision): safe https link, UP主, MM-DD HH:MM, duration, watch mode, sharedToOwner, sampled timestamps.
    const row1 = rows[0]!
    const link1 = within(row1).getByRole('link', { name: surfT.openOriginalLink })
    expect(link1.getAttribute('href')).toBe('https://www.bilibili.com/video/BV1xx411c7mD')
    expect(link1.getAttribute('target')).toBe('_blank')
    expect(link1.getAttribute('rel')).toBe('noopener noreferrer')
    expect(row1.textContent).toContain('B站')
    expect(row1.textContent).toContain('UP主 老巷厨房')
    expect(row1.textContent).toContain('12-24 21:15')
    expect(row1.textContent).toContain('3:45')
    expect(row1.textContent).toContain('看了 4 张画面')
    expect(row1.textContent).toContain('心情：嘴馋')
    expect(row1.textContent).toContain('已分享给主人')
    expect(row1.textContent).toContain('查看时间点：0:18 · 0:42 · 1:05 · 1:30')
    expect(screen.getByText('今日浏览额度已用 180 / 12000')).toBeTruthy()
    expect(surfT.methodReadout(4)).toContain('画面截图')
    expect(surfT.methodReadout(4)).not.toContain('雪碧图')
    expect(surfT.frameCountLabel).not.toContain('抽帧')

    // Row 2 (Bilibili videoshot_only with javascript: URL): NO link rendered!
    const row2 = rows[1]!
    expect(within(row2).queryByRole('link')).toBeNull()
    expect(row2.textContent).toContain('仅读简介（2 张未识图）')
    expect(row2.textContent).toContain('查看时间点：0:15 · 1:15')

    // Row 3 (Douyin chat_link with https URL): safe link + 作者 + 聊天链接记录.
    const row3 = rows[2]!
    const link3 = within(row3).getByRole('link', { name: surfT.openOriginalLink })
    expect(link3.getAttribute('href')).toBe('https://www.douyin.com/video/7390001')
    expect(row3.textContent).toContain('抖音')
    expect(row3.textContent).toContain('作者 街头美食记')
    expect(row3.textContent).toContain('0:45')
    expect(row3.textContent).toContain('聊天链接记录')

    // Row 4 (Douyin metadata_only with http: URL): NO link rendered + 仅标题简介.
    const row4 = rows[3]!
    expect(within(row4).queryByRole('link')).toBeNull()
    expect(row4.textContent).toContain('仅标题简介')

    // Platform filter uses SegmentedControl (tablist/tab) switching visible items accurately.
    const filterGroup = screen.getByRole('tablist', { name: surfT.filterGroupAria })
    const allBtn = within(filterGroup).getByRole('tab', { name: '全部 4' })
    const biliBtn = within(filterGroup).getByRole('tab', { name: 'B 站 2' })
    const douyinBtn = within(filterGroup).getByRole('tab', { name: '抖音 2' })
    expect(allBtn.getAttribute('aria-selected')).toBe('true')

    fireEvent.click(biliBtn)
    expect(biliBtn.getAttribute('aria-selected')).toBe('true')
    expect(within(screen.getByRole('list', { name: surfT.listAria })).getAllByRole('listitem')).toHaveLength(2)
    expect(screen.queryByText('夜市铁板豆腐滋滋作响')).toBeNull()

    fireEvent.click(douyinBtn)
    expect(douyinBtn.getAttribute('aria-selected')).toBe('true')
    expect(within(screen.getByRole('list', { name: surfT.listAria })).getAllByRole('listitem')).toHaveLength(2)
    expect(screen.queryByText('手工拉面师傅一小时还原老味道')).toBeNull()

    fireEvent.click(allBtn)
    expect(within(screen.getByRole('list', { name: surfT.listAria })).getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByRole('button', { name: zhT.expandList(1) }).getAttribute('aria-expanded')).toBe('false')
    view.unmount()

    // English locale in light theme renders clean EN copy with zero CJK leaks in labels.
    document.documentElement.setAttribute('data-theme', 'light')
    const enT = createQqTranslator('en')
    const enSurf = createQqSurfTranslator('en')
    render(<QqCompanionPane remote={makeRemote()} active sampleTabLabel="QQ Companion" />)
    await waitFor(() => { expect(screen.getByText(enT.phaseSaved)).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: enT.tabLedger(0) }))
    expect(screen.getByRole('checkbox', { name: enSurf.enableWatchCheck })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: enSurf.frameCountLabel })).toBeTruthy()
    expect(screen.getByRole('button', { name: enSurf.bilibiliTriggerButton })).toBeTruthy()
    expect(screen.getByRole('button', { name: enSurf.douyinTriggerButton })).toBeTruthy()
  })
})

describe('Surf contract parity, bridge arity, CSS token purity & EN em-dash hygiene', () => {
  it('validates triggerSurfNow acceptsUndefined, surfFrameCount, extended QqSurfItem, and bridge 0/1-arg arity', async () => {
    const triggerDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'triggerSurfNow')
    expect(triggerDesc?.parameters).toHaveLength(1)
    expect(triggerDesc?.parameters[0]?.acceptsUndefined).toBe(true)
    if (triggerDesc?.parameters[0]?.codec.mode === 'strict') {
      const schema = triggerDesc.parameters[0].codec.create()
      expect(schema.parse(undefined)).toBeUndefined()
      expect(schema.parse({ platform: 'auto' })).toEqual({ platform: 'auto' })
      expect(schema.parse({ platform: 'bilibili' })).toEqual({ platform: 'bilibili' })
      expect(schema.parse({ platform: 'douyin' })).toEqual({ platform: 'douyin' })
      expect(() => schema.parse({ platform: 'youtube' })).toThrow()
    }

    const saveDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'saveSettings')
    if (saveDesc?.parameters[0]?.codec.mode === 'strict') {
      const schema = saveDesc.parameters[0].codec.create()
      expect(schema.parse({ expectedRevision: 4, surfEnabled: true, surfFrameCount: 6 })).toMatchObject({
        expectedRevision: 4,
        surfEnabled: true,
        surfFrameCount: 6,
      })
    }

    const ovDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'getOverview')
    if (ovDesc?.result.mode === 'strict') {
      const ov = makeOverview()
      expect(ovDesc.result.create().parse({ ok: true, value: ov })).toEqual({ ok: true, value: ov })
    }

    const ledgerDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'listSurfAndSocialLedger')
    if (ledgerDesc?.result.mode === 'strict') {
      const sample = { surfItems: makeRichSurfItems(), peerProfiles: [] }
      expect(ledgerDesc.result.create().parse({ ok: true, value: sample })).toEqual({ ok: true, value: sample })
    }

    // Bridge forwards [undefined] for 0-arg and [{ platform }] for 1-arg just like pushTestNudge.
    const ctx = new Context()
    const bridge = createQqRemoteBridge(ctx)!
    const triggerSpy = vi.fn(async (..._args: unknown[]) => ({
      ok: true as const,
      value: {
        ok: true as const,
        value: {
          surfed: false,
          reason: 'douyin_anticrawl_blocked',
          surfStatus: makeOverview().surfStatus,
        },
      },
    }))
    ctx.provide('remote:avenloQq', {
      getOverview: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, value: makeOverview() } })),
      triggerSurfNow: triggerSpy,
    } as never)

    expect(await bridge.triggerSurfNow()).toMatchObject({ ok: true, value: { reason: 'douyin_anticrawl_blocked' } })
    expect(triggerSpy.mock.calls[0]).toEqual([undefined])
    await bridge.triggerSurfNow({ platform: 'douyin' })
    expect(triggerSpy.mock.calls[1]).toEqual([{ platform: 'douyin' }])
  })

  it('enforces 100% --dsw-* token purity across all QQ CSS modules and zero EN em-dashes in surf copy', () => {
    const qqDir = resolve(import.meta.dirname, '../src/client/qq')
    const cssFiles = readdirSync(qqDir).filter(name => name.endsWith('.module.css'))
    expect(cssFiles.length).toBeGreaterThanOrEqual(4)
    for (const cssFile of cssFiles) {
      const cssText = readFileSync(resolve(qqDir, cssFile), 'utf8')
      expect(cssText, `${cssFile} must not contain hardcoded hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(cssText, `${cssFile} must not contain hardcoded rgb/rgba`).not.toMatch(/\brgba?\s*\(/i)
      expect(cssText, `${cssFile} must not use backdrop-filter`).not.toMatch(/backdrop-filter/i)
      expect(cssText, `${cssFile} must not use transition: all`).not.toMatch(/transition:\s*all\b/i)
    }

    const ledgerCssText = readFileSync(resolve(qqDir, 'QqLedgerPanel.module.css'), 'utf8')
    expect(ledgerCssText).toContain('font-variant-numeric: tabular-nums')
    expect(ledgerCssText).toContain('@media (hover: hover)')
    expect(ledgerCssText).toContain('@media (prefers-reduced-motion: reduce)')
    expect(ledgerCssText).toContain(':focus-visible')
    expect(ledgerCssText).toContain('> span:not(:last-child)::after')
    expect(ledgerCssText).not.toContain('> span + span::before')
    expect(ledgerCssText).toContain('flex-wrap: nowrap')
    expect(ledgerCssText).toContain('min-height: 36px')

    const enSurf = createQqSurfTranslator('en')
    const enSamples: readonly string[] = [
      enSurf.enableWatchCheck,
      enSurf.frameCountLabel,
      enSurf.bilibiliTriggerButton,
      enSurf.bilibiliTriggeringButton,
      enSurf.douyinTriggerButton,
      enSurf.douyinTriggeringButton,
      enSurf.refreshButton,
      enSurf.refreshingButton,
      enSurf.filterGroupAria,
      enSurf.openOriginalLink,
      enSurf.sharedToOwnerLabel,
      enSurf.listAria,
      enSurf.frameCountOption(0),
      enSurf.frameCountOption(4),
      enSurf.frameCountOption(8),
      enSurf.methodReadout(0),
      enSurf.methodReadout(4),
      enSurf.filterOptionLabel('all', 3),
      enSurf.emptyFilteredNote('bilibili'),
      enSurf.emptyFilteredNote('douyin'),
      enSurf.watchModeLabel('frames_vision', 4),
      enSurf.watchModeLabel('videoshot_only', 2),
      enSurf.watchModeLabel('chat_link', 0),
      enSurf.watchModeLabel('metadata_only', 0),
      enSurf.sampledFramesLine('0:18 · 0:42'),
      translateQqErrorCode('douyin_anticrawl_blocked', 'en'),
      translateQqErrorCode('douyin_unavailable', 'en'),
      translateQqErrorCode('focus_state_blocked:L0_CODING_FLOW', 'en'),
      translateQqErrorCode('platform_risk_backoff_active', 'en'),
      translateQqErrorCode('daily_surf_token_budget_exhausted', 'en'),
      translateQqErrorCode('no_unseen_popular_video', 'en'),
      translateQqErrorCode('no_unseen_douyin_trend', 'en'),
      translateSurfReason('surfed_trending_douyin', 'en'),
    ]
    for (const sample of enSamples) {
      expect(sample).not.toContain('—')
    }
  })

  it('auto-refreshes ledger on subTab switch, supports Refresh button with re-entry guard, and suppresses surfed_trending_douyin skip text', async () => {
    // 1. surfed_trending_douyin is a non-skip completion code and has proper zh/en translations
    expect(isSurfNonSkipReason('surfed_trending_douyin')).toBe(true)
    const zhT = createQqTranslator('zh')
    const enT = createQqTranslator('en')
    const zhControls = resolveSurfControlsView({
      surfStatus: {
        enabled: true,
        pausedUntilMs: null,
        lastSurfAt: 1_710_000_000_000,
        lastReason: 'surfed_trending_douyin',
        running: false,
      },
      silentLatchActive: false,
      triggering: false,
      saving: false,
      locale: 'zh',
      t: zhT,
    })
    expect(zhControls.skipReason).toBeNull()
    expect(/[\u3400-\u9fff]/u.test(translateSurfReason('surfed_trending_douyin', 'zh'))).toBe(true)
    expect(/[\u3400-\u9fff]/u.test(translateSurfReason('surfed_trending_douyin', 'en'))).toBe(false)
    expect(translateSurfReason('surfed_trending_douyin', 'zh')).not.toContain('surfed_trending_douyin')
    expect(translateSurfReason('surfed_trending_douyin', 'en')).not.toContain('surfed_trending_douyin')
    expect(/[\u3400-\u9fff]/u.test(translateQqErrorCode('no_unseen_douyin_trend', 'zh'))).toBe(true)
    expect(/[\u3400-\u9fff]/u.test(translateQqErrorCode('no_unseen_douyin_trend', 'en'))).toBe(false)

    // 2. Switching to ledger tab auto-refreshes newly added background Bilibili video + Refresh button guards re-entry
    let dynamicItems: QqSurfItem[] = []
    let releaseManualRefresh: (() => void) | undefined
    let ledgerCalls = 0
    const remote = makeRemote({}, {
      overview: {
        surfStatus: {
          enabled: true,
          pausedUntilMs: null,
          lastSurfAt: 1_710_000_000_000,
          lastReason: 'surfed_trending_douyin',
          running: false,
        },
      },
    })
    remote.listSurfAndSocialLedger = vi.fn(async () => {
      ledgerCalls += 1
      if (ledgerCalls === 3) {
        await new Promise<void>((resolvePromise) => { releaseManualRefresh = resolvePromise })
      }
      return { ok: true as const, value: { surfItems: [...dynamicItems], peerProfiles: [] } }
    })

    const view = render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })
    expect(ledgerCalls).toBe(1)

    // Simulate background surf finishing while user was on gateway tab
    dynamicItems = [
      {
        id: 'bg-1',
        platform: 'bilibili',
        videoId: 'BV1BgAuto001',
        title: '后台刚刷到的猫猫弹钢琴',
        summary: '小猫弹琴超治愈',
        moodTag: 'curious',
        author: '猫琴手',
        url: 'https://www.bilibili.com/video/BV1BgAuto001',
        durationSec: 95,
        watchMode: 'frames_vision',
        framesSampled: 4,
        frameTimestampsSec: [12, 34, 56, 78],
        sharedToOwner: true,
        createdAtMs: 1_710_000_500_000,
        tokensUsed: 180,
        simulatedSurf: true,
        publicCommentSent: false,
      },
    ]

    // Switch into Activity & Friends -> auto-refreshes new Bilibili video and hides surfed_trending_douyin skip text
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabLedger(0) }))
    await waitFor(() => { expect(screen.getByText('后台刚刷到的猫猫弹钢琴')).toBeTruthy() })
    expect(ledgerCalls).toBe(2)
    expect(screen.queryByText(/surfed_trending_douyin/)).toBeNull()

    // Click Refresh button -> enters disabled loading state, prevents duplicate re-entry, then renders newly pushed item
    const surfT = createQqSurfTranslator('zh')
    dynamicItems = [
      {
        id: 'bg-2',
        platform: 'bilibili',
        videoId: 'BV1Manual002',
        title: '刷新后出现的新番混剪',
        summary: '刚刚私聊发给主人的视频',
        moodTag: 'shared',
        url: 'https://www.bilibili.com/video/BV1Manual002',
        durationSec: 0,
        watchMode: 'chat_link',
        framesSampled: 0,
        frameTimestampsSec: [],
        sharedToOwner: true,
        createdAtMs: 1_710_000_900_000,
        tokensUsed: 0,
        simulatedSurf: true,
        publicCommentSent: false,
      },
      ...dynamicItems,
    ]
    const refreshBtn = screen.getByRole('button', { name: surfT.refreshButton })
    fireEvent.click(refreshBtn)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: surfT.refreshingButton }).hasAttribute('disabled')).toBe(true)
    })
    fireEvent.click(screen.getByRole('button', { name: surfT.refreshingButton }))
    expect(ledgerCalls).toBe(3)
    await act(async () => { releaseManualRefresh?.() })
    await waitFor(() => { expect(screen.getByText('刷新后出现的新番混剪')).toBeTruthy() })
    expect(screen.getByRole('button', { name: surfT.refreshButton }).hasAttribute('disabled')).toBe(false)
    view.unmount()

    // English Refresh button renders cleanly
    const enSurf = createQqSurfTranslator('en')
    const viewEn = render(<QqCompanionPane remote={makeRemote()} active sampleTabLabel="QQ Companion" />)
    await waitFor(() => { expect(screen.getByText(enT.phaseSaved)).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: enT.tabLedger(0) }))
    await waitFor(() => { expect(screen.getByRole('button', { name: enSurf.refreshButton })).toBeTruthy() })
    viewEn.unmount()
  })

  it('surfaces douyinPausedUntilMs cooldown readout and disables only Douyin trigger while keeping Bilibili active', async () => {
    const zhT = createQqTranslator('zh')
    const surfT = createQqSurfTranslator('zh')
    const futureMs = Date.now() + 2 * 3_600_000
    const surfStatusWithDouyin = {
      enabled: true,
      pausedUntilMs: null,
      douyinPausedUntilMs: futureMs,
      lastSurfAt: null,
      lastReason: null,
      running: false,
    }
    const ovDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'getOverview')
    if (ovDesc?.result.mode === 'strict') {
      const ov = makeOverview({ surfStatus: surfStatusWithDouyin })
      expect(ovDesc.result.create().parse({ ok: true, value: ov })).toMatchObject({ ok: true })
    }
    const controls = resolveSurfControlsView({
      surfStatus: surfStatusWithDouyin,
      silentLatchActive: false,
      triggering: false,
      saving: false,
      locale: 'zh',
      t: zhT,
    })
    expect(controls.biliDisabled).toBe(false)
    expect(controls.douyinDisabled).toBe(true)
    expect(controls.douyinCooldownLabel).toContain('抖音：冷却至')

    const remote = makeRemote({}, {
      overview: makeOverview({ surfStatus: surfStatusWithDouyin }),
      surfItems: [],
    })
    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabLedger(0) }))
    expect(screen.getByText(controls.douyinCooldownLabel!)).toBeTruthy()
    expect(screen.getByRole('button', { name: surfT.bilibiliTriggerButton })).toHaveProperty('disabled', false)
    expect(screen.getByRole('button', { name: surfT.douyinTriggerButton })).toHaveProperty('disabled', true)
  })
})
