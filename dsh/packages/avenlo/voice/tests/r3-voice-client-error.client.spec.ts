import { describe, expect, it } from 'vitest'
import { formatFriendlyLiveError } from '../src/client/live-error.js'
import { en, zh } from '../src/client/locales.js'

describe('R3-W1 voice client friendly errors', () => {
  it('maps unconfigured API keys and raw English technical errors to user-friendly Chinese messages without leaking internals', () => {
    const fallbackZh = zh['error.friendly.unknown']
    const fallbackEn = en['error.friendly.unknown']

    expect(formatFriendlyLiveError(new Error('API key is not configured'), fallbackZh))
      .toBe('尚未配置语音服务 API Key，请在「设置 → 语音通话」中填写。')
    expect(formatFriendlyLiveError(new Error('API_KEY_REQUIRED'), fallbackZh))
      .toBe('尚未配置语音服务 API Key，请在「设置 → 语音通话」中填写。')
    expect(formatFriendlyLiveError(new Error('missing api key'), fallbackZh))
      .toBe('尚未配置语音服务 API Key，请在「设置 → 语音通话」中填写。')

    expect(formatFriendlyLiveError(new Error('WebSocket is not open: readyState 3 (CLOSED)'), fallbackZh))
      .toBe(zh['error.friendly.network'])
    expect(formatFriendlyLiveError(new Error('ENOENT: no such file or directory, open "/tmp/x"'), fallbackZh))
      .toBe(fallbackZh)
    expect(formatFriendlyLiveError(new Error('SQLITE_BUSY: database is locked'), fallbackZh))
      .toBe(fallbackZh)
    expect(formatFriendlyLiveError(new Error('Unexpected token < in JSON at position 0'), fallbackZh))
      .toBe(fallbackZh)
    expect(formatFriendlyLiveError(new Error('Omni voice save failed'), fallbackZh))
      .toBe(fallbackZh)

    // Safe localized Chinese copy is preserved; English domain copy is preserved under English locale.
    expect(formatFriendlyLiveError(new Error('当前音色仍在审核中，请稍后再试。'), fallbackZh))
      .toBe('当前音色仍在审核中，请稍后再试。')
    expect(formatFriendlyLiveError(new Error(en['settings.connection.workspaceMismatch']), fallbackEn))
      .toBe(en['settings.connection.workspaceMismatch'])
    expect(formatFriendlyLiveError(new Error('SQLITE_BUSY: database is locked'), fallbackEn))
      .toBe(fallbackEn)
  })
})
