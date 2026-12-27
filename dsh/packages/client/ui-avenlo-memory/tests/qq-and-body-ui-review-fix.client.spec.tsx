// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { COMPANION_QQ_TOOLVIEW_MAP } from '../src/client/companion-qq-toolviews.tsx'
import { vitalReservePercent } from '../src/client/lifestyle-helpers.ts'
import { en, zh, type MemoryKey } from '../src/client/locales.ts'
import { createQqTranslator } from '../src/client/qq/locales.ts'
import type {
  QqCompanionUiOverview,
  QqCompanionUiRemote,
  QqContactTrustStatus,
  QqLoginStateSnapshot,
} from '../src/client/qq/qq-contract.ts'
import { QqCompanionPane } from '../src/client/qq/QqCompanionPane.tsx'
import {
  computeSettingsFormPhase,
  createInitialQqUiState,
  reduceQqUiState,
} from '../src/client/qq/qq-ui-controller.ts'
import type { ToolBlockLike } from '../src/client/toolview-locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function makeTranslator(dict: Readonly<Record<string, string>>) {
  return (key: MemoryKey, params?: Record<string, string | number>): string => {
    let text = dict[key] ?? key
    if (params !== undefined) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }
}

const tZh = makeTranslator(zh)
const tEn = makeTranslator(en)

function makeArgs(record: Readonly<Record<string, unknown>>): ToolBlockLike['args'] {
  return {
    text: key => (typeof record[key] === 'string' ? record[key] : undefined),
    value: key => (typeof record[key] === 'string' ? undefined : record[key]),
    keys: () => Object.keys(record),
  }
}

function makeOverview(overrides: Partial<QqCompanionUiOverview> = {}): QqCompanionUiOverview {
  return {
    availability: 'available',
    revision: 1,
    gatewayStatus: 'connected',
    maskedBotQq: '12****34',
    maskedOwnerQq: '56****78',
    wsUrl: 'ws://127.0.0.1:3001',
    hasOneBotToken: false,
    activeDeliveryTarget: 'desktop_pet',
    silentLatchActive: false,
    ttsConfig: {
      backend: 'edge-whale',
      voiceId: 'zh-CN-XiaoyiNeural',
      speechRate: 1,
      hasApiKey: false,
    },
    surfConfig: {
      enabled: false,
      publicCommentLockedOff: true,
      biliPausedUntilMs: null,
      dailyTokensUsed: 0,
      dailyTokensCap: 12000,
    },
    surfStatus: {
      enabled: false,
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
    ...overrides,
  }
}

function makeLoginState(): QqLoginStateSnapshot {
  return {
    safetyAcknowledged: true,
    mode: 'managed',
    platformSupported: true,
    qq: { installed: true, running: false },
    napcat: {
      installed: true,
      running: true,
      version: '4.18.42',
      webuiPort: 6099,
      onebotPort: 3001,
      webuiUrl: '',
      mirrorBase: '',
      hasWebuiToken: false,
      lastError: '',
      lastErrorCode: '',
    },
    installJob: { state: 'idle', stage: '', percent: 0, log: '' },
    login: { phase: 'ready', isLogin: true, qrDataUrl: '', error: '', maskedUin: '12****34', nickname: 'Bot', quickList: [] },
    bili: { loggedIn: false, maskedUid: '', uname: '', phase: 'idle', qrDataUrl: '', qrKey: '', error: '' },
  }
}

function makeRemote(overrides: Partial<QqCompanionUiRemote> = {}): QqCompanionUiRemote {
  const ov = makeOverview()
  const loginState = makeLoginState()
  return {
    getOverview: vi.fn(async () => ({ ok: true as const, value: ov })),
    getLoginState: vi.fn(async () => ({ ok: true as const, value: loginState })),
    performLoginAction: vi.fn(async () => ({ ok: true as const, value: loginState })),
    importLocalNapCat: vi.fn(async () => ({ ok: true as const, value: loginState })),
    triggerSurfNow: vi.fn(async () => ({
      ok: true as const,
      value: { surfed: false, reason: 'surf_disabled', surfStatus: ov.surfStatus },
    })),
    saveSettings: vi.fn(async () => ({ ok: true as const, value: ov })),
    auditionVoice: vi.fn(async () => ({
      ok: true as const,
      value: { durationMs: 300, mimeType: 'audio/wav' as const, audioBase64: 'UklGRg==' },
    })),
    listStickers: vi.fn(async () => ({ ok: true as const, value: [] })),
    uploadSticker: vi.fn(async () => ({ ok: false as const, code: 'UNAVAILABLE' as const, message: 'not used' })),
    updateSticker: vi.fn(async () => ({ ok: false as const, code: 'NOT_FOUND' as const, message: 'not used' })),
    deleteSticker: vi.fn(async () => ({ ok: false as const, code: 'NOT_FOUND' as const, message: 'not used' })),
    listSurfAndSocialLedger: vi.fn(async () => ({
      ok: true as const,
      value: { surfItems: [], peerProfiles: [] },
    })),
    clearSocialScope: vi.fn(async () => ({ ok: true as const, value: { clearedScopeKey: '', remainingPeers: 0 } })),
    triggerPanicSilent: vi.fn(async () => ({
      ok: true as const,
      value: {
        silent: true as const,
        activeDeliveryTarget: 'silent' as const,
        triggeredAtMs: 0,
        elapsedMs: 1,
        eventName: 'avenlo/silent-changed' as const,
      },
    })),
    listConversations: vi.fn(async () => ({ ok: true as const, value: [] })),
    listMessages: vi.fn(async () => ({ ok: true as const, value: [] })),
    syncContacts: vi.fn(async () => ({
      ok: true as const,
      value: { friendsCount: 0, groupsCount: 0, syncedAt: 0, conversations: [] },
    })),
    sendManualMessage: vi.fn(async () => ({
      ok: false as const,
      code: 'UNAVAILABLE' as const,
      message: 'not used',
    })),
    setContactTrust: vi.fn(async (input: { readonly scopeKey: string; readonly trustStatus: QqContactTrustStatus }) => ({
      ok: true as const,
      value: input,
    })),
    pushTestNudge: vi.fn(async () => ({
      ok: true as const,
      value: { delivered: true, reason: 'delivered', targetQq: '56****78', sentAt: 0 },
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

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('F-07: QqCompanionPane initial loading phase and unavailable retry', () => {
  it('computes loading phase on initial state instead of flashing unavailable', () => {
    const initial = createInitialQqUiState()
    expect(computeSettingsFormPhase(initial)).toBe('loading')

    const failed = reduceQqUiState(initial, { type: 'LOAD_UNAVAILABLE', reason: 'UNAVAILABLE' })
    expect(computeSettingsFormPhase(failed)).toBe('unavailable')

    const loaded = reduceQqUiState(initial, {
      type: 'LOAD_SUCCESS',
      overview: makeOverview(),
      stickers: [],
      surfItems: [],
      peerProfiles: [],
    })
    expect(computeSettingsFormPhase(loaded)).toBe('saved')
  })

  it('shows loading state on initial mount without flashing unavailable, then resolves to ready', async () => {
    const zhT = createQqTranslator('zh')
    const pendingOverview = deferred<{ ok: true; value: QqCompanionUiOverview }>()
    const remote = makeRemote({
      getOverview: vi.fn(() => pendingOverview.promise),
    })

    render(<QqCompanionPane remote={remote} active sampleTabLabel="QQ 分身" />)

    // While first load is still in flight, must show loading state and MUST NOT flash unavailable
    expect(screen.queryByText(zhT.unavailableCardTitle)).toBeNull()
    expect(screen.getByRole('status')).toBeTruthy()

    await act(async () => {
      pendingOverview.resolve({ ok: true, value: makeOverview() })
      await pendingOverview.promise
    })

    await waitFor(() => {
      expect(screen.getByText(zhT.phaseSaved)).toBeTruthy()
    })
    expect(screen.queryByText(zhT.unavailableCardTitle)).toBeNull()
  })

  it('renders failure reason and working retry button on unavailable, recovering to ready (zh & en)', async () => {
    for (const [locale, tabLabel, expectedRetry] of [
      ['zh', 'QQ 分身', '重试'],
      ['en', 'QQ Companion', 'Retry'],
    ] as const) {
      const t = createQqTranslator(locale)
      const secondAttempt = deferred<{ ok: true; value: QqCompanionUiOverview }>()
      const getOverview = vi.fn()
        .mockResolvedValueOnce({ ok: false as const, code: 'UNAVAILABLE', message: 'qq.err.transport' })
        .mockImplementationOnce(() => secondAttempt.promise)
      const remote = makeRemote({ getOverview })

      const view = render(<QqCompanionPane remote={remote} active sampleTabLabel={tabLabel} />)

      await waitFor(() => {
        expect(screen.getByText(t.unavailableCardTitle)).toBeTruthy()
      })
      expect(screen.getByText(locale === 'zh' ? '本地连接中断，请重试' : 'Local connection interrupted')).toBeTruthy()

      const retryButton = screen.getByRole('button', { name: expectedRetry })
      fireEvent.click(retryButton)

      // While retry is in flight, show loading state instead of unavailable card
      expect(screen.queryByText(t.unavailableCardTitle)).toBeNull()
      expect(screen.getByRole('status')).toBeTruthy()
      expect(getOverview).toHaveBeenCalledTimes(2)

      await act(async () => {
        secondAttempt.resolve({ ok: true, value: makeOverview() })
        await secondAttempt.promise
      })

      await waitFor(() => {
        expect(screen.getByText(t.phaseSaved)).toBeTruthy()
      })
      view.unmount()
    }
  })
})

describe('F-08b: CompanionBodyToolView inverts hunger/thirst/sleepiness consistently with BodyPane', () => {
  const BodyToolView = COMPANION_QQ_TOOLVIEW_MAP['avenlo_companion_body']
  const VitalsToolView = COMPANION_QQ_TOOLVIEW_MAP['avenlo_companion_vitals']

  function expandCard(container: HTMLElement): void {
    const row = container.querySelector<HTMLElement>('[data-disclosure-row][role="button"]')
    expect(row).not.toBeNull()
    if (row !== null) fireEvent.click(row)
  }

  it('renders positive satiety, hydration, and energy from [companion_body] DSL matching vitalReservePercent', () => {
    expect(BodyToolView).toBeDefined()
    if (BodyToolView === undefined) return

    const hunger = 0.25
    const thirst = 0.2
    const sleepiness = 0.15
    const expectedSatiety = vitalReservePercent(hunger)
    const expectedHydration = vitalReservePercent(thirst)
    const expectedEnergy = vitalReservePercent(sleepiness)

    const dslText = [
      '[companion_body] simulated=true | day=2026-12-28 | mood=平静 | phase=卵泡期(day 6)',
      'physical: hunger=25%, thirst=20%, sleepiness=15%, glucose=65%, temp=36.6°C',
    ].join('\n')

    const { container, rerender } = render(
      <BodyToolView
        phase="result"
        toolName="avenlo_companion_body"
        t={tZh}
        block={{
          args: makeArgs({ action: 'get' }),
          content: [{ type: 'text', text: dslText }],
        }}
      />,
    )
    expandCard(container)
    expect(container.textContent).toContain(`饱腹度 ${expectedSatiety}%`)
    expect(container.textContent).toContain(`水分 ${expectedHydration}%`)
    expect(container.textContent).toContain(`精力 ${expectedEnergy}%`)
    expect(container.textContent).not.toContain('饱腹度 25%')
    expect(container.textContent).not.toContain('水分 20%')
    expect(container.textContent).not.toContain('精力 15%')

    rerender(
      <BodyToolView
        phase="result"
        toolName="avenlo_companion_body"
        t={tEn}
        block={{
          args: makeArgs({ action: 'get' }),
          content: [{ type: 'text', text: dslText }],
        }}
      />,
    )
    expect(container.textContent).toContain(`Satiety ${expectedSatiety}%`)
    expect(container.textContent).toContain(`Hydration ${expectedHydration}%`)
    expect(container.textContent).toContain(`Energy ${expectedEnergy}%`)
  })

  it('handles small percent tokens like 0.5% and raw 0..1 values accurately without mis-scaling', () => {
    expect(BodyToolView).toBeDefined()
    expect(VitalsToolView).toBeDefined()
    if (BodyToolView === undefined || VitalsToolView === undefined) return

    const { container } = render(
      <BodyToolView
        phase="result"
        toolName="avenlo_companion_body"
        t={tZh}
        block={{
          args: makeArgs({ action: 'get' }),
          content: [{
            type: 'text',
            text: '[companion_body] simulated=true | day=2026-12-28\nphysical: hunger=0.5%, thirst=0%, sleepiness=100%',
          }],
        }}
      />,
    )
    expandCard(container)
    expect(container.textContent).toContain('饱腹度 100%')
    expect(container.textContent).toContain('水分 100%')
    expect(container.textContent).toContain('精力 0%')
    expect(container.textContent).not.toContain('饱腹度 50%')
  })
})
