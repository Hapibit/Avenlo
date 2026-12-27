// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQqTranslator, resolveQqLocale, translateQqErrorCode } from '../src/client/qq/locales.ts'
import { createQqAgentWorkTranslator } from '../src/client/qq/locales/agent-work.ts'
import type {
  QqCompanionUiOverview,
  QqCompanionUiRemote,
  QqLoginActionInput,
  QqLoginStateSnapshot,
  QqPeerProfile,
  QqSettingsSaveRequest,
  QqStickerFilter,
  QqStickerPatchInput,
  QqStickerRecord,
  QqStickerUploadInput,
  QqSurfItem,
} from '../src/client/qq/qq-contract.ts'
import { createQqRemoteBridge } from '../src/client/qq/qq-remote-bridge.ts'
import { QQ_TYPERT_REMOTE } from '../src/client/qq/qq-remote-descriptor.ts'
import {
  buildSaveRequest,
  createInitialQqUiState,
  draftFromOverview,
  reduceQqUiState,
  validateQqDraft,
} from '../src/client/qq/qq-ui-controller.ts'
import { formatSurfCooldownTime } from '../src/client/qq/qq-pane-helpers.ts'
import {
  createPanicController,
  handlePanicToggleEvent,
  PANIC_TOGGLE_EVENT,
} from '../src/client/PanicSwitch.tsx'
import { QqCompanionPane } from '../src/client/qq/QqCompanionPane.tsx'
import { MAX_STICKER_UPLOAD_BYTES } from '../src/client/qq/QqStickersPanel.tsx'
import { QQ_POLL_MS } from '../src/client/qq/use-qq-login.ts'

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute('data-theme')
  vi.restoreAllMocks()
})

function makeOverview(overrides: Partial<QqCompanionUiOverview> = {}): QqCompanionUiOverview {
  return {
    availability: 'available',
    revision: 3,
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
      dailyTokensUsed: 120,
      dailyTokensCap: 12000,
    },
    surfStatus: {
      enabled: true,
      pausedUntilMs: null,
      lastSurfAt: 3000,
      lastReason: null,
      running: false,
    },
    counts: {
      stickersTotal: 2,
      peersTotal: 2,
      surfLogsToday: 1,
    },
    ...overrides,
  }
}

function makeStickers(): QqStickerRecord[] {
  return [
    {
      id: '1',
      caption: '开心点头',
      tags: ['开心'],
      noRandom: false,
      pinManual: false,
      sizeBytes: 2048,
      usageCount: 3,
      updatedAtMs: 1000,
    },
    {
      id: '2',
      caption: '卖萌眨眼',
      tags: ['卖萌'],
      noRandom: false,
      pinManual: true,
      sizeBytes: 4096,
      usageCount: 7,
      updatedAtMs: 2000,
    },
  ]
}

function makeSurfItems(): QqSurfItem[] {
  return [{
    id: 's-1',
    platform: 'bilibili',
    title: '猫咪午睡集锦',
    summary: '只看不评的轻松片段',
    moodTag: '治愈',
    createdAtMs: 3000,
    tokensUsed: 120,
    simulatedSurf: true,
    publicCommentSent: false,
  }]
}

function makePeers(): QqPeerProfile[] {
  return [
    {
      scopeKey: 'social_group:1001',
      scopeType: 'social_group',
      displayName: '摸鱼群',
      maskedPeerId: '10****01',
      interactionCount: 5,
      lastActiveAtMs: 4000,
      summaryNote: '聊过天气',
      isolatedFromOwnerMain: true,
    },
    {
      scopeKey: 'social_dm:2002',
      scopeType: 'social_dm',
      displayName: '路人甲',
      maskedPeerId: '20****02',
      interactionCount: 2,
      lastActiveAtMs: 5000,
      summaryNote: '问候一次',
      isolatedFromOwnerMain: true,
    },
  ]
}

const SAMPLE_QR_SVG = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMCIgaGVpZ2h0PSIxMCI+PC9zdmc+'
const SAMPLE_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function makeLoginState(overrides: {
  readonly safetyAcknowledged?: boolean
  readonly mode?: 'managed' | 'external'
  readonly platformSupported?: boolean
  readonly qq?: Partial<QqLoginStateSnapshot['qq']>
  readonly napcat?: Partial<QqLoginStateSnapshot['napcat']>
  readonly installJob?: Partial<QqLoginStateSnapshot['installJob']>
  readonly login?: Partial<QqLoginStateSnapshot['login']>
  readonly bili?: Partial<QqLoginStateSnapshot['bili']>
} = {}): QqLoginStateSnapshot {
  return {
    safetyAcknowledged: overrides.safetyAcknowledged ?? false,
    mode: overrides.mode ?? 'managed',
    platformSupported: overrides.platformSupported ?? true,
    qq: {
      installed: true,
      running: false,
      ...overrides.qq,
    },
    napcat: {
      installed: false,
      running: false,
      version: '',
      webuiPort: 6099,
      onebotPort: 3001,
      webuiUrl: '',
      mirrorBase: '',
      hasWebuiToken: false,
      lastError: '',
      lastErrorCode: '',
      ...overrides.napcat,
    },
    installJob: {
      state: 'idle',
      stage: '',
      percent: 0,
      log: '',
      ...overrides.installJob,
    },
    login: {
      phase: 'idle',
      isLogin: false,
      qrDataUrl: '',
      error: '',
      maskedUin: '',
      nickname: '',
      quickList: [],
      ...overrides.login,
    },
    bili: {
      loggedIn: false,
      maskedUid: '',
      uname: '',
      phase: 'idle',
      qrDataUrl: '',
      qrKey: '',
      error: '',
      ...overrides.bili,
    },
  }
}

function makeRemote(overrides: Partial<QqCompanionUiRemote> = {}): QqCompanionUiRemote {
  const ov = makeOverview()
  const stickers = makeStickers()
  const loginState = makeLoginState()
  return {
    getOverview: vi.fn(async () => ({ ok: true as const, value: ov })),
    getLoginState: vi.fn(async () => ({ ok: true as const, value: loginState })),
    performLoginAction: vi.fn(async (_input: QqLoginActionInput) => ({ ok: true as const, value: loginState })),
    importLocalNapCat: vi.fn(async () => ({
      ok: true as const,
      value: makeLoginState({
        safetyAcknowledged: true,
        napcat: { installed: true, running: true, version: '4.18.42' },
        installJob: { state: 'done', stage: '本地导入完成', percent: 100, log: '' },
        login: { phase: 'waiting_qrcode', isLogin: false, qrDataUrl: SAMPLE_QR_SVG },
      }),
    })),
    triggerSurfNow: vi.fn(async () => ({
      ok: true as const,
      value: {
        surfed: true,
        reason: 'surfed_popular_bilibili',
        entry: {
          id: 's-now',
          platform: 'bilibili' as const,
          title: '新逛到的轻松视频',
          summary: '只看不评的轻松片段',
          moodTag: 'curious',
          createdAtMs: 9999,
          tokensUsed: 80,
          simulatedSurf: true as const,
          publicCommentSent: false as const,
        },
        surfStatus: {
          enabled: true,
          pausedUntilMs: null,
          lastSurfAt: 9999,
          lastReason: 'surfed_popular_bilibili',
          running: false,
        },
      },
    })),
    saveSettings: vi.fn(async (input: QqSettingsSaveRequest) => ({
      ok: true as const,
      value: { ...ov, revision: input.expectedRevision + 1 },
    })),
    auditionVoice: vi.fn(async () => ({
      ok: true as const,
      value: { durationMs: 420, mimeType: 'audio/wav' as const, audioBase64: 'UklGRg==' },
    })),
    listStickers: vi.fn(async () => ({ ok: true as const, value: stickers })),
    uploadSticker: vi.fn(async (input: QqStickerUploadInput) => ({
      ok: true as const,
      value: {
        id: `up-${stickers.length + 1}`,
        caption: input.caption?.trim() || input.fileName.replace(/\.[^.]+$/u, ''),
        tags: input.tags ?? [],
        noRandom: Boolean(input.noRandom),
        pinManual: false,
        sizeBytes: input.dataBase64.length,
        usageCount: 0,
        updatedAtMs: 9000,
        previewDataUrl: input.dataBase64.startsWith('data:image/')
          ? input.dataBase64
          : `data:image/png;base64,${input.dataBase64}`,
      },
    })),
    updateSticker: vi.fn(async (id: string, patch: QqStickerPatchInput) => {
      const base = stickers.find(s => s.id === id) ?? stickers[0]!
      const updated: QqStickerRecord = {
        ...base,
        caption: patch.caption ?? base.caption,
        tags: patch.tags ?? base.tags,
        noRandom: patch.noRandom ?? base.noRandom,
        pinManual: patch.pinManual ?? base.pinManual,
      }
      return { ok: true as const, value: updated }
    }),
    deleteSticker: vi.fn(async (id: string) => ({ ok: true as const, value: { deletedId: id } })),
    listSurfAndSocialLedger: vi.fn(async () => ({
      ok: true as const,
      value: { surfItems: makeSurfItems(), peerProfiles: makePeers() },
    })),
    clearSocialScope: vi.fn(async (scopeKey: string) => ({
      ok: true as const,
      value: { clearedScopeKey: scopeKey, remainingPeers: 1 },
    })),
    triggerPanicSilent: vi.fn(async () => ({
      ok: true as const,
      value: {
        silent: true as const,
        activeDeliveryTarget: 'silent' as const,
        triggeredAtMs: 9999,
        elapsedMs: 1,
        eventName: 'avenlo/silent-changed' as const,
      },
    })),
    listConversations: vi.fn(async () => ({ ok: true as const, value: [] })),
    listMessages: vi.fn(async () => ({ ok: true as const, value: [] })),
    syncContacts: vi.fn(async () => ({
      ok: true as const,
      value: { friendsCount: 0, groupsCount: 0, syncedAt: 9999, conversations: [] },
    })),
    sendManualMessage: vi.fn(async (input: { targetType: 'private' | 'group'; targetId: string; text: string }) => ({
      ok: true as const,
      value: {
        sent: true as const,
        scopeKey: input.targetType === 'group' ? `social_group:qq:${input.targetId}` : `social_dm:qq:${input.targetId}`,
        messageId: 'm-1',
        sentAt: 9999,
      },
    })),
    setContactTrust: vi.fn(async (input: { scopeKey: string; trustStatus: 'known' | 'allowlisted' | 'blocked' }) => ({
      ok: true as const,
      value: input,
    })),
    pushTestNudge: vi.fn(async () => ({
      ok: true as const,
      value: { delivered: true, reason: 'delivered', targetQq: '56****78', sentAt: 9999 },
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

describe('QQ_TYPERT_REMOTE descriptor', () => {
  it('declares all 25 avenloQq methods with acceptsUndefined on optional-input methods and strict codecs', () => {
    expect(QQ_TYPERT_REMOTE.package).toBe('@deepseek-ai/dsh-avenlo-qq')
    const names = QQ_TYPERT_REMOTE.descriptors.map(d => `${d.namespace}/${d.method}`).sort()
    expect(names).toEqual([
      'avenloQq/auditionVoice',
      'avenloQq/cancelOwnerAgentTask',
      'avenloQq/clearSocialScope',
      'avenloQq/deleteQqMemory',
      'avenloQq/deleteSticker',
      'avenloQq/extractQqMemoriesNow',
      'avenloQq/getLoginState',
      'avenloQq/getOverview',
      'avenloQq/importLocalNapCat',
      'avenloQq/listConversations',
      'avenloQq/listMessages',
      'avenloQq/listQqMemories',
      'avenloQq/listStickers',
      'avenloQq/listSurfAndSocialLedger',
      'avenloQq/performLoginAction',
      'avenloQq/pushTestNudge',
      'avenloQq/saveSettings',
      'avenloQq/sendManualMessage',
      'avenloQq/setContactTrust',
      'avenloQq/syncContacts',
      'avenloQq/triggerPanicSilent',
      'avenloQq/triggerProactiveReachoutNow',
      'avenloQq/triggerSurfNow',
      'avenloQq/updateSticker',
      'avenloQq/uploadSticker',
    ])
    const listStickers = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'listStickers')
    expect(listStickers?.parameters[0]?.acceptsUndefined).toBe(true)
    const uploadSticker = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'uploadSticker')
    expect(uploadSticker?.parameters).toHaveLength(1)
    const uploadParamCodec = uploadSticker?.parameters[0]?.codec
    expect(uploadParamCodec?.mode).toBe('strict')
    if (uploadParamCodec?.mode === 'strict') {
      const schema = uploadParamCodec.create()
      expect(schema.parse({
        fileName: 'happy.png',
        dataBase64: SAMPLE_PNG_DATA_URL,
        tags: ['开心'],
      })).toEqual({
        fileName: 'happy.png',
        dataBase64: SAMPLE_PNG_DATA_URL,
        tags: ['开心'],
      })
      expect(() => schema.parse({ fileName: 'happy.png' })).toThrow()
      expect(() => schema.parse({ dataBase64: SAMPLE_PNG_DATA_URL })).toThrow()
    }
    const uploadResultCodec = uploadSticker?.result
    expect(uploadResultCodec?.mode).toBe('strict')
    if (uploadResultCodec?.mode === 'strict') {
      const record: QqStickerRecord = { ...makeStickers()[0]!, previewDataUrl: SAMPLE_PNG_DATA_URL }
      expect(uploadResultCodec.create().parse({ ok: true, value: record })).toEqual({ ok: true, value: record })
    }
    const getLoginState = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'getLoginState')
    expect(getLoginState?.parameters).toEqual([])
    const performLoginAction = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'performLoginAction')
    expect(performLoginAction?.parameters).toHaveLength(1)
    const paramCodec = performLoginAction?.parameters[0]?.codec
    expect(paramCodec?.mode).toBe('strict')
    if (paramCodec?.mode === 'strict') {
      const schema = paramCodec.create()
      expect(schema.parse({ action: 'ack_safety', acknowledged: true })).toEqual({ action: 'ack_safety', acknowledged: true })
      expect(schema.parse({ action: 'qq_switch_account' })).toEqual({ action: 'qq_switch_account' })
      expect(schema.parse({ action: 'qq_set_mode', clearMirrorBase: true })).toEqual({
        action: 'qq_set_mode',
        clearMirrorBase: true,
      })
      expect(schema.parse({ action: 'qq_connect', asset: 'node', forceReinstall: true })).toEqual({
        action: 'qq_connect',
        asset: 'node',
        forceReinstall: true,
      })
      expect(() => schema.parse({ action: 'unknown_action' })).toThrow()
    }
    const overviewResultCodec = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'getOverview')?.result
    expect(overviewResultCodec?.mode).toBe('strict')
    if (overviewResultCodec?.mode === 'strict') {
      const ov = makeOverview({ ttsConfig: { ...makeOverview().ttsConfig, nativeSilkAvailable: true } })
      expect(overviewResultCodec.create().parse({ ok: true, value: ov })).toEqual({ ok: true, value: ov })
    }
    const loginResultCodec = getLoginState?.result
    expect(loginResultCodec?.mode).toBe('strict')
    if (loginResultCodec?.mode === 'strict') {
      const snap = makeLoginState({ napcat: { mirrorBase: 'https://ghproxy.net/', assetKind: 'shell' } })
      expect(loginResultCodec.create().parse({ ok: true, value: snap })).toEqual({ ok: true, value: snap })
    }
    const importLocal = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'importLocalNapCat')
    expect(importLocal?.parameters).toHaveLength(1)
    if (importLocal?.parameters[0]?.codec.mode === 'strict') {
      const schema = importLocal.parameters[0].codec.create()
      expect(schema.parse({ sourcePath: 'D:\\Downloads\\NapCat.Shell.zip' })).toEqual({
        sourcePath: 'D:\\Downloads\\NapCat.Shell.zip',
      })
      expect(() => schema.parse({})).toThrow()
    }
    const triggerSurf = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'triggerSurfNow')
    expect(triggerSurf?.parameters).toHaveLength(1)
    expect(triggerSurf?.parameters[0]?.acceptsUndefined).toBe(true)
    if (triggerSurf?.parameters[0]?.codec.mode === 'strict') {
      const schema = triggerSurf.parameters[0].codec.create()
      expect(schema.parse(undefined)).toBeUndefined()
      expect(schema.parse({ platform: 'bilibili' })).toEqual({ platform: 'bilibili' })
      expect(schema.parse({ platform: 'douyin' })).toEqual({ platform: 'douyin' })
      expect(() => schema.parse({ platform: 'unknown' })).toThrow()
    }
    if (triggerSurf?.result.mode === 'strict') {
      const sampleSurf = {
        surfed: true,
        reason: 'surfed_popular_bilibili',
        surfStatus: { enabled: true, pausedUntilMs: null, lastSurfAt: 5000, lastReason: 'surfed_popular_bilibili', running: false },
      }
      expect(triggerSurf.result.create().parse({ ok: true, value: sampleSurf })).toEqual({ ok: true, value: sampleSurf })
    }
  })
})

describe('createQqRemoteBridge', () => {
  it('binds lazily to a real Cordis Context, unwraps RemoteResult<RpcResult> once, and keeps listStickers arity', async () => {
    const ctx = new Context()
    const onPanicSynced = vi.fn()
    const bridge = createQqRemoteBridge(ctx, onPanicSynced)!
    expect(bridge).toBeDefined()

    // Not mounted yet -> graceful plugin_disabled error.
    expect(await bridge.getOverview()).toEqual({
      ok: false,
      code: 'UNAVAILABLE',
      message: 'qq.err.plugin_disabled',
    })

    const ov = makeOverview()
    const listStickers = vi.fn(async (..._args: unknown[]) => ({
      ok: true as const,
      value: { ok: true as const, value: makeStickers() },
    }))
    const uploadSticker = vi.fn(async (..._args: unknown[]) => ({
      ok: true as const,
      value: { ok: true as const, value: { ...makeStickers()[0]!, id: '99', previewDataUrl: SAMPLE_PNG_DATA_URL } },
    }))
    const loginState = makeLoginState({ safetyAcknowledged: true })
    ctx.provide('remote:avenloQq', {
      getOverview: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, value: ov } })),
      getLoginState: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, value: loginState } })),
      performLoginAction: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, value: loginState } })),
      importLocalNapCat: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, value: loginState } })),
      triggerSurfNow: vi.fn(async () => ({
        ok: true as const,
        value: {
          ok: true as const,
          value: {
            surfed: false,
            reason: 'no_unseen_popular_video',
            surfStatus: { enabled: true, pausedUntilMs: null, lastSurfAt: null, lastReason: 'no_unseen_popular_video', running: false },
          },
        },
      })),
      saveSettings: vi.fn(async () => ({
        ok: true as const,
        value: {
          ok: false as const,
          code: 'REVISION_CONFLICT',
          currentRevision: 5,
          message: 'conflict',
          fieldErrors: { wsUrl: 'bad' },
        },
      })),
      auditionVoice: vi.fn(async () => ({ ok: false as const, error: { message: 'boom' } })),
      listStickers,
      uploadSticker,
      triggerPanicSilent: vi.fn(async () => ({
        ok: true as const,
        value: {
          ok: true as const,
          value: {
            silent: true as const,
            activeDeliveryTarget: 'silent' as const,
            triggeredAtMs: 123,
            elapsedMs: 1,
            eventName: 'avenlo/silent-changed' as const,
          },
        },
      })),
    } as never)

    // Late mount recovery without recreating bridge.
    expect(await bridge.getOverview()).toEqual({ ok: true, value: ov })
    expect(await bridge.getLoginState()).toEqual({ ok: true, value: loginState })
    expect(await bridge.performLoginAction({ action: 'qq_connect' })).toEqual({ ok: true, value: loginState })
    expect(await bridge.importLocalNapCat({ sourcePath: 'D:\\NapCat.Shell.zip' })).toEqual({ ok: true, value: loginState })
    expect(await bridge.triggerSurfNow()).toMatchObject({ ok: true, value: { surfed: false, reason: 'no_unseen_popular_video' } })

    // Inner RpcResult failure fields stay intact.
    expect(await bridge.saveSettings({ expectedRevision: 2 })).toEqual({
      ok: false,
      code: 'REVISION_CONFLICT',
      currentRevision: 5,
      message: 'conflict',
      fieldErrors: { wsUrl: 'bad' },
    })

    // Outer Typert transport failure converts cleanly.
    expect(await bridge.auditionVoice({ backend: 'edge-whale', voiceId: 'v', speechRate: 1 })).toEqual({
      ok: false,
      code: 'UNAVAILABLE',
      message: 'boom',
    })

    // listStickers always passes 1 arg ([undefined] when omitted).
    const stRes = await bridge.listStickers()
    expect(stRes.ok).toBe(true)
    expect(listStickers.mock.calls[0]).toEqual([undefined])
    await bridge.listStickers({ tag: '开心' })
    expect(listStickers.mock.calls[1]).toEqual([{ tag: '开心' }])

    // uploadSticker forwards payload cleanly and unwraps previewDataUrl.
    const upRes = await bridge.uploadSticker({ fileName: 'hi.png', dataBase64: SAMPLE_PNG_DATA_URL, tags: ['开心'] })
    expect(upRes.ok).toBe(true)
    if (upRes.ok) expect(upRes.value.previewDataUrl).toBe(SAMPLE_PNG_DATA_URL)
    expect(uploadSticker).toHaveBeenCalledWith({ fileName: 'hi.png', dataBase64: SAMPLE_PNG_DATA_URL, tags: ['开心'] })

    // Panic sync fires only on ok: true.
    expect((await bridge.triggerPanicSilent()).ok).toBe(true)
    expect(onPanicSynced).toHaveBeenCalledTimes(1)
  })

  it('supports class-instance remote services and returns undefined for unbound plain objects', async () => {
    class FakeRemote {
      avenloQq = {
        getOverview: async () => ({ ok: true as const, value: makeOverview() }),
      }
    }
    const bridge = createQqRemoteBridge(new FakeRemote())
    expect(bridge).toBeDefined()
    expect((await bridge!.getOverview()).ok).toBe(true)
    expect(createQqRemoteBridge({})).toBeUndefined()
    expect(createQqRemoteBridge(null)).toBeUndefined()
  })
})

describe('qq-ui-controller validation and reducer hygiene', () => {
  it('validates QQ IDs and voice ID strictly (no leading zeros, accepts 19-digit IDs and OpenIDs)', () => {
    const base = draftFromOverview(makeOverview())
    expect(validateQqDraft({ ...base, botQq: '00001' }).botQq).toBe('qq.err.bot_qq')
    expect(validateQqDraft({ ...base, ownerQq: '01234' }).ownerQq).toBe('qq.err.owner_qq')
    expect(validateQqDraft({ ...base, botQq: '1234567890123456789' }).botQq).toBeUndefined()
    expect(validateQqDraft({ ...base, ownerQq: 'openid_ABC-123' }).ownerQq).toBeUndefined()
    expect(validateQqDraft({ ...base, ttsVoiceId: '   ' }).ttsVoiceId).toBe('qq.err.voice_id')
    expect(validateQqDraft({ ...base, ttsVoiceId: 'a'.repeat(65) }).ttsVoiceId).toBe('qq.err.voice_id')
  })

  it('guards against rolling back overview.revision on stale LOAD_SUCCESS, SYNC_HOST_OVERVIEW, and RELOAD_HOST_BASELINE', () => {
    const saved = reduceQqUiState(createInitialQqUiState(), {
      type: 'SAVE_SUCCESS',
      overview: makeOverview({ revision: 5, wsUrl: 'ws://127.0.0.1:5005' }),
    })
    const afterStaleLoad = reduceQqUiState(saved, {
      type: 'LOAD_SUCCESS',
      overview: makeOverview({ revision: 3, wsUrl: 'ws://127.0.0.1:3001' }),
      stickers: makeStickers(),
      surfItems: makeSurfItems(),
      peerProfiles: makePeers(),
    })
    expect(afterStaleLoad.overview?.revision).toBe(5)
    expect(afterStaleLoad.draft?.wsUrl).toBe('ws://127.0.0.1:5005')
    expect(afterStaleLoad.stickers).toHaveLength(2)

    const afterStaleSync = reduceQqUiState(afterStaleLoad, {
      type: 'SYNC_HOST_OVERVIEW',
      overview: makeOverview({ revision: 4, wsUrl: 'ws://127.0.0.1:4004' }),
    })
    expect(afterStaleSync.overview?.revision).toBe(5)
    expect(afterStaleSync.draft?.wsUrl).toBe('ws://127.0.0.1:5005')

    const afterStaleReload = reduceQqUiState(afterStaleLoad, {
      type: 'RELOAD_HOST_BASELINE',
      overview: makeOverview({ revision: 4, wsUrl: 'ws://127.0.0.1:4004' }),
    })
    expect(afterStaleReload.overview?.revision).toBe(5)
  })

  it('clears auditionAudioBase64 on DISCARD_DRAFT and LOAD_UNAVAILABLE', () => {
    const loaded = reduceQqUiState(createInitialQqUiState(), {
      type: 'LOAD_SUCCESS',
      overview: makeOverview(),
      stickers: makeStickers(),
      surfItems: makeSurfItems(),
      peerProfiles: makePeers(),
    })
    const withAudio = reduceQqUiState(loaded, { type: 'AUDITION_READY', audioBase64: 'AAAA', durationMs: 300 })
    expect(withAudio.auditionAudioBase64).toBe('AAAA')
    expect(reduceQqUiState(withAudio, { type: 'DISCARD_DRAFT' }).auditionAudioBase64).toBeNull()
    expect(reduceQqUiState(withAudio, { type: 'LOAD_UNAVAILABLE', reason: 'UNAVAILABLE' }).auditionAudioBase64).toBeNull()
  })

  it('does not blindly increment overview revision on PANIC_SUCCESS without explicit revision', () => {
    const loaded = reduceQqUiState(createInitialQqUiState(), {
      type: 'LOAD_SUCCESS',
      overview: makeOverview({ revision: 3 }),
      stickers: makeStickers(),
      surfItems: makeSurfItems(),
      peerProfiles: makePeers(),
    })
    const locked = reduceQqUiState(loaded, { type: 'PANIC_SUCCESS', atMs: 1000 })
    expect(locked.overview?.revision).toBe(3)
    expect(locked.overview?.silentLatchActive).toBe(true)
    expect(locked.notice).toEqual({ kind: 'panic_locked' })

    const explicit = reduceQqUiState(loaded, { type: 'PANIC_SUCCESS', atMs: 1001, revision: 6 })
    expect(explicit.overview?.revision).toBe(6)
    expect(explicit.overview?.silentLatchActive).toBe(true)
  })

  it('upserts new stickers cleanly into state, updates counts, and preserves active filter', () => {
    const loaded = reduceQqUiState(createInitialQqUiState(), {
      type: 'LOAD_SUCCESS',
      overview: makeOverview({ counts: { stickersTotal: 2, peersTotal: 2, surfLogsToday: 1 } }),
      stickers: makeStickers(),
      surfItems: makeSurfItems(),
      peerProfiles: makePeers(),
    })

    // Updating an existing sticker replaces in place without bumping stickersTotal.
    const updated = reduceQqUiState(loaded, {
      type: 'UPSERT_STICKER',
      sticker: { ...makeStickers()[0]!, pinManual: true },
    })
    expect(updated.stickers).toHaveLength(2)
    expect(updated.stickers[0]?.pinManual).toBe(true)
    expect(updated.overview?.counts.stickersTotal).toBe(2)

    // Inserting a brand-new sticker while unfiltered prepends and bumps stickersTotal 2 -> 3.
    const inserted = reduceQqUiState(updated, {
      type: 'UPSERT_STICKER',
      sticker: {
        id: '3',
        caption: '新上传表情',
        tags: ['卖萌'],
        noRandom: false,
        pinManual: false,
        sizeBytes: 1200,
        usageCount: 0,
        updatedAtMs: 5000,
        previewDataUrl: SAMPLE_PNG_DATA_URL,
      },
    })
    expect(inserted.stickers.map(s => s.id)).toEqual(['3', '1', '2'])
    expect(inserted.overview?.counts.stickersTotal).toBe(3)

    // Inserting a sticker that does not match an active tag filter keeps filter intact while bumping total 3 -> 4.
    const filtered = reduceQqUiState(inserted, { type: 'SET_STICKER_FILTER', patch: { tag: '开心' } })
    const afterHiddenUpload = reduceQqUiState(filtered, {
      type: 'UPSERT_STICKER',
      sticker: {
        id: '4',
        caption: '无语猫',
        tags: ['无语'],
        noRandom: false,
        pinManual: false,
        sizeBytes: 900,
        usageCount: 0,
        updatedAtMs: 6000,
      },
    })
    expect(afterHiddenUpload.stickerFilter.tag).toBe('开心')
    expect(afterHiddenUpload.stickers.map(s => s.id)).toEqual(['3', '1', '2'])
    expect(afterHiddenUpload.overview?.counts.stickersTotal).toBe(4)
  })

  it('performs field-by-field 3-way merge across LOAD_SUCCESS, RELOAD_HOST_BASELINE, SYNC_HOST_OVERVIEW, and SYNC_LEDGER while recomputing fieldErrors', () => {
    const initialOv = makeOverview({
      revision: 3,
      wsUrl: 'ws://127.0.0.1:3001',
      autoReplyEnabled: true,
      hasOneBotToken: false,
      ttsConfig: { backend: 'edge-whale', voiceId: 'zh-CN-XiaoyiNeural', speechRate: 1, hasApiKey: false },
    })
    const loaded = reduceQqUiState(createInitialQqUiState(), {
      type: 'LOAD_SUCCESS',
      overview: initialOv,
      stickers: makeStickers(),
      surfItems: makeSurfItems(),
      peerProfiles: makePeers(),
    })

    // User edits ttsSpeechRate only (leaves wsUrl and autoReplyEnabled untouched)
    const dirty = reduceQqUiState(loaded, { type: 'PATCH_DRAFT', patch: { ttsSpeechRate: 1.25 } })

    const updatedHostOv = makeOverview({
      revision: 4,
      wsUrl: 'ws://127.0.0.1:4099',
      autoReplyEnabled: false,
      hasOneBotToken: true,
      ttsConfig: { backend: 'edge-whale', voiceId: 'zh-CN-XiaoyiNeural', speechRate: 1, hasApiKey: false },
    })

    const cases = [
      reduceQqUiState(dirty, {
        type: 'LOAD_SUCCESS',
        overview: updatedHostOv,
        stickers: makeStickers(),
        surfItems: makeSurfItems(),
        peerProfiles: makePeers(),
      }),
      reduceQqUiState(dirty, { type: 'RELOAD_HOST_BASELINE', overview: updatedHostOv }),
      reduceQqUiState(dirty, { type: 'SYNC_HOST_OVERVIEW', overview: updatedHostOv }),
      reduceQqUiState(dirty, {
        type: 'SYNC_LEDGER',
        surfItems: makeSurfItems(),
        peerProfiles: makePeers(),
        overview: updatedHostOv,
      }),
    ]

    for (const merged of cases) {
      expect(merged.baseline?.wsUrl).toBe('ws://127.0.0.1:4099')
      expect(merged.baseline?.autoReplyEnabled).toBe(false)
      expect(merged.draft?.ttsSpeechRate).toBe(1.25)
      expect(merged.draft?.wsUrl).toBe('ws://127.0.0.1:4099')
      expect(merged.draft?.autoReplyEnabled).toBe(false)
      expect(merged.draft?.oneBotTokenInput).toBe('••••••••')
      expect(merged.fieldErrors).toEqual({})
      const saveReq = buildSaveRequest(merged.overview!.revision, merged.baseline!, merged.draft!)
      expect(saveReq.expectedRevision).toBe(4)
      expect(saveReq.ttsSpeechRate).toBe(1.25)
      expect(saveReq.wsUrl).toBe('ws://127.0.0.1:4099')
      expect(saveReq.autoReplyEnabled).toBe(false)
    }

    // Recomputes fieldErrors when user-edited invalid field survives sync OR when untouched invalid host field is fixed
    const invalidDraft = reduceQqUiState(loaded, { type: 'PATCH_DRAFT', patch: { ttsSpeechRate: 2.5, clearOneBotToken: true, oneBotTokenInput: '' } })
    expect(invalidDraft.fieldErrors.ttsSpeechRate).toBe('qq.err.speech_rate')
    const afterReloadInvalid = reduceQqUiState(invalidDraft, { type: 'RELOAD_HOST_BASELINE', overview: updatedHostOv })
    expect(afterReloadInvalid.draft?.ttsSpeechRate).toBe(2.5)
    expect(afterReloadInvalid.draft?.wsUrl).toBe('ws://127.0.0.1:4099')
    expect(afterReloadInvalid.draft?.clearOneBotToken).toBe(true)
    expect(afterReloadInvalid.draft?.oneBotTokenInput).toBe('')
    expect(afterReloadInvalid.fieldErrors.ttsSpeechRate).toBe('qq.err.speech_rate')
  })
})

describe('QqCompanionPane', () => {
  it('renders unavailable, draft, saved phases, omits debug panic banner, and preserves draft on revision conflict reload', async () => {
    const zhT = createQqTranslator('zh')
    const view = render(<QqCompanionPane active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.unavailableCardTitle)).toBeTruthy() })
    view.unmount()

    const ov = makeOverview({ revision: 3 })
    const remote = makeRemote({
      getOverview: vi.fn()
        .mockResolvedValueOnce({ ok: true as const, value: ov })
        .mockResolvedValueOnce({ ok: true as const, value: { ...ov, revision: 5 } }),
      saveSettings: vi.fn(async () => ({
        ok: false as const,
        code: 'REVISION_CONFLICT' as const,
        currentRevision: 5,
        message: 'Expected revision 3, current 5',
      })),
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })
    expect(screen.queryByText(/Panic Silent|AttentionArbiter|owner_main/)).toBeNull()
    expect(zhT.login.installStageLabel('failed', '安装失败')).toBe('安装未完成')
    expect(zhT.login.installStageLabel('failed', '获取版本')).toBe('安装中断 · 获取版本')

    const wsInput = screen.getByRole('textbox', { name: zhT.wsUrlField })
    fireEvent.change(wsInput, { target: { value: 'ws://127.0.0.1:4001' } })
    expect(screen.getByText(zhT.phaseDraft)).toBeTruthy()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.saveSettingsButton })) })
    expect(screen.getByText(zhT.conflictBanner(5))).toBeTruthy()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.reloadBaselineButton })) })
    expect(wsInput).toHaveProperty('value', 'ws://127.0.0.1:4001')
    expect(screen.getByRole('status').textContent).toContain('未保存的修改已保留')
  })

  it('updates sticker pin/noRandom/delete tab counts and clears isolated social scopes', async () => {
    const zhT = createQqTranslator('zh')
    const ov = makeOverview({ revision: 3 })
    const remote = makeRemote({
      getOverview: vi.fn().mockResolvedValueOnce({ ok: true as const, value: ov }),
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    // Stickers tab: pin, noRandom, delete updates tab count 2 -> 1.
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabStickers(2) }))
    const row = screen.getByText('开心点头').closest('div')!.parentElement!
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: zhT.pinButton })) })
    expect(within(row).getByRole('button', { name: zhT.unpinButton })).toBeTruthy()

    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: zhT.allowRandomButton })) })
    expect(within(row).getByRole('button', { name: zhT.noRandomLockedButton })).toBeTruthy()

    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: zhT.deleteButton })) })
    expect(screen.getByRole('tab', { name: zhT.tabStickers(1) })).toBeTruthy()

    // Ledger tab: clear isolated scope updates tab count 2 -> 1.
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabLedger(2) }))
    const peerRow = screen.getByText(zhT.peerHeader('摸鱼群', '10****01')).closest('div')!.parentElement!
    await act(async () => { fireEvent.click(within(peerRow).getByRole('button', { name: zhT.clearScopeButton })) })
    expect(screen.getByRole('tab', { name: zhT.tabLedger(1) })).toBeTruthy()
  })

  it('surfaces rejected RPC promises on sticker and scope actions instead of silently dropping them', async () => {
    const zhT = createQqTranslator('zh')
    const remote = makeRemote({
      listStickers: vi.fn()
        .mockResolvedValueOnce({ ok: true as const, value: makeStickers() })
        .mockRejectedValueOnce(new Error('sticker list offline')),
      updateSticker: vi.fn().mockRejectedValueOnce(new Error('pin failed')),
      deleteSticker: vi.fn().mockResolvedValueOnce({ ok: false as const, code: 'NOT_FOUND' as const, message: 'Sticker not found.' }),
      clearSocialScope: vi.fn().mockRejectedValueOnce(new Error('scope clear failed')),
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    fireEvent.click(screen.getByRole('tab', { name: zhT.tabStickers(2) }))
    fireEvent.click(screen.getByRole('button', { name: '开心' }))
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('sticker list offline') })

    const row = screen.getByText('开心点头').closest('div')!.parentElement!
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: zhT.pinButton })) })
    expect(screen.getByRole('status').textContent).toContain('pin failed')

    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: zhT.deleteButton })) })
    expect(screen.getByRole('status').textContent).toContain(translateQqErrorCode('Sticker not found.', 'zh'))

    fireEvent.click(screen.getByRole('tab', { name: zhT.tabLedger(2) }))
    const peerRow = screen.getByText(zhT.peerHeader('摸鱼群', '10****01')).closest('div')!.parentElement!
    await act(async () => { fireEvent.click(within(peerRow).getByRole('button', { name: zhT.clearScopeButton })) })
    expect(screen.getByRole('status').textContent).toContain('scope clear failed')
  })

  it('pauses audition audio when hidden or draft discarded, syncs en/zh locale, and renders in both themes', async () => {
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const enT = createQqTranslator('en')
    expect(resolveQqLocale('QQ Companion')).toBe('en')
    expect(resolveQqLocale('QQ 分身')).toBe('zh')
    expect(translateQqErrorCode('FORBIDDEN_SCOPE', 'en')).toContain('group')
    expect(translateQqErrorCode('Expected revision 1, current 5', 'en')).toContain('updated elsewhere')

    document.documentElement.setAttribute('data-theme', 'light')
    const remote = makeRemote()
    const view = render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ Companion" />)
    await waitFor(() => { expect(screen.getByText(enT.phaseSaved)).toBeTruthy() })

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: enT.auditionButton })) })
    expect(view.container.querySelector('audio')).toBeTruthy()

    document.documentElement.setAttribute('data-theme', 'dark')
    view.rerender(<QqCompanionPane remote={remote} active={false} sampleTabLabel="QQ Companion" />)
    expect(pauseSpy).toHaveBeenCalled()

    view.rerender(<QqCompanionPane remote={remote} active sampleTabLabel="QQ Companion" />)
    fireEvent.change(screen.getByRole('textbox', { name: enT.wsUrlField }), { target: { value: 'ws://127.0.0.1:4002' } })
    fireEvent.click(screen.getByRole('button', { name: enT.discardDraftButton }))
    await waitFor(() => { expect(view.container.querySelector('audio')).toBeNull() })
  })

  it('preserves unsaved draft, field errors, and conflict revision across active false -> true refreshes', async () => {
    const zhT = createQqTranslator('zh')
    const ov1 = makeOverview({ revision: 3 })
    const ov2 = makeOverview({ revision: 5 })
    const remote = makeRemote({
      getOverview: vi.fn()
        .mockResolvedValueOnce({ ok: true as const, value: ov1 })
        .mockResolvedValueOnce({ ok: true as const, value: ov2 }),
      listStickers: vi.fn()
        .mockResolvedValueOnce({ ok: true as const, value: makeStickers() })
        .mockResolvedValueOnce({ ok: true as const, value: [makeStickers()[0]!] }),
      saveSettings: vi.fn(async () => ({
        ok: false as const,
        code: 'REVISION_CONFLICT' as const,
        currentRevision: 5,
        message: 'Expected revision 3, current 5',
      })),
    })

    const view = render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    const wsInput = screen.getByRole('textbox', { name: zhT.wsUrlField })
    fireEvent.change(wsInput, { target: { value: 'ws://127.0.0.1:4999' } })
    const botInput = screen.getByRole('textbox', { name: zhT.botQqField })
    fireEvent.change(botInput, { target: { value: '00001' } })
    expect(screen.getByText(zhT.phaseDraft)).toBeTruthy()
    expect(screen.getByText(translateQqErrorCode('qq.err.bot_qq', 'zh'))).toBeTruthy()

    // Trigger conflict state before hiding and re-activating tab.
    fireEvent.change(botInput, { target: { value: '12****34' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.saveSettingsButton })) })
    expect(screen.getByText(zhT.conflictBanner(5))).toBeTruthy()
    fireEvent.change(botInput, { target: { value: '00001' } })
    expect(screen.getByText(translateQqErrorCode('qq.err.bot_qq', 'zh'))).toBeTruthy()

    view.rerender(<QqCompanionPane remote={remote} active={false} sampleTabLabel="QQ 分身" />)
    view.rerender(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)

    await waitFor(() => { expect(screen.getByRole('tab', { name: zhT.tabStickers(1) })).toBeTruthy() })
    expect(screen.getByText(zhT.phaseDraft)).toBeTruthy()
    expect(wsInput).toHaveProperty('value', 'ws://127.0.0.1:4999')
    expect(screen.getByText(translateQqErrorCode('qq.err.bot_qq', 'zh'))).toBeTruthy()
    expect(screen.getByText(zhT.conflictBanner(5))).toBeTruthy()
  })

  it('surfaces partial load errors for stickers or ledger and clears notice after a clean reload', async () => {
    const zhT = createQqTranslator('zh')
    const stickerFailRemote = makeRemote({
      listStickers: vi.fn()
        .mockResolvedValueOnce({ ok: false as const, code: 'UNAVAILABLE' as const, message: 'sticker vault offline' })
        .mockResolvedValueOnce({ ok: true as const, value: makeStickers() }),
    })

    const view = render(<QqCompanionPane remote={stickerFailRemote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('sticker vault offline') })
    expect(screen.getByRole('tab', { name: zhT.tabStickers(0) })).toBeTruthy()

    view.rerender(<QqCompanionPane remote={stickerFailRemote} active={false} sampleTabLabel="QQ 分身" />)
    view.rerender(<QqCompanionPane remote={stickerFailRemote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: zhT.tabStickers(2) })).toBeTruthy() })
    expect(screen.queryByRole('status')).toBeNull()
    view.unmount()

    const ledgerFailRemote = makeRemote({
      listSurfAndSocialLedger: vi.fn()
        .mockResolvedValueOnce({ ok: false as const, code: 'UNAUTHORIZED' as const, message: 'Owner authentication required.' }),
    })
    render(<QqCompanionPane remote={ledgerFailRemote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain(translateQqErrorCode('UNAUTHORIZED', 'zh'))
    })
    expect(screen.getByRole('tab', { name: zhT.tabLedger(0) })).toBeTruthy()
  })
})

describe('QqLoginCard QR & Managed NapCat wizard', () => {
  it('renders QQ QR code image, scanned confirmation overlay, and refreshes QR on click', async () => {
    const zhT = createQqTranslator('zh')
    const scannedState = makeLoginState({
      safetyAcknowledged: true,
      napcat: { installed: true, running: true, version: '4.8.12', webuiPort: 6099, onebotPort: 3001 },
      login: { phase: 'qrcode_scanned', isLogin: false, qrDataUrl: SAMPLE_QR_SVG },
    })
    const performLoginAction = vi.fn(async (_input: QqLoginActionInput) => ({
      ok: true as const,
      value: makeLoginState({
        safetyAcknowledged: true,
        napcat: { installed: true, running: true, version: '4.8.12', webuiPort: 6099, onebotPort: 3001 },
        login: { phase: 'waiting_qrcode', isLogin: false, qrDataUrl: SAMPLE_QR_SVG },
      }),
    }))
    const remote = makeRemote({
      getLoginState: vi.fn(async () => ({ ok: true as const, value: scannedState })),
      performLoginAction,
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    const qrImg = await screen.findByAltText(zhT.login.qqQrAlt)
    expect(qrImg.getAttribute('src')).toBe(SAMPLE_QR_SVG)
    expect(screen.getByText(zhT.login.qrScannedOverlay)).toBeTruthy()
    expect(screen.getByText(zhT.login.statusScanned)).toBeTruthy()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.login.refreshQrButton })) })
    expect(performLoginAction).toHaveBeenCalledWith({ action: 'qq_qr_refresh' })
    expect(screen.getByText(zhT.login.statusWaitingQr)).toBeTruthy()
  })

  it('toggles risk-ack checkbox (ack_safety), runs one-click connect (qq_connect), and offers bundled-QQ option', async () => {
    const zhT = createQqTranslator('zh')
    const initialState = makeLoginState({
      safetyAcknowledged: false,
      qq: { installed: false, running: false },
      napcat: { installed: false, running: false },
    })
    const ackedState = makeLoginState({
      safetyAcknowledged: true,
      qq: { installed: false, running: false },
      napcat: { installed: false, running: false },
    })
    const qrReadyState = makeLoginState({
      safetyAcknowledged: true,
      qq: { installed: false, running: false },
      napcat: { installed: true, running: true, version: '4.8.12' },
      login: { phase: 'waiting_qrcode', qrDataUrl: SAMPLE_QR_SVG },
    })
    const performLoginAction = vi.fn(async (input: QqLoginActionInput) => {
      if (input.action === 'ack_safety') return { ok: true as const, value: ackedState }
      return { ok: true as const, value: qrReadyState }
    })
    const remote = makeRemote({
      getLoginState: vi.fn(async () => ({ ok: true as const, value: initialState })),
      performLoginAction,
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    const ackCheckbox = await screen.findByRole('checkbox', { name: zhT.login.safetyAckLabel })
    expect(ackCheckbox).toHaveProperty('checked', false)

    // Before confirming alt account, primary connect CTA and bundled download CTA MUST be disabled (honest affordance).
    const connectBtn = screen.getByRole('button', { name: zhT.login.installAndScanButton })
    const bundledBtn = screen.getByRole('button', { name: zhT.login.downloadBundledQqButton })
    expect(connectBtn).toHaveProperty('disabled', true)
    expect(bundledBtn).toHaveProperty('disabled', true)
    expect(screen.getByText(zhT.login.qrPlaceholderNeedAck)).toBeTruthy()
    expect(screen.getByText(zhT.login.qrPlaceholderNeedAck).closest('[data-has-qr]')?.getAttribute('data-has-qr')).toBe('false')

    await act(async () => { fireEvent.click(ackCheckbox) })
    expect(performLoginAction).toHaveBeenCalledWith({ action: 'ack_safety', acknowledged: true })
    expect(ackCheckbox).toHaveProperty('checked', true)
    expect(connectBtn).toHaveProperty('disabled', false)
    expect(bundledBtn).toHaveProperty('disabled', false)

    await act(async () => { fireEvent.click(connectBtn) })
    expect(performLoginAction).toHaveBeenCalledWith({ action: 'qq_connect' })
    const qrImg = screen.getByAltText(zhT.login.qqQrAlt)
    expect(qrImg).toBeTruthy()
    expect(qrImg.closest('[data-has-qr]')?.getAttribute('data-has-qr')).toBe('true')
  })

  it('displays NapCat install progress bar, cancel button (qq_install_cancel), and qq-running kill button (qq_kill_and_start)', async () => {
    const zhT = createQqTranslator('zh')
    const installingState = makeLoginState({
      safetyAcknowledged: true,
      napcat: {
        installed: false,
        running: false,
        lastErrorCode: 'qq-running',
        lastError: 'QQ.exe is running',
      },
      installJob: {
        state: 'running',
        stage: 'downloading NapCat.Shell.zip',
        percent: 64,
        log: '[step 1] mirror selected\n[step 2] 64%',
      },
    })
    const afterCancel = makeLoginState({
      safetyAcknowledged: true,
      napcat: {
        installed: true,
        running: false,
        lastErrorCode: 'qq-running',
        lastError: 'QQ.exe is running',
      },
      installJob: { state: 'cancelled', stage: '', percent: 0, log: '' },
    })
    const afterKill = makeLoginState({
      safetyAcknowledged: true,
      napcat: { installed: true, running: true, version: '4.8.12', lastErrorCode: '', lastError: '' },
      login: { phase: 'waiting_qrcode', qrDataUrl: SAMPLE_QR_SVG },
    })
    const performLoginAction = vi.fn(async (input: QqLoginActionInput) => {
      if (input.action === 'qq_install_cancel') return { ok: true as const, value: afterCancel }
      if (input.action === 'qq_kill_and_start') return { ok: true as const, value: afterKill }
      return { ok: true as const, value: installingState }
    })
    const remote = makeRemote({
      getLoginState: vi.fn(async () => ({ ok: true as const, value: installingState })),
      performLoginAction,
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    const progress = await screen.findByRole('progressbar', { name: zhT.login.installProgressAria })
    expect(progress.getAttribute('aria-valuenow')).toBe('64')
    expect(screen.getByText('64%')).toBeTruthy()
    expect(screen.getByText(zhT.login.installLogSummary)).toBeTruthy()
    expect(screen.getByText(zhT.login.qqRunningTitle)).toBeTruthy()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.login.cancelInstallButton })) })
    expect(performLoginAction).toHaveBeenCalledWith({ action: 'qq_install_cancel' })

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.login.killQqAndContinueButton })) })
    expect(performLoginAction).toHaveBeenCalledWith({ action: 'qq_kill_and_start' })
    expect(screen.queryByText(zhT.login.qqRunningTitle)).toBeNull()
  })

  it('invokes quick-login (qq_quick_login) and external NapCat mode switch (qq_set_mode)', async () => {
    const zhT = createQqTranslator('zh')
    const quickState = makeLoginState({
      safetyAcknowledged: true,
      napcat: { installed: true, running: true, version: '4.8.12' },
      login: {
        phase: 'idle',
        quickList: [{ uin: '12345678', maskedUin: '12****78', nickname: '小鱼分身' }],
      },
    })
    const performLoginAction = vi.fn(async (_input: QqLoginActionInput) => ({
      ok: true as const,
      value: quickState,
    }))
    const remote = makeRemote({
      getLoginState: vi.fn(async () => ({ ok: true as const, value: quickState })),
      performLoginAction,
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    expect(await screen.findByText('小鱼分身')).toBeTruthy()
    expect(screen.getByText('12****78')).toBeTruthy()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.login.quickLoginButton })) })
    expect(performLoginAction).toHaveBeenCalledWith({ action: 'qq_quick_login', uin: '12345678' })

    // External NapCat disclosure allows switching to external mode with webuiUrl.
    const webuiInput = screen.getByRole('textbox', { name: zhT.login.externalWebuiUrlField })
    fireEvent.change(webuiInput, { target: { value: 'http://127.0.0.1:7099' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.login.useExternalButton })) })
    expect(performLoginAction).toHaveBeenCalledWith({
      action: 'qq_set_mode',
      mode: 'external',
      webuiUrl: 'http://127.0.0.1:7099',
    })
  })

  it('supports Bilibili QR login (bili_qr_start), QR rendering, and logout (bili_logout) inside the Bilibili surf area', async () => {
    const zhT = createQqTranslator('zh')
    const guestState = makeLoginState({ safetyAcknowledged: true })
    const qrState = makeLoginState({
      safetyAcknowledged: true,
      bili: {
        loggedIn: false,
        maskedUid: '',
        uname: '',
        phase: 'waiting',
        qrDataUrl: SAMPLE_QR_SVG,
        qrKey: 'bili-key-1',
        error: '',
      },
    })
    const loggedInState = makeLoginState({
      safetyAcknowledged: true,
      bili: {
        loggedIn: true,
        maskedUid: '98****21',
        uname: '摸鱼UP',
        phase: 'ok',
        qrDataUrl: '',
        qrKey: '',
        error: '',
      },
    })
    const performLoginAction = vi.fn(async (input: QqLoginActionInput) => {
      if (input.action === 'bili_qr_start') return { ok: true as const, value: qrState }
      if (input.action === 'bili_logout') return { ok: true as const, value: guestState }
      return { ok: true as const, value: loggedInState }
    })
    const remote = makeRemote({
      getLoginState: vi.fn(async () => ({ ok: true as const, value: guestState })),
      performLoginAction,
    })

    const view = render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })
    // First-screen QQ login tab stays calm without a separate Bilibili QR card or cross-tab surf clutter.
    expect(screen.queryByRole('button', { name: zhT.login.biliStartQrButton })).toBeNull()
    expect(screen.queryByRole('button', { name: zhT.login.manageBiliLink })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /^动态与群友/u }))

    const startBtn = await screen.findByRole('button', { name: zhT.login.biliStartQrButton })
    await act(async () => { fireEvent.click(startBtn) })
    expect(performLoginAction).toHaveBeenCalledWith({ action: 'bili_qr_start' })
    const biliImg = await screen.findByAltText(zhT.login.biliQrAlt)
    expect(biliImg.getAttribute('src')).toBe(SAMPLE_QR_SVG)
    expect(screen.getByText(zhT.login.biliPhaseWaiting)).toBeTruthy()
    view.unmount()

    // Now render logged-in Bilibili state and verify logout inside ledger tab.
    const loggedInRemote = makeRemote({
      getLoginState: vi.fn(async () => ({ ok: true as const, value: loggedInState })),
      performLoginAction,
    })
    render(<QqCompanionPane remote={loggedInRemote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: /^动态与群友/u }))
    expect(await screen.findByText(zhT.login.biliLoggedInSummary('摸鱼UP', '98****21'))).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.login.biliLogoutButton })) })
    expect(performLoginAction).toHaveBeenCalledWith({ action: 'bili_logout' })
    expect(screen.getByRole('button', { name: zhT.login.biliStartQrButton })).toBeTruthy()
  })

  it('auto-polls qq_poll and reloads overview when QQ login transitions to isLogin: true', async () => {
    vi.useFakeTimers()
    try {
      const zhT = createQqTranslator('zh')
      const ovBefore = makeOverview({
        revision: 3,
        gatewayStatus: 'disconnected',
        wsUrl: 'ws://127.0.0.1:3001',
        maskedBotQq: '',
      })
      const ovAfter = makeOverview({
        revision: 4,
        gatewayStatus: 'connected',
        wsUrl: 'ws://127.0.0.1:3099',
        maskedBotQq: '88****99',
      })
      const waitingState = makeLoginState({
        safetyAcknowledged: true,
        napcat: { installed: true, running: true, version: '4.8.12', onebotPort: 3099 },
        login: { phase: 'waiting_qrcode', isLogin: false, qrDataUrl: SAMPLE_QR_SVG },
      })
      const readyState = makeLoginState({
        safetyAcknowledged: true,
        napcat: { installed: true, running: true, version: '4.8.12', onebotPort: 3099 },
        login: { phase: 'ready', isLogin: true, qrDataUrl: '', maskedUin: '88****99', nickname: '阿文分身' },
      })
      const getOverview = vi.fn()
        .mockResolvedValueOnce({ ok: true as const, value: ovBefore })
        .mockResolvedValueOnce({ ok: true as const, value: ovAfter })
      const performLoginAction = vi.fn(async (_input: QqLoginActionInput) => ({
        ok: true as const,
        value: readyState,
      }))
      const remote = makeRemote({
        getOverview,
        getLoginState: vi.fn(async () => ({ ok: true as const, value: waitingState })),
        performLoginAction,
      })

      render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
      await act(async () => { await Promise.resolve() })
      expect(screen.getByAltText(zhT.login.qqQrAlt)).toBeTruthy()
      expect(getOverview).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500)
      })
      expect(performLoginAction).toHaveBeenCalledWith({ action: 'qq_poll' })
      expect(getOverview).toHaveBeenCalledTimes(2)
      expect(screen.getByText(zhT.login.loggedInSummary('阿文分身', '88****99'))).toBeTruthy()
      expect(screen.getByRole('textbox', { name: zhT.wsUrlField })).toHaveProperty('value', 'ws://127.0.0.1:3099')
      expect(screen.getByRole('textbox', { name: zhT.botQqField })).toHaveProperty('value', '88****99')
    } finally {
      vi.useRealTimers()
    }
  })

  it('surfaces localized SAFETY_REQUIRED error, auto-polls install & Bilibili QR, and supports English copy', async () => {
    vi.useFakeTimers()
    try {
      const enT = createQqTranslator('en')
      const installingWithBiliQr = makeLoginState({
        safetyAcknowledged: false,
        installJob: { state: 'running', stage: 'extracting', percent: 40, log: '' },
        bili: {
          loggedIn: false,
          maskedUid: '',
          uname: '',
          phase: 'waiting',
          qrDataUrl: SAMPLE_QR_SVG,
          qrKey: 'bili-poll-key',
          error: '',
        },
      })
      const installDoneState = makeLoginState({
        safetyAcknowledged: false,
        napcat: { installed: true, running: false, version: '4.8.12' },
        installJob: { state: 'done', stage: 'done', percent: 100, log: '' },
        bili: {
          loggedIn: false,
          maskedUid: '',
          uname: '',
          phase: 'waiting',
          qrDataUrl: SAMPLE_QR_SVG,
          qrKey: 'bili-poll-key',
          error: '',
        },
      })
      const biliOkState = makeLoginState({
        safetyAcknowledged: false,
        napcat: { installed: true, running: false, version: '4.8.12' },
        installJob: { state: 'done', stage: 'done', percent: 100, log: '' },
        bili: {
          loggedIn: true,
          maskedUid: '11****22',
          uname: 'EnUser',
          phase: 'ok',
          qrDataUrl: '',
          qrKey: '',
          error: '',
        },
      })
      const getLoginState = vi.fn()
        .mockResolvedValueOnce({ ok: true as const, value: installingWithBiliQr })
        .mockResolvedValueOnce({ ok: true as const, value: installDoneState })
      const performLoginAction = vi.fn(async (input: QqLoginActionInput) => {
        if (input.action === 'bili_qr_poll') return { ok: true as const, value: biliOkState }
        return {
          ok: false as const,
          code: 'SAFETY_REQUIRED' as const,
          message: 'Safety acknowledgement required.',
        }
      })
      const remote = makeRemote({ getLoginState, performLoginAction })

      render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ Companion" />)
      await act(async () => { await Promise.resolve() })
      expect(screen.getByText('40%')).toBeTruthy()

      // Install poll ticks at 1500ms and advances state to installed.
      await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
      expect(getLoginState).toHaveBeenCalledTimes(2)

      // Bilibili poll ticks at 2500ms with qrKey and transitions to logged-in (surfaced on Activity & Friends tab, not gateway).
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      expect(performLoginAction).toHaveBeenCalledWith({ action: 'bili_qr_poll', qrKey: 'bili-poll-key' })
      expect(screen.queryByText(enT.login.biliInlineStatus(true, 'EnUser'))).toBeNull()

      // Start Bridge & Scan stays honestly disabled while safety ack is unchecked.
      const startBtn = screen.getByRole('button', { name: enT.login.startAndScanButton })
      expect(startBtn).toHaveProperty('disabled', true)
      expect(screen.getByText(enT.login.qrPlaceholderNeedAck)).toBeTruthy()

      // If Host still returns SAFETY_REQUIRED (e.g. via ack toggle race or direct action), localized alert renders.
      await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: enT.login.safetyAckLabel })) })
      expect(screen.getByRole('alert').textContent).toContain(translateQqErrorCode('SAFETY_REQUIRED', 'en'))

      // Switching to Activity & Friends displays the full Bilibili account summary.
      fireEvent.click(screen.getByRole('tab', { name: /^Activity & Friends/u }))
      expect(screen.getByText(enT.login.biliLoggedInSummary('EnUser', '11****22'))).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('syncs Host revision after ack_safety and qq_set_mode so saving gateway/voice settings avoids REVISION_CONFLICT', async () => {
    const zhT = createQqTranslator('zh')
    let hostRevision = 3
    let currentWsUrl = 'ws://127.0.0.1:3001'
    let loginSnapshot = makeLoginState({
      safetyAcknowledged: false,
      mode: 'managed',
      napcat: { installed: true, running: false },
    })

    const getOverview = vi.fn(async () => ({
      ok: true as const,
      value: makeOverview({ revision: hostRevision, wsUrl: currentWsUrl }),
    }))
    const performLoginAction = vi.fn(async (input: QqLoginActionInput) => {
      if (input.action === 'ack_safety') {
        hostRevision += 1
        loginSnapshot = makeLoginState({
          safetyAcknowledged: input.acknowledged !== false,
          mode: loginSnapshot.mode,
          napcat: loginSnapshot.napcat,
        })
      } else if (input.action === 'qq_set_mode') {
        hostRevision += 1
        loginSnapshot = makeLoginState({
          safetyAcknowledged: loginSnapshot.safetyAcknowledged,
          mode: input.mode ?? loginSnapshot.mode,
          napcat: {
            ...loginSnapshot.napcat,
            webuiUrl: input.webuiUrl ?? loginSnapshot.napcat.webuiUrl,
          },
        })
      }
      return { ok: true as const, value: loginSnapshot }
    })
    const saveSettings = vi.fn(async (input: QqSettingsSaveRequest) => {
      if (input.expectedRevision !== hostRevision) {
        return {
          ok: false as const,
          code: 'REVISION_CONFLICT' as const,
          currentRevision: hostRevision,
          message: `Expected revision ${input.expectedRevision}, current ${hostRevision}`,
        }
      }
      hostRevision += 1
      if (input.wsUrl !== undefined) currentWsUrl = input.wsUrl
      return {
        ok: true as const,
        value: makeOverview({ revision: hostRevision, wsUrl: currentWsUrl }),
      }
    })
    const remote = makeRemote({
      getOverview,
      getLoginState: vi.fn(async () => ({ ok: true as const, value: loginSnapshot })),
      performLoginAction,
      saveSettings,
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })
    expect(getOverview).toHaveBeenCalledTimes(1)

    // Edit gateway draft, then check risk-ack (ack_safety bumps Host revision 3 -> 4).
    const wsInput = screen.getByRole('textbox', { name: zhT.wsUrlField })
    fireEvent.change(wsInput, { target: { value: 'ws://127.0.0.1:4101' } })
    expect(screen.getByText(zhT.phaseDraft)).toBeTruthy()

    const ackCheckbox = await screen.findByRole('checkbox', { name: zhT.login.safetyAckLabel })
    await act(async () => { fireEvent.click(ackCheckbox) })
    await waitFor(() => { expect(getOverview).toHaveBeenCalledTimes(2) })
    expect(wsInput).toHaveProperty('value', 'ws://127.0.0.1:4101')

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.saveSettingsButton })) })
    expect(saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({
      expectedRevision: 4,
      wsUrl: 'ws://127.0.0.1:4101',
    }))
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    // Edit gateway draft again, then apply external NapCat mode (qq_set_mode bumps Host revision 5 -> 6).
    fireEvent.change(wsInput, { target: { value: 'ws://127.0.0.1:4202' } })
    const webuiInput = screen.getByRole('textbox', { name: zhT.login.externalWebuiUrlField })
    fireEvent.change(webuiInput, { target: { value: 'http://127.0.0.1:7099' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.login.useExternalButton })) })
    await waitFor(() => { expect(getOverview).toHaveBeenCalledTimes(3) })
    expect(wsInput).toHaveProperty('value', 'ws://127.0.0.1:4202')

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.saveSettingsButton })) })
    expect(saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({
      expectedRevision: 6,
      wsUrl: 'ws://127.0.0.1:4202',
    }))
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })
    expect(screen.queryByRole('button', { name: zhT.reloadBaselineButton })).toBeNull()
  })

  it('forwards trimmed mirrorBase in qq_connect when non-empty and omits it when blank', async () => {
    const zhT = createQqTranslator('zh')
    const uninstalledState = makeLoginState({
      safetyAcknowledged: true,
      mode: 'managed',
      qq: { installed: false, running: false },
      napcat: { installed: false, running: false },
    })
    const performLoginAction = vi.fn(async (_input: QqLoginActionInput) => ({
      ok: true as const,
      value: uninstalledState,
    }))
    const remote = makeRemote({
      getLoginState: vi.fn(async () => ({ ok: true as const, value: uninstalledState })),
      performLoginAction,
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    const mirrorInput = await screen.findByRole('textbox', { name: zhT.login.mirrorBaseField })
    fireEvent.change(mirrorInput, { target: { value: '  https://gh-proxy.example.com/  ' } })

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.login.installAndScanButton })) })
    expect(performLoginAction).toHaveBeenLastCalledWith({
      action: 'qq_connect',
      mirrorBase: 'https://gh-proxy.example.com/',
    })

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.login.downloadBundledQqButton })) })
    expect(performLoginAction).toHaveBeenLastCalledWith({
      action: 'qq_connect',
      asset: 'node',
      mirrorBase: 'https://gh-proxy.example.com/',
    })

    // Clearing to whitespace-only omits mirrorBase from qq_connect payload.
    fireEvent.change(mirrorInput, { target: { value: '   ' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.login.installAndScanButton })) })
    expect(performLoginAction).toHaveBeenLastCalledWith({ action: 'qq_connect' })
  })

  it('P0-3C: omits unchanged activeDeliveryTarget in buildSaveRequest, syncs untouched target on LOAD_SUCCESS, and refreshes on avenlo:panic-toggle', async () => {
    const zhT = createQqTranslator('zh')
    const silentBase = draftFromOverview(makeOverview({ activeDeliveryTarget: 'silent', silentLatchActive: true }))

    // Editing an unrelated field (wsUrl) while activeDeliveryTarget is untouched MUST omit activeDeliveryTarget.
    const unchangedReq = buildSaveRequest(3, silentBase, { ...silentBase, wsUrl: 'ws://127.0.0.1:4111' })
    expect(unchangedReq.activeDeliveryTarget).toBeUndefined()
    expect('activeDeliveryTarget' in unchangedReq).toBe(false)

    // Explicitly changing activeDeliveryTarget includes it in the save payload.
    const changedReq = buildSaveRequest(3, silentBase, { ...silentBase, activeDeliveryTarget: 'qq_owner_dm' })
    expect(changedReq.activeDeliveryTarget).toBe('qq_owner_dm')

    // On LOAD_SUCCESS with a dirty draft on wsUrl only, draft.activeDeliveryTarget syncs from host.
    const initialLoaded = reduceQqUiState(createInitialQqUiState(), {
      type: 'LOAD_SUCCESS',
      overview: makeOverview({ revision: 3, activeDeliveryTarget: 'silent', silentLatchActive: true }),
      stickers: [],
      surfItems: [],
      peerProfiles: [],
    })
    const editedWs = reduceQqUiState(initialLoaded, {
      type: 'PATCH_DRAFT',
      patch: { wsUrl: 'ws://127.0.0.1:4222' },
    })
    const syncedUntouched = reduceQqUiState(editedWs, {
      type: 'LOAD_SUCCESS',
      overview: makeOverview({ revision: 4, activeDeliveryTarget: 'qq_owner_dm', silentLatchActive: false }),
      stickers: [],
      surfItems: [],
      peerProfiles: [],
    })
    expect(syncedUntouched.draft?.wsUrl).toBe('ws://127.0.0.1:4222')
    expect(syncedUntouched.draft?.activeDeliveryTarget).toBe('qq_owner_dm')

    // If user explicitly changed activeDeliveryTarget, LOAD_SUCCESS preserves the user's explicit selection.
    const editedTarget = reduceQqUiState(initialLoaded, {
      type: 'PATCH_DRAFT',
      patch: { activeDeliveryTarget: 'desktop_pet' },
    })
    const preservedExplicit = reduceQqUiState(editedTarget, {
      type: 'LOAD_SUCCESS',
      overview: makeOverview({ revision: 4, activeDeliveryTarget: 'qq_owner_dm', silentLatchActive: false }),
      stickers: [],
      surfItems: [],
      peerProfiles: [],
    })
    expect(preservedExplicit.draft?.activeDeliveryTarget).toBe('desktop_pet')

    // QqCompanionPane subscribes to avenlo:panic-toggle and refreshes host overview.
    const silentOv = makeOverview({ revision: 3, activeDeliveryTarget: 'silent', silentLatchActive: true })
    const resumedOv = makeOverview({ revision: 4, activeDeliveryTarget: 'qq_owner_dm', silentLatchActive: false })
    const getOverview = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: silentOv })
      .mockResolvedValueOnce({ ok: true as const, value: resumedOv })
    const remote = makeRemote({ getOverview })
    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.latchLockedTag)).toBeTruthy() })

    await act(async () => {
      window.dispatchEvent(new CustomEvent(PANIC_TOGGLE_EVENT, { detail: { muted: false } }))
    })
    await waitFor(() => { expect(getOverview).toHaveBeenCalledTimes(2) })
    await waitFor(() => { expect(screen.getByText(zhT.latchRoutingTag)).toBeTruthy() })
  })

  it('invokes qq_switch_account (not qq_connect), guards duplicate switch clicks, and syncs overview on logout transition', async () => {
    const zhT = createQqTranslator('zh')
    const loggedInState = makeLoginState({
      safetyAcknowledged: true,
      napcat: { installed: true, running: true, version: '4.18.42', onebotPort: 3001 },
      login: { phase: 'ready', isLogin: true, maskedUin: '88****99', nickname: '阿文分身' },
    })
    const switchedQrState = makeLoginState({
      safetyAcknowledged: true,
      napcat: { installed: true, running: true, version: '4.18.42', onebotPort: 3001 },
      login: { phase: 'waiting_qrcode', isLogin: false, qrDataUrl: SAMPLE_QR_SVG },
    })
    let resolveSwitch!: (value: { ok: true; value: QqLoginStateSnapshot }) => void
    const performLoginAction = vi.fn(() => new Promise<{ ok: true; value: QqLoginStateSnapshot }>((resolve) => {
      resolveSwitch = resolve
    }))
    const getOverview = vi.fn(async () => ({ ok: true as const, value: makeOverview() }))
    const remote = makeRemote({
      getOverview,
      getLoginState: vi.fn(async () => ({ ok: true as const, value: loggedInState })),
      performLoginAction,
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    const switchBtn = await screen.findByRole('button', { name: zhT.login.switchAccountButton })
    expect(getOverview).toHaveBeenCalledTimes(1)

    // Rapid double-click while RPC is pending MUST only invoke qq_switch_account once.
    fireEvent.click(switchBtn)
    fireEvent.click(switchBtn)
    expect(performLoginAction).toHaveBeenCalledTimes(1)
    expect(performLoginAction).toHaveBeenCalledWith({ action: 'qq_switch_account' })
    expect(switchBtn).toHaveProperty('disabled', true)

    await act(async () => {
      resolveSwitch({ ok: true, value: switchedQrState })
      await Promise.resolve()
    })
    expect(await screen.findByAltText(zhT.login.qqQrAlt)).toBeTruthy()
    await waitFor(() => { expect(getOverview).toHaveBeenCalledTimes(2) })
  })

  it('hydrates napcat.mirrorBase, resets via clearMirrorBase: true, and clears plaintext webuiToken after save', async () => {
    const zhT = createQqTranslator('zh')
    const hydratedState = makeLoginState({
      safetyAcknowledged: true,
      mode: 'managed',
      napcat: {
        installed: true,
        running: false,
        mirrorBase: 'https://ghproxy.net/',
        webuiUrl: 'http://127.0.0.1:6099',
        hasWebuiToken: true,
      },
    })
    const clearedMirrorState = makeLoginState({
      safetyAcknowledged: true,
      mode: 'external',
      napcat: {
        installed: true,
        running: false,
        mirrorBase: '',
        webuiUrl: 'http://127.0.0.1:7099',
        hasWebuiToken: true,
      },
    })
    const performLoginAction = vi.fn(async (input: QqLoginActionInput) => {
      if (input.clearMirrorBase) {
        return { ok: true as const, value: { ...hydratedState, napcat: { ...hydratedState.napcat, mirrorBase: '' } } }
      }
      return { ok: true as const, value: clearedMirrorState }
    })
    const remote = makeRemote({
      getLoginState: vi.fn(async () => ({ ok: true as const, value: hydratedState })),
      performLoginAction,
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    const mirrorInput = await screen.findByRole('textbox', { name: zhT.login.mirrorBaseField })
    await waitFor(() => { expect(mirrorInput).toHaveProperty('value', 'https://ghproxy.net/') })

    // Enter plaintext webuiToken and save external mode -> plaintext token MUST clear from input immediately after save.
    const webuiUrlInput = screen.getByRole('textbox', { name: zhT.login.externalWebuiUrlField })
    const webuiTokenInput = screen.getByLabelText(zhT.login.externalWebuiTokenField)
    fireEvent.change(webuiUrlInput, { target: { value: 'http://127.0.0.1:7099' } })
    fireEvent.change(webuiTokenInput, { target: { value: 'plain-secret-token' } })
    fireEvent.change(mirrorInput, { target: { value: '' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.login.useExternalButton })) })

    expect(performLoginAction).toHaveBeenCalledWith({
      action: 'qq_set_mode',
      mode: 'external',
      webuiUrl: 'http://127.0.0.1:7099',
      webuiToken: 'plain-secret-token',
      clearMirrorBase: true,
    })
    expect(webuiTokenInput).toHaveProperty('value', '')
    expect(mirrorInput).toHaveProperty('value', '')

    // Test dedicated reset button when a custom mirrorBase is hydrated.
    cleanup()
    const resetAction = vi.fn(async () => ({
      ok: true as const,
      value: { ...hydratedState, napcat: { ...hydratedState.napcat, mirrorBase: '' } },
    }))
    render(
      <QqCompanionPane
        remote={makeRemote({
          getLoginState: vi.fn(async () => ({ ok: true as const, value: hydratedState })),
          performLoginAction: resetAction,
        })}
        active
        sampleTabLabel="QQ 分身"
      />,
    )
    const resetBtn = await screen.findByRole('button', { name: zhT.login.resetMirrorButton })
    await act(async () => { fireEvent.click(resetBtn) })
    expect(resetAction).toHaveBeenCalledWith({ action: 'qq_set_mode', clearMirrorBase: true })
    expect(screen.getByRole('textbox', { name: zhT.login.mirrorBaseField })).toHaveProperty('value', '')
  })

  it('keeps advanced <details> open after fixing a typo (auto-expand without snapping shut) and scopes voice errors to Voice section', async () => {
    const zhT = createQqTranslator('zh')
    const remote = makeRemote({
      saveSettings: vi.fn(async () => ({
        ok: false as const,
        code: 'VALIDATION_ERROR' as const,
        message: 'Validation failed.',
        fieldErrors: { ttsSpeechRate: 'Speech rate out of bounds.' },
      })),
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    const details = screen.getByText(zhT.advancedSettingsSummary('managed')).closest('details')!
    expect(details).toBeTruthy()
    expect(details.open).toBe(false)

    // Invalid wsUrl auto-expands advanced <details>.
    const wsInput = screen.getByRole('textbox', { name: zhT.wsUrlField })
    fireEvent.change(wsInput, { target: { value: 'http://bad-scheme' } })
    await waitFor(() => { expect(details.open).toBe(true) })

    // Fixing the typo MUST keep <details> open so editing does not snap shut mid-keystroke.
    fireEvent.change(wsInput, { target: { value: 'ws://127.0.0.1:3002' } })
    expect(details.open).toBe(true)

    // Voice validation error (client-side voiceId & server-side ttsSpeechRate) renders strictly inside Voice section.
    const deliveryGroup = screen.getByRole('group', { name: zhT.deliverySectionTitle })
    const voiceGroup = screen.getByRole('group', { name: zhT.voiceCardTitle })
    const voiceInput = within(voiceGroup).getByRole('textbox', { name: zhT.voiceIdField })

    fireEvent.change(voiceInput, { target: { value: '   ' } })
    const voiceIdErrText = translateQqErrorCode('qq.err.voice_id', 'zh')
    expect(within(voiceGroup).getByText(voiceIdErrText)).toBeTruthy()
    expect(within(deliveryGroup).queryByText(voiceIdErrText)).toBeNull()

    fireEvent.change(voiceInput, { target: { value: 'zh-CN-XiaoyiNeural' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.saveSettingsButton })) })
    const rateErrText = translateQqErrorCode('Speech rate out of bounds.', 'zh')
    expect(within(voiceGroup).getByText(rateErrText)).toBeTruthy()
    expect(within(deliveryGroup).queryByText(rateErrText)).toBeNull()
  })

  it('prevents slow loadQqWorkspaceSnapshot from rolling back a newer saved overview.revision', async () => {
    const zhT = createQqTranslator('zh')
    const rev3 = makeOverview({ revision: 3, wsUrl: 'ws://127.0.0.1:3001' })
    const rev4 = makeOverview({ revision: 4, wsUrl: 'ws://127.0.0.1:4444' })
    let resolveSlowOverview!: (value: { ok: true; value: QqCompanionUiOverview }) => void
    const getOverview = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: rev3 })
      .mockImplementationOnce(() => new Promise<{ ok: true; value: QqCompanionUiOverview }>((resolve) => {
        resolveSlowOverview = resolve
      }))
    const saveSettings = vi.fn(async () => ({ ok: true as const, value: rev4 }))
    const remote = makeRemote({ getOverview, saveSettings })

    const view = render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    // Re-activating starts a slow loadQqWorkspaceSnapshot that will return stale revision 3.
    view.rerender(<QqCompanionPane remote={remote} active={false} sampleTabLabel="QQ 分身" />)
    view.rerender(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)

    // Before the slow reload completes, user edits and saves -> host advances to revision 4.
    const wsInput = screen.getByRole('textbox', { name: zhT.wsUrlField })
    fireEvent.change(wsInput, { target: { value: 'ws://127.0.0.1:4444' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhT.saveSettingsButton })) })
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })
    expect(wsInput).toHaveProperty('value', 'ws://127.0.0.1:4444')

    // Now the stale revision 3 reload settles -> MUST NOT roll back wsUrl to 3001.
    await act(async () => {
      resolveSlowOverview({ ok: true, value: rev3 })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(wsInput).toHaveProperty('value', 'ws://127.0.0.1:4444')
    expect(screen.getByText(zhT.phaseSaved)).toBeTruthy()
  })

  it('enforces per-action in-flight locks on Audition, Sticker Delete, and Clear Social Scope', async () => {
    const zhT = createQqTranslator('zh')
    let resolveAudition!: (value: { ok: true; value: { durationMs: number; mimeType: 'audio/wav'; audioBase64: string } }) => void
    let resolveDelete!: (value: { ok: true; value: { deletedId: string } }) => void
    let resolveClear!: (value: { ok: true; value: { clearedScopeKey: string; remainingPeers: number } }) => void

    const auditionVoice = vi.fn(() => new Promise<{
      ok: true
      value: { durationMs: number; mimeType: 'audio/wav'; audioBase64: string }
    }>((resolve) => { resolveAudition = resolve }))
    const deleteSticker = vi.fn(() => new Promise<{ ok: true; value: { deletedId: string } }>((resolve) => {
      resolveDelete = resolve
    }))
    const clearSocialScope = vi.fn(() => new Promise<{
      ok: true
      value: { clearedScopeKey: string; remainingPeers: number }
    }>((resolve) => { resolveClear = resolve }))
    const remote = makeRemote({ auditionVoice, deleteSticker, clearSocialScope })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    // Rapid double-click on Audition fires only once.
    const auditionBtn = screen.getByRole('button', { name: zhT.auditionButton })
    fireEvent.click(auditionBtn)
    fireEvent.click(auditionBtn)
    expect(auditionVoice).toHaveBeenCalledTimes(1)
    expect(auditionBtn).toHaveProperty('disabled', true)
    await act(async () => {
      resolveAudition({ ok: true, value: { durationMs: 300, mimeType: 'audio/wav', audioBase64: 'UklGRg==' } })
      await Promise.resolve()
    })
    expect(auditionBtn).toHaveProperty('disabled', false)

    // Rapid double-click on Delete Sticker fires only once and disables that row's controls.
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabStickers(2) }))
    const row = screen.getByText('开心点头').closest('div')!.parentElement!
    const delBtn = within(row).getByRole('button', { name: zhT.deleteButton })
    fireEvent.click(delBtn)
    fireEvent.click(delBtn)
    expect(deleteSticker).toHaveBeenCalledTimes(1)
    expect(delBtn).toHaveProperty('disabled', true)
    expect(within(row).getByRole('button', { name: zhT.pinButton })).toHaveProperty('disabled', true)
    await act(async () => {
      resolveDelete({ ok: true, value: { deletedId: '1' } })
      await Promise.resolve()
    })
    expect(screen.getByRole('tab', { name: zhT.tabStickers(1) })).toBeTruthy()

    // Rapid double-click on Clear Social Scope fires only once.
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabLedger(2) }))
    const peerRow = screen.getByText(zhT.peerHeader('摸鱼群', '10****01')).closest('div')!.parentElement!
    const clearBtn = within(peerRow).getByRole('button', { name: zhT.clearScopeButton })
    fireEvent.click(clearBtn)
    fireEvent.click(clearBtn)
    expect(clearSocialScope).toHaveBeenCalledTimes(1)
    expect(clearBtn).toHaveProperty('disabled', true)
    await act(async () => {
      resolveClear({ ok: true, value: { clearedScopeKey: 'social_group:1001', remainingPeers: 1 } })
      await Promise.resolve()
    })
    expect(screen.getByRole('tab', { name: zhT.tabLedger(1) })).toBeTruthy()
  })

  it('stops polling with bounded backoff after repeated !res.ok errors and detects disconnects via logged-in heartbeat', async () => {
    vi.useFakeTimers()
    try {
      const zhT = createQqTranslator('zh')
      const waitingState = makeLoginState({
        safetyAcknowledged: true,
        napcat: { installed: true, running: true },
        login: { phase: 'waiting_qrcode', isLogin: false, qrDataUrl: SAMPLE_QR_SVG },
      })
      const failingPoll = vi.fn(async () => ({
        ok: false as const,
        code: 'UNAVAILABLE' as const,
        message: 'UNAVAILABLE',
      }))
      const view = render(
        <QqCompanionPane
          remote={makeRemote({
            getLoginState: vi.fn(async () => ({ ok: true as const, value: waitingState })),
            performLoginAction: failingPoll,
          })}
          active
          sampleTabLabel="QQ 分身"
        />,
      )
      await act(async () => { await Promise.resolve() })

      // 4 failing ticks with exponential backoff: 2500 + 5000 + 10000 + 20000 = 37500ms, then STOPS!
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
      expect(failingPoll).toHaveBeenCalledTimes(4)
      expect(screen.getByRole('alert').textContent).toContain(translateQqErrorCode('UNAVAILABLE', 'zh'))
      view.unmount()

      // Active bili_qr_poll also stops after 4 consecutive !res.ok errors instead of hot-spinning.
      const waitingBiliState = makeLoginState({
        safetyAcknowledged: true,
        bili: {
          loggedIn: false,
          maskedUid: '',
          uname: '',
          phase: 'waiting',
          qrDataUrl: SAMPLE_QR_SVG,
          qrKey: 'bili-err-key',
          error: '',
        },
      })
      const failingBiliPoll = vi.fn(async () => ({
        ok: false as const,
        code: 'UNAVAILABLE' as const,
        message: 'UNAVAILABLE',
      }))
      const biliView = render(
        <QqCompanionPane
          remote={makeRemote({
            getLoginState: vi.fn(async () => ({ ok: true as const, value: waitingBiliState })),
            performLoginAction: failingBiliPoll,
          })}
          active
          sampleTabLabel="QQ 分身"
        />,
      )
      await act(async () => { await Promise.resolve() })
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
      expect(failingBiliPoll).toHaveBeenCalledTimes(4)
      biliView.unmount()

      // Logged-in status heartbeat detects background disconnect and refreshes overview.
      const loggedInState = makeLoginState({
        safetyAcknowledged: true,
        napcat: { installed: true, running: true, version: '4.18.42' },
        login: { phase: 'ready', isLogin: true, maskedUin: '88****99', nickname: '阿文分身' },
      })
      const offlineState = makeLoginState({
        safetyAcknowledged: true,
        napcat: { installed: true, running: true, version: '4.18.42' },
        login: { phase: 'offline', isLogin: false },
      })
      const getOverview = vi.fn(async () => ({ ok: true as const, value: makeOverview() }))
      const heartbeatPoll = vi.fn(async () => ({ ok: true as const, value: offlineState }))
      render(
        <QqCompanionPane
          remote={makeRemote({
            getOverview,
            getLoginState: vi.fn(async () => ({ ok: true as const, value: loggedInState })),
            performLoginAction: heartbeatPoll,
          })}
          active
          sampleTabLabel="QQ 分身"
        />,
      )
      await act(async () => { await Promise.resolve() })
      expect(screen.getByText(zhT.login.statusLoggedIn)).toBeTruthy()
      expect(getOverview).toHaveBeenCalledTimes(1)

      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      expect(heartbeatPoll).toHaveBeenCalledWith({ action: 'qq_poll' })
      expect(screen.getByText(zhT.login.statusOffline)).toBeTruthy()
      expect(getOverview).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps QQ QR polling alive after a concurrent !res.ok action supersedes an in-flight poll tick', async () => {
    vi.useFakeTimers()
    try {
      const zhT = createQqTranslator('zh')
      const waitingState = makeLoginState({
        safetyAcknowledged: true,
        napcat: { installed: true, running: true, version: '4.18.42' },
        login: { phase: 'waiting_qrcode', isLogin: false, qrDataUrl: SAMPLE_QR_SVG },
      })
      const readyState = makeLoginState({
        safetyAcknowledged: true,
        napcat: { installed: true, running: true, version: '4.18.42' },
        login: { phase: 'ready', isLogin: true, maskedUin: '88****99', nickname: '阿文分身' },
      })
      let resolveFirstPoll!: (value: { ok: true; value: QqLoginStateSnapshot }) => void
      let pollCount = 0
      const performLoginAction = vi.fn((input: QqLoginActionInput) => {
        if (input.action === 'qq_poll') {
          pollCount += 1
          if (pollCount === 1) {
            return new Promise<{ ok: true; value: QqLoginStateSnapshot }>((resolve) => {
              resolveFirstPoll = resolve
            })
          }
          return Promise.resolve({ ok: true as const, value: readyState })
        }
        return Promise.resolve({
          ok: false as const,
          code: 'VALIDATION_ERROR' as const,
          message: 'INVALID_MIRROR_URL',
        })
      })
      const remote = makeRemote({
        getLoginState: vi.fn(async () => ({ ok: true as const, value: waitingState })),
        performLoginAction,
      })

      render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
      await act(async () => { await Promise.resolve() })
      expect(screen.getByAltText(zhT.login.qqQrAlt)).toBeTruthy()

      // First qq_poll tick starts and stays in flight.
      await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
      expect(pollCount).toBe(1)

      // While poll #1 is in flight, user triggers qq_set_mode with an invalid mirror -> !res.ok bumps seq without bumping pollEpoch.
      const mirrorInput = screen.getByRole('textbox', { name: zhT.login.mirrorBaseField })
      fireEvent.change(mirrorInput, { target: { value: 'http://invalid.local' } })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: zhT.login.saveMirrorButton }))
        await Promise.resolve()
      })
      expect(screen.getByRole('alert').textContent).toContain(translateQqErrorCode('INVALID_MIRROR_URL', 'zh'))

      // Stale poll #1 settles -> payload dropped, but polling loop reschedules instead of dying!
      await act(async () => {
        resolveFirstPoll({ ok: true, value: waitingState })
        await Promise.resolve()
      })

      // Next scheduled poll tick fires at 2500ms and completes login cleanly.
      await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
      expect(pollCount).toBe(2)
      expect(screen.getByText(zhT.login.loggedInSummary('阿文分身', '88****99'))).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses honest capability copy (no Douyin surf claim, conditional SILK copy) and scrubs mirrorBase/raw CJK in EN errors', async () => {
    const zhT = createQqTranslator('zh')
    const enT = createQqTranslator('en')

    // Idle surf copy MUST be Bilibili-only (never claim Douyin).
    expect(zhT.surfEnableCheck).not.toContain('抖音')
    expect(enT.surfEnableCheck).not.toContain('Douyin')

    // Error translation scrubs internal field key `mirrorBase` and never leaks raw Chinese into EN.
    const zhMirrorErr = translateQqErrorCode('mirrorBase 仅允许 https:// 协议：http://127.0.0.1', 'zh')
    expect(zhMirrorErr).not.toContain('mirrorBase')
    expect(zhMirrorErr).toContain('https://')

    const enMirrorErr = translateQqErrorCode('mirrorBase 仅允许 https:// 协议：http://127.0.0.1', 'en')
    expect(enMirrorErr).not.toContain('mirrorBase')
    expect(/[\u3400-\u9fff]/u.test(enMirrorErr)).toBe(false)

    const enBiliErr = translateQqErrorCode('获取 B 站二维码失败：timeout', 'en')
    expect(/[\u3400-\u9fff]/u.test(enBiliErr)).toBe(false)

    const enFallbackErr = translateQqErrorCode('未知服务内部错误 HTTP 502', 'en')
    expect(enFallbackErr).toContain('HTTP 502')
    expect(/[\u3400-\u9fff]/u.test(enFallbackErr)).toBe(false)

    const enStage = enT.login.installStageLabel('running', '准备下载')
    expect(/[\u3400-\u9fff]/u.test(enStage)).toBe(false)

    // Voice subtitle honestly discloses missing native SILK encoder + 24 kHz WAV NapCat fallback when false, and native SILK when true.
    const defaultRemote = makeRemote({
      getOverview: vi.fn(async () => ({
        ok: true as const,
        value: makeOverview({ ttsConfig: { ...makeOverview().ttsConfig, nativeSilkAvailable: false } }),
      })),
    })
    const view = render(<QqCompanionPane remote={defaultRemote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })
    const fallbackSubtitle = zhT.voiceCardSubtitle(false)
    expect(screen.getByText(fallbackSubtitle)).toBeTruthy()
    expect(fallbackSubtitle).not.toMatch(/SILK|WAV|NapCat/iu)
    expect(fallbackSubtitle).not.toBe(zhT.voiceCardSubtitle(true))
    const enFallbackSubtitle = enT.voiceCardSubtitle(false)
    expect(enFallbackSubtitle).not.toMatch(/SILK|WAV|NapCat/iu)
    expect(enFallbackSubtitle).not.toBe(enT.voiceCardSubtitle(true))
    view.unmount()

    const silkRemote = makeRemote({
      getOverview: vi.fn(async () => ({
        ok: true as const,
        value: makeOverview({ ttsConfig: { ...makeOverview().ttsConfig, nativeSilkAvailable: true } }),
      })),
    })
    render(<QqCompanionPane remote={silkRemote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.voiceCardSubtitle(true))).toBeTruthy() })
  })

  it('locks preferences honestly, disables auto-reply switch, and hides empty (0) subtabs while QQ is disconnected', async () => {
    const zhT = createQqTranslator('zh')
    const disconnectedRemote = makeRemote({
      getOverview: vi.fn(async () => ({
        ok: true as const,
        value: makeOverview({
          gatewayStatus: 'disconnected',
          silentLatchActive: false,
          autoReplyEnabled: true,
          counts: { stickersTotal: 0, peersTotal: 0, surfLogsToday: 0 },
        }),
      })),
      getLoginState: vi.fn(async () => ({
        ok: true as const,
        value: makeLoginState({ safetyAcknowledged: false, login: { phase: 'idle', isLogin: false } }),
      })),
      listStickers: vi.fn(async () => ({ ok: true as const, value: [] })),
      listSurfAndSocialLedger: vi.fn(async () => ({
        ok: true as const,
        value: { surfItems: [], peerProfiles: [] },
      })),
    })

    const view = render(<QqCompanionPane remote={disconnectedRemote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.login.statusIdle)).toBeTruthy() })
    expect(screen.queryByText(zhT.phaseSaved)).toBeNull()
    expect(screen.queryByRole('button', { name: zhT.saveSettingsButton })).toBeNull()
    expect(screen.queryByText(zhT.latchRoutingTag)).toBeNull()
    expect(screen.queryByText(zhT.latchLockedTag)).toBeNull()
    expect(screen.getByText('连接 QQ 后可在这里设置聊天频率与互动偏好')).toBeTruthy()
    expect(view.container.querySelector('[aria-disabled="true"]')).toBeNull()
    expect(screen.queryByRole('switch', { name: '开启自动回复' })).toBeNull()
    expect(screen.queryByRole('tab', { name: zhT.tabStickers(0) })).toBeNull()
    expect(screen.queryByRole('tab', { name: zhT.tabLedger(0) })).toBeNull()
    view.unmount()

    // Once connected, Preferences card unlocks, expands directly, shows active reminders status, and exposes all subtabs.
    const connectedRemote = makeRemote({
      getOverview: vi.fn(async () => ({
        ok: true as const,
        value: makeOverview({ gatewayStatus: 'connected', silentLatchActive: false, autoReplyEnabled: true }),
      })),
      getLoginState: vi.fn(async () => ({
        ok: true as const,
        value: makeLoginState({ safetyAcknowledged: true, login: { phase: 'ready', isLogin: true } }),
      })),
    })
    render(<QqCompanionPane remote={connectedRemote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.latchRoutingTag)).toBeTruthy() })
    expect(screen.getByText(zhT.phaseSaved)).toBeTruthy()
    expect(screen.queryByText('连接 QQ 后可在这里设置聊天频率与互动偏好')).toBeNull()
    const autoReplyConnected = screen.getByRole('switch', { name: '开启自动回复' })
    expect(autoReplyConnected).toHaveProperty('disabled', false)
    expect(autoReplyConnected.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('tab', { name: zhT.tabStickers(2) })).toBeTruthy()
    expect(screen.getByRole('tab', { name: zhT.tabLedger(2) })).toBeTruthy()
  })
})

describe('QqStickersPanel consumer gallery & upload UX', () => {
  it('renders <img> thumbnails from safe previewDataUrl and muted fallback when missing or unsafe SVG/protocol-relative URL', async () => {
    const zhT = createQqTranslator('zh')
    const mixedStickers: QqStickerRecord[] = [
      { ...makeStickers()[0]!, previewDataUrl: SAMPLE_PNG_DATA_URL },
      { ...makeStickers()[1]! },
      {
        id: '3',
        caption: '可疑矢量图',
        tags: ['无语'],
        noRandom: false,
        pinManual: false,
        sizeBytes: 512,
        usageCount: 0,
        updatedAtMs: 3000,
        previewDataUrl: SAMPLE_QR_SVG,
      },
      {
        id: '4',
        caption: '协议相对外链',
        tags: ['无语'],
        noRandom: false,
        pinManual: false,
        sizeBytes: 512,
        usageCount: 0,
        updatedAtMs: 3001,
        previewDataUrl: '//evil.example/a.png',
      },
      {
        id: '5',
        caption: '反斜杠协议相对外链',
        tags: ['无语'],
        noRandom: false,
        pinManual: false,
        sizeBytes: 512,
        usageCount: 0,
        updatedAtMs: 3002,
        previewDataUrl: '/\\evil.example/a.png',
      },
    ]
    const remote = makeRemote({
      listStickers: vi.fn(async () => ({ ok: true as const, value: mixedStickers })),
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: zhT.tabStickers(5) })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabStickers(5) }))

    const img = screen.getByRole('img', { name: '开心点头' })
    expect(img.getAttribute('src')).toBe(SAMPLE_PNG_DATA_URL)

    // Stickers 2..5 (missing, svg+xml, //evil.example, /\evil.example) all render safe fallback without <img>.
    expect(screen.queryByRole('img', { name: '卖萌眨眼' })).toBeNull()
    expect(screen.queryByRole('img', { name: '可疑矢量图' })).toBeNull()
    expect(screen.queryByRole('img', { name: '协议相对外链' })).toBeNull()
    expect(screen.queryByRole('img', { name: '反斜杠协议相对外链' })).toBeNull()
    expect(screen.getAllByText(zhT.stickers.noPreviewLabel)).toHaveLength(4)
  })

  it('uploads sticker files via picker with optional preset tags, shows uploading state, and upserts without losing active filter', async () => {
    const zhT = createQqTranslator('zh')
    let resolveUpload!: (res: { ok: true; value: QqStickerRecord }) => void
    const uploadSticker = vi.fn((input: QqStickerUploadInput) => new Promise<{ ok: true; value: QqStickerRecord }>((resolve) => {
      resolveUpload = resolve
      expect(input.fileName).toBe('happy-cat.png')
    }))
    const happyOnly = [makeStickers()[0]!]
    const remote = makeRemote({
      listStickers: vi.fn(async (filter?: QqStickerFilter) => ({
        ok: true as const,
        value: filter?.tag === '开心' ? happyOnly : makeStickers(),
      })),
      uploadSticker,
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: zhT.tabStickers(2) })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabStickers(2) }))

    // Switch filter to 开心 first so we prove upload preserves the active filter.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '开心' })) })
    expect(screen.getByRole('tab', { name: zhT.tabStickers(1) })).toBeTruthy()

    // Select optional upload tags before choosing file.
    fireEvent.click(screen.getByText(zhT.stickers.uploadTagsSummary([])))
    fireEvent.click(screen.getByRole('checkbox', { name: '开心' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '卖萌' }))
    expect(screen.getByText(zhT.stickers.uploadTagsSummary(['开心', '卖萌']))).toBeTruthy()

    const fileInput = screen.getByLabelText(zhT.stickers.uploadInputAria) as HTMLInputElement
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const file = new File([pngBytes], 'happy-cat.png', { type: 'image/png' })
    fireEvent.change(fileInput, { target: { files: [file] } })

    await waitFor(() => { expect(uploadSticker).toHaveBeenCalledTimes(1) })
    const callArg = uploadSticker.mock.calls[0]![0]
    expect(callArg.fileName).toBe('happy-cat.png')
    expect(callArg.dataBase64.startsWith('data:image/png;base64,')).toBe(true)
    expect(callArg.tags).toEqual(['开心', '卖萌'])
    expect(screen.getByRole('button', { name: zhT.stickers.uploadingButton })).toHaveProperty('disabled', true)

    await act(async () => {
      resolveUpload({
        ok: true,
        value: {
          id: 'up-new',
          caption: 'happy-cat',
          tags: ['开心', '卖萌'],
          noRandom: false,
          pinManual: false,
          sizeBytes: 1024,
          usageCount: 0,
          updatedAtMs: 9999,
          previewDataUrl: SAMPLE_PNG_DATA_URL,
        },
      })
      await Promise.resolve()
    })

    // Newly uploaded matching sticker is upserted immediately, count refreshes 1 -> 2, active filter stays 开心.
    expect(screen.getByRole('tab', { name: zhT.tabStickers(2) })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'happy-cat' }).getAttribute('src')).toBe(SAMPLE_PNG_DATA_URL)
    expect(screen.getByRole('button', { name: '开心' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('status').textContent).toContain('已上传 1 张表情包')
  })

  it('rejects oversized (> 8 MB) and unsupported/SVG files client-side and renders calm empty callout in zh/en', async () => {
    const zhT = createQqTranslator('zh')
    const enT = createQqTranslator('en')
    const uploadSticker = vi.fn(async (_input: QqStickerUploadInput) => ({ ok: true as const, value: makeStickers()[0]! }))
    const emptyRemote = makeRemote({
      listStickers: vi.fn(async () => ({ ok: true as const, value: [] })),
      uploadSticker,
    })

    const view = render(<QqCompanionPane remote={emptyRemote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: zhT.tabStickers(0) })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabStickers(0) }))

    expect(screen.getByText(zhT.stickers.emptyTitle)).toBeTruthy()
    expect(screen.getByText(zhT.stickers.emptyBody)).toBeTruthy()
    expect(screen.getByText(zhT.stickers.emptyFormatHint)).toBeTruthy()
    expect(screen.getByRole('button', { name: zhT.stickers.emptyUploadButton })).toBeTruthy()

    const fileInput = screen.getByLabelText(zhT.stickers.uploadInputAria) as HTMLInputElement

    // Reject SVG payload before touching RPC.
    const svgFile = new File(['<svg><script>alert(1)</script></svg>'], 'evil.svg', { type: 'image/svg+xml' })
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [svgFile] } })
      await Promise.resolve()
    })
    expect(uploadSticker).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain(translateQqErrorCode('qq.err.sticker_unsupported_type', 'zh'))

    // Reject non-image text file.
    const txtFile = new File(['hello'], 'notes.txt', { type: 'text/plain' })
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [txtFile] } })
      await Promise.resolve()
    })
    expect(uploadSticker).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain(translateQqErrorCode('qq.err.sticker_unsupported_type', 'zh'))

    // Reject > 8 MB PNG file client-side.
    const bigFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'huge.png', { type: 'image/png' })
    Object.defineProperty(bigFile, 'size', { value: MAX_STICKER_UPLOAD_BYTES + 1 })
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [bigFile] } })
      await Promise.resolve()
    })
    expect(uploadSticker).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain(translateQqErrorCode('qq.err.sticker_too_large', 'zh'))

    // Support drag-and-drop upload onto panel.
    const panel = screen.getByRole('tabpanel')
    const webpFile = new File([new Uint8Array([0x52, 0x49, 0x46, 0x46])], 'drop-sticker.webp', { type: 'image/webp' })
    fireEvent.dragEnter(panel, { dataTransfer: { types: ['Files'], files: [webpFile] } })
    expect(screen.getByText(zhT.stickers.dropOverlayText)).toBeTruthy()
    fireEvent.drop(panel, { dataTransfer: { types: ['Files'], files: [webpFile] } })
    await waitFor(() => { expect(uploadSticker).toHaveBeenCalledTimes(1) })
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('已上传 1 张表情包') })
    expect(uploadSticker.mock.calls[0]![0]).toMatchObject({ fileName: 'drop-sticker.webp' })
    view.unmount()

    // English locale renders clean English empty state with zero CJK leakage.
    render(<QqCompanionPane remote={emptyRemote} active sampleTabLabel="QQ Companion" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: enT.tabStickers(0) })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: enT.tabStickers(0) }))
    expect(screen.getByText(enT.stickers.emptyTitle)).toBeTruthy()
    expect(screen.getByText(enT.stickers.emptyFormatHint)).toBeTruthy()
    expect(screen.getByRole('button', { name: enT.stickers.uploadButton })).toBeTruthy()
    expect(/[\u3400-\u9fff]/u.test(enT.stickers.emptyBody)).toBe(false)
    expect(/[\u3400-\u9fff]/u.test(enT.stickers.emptyFormatHint)).toBe(false)
  })
})

describe('QQ UX P1/P2 fixes: local NapCat import, sticker inline edit, Bilibili surf status + trigger, and panic toggle race', () => {
  it('auto-expands local NapCat import disclosure on install failure, reports honest errors, and imports local zip into QR ready state', async () => {
    const zhT = createQqTranslator('zh')
    const failedState = makeLoginState({
      safetyAcknowledged: true,
      napcat: { installed: false, running: false, lastError: '所有下载源均失败', lastErrorCode: 'install-failed' },
      installJob: { state: 'failed', stage: '下载安装包', percent: 10, log: 'timeout' },
    })
    const readyQrState = makeLoginState({
      safetyAcknowledged: true,
      napcat: { installed: true, running: true, version: '4.18.42', webuiPort: 6099, onebotPort: 3001 },
      installJob: { state: 'done', stage: '本地导入完成', percent: 100, log: '' },
      login: { phase: 'waiting_qrcode', isLogin: false, qrDataUrl: SAMPLE_QR_SVG },
    })
    const importLocalNapCat = vi.fn()
      .mockResolvedValueOnce({
        ok: false as const,
        code: 'VALIDATION_ERROR' as const,
        message: 'INVALID_ZIP_MAGIC',
      })
      .mockResolvedValueOnce({
        ok: true as const,
        value: readyQrState,
      })

    render(
      <QqCompanionPane
        remote={makeRemote({
          getLoginState: vi.fn(async () => ({ ok: true as const, value: failedState })),
          importLocalNapCat,
        })}
        active
        sampleTabLabel="QQ 分身"
      />,
    )

    // Auto-expanded when online install failed
    const summary = await screen.findByText(zhT.login.localImportSummary)
    const details = summary.closest('details')
    expect(details?.open).toBe(true)

    const pathInput = screen.getByRole('textbox', { name: zhT.login.localImportPathLabel })
    const importBtn = screen.getByRole('button', { name: zhT.login.localImportButton })
    expect(importBtn).toHaveProperty('disabled', true)

    // Invalid package shows honest error alert
    fireEvent.change(pathInput, { target: { value: 'D:\\Downloads\\broken.zip' } })
    await act(async () => {
      fireEvent.click(importBtn)
      await Promise.resolve()
    })
    expect(importLocalNapCat).toHaveBeenCalledWith({ sourcePath: 'D:\\Downloads\\broken.zip' })
    expect(screen.getAllByRole('alert').some(el => el.textContent?.includes('不是有效的 ZIP'))).toBe(true)

    // Valid package succeeds via Enter/form submit, shows Step 3 QR code, and clears path input
    fireEvent.change(pathInput, { target: { value: 'D:\\Downloads\\NapCat.Shell.zip' } })
    const importForm = pathInput.closest('form')
    expect(importForm).toBeTruthy()
    await act(async () => {
      fireEvent.submit(importForm!)
      await Promise.resolve()
    })
    expect(await screen.findByAltText(zhT.login.qqQrAlt)).toBeTruthy()
    expect(importLocalNapCat).toHaveBeenCalledTimes(2)

    // Plain-language Chinese error without path-traversal jargon
    const plainErr = translateQqErrorCode('LOCAL_PATH_UNSAFE', 'zh')
    expect(plainErr).not.toContain('设备路径')
    expect(plainErr).not.toContain('穿越')
    expect(plainErr).toContain('完整路径')
  })

  it('edits sticker caption and comma/space-separated tags inline, handles errors, and refreshes list across themes', async () => {
    const zhT = createQqTranslator('zh')
    document.documentElement.setAttribute('data-theme', 'dark')
    let resolveUpdate!: (val: { ok: true; value: QqStickerRecord } | { ok: false; code: 'VALIDATION_ERROR'; message: string }) => void
    const updateSticker = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveUpdate = resolve }))
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          ...makeStickers()[0]!,
          caption: '开心猫猫头',
          tags: ['卖萌', '早晚安'],
        },
      })

    render(<QqCompanionPane remote={makeRemote({ updateSticker })} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: zhT.tabStickers(2) })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabStickers(2) }))

    const editBtns = screen.getAllByRole('button', { name: zhT.stickers.editButton })
    fireEvent.click(editBtns[0]!)
    const form = screen.getByRole('form', { name: zhT.stickers.editFormAria })
    const captionInput = within(form).getByLabelText(zhT.stickers.editCaptionLabel) as HTMLInputElement
    const tagsInput = within(form).getByLabelText(zhT.stickers.editTagsLabel) as HTMLInputElement
    expect(document.activeElement).toBe(captionInput)
    expect(captionInput.value).toBe('开心点头')
    expect(tagsInput.value).toBe('开心')

    // Empty caption blocked client-side with honest alert
    fireEvent.change(captionInput, { target: { value: '   ' } })
    fireEvent.click(within(form).getByRole('button', { name: zhT.stickers.editSaveButton }))
    expect(within(form).getByRole('alert').textContent).toContain(translateQqErrorCode('qq.err.sticker_caption_required', 'zh'))
    expect(updateSticker).not.toHaveBeenCalled()

    // RPC error displays alert inside form and keeps user draft
    fireEvent.change(captionInput, { target: { value: '开心猫猫头' } })
    fireEvent.change(tagsInput, { target: { value: '卖萌, 早晚安 卖萌' } })
    fireEvent.click(within(form).getByRole('button', { name: zhT.stickers.editSaveButton }))
    expect(within(form).getByRole('button', { name: zhT.stickers.editSavingButton })).toHaveProperty('disabled', true)
    expect(updateSticker).toHaveBeenCalledWith('1', { caption: '开心猫猫头', tags: ['卖萌', '早晚安'] })

    await act(async () => {
      resolveUpdate({ ok: false, code: 'VALIDATION_ERROR', message: 'Caption required.' })
      await Promise.resolve()
    })
    expect(within(form).getByRole('alert').textContent).toContain('表情包描述不能为空')
    expect(captionInput.value).toBe('开心猫猫头')

    // Retry succeeds -> updates sticker card cleanly and exits edit mode
    await act(async () => {
      fireEvent.click(within(form).getByRole('button', { name: zhT.stickers.editSaveButton }))
      await Promise.resolve()
    })
    expect(screen.queryByRole('form', { name: zhT.stickers.editFormAria })).toBeNull()
    expect(screen.getByText('开心猫猫头')).toBeTruthy()
    expect(screen.getByText(/卖萌 · 早晚安/)).toBeTruthy()
  })

  it('displays Bilibili surf status pills (等待空闲 / 冷却至 HH:MM / 未开启 / 运行中) + last reason and triggers manual surf', async () => {
    const zhT = createQqTranslator('zh')
    const baseMorning = new Date(2026, 5, 10, 10, 0).getTime()
    const nextDayMorning = new Date(2026, 5, 11, 10, 5).getTime()
    expect(formatSurfCooldownTime(nextDayMorning, 'zh', baseMorning)).toBe('明日 10:05')
    expect(formatSurfCooldownTime(nextDayMorning, 'en', baseMorning)).toBe('Tomorrow 10:05')

    const futureCooldown = Date.now() + 2 * 60 * 60_000
    const expectedDeadline = formatSurfCooldownTime(futureCooldown, 'zh', Date.now())
    const cooldownOv = makeOverview({
      surfStatus: {
        enabled: true,
        pausedUntilMs: futureCooldown,
        lastSurfAt: 3000,
        lastReason: 'platform_risk_backoff_active',
        running: false,
      },
    })
    const view1 = render(
      <QqCompanionPane
        remote={makeRemote({ getOverview: vi.fn(async () => ({ ok: true as const, value: cooldownOv })) })}
        active
        sampleTabLabel="QQ 分身"
      />,
    )
    await waitFor(() => { expect(screen.getByRole('tab', { name: zhT.tabLedger(2) })).toBeTruthy() })
    expect(screen.queryByText(zhT.surfStatusCooldown(expectedDeadline))).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabLedger(2) }))
    expect(screen.getByText(zhT.surfStatusCooldown(expectedDeadline))).toBeTruthy()
    expect(screen.getByText(zhT.surfLastReason(translateQqErrorCode('platform_risk_backoff_active', 'zh')))).toBeTruthy()
    const cooldownTriggerBtn = screen.getByRole('button', { name: zhT.surfTriggerButton })
    expect(cooldownTriggerBtn).toHaveProperty('disabled', true)
    expect(cooldownTriggerBtn.getAttribute('title')).toContain(expectedDeadline)
    view1.unmount()

    // Disabled state shows 未开启 on ledger tab and disables 立即逛一次
    const disabledOv = makeOverview({
      surfConfig: { ...makeOverview().surfConfig, enabled: false },
      surfStatus: { enabled: false, pausedUntilMs: null, lastSurfAt: null, lastReason: null, running: false },
    })
    const view2 = render(
      <QqCompanionPane
        remote={makeRemote({ getOverview: vi.fn(async () => ({ ok: true as const, value: disabledOv })) })}
        active
        sampleTabLabel="QQ 分身"
      />,
    )
    await waitFor(() => { expect(screen.getByRole('tab', { name: zhT.tabLedger(2) })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabLedger(2) }))
    expect(screen.getByText(zhT.surfStatusDisabled)).toBeTruthy()
    expect(screen.getByRole('button', { name: zhT.surfTriggerButton })).toHaveProperty('disabled', true)
    view2.unmount()

    // Waiting-for-idle state allows clicking 立即逛一次 -> shows loading, appends entry & notice
    let resolveSurf!: (val: Awaited<ReturnType<QqCompanionUiRemote['triggerSurfNow']>>) => void
    const triggerSurfNow = vi.fn(() => new Promise<Awaited<ReturnType<QqCompanionUiRemote['triggerSurfNow']>>>((resolve) => {
      resolveSurf = resolve
    }))
    render(<QqCompanionPane remote={makeRemote({ triggerSurfNow })} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: zhT.tabLedger(2) })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabLedger(2) }))
    expect(screen.getByText(zhT.surfStatusWaitingIdle)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: zhT.surfTriggerButton }))
    expect(triggerSurfNow).toHaveBeenCalledTimes(1)
    expect(screen.getByText(zhT.surfStatusRunning)).toBeTruthy()
    expect(screen.getByRole('button', { name: zhT.surfTriggeringButton })).toHaveProperty('disabled', true)

    await act(async () => {
      resolveSurf({
        ok: true,
        value: {
          surfed: true,
          reason: 'surfed_popular_bilibili',
          entry: {
            id: 's-manual-1',
            platform: 'bilibili',
            title: '手动测试逛到的视频',
            summary: '只看不评的轻松片段',
            moodTag: 'curious',
            createdAtMs: 9999,
            tokensUsed: 64,
            simulatedSurf: true,
            publicCommentSent: false,
          },
          surfStatus: {
            enabled: true,
            pausedUntilMs: null,
            lastSurfAt: 9999,
            lastReason: 'surfed_popular_bilibili',
            running: false,
          },
        },
      })
      await Promise.resolve()
    })

    expect(screen.getByText('手动测试逛到的视频')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('手动测试逛到的视频')
  })

  it('prevents stale overview readback race on PANIC_TOGGLE_EVENT by awaiting PANIC_TOGGLE_RESULT_SYMBOL and reconciling delayed updates', async () => {
    const zhT = createQqTranslator('zh')
    let hostSilent = false
    let hostRevision = 3
    let finishBackendMute!: () => void
    const controller = createPanicController({
      initialMuted: false,
      setCompanionSilent: async (nextSilent) => {
        await new Promise<void>((resolve) => { finishBackendMute = resolve })
        hostSilent = nextSilent
        hostRevision += 1
      },
    })
    const onPanicWindowEvent = (event: Event): void => { handlePanicToggleEvent(event, controller) }
    window.addEventListener(PANIC_TOGGLE_EVENT, onPanicWindowEvent)

    const getOverview = vi.fn(async () => ({
      ok: true as const,
      value: makeOverview({
        revision: hostRevision,
        silentLatchActive: hostSilent,
        activeDeliveryTarget: hostSilent ? 'silent' : 'desktop_pet',
      }),
    }))

    try {
      const view = render(<QqCompanionPane remote={makeRemote({ getOverview })} active sampleTabLabel="QQ 分身" />)
      await waitFor(() => { expect(screen.getByText(zhT.latchRoutingTag)).toBeTruthy() })
      expect(getOverview).toHaveBeenCalledTimes(1)

      // Dispatch PANIC_TOGGLE_EVENT while backend setCompanionSilent is still pending:
      // UI updates optimistically immediately and DOES NOT read back stale overview before toggle settles!
      await act(async () => {
        window.dispatchEvent(new CustomEvent(PANIC_TOGGLE_EVENT, { detail: { muted: true } }))
        await Promise.resolve()
      })
      expect(screen.getByText(zhT.latchLockedTag)).toBeTruthy()
      expect(getOverview).toHaveBeenCalledTimes(1)

      // Backend finishes mute -> now QqCompanionPane performs settled readback and stays locked cleanly
      await act(async () => {
        finishBackendMute()
        await Promise.resolve()
        await Promise.resolve()
      })
      await waitFor(() => { expect(getOverview).toHaveBeenCalledTimes(2) })
      expect(screen.getByText(zhT.latchLockedTag)).toBeTruthy()
      view.unmount()
    } finally {
      window.removeEventListener(PANIC_TOGGLE_EVENT, onPanicWindowEvent)
      controller.dispose()
    }

    // Without PANIC_TOGGLE_RESULT_SYMBOL: stale first readback does NOT flicker UI, follow-up reconciliation converges
    vi.useFakeTimers()
    try {
      const staleSilentOv = makeOverview({ revision: 3, silentLatchActive: true, activeDeliveryTarget: 'silent' })
      const freshUnmutedOv = makeOverview({ revision: 4, silentLatchActive: false, activeDeliveryTarget: 'desktop_pet' })
      const delayedGetOverview = vi.fn()
        .mockResolvedValueOnce({ ok: true as const, value: staleSilentOv })
        .mockResolvedValueOnce({ ok: true as const, value: staleSilentOv })
        .mockResolvedValueOnce({ ok: true as const, value: freshUnmutedOv })

      render(<QqCompanionPane remote={makeRemote({ getOverview: delayedGetOverview })} active sampleTabLabel="QQ 分身" />)
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(screen.getByText(zhT.latchLockedTag)).toBeTruthy()

      await act(async () => {
        window.dispatchEvent(new CustomEvent(PANIC_TOGGLE_EVENT, { detail: { muted: false } }))
        await Promise.resolve()
        await Promise.resolve()
      })
      // Even after stale 2nd overview response, UI stays unmuted (no stale flicker back to 免打扰中!)
      expect(delayedGetOverview).toHaveBeenCalledTimes(2)
      expect(screen.getByText(zhT.latchRoutingTag)).toBeTruthy()

      // Follow-up reconciliation readback settles on the fresh overview
      await act(async () => { await vi.advanceTimersByTimeAsync(200) })
      expect(delayedGetOverview).toHaveBeenCalledTimes(3)
      expect(screen.getByText(zhT.latchRoutingTag)).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }

    // Listener order regression: QqCompanionPane mounted BEFORE PanicSwitch's handlePanicToggleEvent.
    // Synchronous PANIC_HIDE_PET_EVENT inside controller.toggle(true) MUST NOT cancel the PANIC_TOGGLE_RESULT_SYMBOL waiter,
    // so a delayed rollback (>250ms) still reconciles back to unmuted cleanly.
    cleanup()
    let rejectSlowMute!: (err: Error) => void
    const rollbackController = createPanicController({
      initialMuted: false,
      setCompanionSilent: () => new Promise<void>((_resolve, reject) => { rejectSlowMute = reject }),
    })
    const rollbackGetOverview = vi.fn(async () => ({
      ok: true as const,
      value: makeOverview({ revision: 3, silentLatchActive: false, activeDeliveryTarget: 'desktop_pet' }),
    }))
    const viewBeforePanic = render(
      <QqCompanionPane remote={makeRemote({ getOverview: rollbackGetOverview })} active sampleTabLabel="QQ 分身" />,
    )
    await waitFor(() => { expect(screen.getByText(zhT.latchRoutingTag)).toBeTruthy() })
    expect(rollbackGetOverview).toHaveBeenCalledTimes(1)

    const onPanicRegisteredSecond = (event: Event): void => { handlePanicToggleEvent(event, rollbackController) }
    window.addEventListener(PANIC_TOGGLE_EVENT, onPanicRegisteredSecond)
    try {
      await act(async () => {
        window.dispatchEvent(new CustomEvent(PANIC_TOGGLE_EVENT, { detail: { muted: true } }))
        await Promise.resolve()
      })
      // Optimistically locked while toggle is in flight, AND PANIC_HIDE_PET_EVENT did NOT trigger premature getOverview!
      expect(screen.getByText(zhT.latchLockedTag)).toBeTruthy()
      expect(rollbackGetOverview).toHaveBeenCalledTimes(1)

      // Delayed failure rolls back controller -> waiter now wakes, reads settled unmuted overview, and reconciles!
      await act(async () => {
        rejectSlowMute(new Error('backend failed'))
        await Promise.resolve()
        await Promise.resolve()
      })
      await waitFor(() => { expect(rollbackGetOverview).toHaveBeenCalledTimes(2) })
      await waitFor(() => { expect(screen.getByText(zhT.latchRoutingTag)).toBeTruthy() })
    } finally {
      window.removeEventListener(PANIC_TOGGLE_EVENT, onPanicRegisteredSecond)
      rollbackController.dispose()
      viewBeforePanic.unmount()
    }
  })

  it('makes 切换独立运行模式并扫码 the SOLE primary CTA for managed Shell installs, hides 启动并扫码登录, and shows 启动并扫码登录 for Node installs', async () => {
    const zhT = createQqTranslator('zh')
    const enT = createQqTranslator('en')
    const shellInjectionMsg = '等待 WebUI 端口 6099 超时：本机 QQ 已拉起但 NapCat 注入未生效（可能是当前 QQ 版本不兼容或被安全软件拦截），建议切换为「免注入独立版」'
    expect(translateQqErrorCode(shellInjectionMsg, 'zh')).toContain('建议切换为「独立运行模式」')
    expect(translateQqErrorCode(shellInjectionMsg, 'en')).toContain('standalone mode')
    expect(translateQqErrorCode('INVALID_NAPCAT_LAYOUT', 'zh')).not.toMatch(/NapCat|WebUI/iu)
    expect(translateQqErrorCode('INVALID_WEBUI_URL', 'zh')).not.toMatch(/NapCat|WebUI|回环/iu)
    expect(translateQqErrorCode('WebUI token 不对', 'zh')).not.toMatch(/NapCat|WebUI/iu)
    expect(zhT.login.switchToStandaloneNodeButton).toBe('切换独立运行模式并扫码')
    expect(enT.login.switchToStandaloneNodeButton).toBe('Switch to Standalone QR Mode')

    // Even WITHOUT any prior error, managed Shell install MUST show switch CTA as sole primary button + reassuring note
    const shellState = makeLoginState({
      safetyAcknowledged: true,
      mode: 'managed',
      platformSupported: true,
      napcat: {
        installed: true,
        running: false,
        version: '4.18.42',
        assetKind: 'shell',
      },
      login: { phase: 'idle', isLogin: false },
    })
    const installingNodeState = makeLoginState({
      safetyAcknowledged: true,
      mode: 'managed',
      platformSupported: true,
      napcat: { installed: true, running: false, version: '4.18.42', assetKind: 'shell' },
      installJob: { state: 'running', stage: '下载安装包', percent: 25, log: '' },
      login: { phase: 'need_provision', isLogin: false },
    })
    const performLoginAction = vi.fn(async (_input: QqLoginActionInput) => ({
      ok: true as const,
      value: installingNodeState,
    }))
    const remote = makeRemote({
      getLoginState: vi.fn(async () => ({ ok: true as const, value: shellState })),
      performLoginAction,
    })

    const { unmount } = render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    const switchButtons = await screen.findAllByRole('button', { name: zhT.login.switchToStandaloneNodeButton })
    expect(switchButtons).toHaveLength(1)
    const switchBtn = switchButtons[0]!
    expect(switchBtn).toHaveProperty('disabled', false)
    // Legacy 启动并扫码登录 button MUST NOT appear for assetKind === 'shell'
    expect(screen.queryByRole('button', { name: zhT.login.startAndScanButton })).toBeNull()
    expect(screen.getByText(zhT.login.switchToStandaloneNodeHint)).toBeTruthy()

    await act(async () => { fireEvent.click(switchBtn) })
    expect(performLoginAction).toHaveBeenCalledWith({
      action: 'qq_connect',
      asset: 'node',
      forceReinstall: true,
    })
    // While installJob is running, primary switch button is disabled and cancel button stays enabled
    expect(screen.getByRole('button', { name: zhT.login.switchToStandaloneNodeButton })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: zhT.login.cancelInstallButton })).toHaveProperty('disabled', false)
    unmount()

    // When assetKind is already 'node', 启动并扫码登录 IS shown and switch button/hint MUST NOT render
    const nodeState = makeLoginState({
      safetyAcknowledged: true,
      mode: 'managed',
      platformSupported: true,
      napcat: {
        installed: true,
        running: false,
        version: '4.18.42',
        assetKind: 'node',
      },
      login: { phase: 'idle', isLogin: false },
    })
    const nodeRemote = makeRemote({
      getLoginState: vi.fn(async () => ({ ok: true as const, value: nodeState })),
    })
    render(<QqCompanionPane remote={nodeRemote} active sampleTabLabel="QQ 分身" />)
    await screen.findByRole('button', { name: zhT.login.startAndScanButton })
    expect(screen.queryByRole('button', { name: zhT.login.switchToStandaloneNodeButton })).toBeNull()
    expect(screen.queryByText(zhT.login.switchToStandaloneNodeHint)).toBeNull()
  })

  it('suppresses qq_poll while qq_connect is busy and keeps 取消启动 (qq_stop) enabled to bypass busy lock', async () => {
    vi.useFakeTimers()
    try {
      const zhT = createQqTranslator('zh')
      const nodeGeneratingState = makeLoginState({
        safetyAcknowledged: true,
        mode: 'managed',
        platformSupported: true,
        napcat: {
          installed: true,
          running: false,
          version: '4.18.42',
          assetKind: 'node',
        },
        login: { phase: 'generating_qrcode', isLogin: false },
      })
      const stoppedIdleState = makeLoginState({
        safetyAcknowledged: true,
        mode: 'managed',
        platformSupported: true,
        napcat: {
          installed: true,
          running: false,
          version: '4.18.42',
          assetKind: 'node',
        },
        login: { phase: 'idle', isLogin: false },
      })

      let resolveConnect: ((res: { ok: true; value: QqLoginStateSnapshot }) => void) | null = null
      const actionsSeen: string[] = []
      const performLoginAction = vi.fn((input: QqLoginActionInput) => {
        actionsSeen.push(input.action)
        if (input.action === 'qq_connect') {
          return new Promise<{ ok: true; value: QqLoginStateSnapshot }>((resolve) => {
            resolveConnect = resolve
          })
        }
        if (input.action === 'qq_stop') {
          return Promise.resolve({ ok: true as const, value: stoppedIdleState })
        }
        return Promise.resolve({ ok: true as const, value: nodeGeneratingState })
      })
      const remote = makeRemote({
        getLoginState: vi.fn(async () => ({ ok: true as const, value: nodeGeneratingState })),
        performLoginAction,
      })

      render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
      // Flush initial load microtasks under fake timers
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      const startBtn = screen.getByRole('button', { name: zhT.login.startAndScanButton })

      // Trigger qq_connect (stays in-flight while NapCat starts)
      act(() => { fireEvent.click(startBtn) })
      expect(actionsSeen).toEqual(['qq_connect'])
      expect(startBtn).toHaveProperty('disabled', true)

      // 取消启动 button MUST be visible and enabled while qq_connect is busy
      const cancelStartBtn = screen.getByRole('button', { name: zhT.login.cancelStartButton })
      expect(cancelStartBtn).toHaveProperty('disabled', false)

      // Advance well past QQ_POLL_MS (2500ms) while qq_connect is busy: ZERO qq_poll calls may fire!
      await act(async () => { await vi.advanceTimersByTimeAsync(QQ_POLL_MS * 3) })
      expect(actionsSeen).toEqual(['qq_connect'])

      // Click 取消启动: MUST bypass qqBusyRef lock and immediately dispatch qq_stop!
      await act(async () => { fireEvent.click(cancelStartBtn) })
      expect(actionsSeen).toEqual(['qq_connect', 'qq_stop'])

      // Stale late qq_connect resolution MUST NOT overwrite clean idle state from qq_stop
      await act(async () => {
        resolveConnect?.({
          ok: true,
          value: makeLoginState({
            ...nodeGeneratingState,
            login: { phase: 'waiting_qrcode', isLogin: false, error: 'stale error should be ignored' },
          }),
        })
        await Promise.resolve()
      })
      expect(screen.queryByText('stale error should be ignored')).toBeNull()
      expect(screen.getByText(zhT.login.statusIdle)).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders 5-tier voiceReplyMode choices (zh + en), validates Zod descriptor, and transitions unavailable/draft/saved across light and dark themes', async () => {
    const zhT = createQqTranslator('zh')
    const enT = createQqTranslator('en')

    // 1. Controller default fallback & buildSaveRequest wiring
    const legacyDraft = draftFromOverview(makeOverview())
    expect(legacyDraft.voiceReplyMode).toBe('balanced')
    const saveReq = buildSaveRequest(3, legacyDraft, { ...legacyDraft, voiceReplyMode: 'voice_first' })
    expect(saveReq.voiceReplyMode).toBe('voice_first')

    // 2. Zod strict descriptor accepts all 5 modes and rejects unknown mode (plus overview result)
    const saveMethod = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'saveSettings')
    const saveParamCodec = saveMethod?.parameters[0]?.codec
    expect(saveParamCodec?.mode).toBe('strict')
    if (saveParamCodec?.mode === 'strict') {
      const schema = saveParamCodec.create()
      expect(schema.parse({ expectedRevision: 3, voiceReplyMode: 'text_only' })).toEqual({
        expectedRevision: 3,
        voiceReplyMode: 'text_only',
      })
      expect(schema.parse({ expectedRevision: 3, voiceReplyMode: 'frequent' })).toEqual({
        expectedRevision: 3,
        voiceReplyMode: 'frequent',
      })
      expect(schema.parse({ expectedRevision: 3, voiceReplyMode: 'voice_first' })).toEqual({
        expectedRevision: 3,
        voiceReplyMode: 'voice_first',
      })
      expect(() => schema.parse({ expectedRevision: 3, voiceReplyMode: 'invalid_tier' })).toThrow()
    }
    const overviewCodec = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'getOverview')?.result
    expect(overviewCodec?.mode).toBe('strict')
    if (overviewCodec?.mode === 'strict') {
      const ov = makeOverview({ voiceReplyMode: 'voice_first' })
      expect(overviewCodec.create().parse({ ok: true, value: ov })).toEqual({ ok: true, value: ov })
    }

    // 3. Light & dark theme verification across unavailable, saved, and draft states
    for (const theme of ['light', 'dark'] as const) {
      document.documentElement.setAttribute('data-theme', theme)
      const unavailableRender = render(<QqCompanionPane remote={undefined} active sampleTabLabel="QQ 分身" />)
      await waitFor(() => {
        expect(screen.getByText(zhT.unavailableCardTitle)).toBeTruthy()
      })
      unavailableRender.unmount()

      const saveSettings = vi.fn(async (input: QqSettingsSaveRequest) => ({
        ok: true as const,
        value: makeOverview({
          revision: input.expectedRevision + 1,
          voiceReplyMode: input.voiceReplyMode ?? 'balanced',
        }),
      }))
      const remote = makeRemote({
        getOverview: vi.fn(async () => ({ ok: true as const, value: makeOverview({ voiceReplyMode: 'balanced' }) })),
        saveSettings,
      })

      const view = render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
      await waitFor(() => {
        expect(screen.getByText(zhT.voiceReplyModeLabel)).toBeTruthy()
      })
      expect(screen.getByText(zhT.voiceReplyModeHint)).toBeTruthy()
      for (const mode of ['text_only', 'rare', 'balanced', 'frequent', 'voice_first'] as const) {
        expect(screen.getByRole('radio', { name: zhT.voiceReplyModeChoice(mode) })).toBeTruthy()
      }
      expect(screen.getByText(zhT.phaseSaved)).toBeTruthy()

      fireEvent.click(screen.getByRole('radio', { name: zhT.voiceReplyModeChoice('frequent') }))
      expect(screen.getByText(zhT.phaseDraft)).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: zhT.saveSettingsButton }))
      await waitFor(() => {
        expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ voiceReplyMode: 'frequent' }))
      })
      await waitFor(() => {
        expect(screen.getByText(zhT.phaseSaved)).toBeTruthy()
      })
      view.unmount()
    }

    // 4. English locale renders all 5 translated labels cleanly
    const enRemote = makeRemote({
      getOverview: vi.fn(async () => ({ ok: true as const, value: makeOverview({ voiceReplyMode: 'rare' }) })),
    })
    render(<QqCompanionPane remote={enRemote} active sampleTabLabel="QQ Companion" />)
    await waitFor(() => {
      expect(screen.getByText(enT.voiceReplyModeLabel)).toBeTruthy()
    })
    expect(screen.getByText(enT.voiceReplyModeHint)).toBeTruthy()
    for (const mode of ['text_only', 'rare', 'balanced', 'frequent', 'voice_first'] as const) {
      expect(screen.getByRole('radio', { name: enT.voiceReplyModeChoice(mode) })).toBeTruthy()
    }
  })

  it('supports owner remote desktop agent mode, session selector, live running cancel button, strict Zod schemas, and zh/en copy', async () => {
    const zhT = createQqTranslator('zh')
    const zhAgent = createQqAgentWorkTranslator('zh')
    const enAgent = createQqAgentWorkTranslator('en')

    // 1. Strict Zod schemas for cancelOwnerAgentTask, saveSettings, and getOverview
    const cancelDesc = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'cancelOwnerAgentTask')
    expect(cancelDesc).toBeDefined()
    expect(cancelDesc?.parameters).toEqual([])
    const cancelResultCodec = cancelDesc?.result
    if (cancelResultCodec?.mode === 'strict') {
      const schema = cancelResultCodec.create()
      const sampleCancel = {
        cancelled: true,
        reason: 'cancelled',
        task: { status: 'cancelled' as const, taskId: 'qq-task-1', sessionId: 'sess-1', summary: '跑单测', updatedAtMs: 5000 },
      }
      expect(schema.parse({ ok: true, value: sampleCancel })).toEqual({ ok: true, value: sampleCancel })
      expect(() => schema.parse({
        ok: true,
        value: { cancelled: true, reason: 'cancelled', task: { status: 'unknown_state' } },
      })).toThrow()
    }

    const saveCodec = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'saveSettings')?.parameters[0]?.codec
    expect(saveCodec?.mode).toBe('strict')
    if (saveCodec?.mode === 'strict') {
      const schema = saveCodec.create()
      expect(schema.parse({ expectedRevision: 3, ownerAgentMode: 'auto', ownerAgentSessionId: 'sess-1' })).toEqual({
        expectedRevision: 3,
        ownerAgentMode: 'auto',
        ownerAgentSessionId: 'sess-1',
      })
      expect(schema.parse({ expectedRevision: 3, ownerAgentMode: 'off', ownerAgentSessionId: null })).toEqual({
        expectedRevision: 3,
        ownerAgentMode: 'off',
        ownerAgentSessionId: null,
      })
      expect(() => schema.parse({ expectedRevision: 3, ownerAgentMode: 'invalid_mode' })).toThrow()
    }

    const overviewCodec = QQ_TYPERT_REMOTE.descriptors.find(d => d.method === 'getOverview')?.result
    expect(overviewCodec?.mode).toBe('strict')
    if (overviewCodec?.mode === 'strict') {
      const ov = makeOverview({
        ownerAgentMode: 'explicit',
        ownerAgentSessionId: 'sess-1',
        ownerAgentTask: { status: 'running', taskId: 'qq-task-1', sessionId: 'sess-1', summary: '运行单测', startedAtMs: 1000, updatedAtMs: 2000 },
        availableAgentSessions: [{ id: 'sess-1', label: 'Avenlo · sess-1' }],
      })
      expect(overviewCodec.create().parse({ ok: true, value: ov })).toEqual({ ok: true, value: ov })
    }

    // 2. Remote bridge invokes cancelOwnerAgentTask cleanly
    const ctx = new Context()
    const bridge = createQqRemoteBridge(ctx)!
    const hostCancel = vi.fn(async () => ({
      ok: true as const,
      value: {
        ok: true as const,
        value: { cancelled: true, reason: 'cancelled', task: { status: 'cancelled' as const, summary: '运行单测' } },
      },
    }))
    ctx.provide('remote:avenloQq', {
      getOverview: vi.fn(async () => ({ ok: true as const, value: { ok: true as const, value: makeOverview() } })),
      cancelOwnerAgentTask: hostCancel,
    } as never)
    expect(await bridge.cancelOwnerAgentTask()).toEqual({
      ok: true,
      value: { cancelled: true, reason: 'cancelled', task: { status: 'cancelled', summary: '运行单测' } },
    })
    expect(hostCancel).toHaveBeenCalledTimes(1)

    // 3. UI interaction across light & dark themes: 3 modes, session selection, save, and running task cancellation
    for (const theme of ['light', 'dark'] as const) {
      document.documentElement.setAttribute('data-theme', theme)
      const saveSettings = vi.fn(async (input: QqSettingsSaveRequest) => ({
        ok: true as const,
        value: makeOverview({
          revision: input.expectedRevision + 1,
          ownerAgentMode: input.ownerAgentMode ?? 'off',
          ownerAgentSessionId: input.ownerAgentSessionId ?? null,
          ownerAgentTask: { status: 'running', taskId: 't-1', sessionId: 'sess-2', summary: '运行测试套件' },
          availableAgentSessions: [
            { id: 'sess-1', label: 'Avenlo · sess-1' },
            { id: 'sess-2', label: '文档整理 · sess-2' },
          ],
        }),
      }))
      const cancelOwnerAgentTask = vi.fn(async () => ({
        ok: true as const,
        value: {
          cancelled: true,
          reason: 'cancelled',
          task: { status: 'cancelled' as const, taskId: 't-1', sessionId: 'sess-2', summary: '运行测试套件' },
        },
      }))
      const remote = makeRemote({
        getOverview: vi.fn(async () => ({
          ok: true as const,
          value: makeOverview({
            ownerAgentMode: 'off',
            ownerAgentSessionId: null,
            ownerAgentTask: { status: 'running', taskId: 't-1', sessionId: 'sess-2', summary: '运行测试套件' },
            availableAgentSessions: [
              { id: 'sess-1', label: 'Avenlo · sess-1' },
              { id: 'sess-2', label: '文档整理 · sess-2' },
            ],
          }),
        })),
        saveSettings,
        cancelOwnerAgentTask,
      })

      const view = render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
      await waitFor(() => {
        expect(screen.getByText(zhAgent.sectionTitle)).toBeTruthy()
      })
      // Renders flat outside <details> with a proper heading.
      const agentHeading = screen.getByRole('heading', { name: zhAgent.sectionTitle })
      expect(agentHeading.closest('details')).toBeNull()
      expect(screen.getByText(zhAgent.sectionSubtitle)).toBeTruthy()
      for (const mode of ['off', 'explicit', 'auto'] as const) {
        expect(screen.getByRole('radio', { name: zhAgent.modeChoice(mode) })).toBeTruthy()
      }
      expect(screen.getByText(zhAgent.taskStatusReadout('running'))).toBeTruthy()
      expect(screen.getByText(zhAgent.taskSummaryText('运行测试套件'))).toBeTruthy()
      expect(screen.getByText(zhAgent.securityNote)).toBeTruthy()

      // Switch to 'auto' and choose target session 'sess-2', then save
      fireEvent.click(screen.getByRole('radio', { name: zhAgent.modeChoice('auto') }))
      const selectEl = screen.getByRole('combobox', { name: zhAgent.targetSessionAria })
      fireEvent.change(selectEl, { target: { value: 'sess-2' } })
      expect(screen.getByText(zhT.phaseDraft)).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: zhT.saveSettingsButton }))
      await waitFor(() => {
        expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({
          ownerAgentMode: 'auto',
          ownerAgentSessionId: 'sess-2',
        }))
      })

      // Click cancel button -> calls cancelOwnerAgentTask and updates live status readout to '已取消'
      const cancelBtn = screen.getByRole('button', { name: zhAgent.cancelTaskButton })
      await act(async () => { fireEvent.click(cancelBtn) })
      expect(cancelOwnerAgentTask).toHaveBeenCalledTimes(1)
      await waitFor(() => {
        expect(screen.getByText(zhAgent.taskStatusReadout('cancelled'))).toBeTruthy()
        expect(screen.getByText(zhAgent.cancelledFeedback)).toBeTruthy()
      })
      expect(screen.queryByRole('button', { name: zhAgent.cancelTaskButton })).toBeNull()
      view.unmount()
    }

    // 4. English locale renders all translated copy cleanly without raw Chinese
    const enRemote = makeRemote({
      getOverview: vi.fn(async () => ({
        ok: true as const,
        value: makeOverview({
          ownerAgentMode: 'explicit',
          ownerAgentSessionId: null,
          ownerAgentTask: { status: 'running', taskId: 't-en', summary: 'Run tests' },
          availableAgentSessions: [{ id: 'sess-en', label: 'Avenlo · sess-en' }],
        }),
      })),
    })
    render(<QqCompanionPane remote={enRemote} active sampleTabLabel="QQ Companion" />)
    await waitFor(() => {
      expect(screen.getByText(enAgent.sectionTitle)).toBeTruthy()
    })
    expect(screen.getByRole('heading', { name: enAgent.sectionTitle }).closest('details')).toBeNull()
    expect(screen.getByText(enAgent.sectionSubtitle)).toBeTruthy()
    for (const mode of ['off', 'explicit', 'auto'] as const) {
      expect(screen.getByRole('radio', { name: enAgent.modeChoice(mode) })).toBeTruthy()
    }
    expect(screen.getByText(enAgent.taskStatusReadout('running'))).toBeTruthy()
    expect(screen.getByRole('button', { name: enAgent.cancelTaskButton })).toBeTruthy()
    expect(screen.getByText(enAgent.securityNote)).toBeTruthy()
  })

  it('shows post-QR empty ownerQq callout with focus action, single surf control, voice audition placement, and folded idle agent section', async () => {
    const zhT = createQqTranslator('zh')
    const zhAgent = createQqAgentWorkTranslator('zh')
    const remote = makeRemote({
      getOverview: vi.fn(async () => ({
        ok: true as const,
        value: makeOverview({
          gatewayStatus: 'connected',
          maskedOwnerQq: '',
          ownerAgentMode: 'off',
          ownerAgentTask: { status: 'idle' },
        }),
      })),
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
    await waitFor(() => { expect(screen.getByText(zhT.phaseSaved)).toBeTruthy() })

    // Post-QR empty ownerQq callout renders with role="status" and focuses Owner QQ input.
    const callout = screen.getByRole('status')
    expect(callout.textContent).toContain('还差一步：填写你的 QQ 号')
    const ownerInput = screen.getByRole('textbox', { name: zhT.ownerQqField })
    fireEvent.click(within(callout).getByRole('button', { name: '去填写 QQ 号' }))
    expect(document.activeElement).toBe(ownerInput)

    // Typing an Owner QQ hides the empty-owner callout immediately.
    fireEvent.change(ownerInput, { target: { value: '12345678' } })
    expect(screen.queryByText('还差一步：填写你的 QQ 号')).toBeNull()

    // Unrelated Bilibili & idle-watching cross-tab filler is removed from Preferences & Voice.
    expect(screen.queryByRole('checkbox', { name: zhT.surfEnableCheck })).toBeNull()
    expect(screen.queryByRole('button', { name: zhT.login.manageBiliLink })).toBeNull()

    // Audition button resides inside voice section (outside saveFooter) alongside heading.
    const voiceHeading = screen.getByRole('heading', { name: zhT.voiceCardTitle })
    const voiceGroup = voiceHeading.closest<HTMLElement>('[role="group"]')!
    expect(within(voiceGroup).getByRole('button', { name: zhT.auditionButton })).toBeTruthy()

    // Entertainment and Agent work sections render flat (zero <details>), hiding redundant '空闲' header badge when idle.
    expect(screen.getByRole('heading', { name: '互动与娱乐' }).closest('details')).toBeNull()
    const agentHeading = screen.getByRole('heading', { name: zhAgent.sectionTitle })
    expect(agentHeading.closest('details')).toBeNull()
    const agentHeader = agentHeading.closest('div')?.parentElement
    expect(agentHeader?.textContent).not.toContain(zhAgent.taskStateLabel('idle'))

    // Ledger tab remains directly accessible via sub-tabs.
    fireEvent.click(screen.getByRole('tab', { name: zhT.tabLedger(2) }))
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: zhT.tabLedger(2) }).getAttribute('aria-selected')).toBe('true')
    })
  })

  it('polls overview every 3s while ownerAgentTask runs, skips when hidden, and clears interval on completion and unmount', async () => {
    vi.useFakeTimers()
    const origVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    const setVisibility = (value: 'visible' | 'hidden'): void => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value })
    }
    try {
      setVisibility('visible')
      const runningOv = makeOverview({
        ownerAgentMode: 'explicit',
        ownerAgentTask: { status: 'running', taskId: 'poll-1', sessionId: 'sess-1', summary: '执行检查中' },
        availableAgentSessions: [{ id: 'sess-1', label: 'Avenlo · sess-1' }],
      })
      const completedOv = makeOverview({
        ownerAgentMode: 'explicit',
        ownerAgentTask: { status: 'completed', taskId: 'poll-1', sessionId: 'sess-2', summary: '全部通过' },
        availableAgentSessions: [
          { id: 'sess-1', label: 'Avenlo · sess-1' },
          { id: 'sess-2', label: 'Avenlo · sess-2' },
        ],
      })
      const getOverview = vi.fn()
        .mockResolvedValueOnce({ ok: true as const, value: runningOv })
        .mockResolvedValueOnce({ ok: true as const, value: runningOv })
        .mockResolvedValueOnce({ ok: true as const, value: completedOv })
      const remote = makeRemote({ getOverview })
      const zhAgent = createQqAgentWorkTranslator('zh')

      const view = render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
      expect(getOverview).toHaveBeenCalledTimes(1)
      expect(screen.getByText(zhAgent.taskStatusReadout('running'))).toBeTruthy()

      // Hidden tab skips polling tick.
      setVisibility('hidden')
      await act(async () => { vi.advanceTimersByTime(3000) })
      expect(getOverview).toHaveBeenCalledTimes(1)

      // Visible tab polls and keeps running state fresh.
      setVisibility('visible')
      await act(async () => { vi.advanceTimersByTime(3000); await Promise.resolve() })
      expect(getOverview).toHaveBeenCalledTimes(2)

      // Next tick transitions task to completed, adds new session, and stops polling immediately.
      await act(async () => { vi.advanceTimersByTime(3000); await Promise.resolve(); await Promise.resolve() })
      expect(getOverview).toHaveBeenCalledTimes(3)
      expect(screen.getByText(zhAgent.taskStatusReadout('completed'))).toBeTruthy()
      const sessionSelect = screen.getByRole('combobox', { name: zhAgent.targetSessionAria })
      expect(within(sessionSelect).getByText('Avenlo · sess-2')).toBeTruthy()

      await act(async () => { vi.advanceTimersByTime(9000) })
      expect(getOverview).toHaveBeenCalledTimes(3)
      view.unmount()

      // Unmounting while still running clears the active interval with zero leaked calls.
      const leakOv = makeOverview({
        ownerAgentMode: 'auto',
        ownerAgentTask: { status: 'running', taskId: 'poll-2', summary: '长任务' },
      })
      const leakGetOverview = vi.fn(async () => ({ ok: true as const, value: leakOv }))
      const leakView = render(<QqCompanionPane remote={makeRemote({ getOverview: leakGetOverview })} active sampleTabLabel="QQ 分身" />)
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
      expect(leakGetOverview).toHaveBeenCalledTimes(1)
      leakView.unmount()
      await act(async () => { vi.advanceTimersByTime(9000) })
      expect(leakGetOverview).toHaveBeenCalledTimes(1)
    } finally {
      if (origVisibility) Object.defineProperty(document, 'visibilityState', origVisibility)
      else Reflect.deleteProperty(document, 'visibilityState')
      vi.useRealTimers()
    }
  })
})
