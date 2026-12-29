// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { NS, zh } from '../src/client/locales.ts'
import { formatFriendlyPetError, formatPetFailureDetail } from '../src/client/pet-error.ts'
import {
  DEFAULT_WHISPER_INTERVAL,
  PetProactiveSection,
  type PetProactiveSectionProps,
} from '../src/client/PetProactiveSection.tsx'
import { petFixture } from './fixture.client.ts'

afterEach(cleanup)

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const translate: TranslateNS<typeof NS> = (key, params) => {
  const message = messages[key] ?? key
  return message.replace(/\{([^}]+)\}/gu, (match: string, name: string) =>
    params !== undefined && Object.hasOwn(params, name) ? String(params[name]) : match)
}

function buildProactiveProps(overrides?: Partial<PetProactiveSectionProps>): PetProactiveSectionProps {
  return {
    petId: 'avenlo-pet',
    fieldId: 'pet-test',
    data: petFixture(),
    ready: true,
    t: translate,
    feedbackScope: 'page',
    feedback: null,
    failed: false,
    failureDetail: null,
    savedAutomatic: { enabled: false, minMinutes: 60, maxMinutes: 180 },
    currentIntervalEdit: null,
    automatic: DEFAULT_WHISPER_INTERVAL,
    validAutomaticInterval: true,
    profileBaseRevision: null,
    profileEdit: null,
    setIntervalEdit: vi.fn(),
    setWhisperInterval: vi.fn(),
    setProfileBaseRevision: vi.fn(),
    setProfileEdit: vi.fn(),
    writeProfile: vi.fn(async () => 4),
    run: vi.fn(async () => true),
    ...overrides,
  }
}

describe('formatFriendlyPetError', () => {
  it('maps raw network, URL, auth, rate-limit, 5xx, stack, and runtime errors into localized copy', () => {
    const fallbackZh = '保存失败，请稍后重试。'
    const fallbackEn = 'Could not save settings. Please try again.'

    expect(formatFriendlyPetError(new Error('connect ECONNREFUSED 127.0.0.1:9000'), fallbackZh))
      .toBe('网络连接失败，请确认服务可用后重试。')
    expect(formatFriendlyPetError(new Error('read ECONNRESET'), fallbackZh))
      .toBe('网络连接失败，请确认服务可用后重试。')
    expect(formatFriendlyPetError(new Error('getaddrinfo ENOTFOUND api.example.com'), fallbackZh))
      .toBe('网络连接失败，请确认服务可用后重试。')
    expect(formatFriendlyPetError(new Error('fetch failed'), fallbackZh))
      .toBe('网络连接失败，请确认服务可用后重试。')
    expect(formatFriendlyPetError(new Error('ERR_INVALID_URL: not-a-url'), fallbackZh))
      .toBe('服务地址格式无效，请检查后重试。')
    expect(formatFriendlyPetError(new Error('request timeout after 5000ms'), fallbackZh))
      .toBe('请求超时，请检查连接后重试。')
    expect(formatFriendlyPetError(new Error('HTTP 401 Unauthorized'), fallbackZh))
      .toBe('鉴权失败或无访问权限，请检查 API Key 与配置。')
    expect(formatFriendlyPetError(new Error('HTTP 403 Forbidden'), fallbackZh))
      .toBe('鉴权失败或无访问权限，请检查 API Key 与配置。')
    expect(formatFriendlyPetError(new Error('429 Too Many Requests'), fallbackZh))
      .toBe('请求过于频繁或额度不足，请稍后重试。')
    expect(formatFriendlyPetError(new Error('503 Service Unavailable'), fallbackZh))
      .toBe('服务暂时不可用，请稍后重试。')
    expect(formatFriendlyPetError(new Error('boom\n    at PetPage (file:///x.tsx:10:2)'), fallbackZh))
      .toBe(fallbackZh)
    expect(formatFriendlyPetError(new TypeError('Cannot read properties of undefined'), fallbackZh))
      .toBe(fallbackZh)

    expect(formatFriendlyPetError(new Error('ECONNREFUSED'), fallbackEn))
      .toBe('Network connection failed. Please check that the service is reachable and try again.')
    expect(formatFriendlyPetError(new Error('429 rate limit'), fallbackEn, 'en-US'))
      .toBe('Too many requests or quota exceeded. Please try again later.')
    expect(formatPetFailureDetail(new TypeError('Cannot read properties of undefined'), fallbackZh)).toBeNull()
    expect(formatPetFailureDetail(new Error('ECONNREFUSED'), fallbackZh))
      .toBe('网络连接失败，请确认服务可用后重试。')
  })

  it('preserves localized user messages and domain errors', () => {
    const fallbackZh = '保存失败，请稍后重试。'
    expect(formatFriendlyPetError(new Error('pet: revision conflict'), fallbackZh)).toBe('pet: revision conflict')
    expect(formatFriendlyPetError(new Error('whisper network failed'), fallbackZh)).toBe('whisper network failed')
    expect(formatFriendlyPetError(new Error('disk locked'), fallbackZh)).toBe('disk locked')
    expect(formatFriendlyPetError(new Error('目录不可写，请更换位置。'), fallbackZh)).toBe('目录不可写，请更换位置。')
  })
})

describe('PetProactiveSection whisper interval disclosure layout', () => {
  it('folds whisper interval inputs into a disclosure, auto-opens it on an invalid range, and surfaces the alert', () => {
    const props = buildProactiveProps()
    const { rerender } = render(<PetProactiveSection {...props} />)

    const sectionTitle = screen.getByText(zh.whisperIntervalAdvanced)
    const details = sectionTitle.closest('details')
    expect(details).not.toBeNull()
    expect(details?.open).toBe(false)

    const minInput = screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.whisperMinimum })
    const maxInput = screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.whisperMaximum })
    expect(minInput.closest('details')).toBe(details)
    expect(maxInput.closest('details')).toBe(details)
    expect(minInput.value).toBe('60')
    expect(maxInput.value).toBe('180')
    expect(screen.queryByRole('alert')).toBeNull()

    rerender(<PetProactiveSection {...buildProactiveProps({ validAutomaticInterval: false })} />)
    expect(screen.getByText(zh.whisperIntervalAdvanced).closest('details')?.open).toBe(true)
    expect(screen.getByRole('alert').textContent).toContain(zh.whisperIntervalInvalid)

    rerender(<PetProactiveSection {...buildProactiveProps({
      currentIntervalEdit: {
        baseMin: 60,
        baseMax: 180,
        interval: { minMinutes: 90, maxMinutes: 180 },
      },
      automatic: { minMinutes: 90, maxMinutes: 180 },
    })} />)
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.whisperMinimum }).value).toBe('90')
  })
})
