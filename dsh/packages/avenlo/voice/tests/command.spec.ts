import { describe, expect, it } from 'vitest'
import { executeLiveCommand } from '../src/command.ts'

describe('/live', () => {
  it('prints usage with Ctrl+Shift+L on help', () => {
    const result = executeLiveCommand({ rawInput: ' help ' } as never)
    expect(result.kind).toBe('success')
    expect(result.text).toContain('Ctrl+Shift+L')
    expect(result.text).toContain('Avenlo Voice')
  })

  it('points at the composer control with Ctrl+Shift+L by default', () => {
    const result = executeLiveCommand({ rawInput: '' } as never)
    expect(result.kind).toBe('success')
    expect(result.text).toContain('Ctrl+Shift+L')
  })
})
