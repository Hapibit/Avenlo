/**
 * Regression tests for strict snake_case/camelCase alias normalization and
 * zero-silent-drop unknown-key rejection on `avenlo_practice_boundary`.
 */

import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import { assertPracticeBoundaryKeys, parsePracticeProtectArgs } from '../src/tools-boundary-args.ts'

describe('practice boundary tool strict argument guards', () => {
  it('accepts camelCase and snake_case globs for protect and rejects dual conflicts or unknown keys', () => {
    expect(parsePracticeProtectArgs({ protected_globs: ['src/core/**'], allow_globs: ['src/core/foo.ts'], note: 'ok' } as never))
      .toEqual({ protectedGlobs: ['src/core/**'], allowGlobs: ['src/core/foo.ts'], note: 'ok' })

    expect(() => parsePracticeProtectArgs({ protectedGlobs: ['a'], protected_globs: ['b'] } as never))
      .toThrow(ToolArgsError)

    expect(() => parsePracticeProtectArgs({ protectedGlobs: ['a'], globs: ['b'] } as never))
      .toThrow(ToolArgsError)
  })

  it('rejects extra fields on status and clear actions instead of silently ignoring them', () => {
    expect(() => { assertPracticeBoundaryKeys({ action: 'status' }, 'status') }).not.toThrow()
    expect(() => { assertPracticeBoundaryKeys({ action: 'clear' }, 'clear') }).not.toThrow()
    expect(() => { assertPracticeBoundaryKeys({ action: 'status', protectedGlobs: ['src/**'] }, 'status') })
      .toThrow(ToolArgsError)
    expect(() => { assertPracticeBoundaryKeys({ action: 'clear', force: true }, 'clear') })
      .toThrow(ToolArgsError)
  })
})
