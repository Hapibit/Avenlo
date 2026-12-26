import { describe, expect, it } from 'vitest'
import { executeLiveCommand, LIVE_COMMAND_DESCRIPTION } from '../src/command.ts'

describe('/live', () => {
  it('registers a localized Chinese menu description instead of raw English', () => {
    expect(LIVE_COMMAND_DESCRIPTION).toContain('实时语音')
    expect(LIVE_COMMAND_DESCRIPTION).not.toMatch(/start or inspect realtime voice/iu)
  })

  it('prints localized usage with Ctrl+Shift+L on help and 中文帮助 without DSH or Space-mute jargon', () => {
    for (const rawInput of [' help ', ' 帮助 ']) {
      const result = executeLiveCommand({ rawInput } as never)
      expect(result.kind).toBe('success')
      expect(result.text).toContain('Ctrl+Shift+L')
      expect(result.text).toContain('Avenlo Voice')
      expect(result.text).not.toContain('DSH')
      expect(result.text).not.toMatch(/Space mutes/iu)
    }
  })

  it('points at the composer control with Ctrl+Shift+L by default', () => {
    const result = executeLiveCommand({ rawInput: '' } as never)
    expect(result.kind).toBe('success')
    expect(result.text).toContain('Ctrl+Shift+L')
  })
})
