// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { fireEvent } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PracticeUiStatus } from '@deepseek-ai/dsh-avenlo-practice/types'
import { PracticeCapsule } from '../src/client/PracticeCapsule.tsx'
import { en, zh } from '../src/client/locales.ts'
import {
  MAX_PRACTICE_GLOB_BRACE_EXPANSIONS,
  evaluatePracticePathProtection,
  expandPracticeGlobBraces,
  isWindowsPracticeClient,
  matchPracticeGlob,
  normalizePracticeRelativePath,
  previewPracticePathProtection,
} from '../src/client/practice-path-preview.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

function formatZh(key: string, params?: Readonly<Record<string, unknown>>): string {
  const dict: Readonly<Record<string, string>> = zh
  let text = dict[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

describe('Practice Guard instant path protection preview', () => {
  it('normalizes Windows backslashes and evaluates **, *, ? globs accurately with allow override precedence', () => {
    expect(normalizePracticeRelativePath('  .\\src\\core\\algo.ts  ')).toBe('src/core/algo.ts')
    expect(normalizePracticeRelativePath('///tests//unit\\algo.spec.ts/')).toBe('tests/unit/algo.spec.ts')
    expect(normalizePracticeRelativePath('   ')).toBe('')
    expect(normalizePracticeRelativePath('./')).toBe('')
    expect(normalizePracticeRelativePath('src\0bad.ts')).toBe('')

    expect(matchPracticeGlob('src/**', 'src\\algo.ts')).toBe(true)
    expect(matchPracticeGlob('src/**', 'src/core/deep/algo.ts')).toBe(true)
    expect(matchPracticeGlob('src/**', 'src')).toBe(true)
    expect(matchPracticeGlob('src/**', 'src2/algo.ts')).toBe(false)

    expect(matchPracticeGlob('**/*.spec.ts', 'algo.spec.ts')).toBe(true)
    expect(matchPracticeGlob('**/*.spec.ts', 'tests\\unit\\algo.spec.ts')).toBe(true)
    expect(matchPracticeGlob('**/*.spec.ts', 'tests/unit/algo.ts')).toBe(false)

    expect(matchPracticeGlob('src/*.ts', 'src/algo.ts')).toBe(true)
    expect(matchPracticeGlob('src/*.ts', 'src/sub/algo.ts')).toBe(false)

    expect(matchPracticeGlob('src/a?.ts', 'src/ab.ts')).toBe(true)
    expect(matchPracticeGlob('src/a?.ts', 'src/a.ts')).toBe(false)
    expect(matchPracticeGlob('src/a?.ts', 'src/abc.ts')).toBe(false)
    expect(matchPracticeGlob('src/a?.ts', 'src/a/.ts')).toBe(false)

    expect(matchPracticeGlob('src/**', 'SRC\\Algo.ts', { caseInsensitive: true })).toBe(true)
    expect(matchPracticeGlob('src/**', 'SRC\\Algo.ts', { caseInsensitive: false })).toBe(false)

    // Invalid traversal or empty patterns fail closed without throwing.
    expect(matchPracticeGlob('../secret/**', 'secret/a.ts')).toBe(false)
    expect(matchPracticeGlob('', 'src/algo.ts')).toBe(false)

    // Precedence: empty -> unprotected -> allowed-override -> protected.
    expect(evaluatePracticePathProtection('   ', ['**'], ['tests/**'])).toBe('empty')
    expect(evaluatePracticePathProtection('src\\algo.ts', ['**'], ['tests/**'])).toBe('protected')
    expect(evaluatePracticePathProtection('tests\\algo.spec.ts', ['**'], ['tests/**'])).toBe('allowed-override')
    expect(evaluatePracticePathProtection('docs\\readme.md', ['src/**'], ['tests/**'])).toBe('unprotected')

    expect(previewPracticePathProtection('tests\\algo.spec.ts', ['**'], ['tests/**'])).toEqual({
      verdict: 'allowed-override',
      normalizedPath: 'tests/algo.spec.ts',
      matchedRule: 'tests/**',
    })
  })

  it('remains polynomial-time and immune to ReDoS on pathological glob patterns', () => {
    const adversarialPattern = `${'**/'.repeat(12)}${'*a'.repeat(18)}*b`
    const adversarialPath = `${'a/'.repeat(24)}${'a'.repeat(40)}c`
    const startedAt = performance.now()
    const matched = matchPracticeGlob(adversarialPattern, adversarialPath)
    const elapsedMs = performance.now() - startedAt
    expect(matched).toBe(false)
    expect(elapsedMs).toBeLessThan(100)
  })

  it('supports bounded single-level {a,b} brace alternations and enforces nested/oversized brace safety caps', () => {
    expect(MAX_PRACTICE_GLOB_BRACE_EXPANSIONS).toBe(32)
    expect(expandPracticeGlobBraces('src/**/*.{ts,tsx}')).toEqual(['src/**/*.ts', 'src/**/*.tsx'])
    expect(expandPracticeGlobBraces('{src,lib}/**/*.{ts,tsx}')).toEqual([
      'src/**/*.ts',
      'src/**/*.tsx',
      'lib/**/*.ts',
      'lib/**/*.tsx',
    ])

    expect(matchPracticeGlob('src/**/*.{ts,tsx}', 'src\\app.ts')).toBe(true)
    expect(matchPracticeGlob('src/**/*.{ts,tsx}', 'src\\components\\Panel.tsx')).toBe(true)
    expect(matchPracticeGlob('src/**/*.{ts,tsx}', 'src\\components\\Panel.js')).toBe(false)
    expect(matchPracticeGlob('{src,packages}/**/*.{ts,tsx}', 'packages\\core\\index.tsx')).toBe(true)
    expect(matchPracticeGlob('{src,packages}/**/*.{ts,tsx}', 'docs\\index.tsx')).toBe(false)
    expect(matchPracticeGlob('src/config{,.local}.json', 'src/config.json')).toBe(true)
    expect(matchPracticeGlob('src/config{,.local}.json', 'src/config.local.json')).toBe(true)
    expect(matchPracticeGlob('src/config{,.local}.json', 'src/config.dev.json')).toBe(false)

    // Non-alternation or unclosed braces stay literal (matching backend compileGlob).
    expect(matchPracticeGlob('src/{only}.ts', 'src/{only}.ts')).toBe(true)
    expect(matchPracticeGlob('src/{only}.ts', 'src/only.ts')).toBe(false)
    expect(matchPracticeGlob('src/{a,b.ts', 'src/{a,b.ts')).toBe(true)
    expect(matchPracticeGlob('src/{a,b.ts', 'src/a.ts')).toBe(false)

    // Traversal inside a brace alternative fails closed while valid alternatives still work.
    expect(matchPracticeGlob('src/{..,safe}/file.ts', 'src/safe/file.ts')).toBe(true)
    expect(matchPracticeGlob('src/{..,safe}/file.ts', 'file.ts')).toBe(false)

    // Nested braces never expand recursively (identical to backend compileGlob single-level rule).
    expect(matchPracticeGlob('src/{a,{b,c}}.ts', 'src/a.ts')).toBe(false)
    expect(matchPracticeGlob('src/{a,{b,c}}.ts', 'src/b.ts')).toBe(false)
    expect(matchPracticeGlob('src/{a,{b,c}}.ts', 'src/c.ts')).toBe(false)
    expect(matchPracticeGlob('src/{a,{b,c}}.ts', 'src/{a,b}.ts')).toBe(true)
    expect(matchPracticeGlob('src/{a,{b,c}}.ts', 'src/{a,c}.ts')).toBe(true)

    // Exact cap boundary (2^5 = 32) expands cleanly; anything above 32 aborts expansion cleanly in bounded time.
    const exactCapPattern = `${'{a,b}'.repeat(5)}.ts`
    expect(expandPracticeGlobBraces(exactCapPattern)).toHaveLength(32)
    expect(matchPracticeGlob(exactCapPattern, 'ababa.ts')).toBe(true)

    const overCapCartesian = `${'{a,b}'.repeat(6)}.ts`
    expect(expandPracticeGlobBraces(overCapCartesian)).toEqual([overCapCartesian])
    expect(matchPracticeGlob(overCapCartesian, 'ababab.ts')).toBe(false)

    const overCapSingleGroup = `src/{${Array.from({ length: 35 }, (_, idx) => `f${idx}`).join(',')}}.ts`
    expect(expandPracticeGlobBraces(overCapSingleGroup)).toEqual([overCapSingleGroup])
    expect(matchPracticeGlob(overCapSingleGroup, 'src/f0.ts')).toBe(false)

    const adversarialBraces = `${'{a,b}'.repeat(25)}.ts`
    const startedAt = performance.now()
    const expandedAdversarial = expandPracticeGlobBraces(adversarialBraces)
    const matchedAdversarial = matchPracticeGlob(adversarialBraces, `${'a'.repeat(25)}.ts`)
    const elapsedMs = performance.now() - startedAt
    expect(expandedAdversarial).toHaveLength(1)
    expect(matchedAdversarial).toBe(false)
    expect(elapsedMs).toBeLessThan(100)

    // Case-insensitive brace matching for Windows workspaces.
    expect(matchPracticeGlob('src/**/*.{ts,tsx}', 'SRC\\Core\\Algo.TSX', { caseInsensitive: true })).toBe(true)
    expect(matchPracticeGlob('src/**/*.{ts,tsx}', 'SRC\\Core\\Algo.TSX', { caseInsensitive: false })).toBe(false)
  })

  it('detects Windows client platforms accurately without false-positives on Darwin/Linux/macOS', () => {
    expect(isWindowsPracticeClient({ platform: 'Win32', userAgent: '' })).toBe(true)
    expect(isWindowsPracticeClient({ platform: 'Win64', userAgent: '' })).toBe(true)
    expect(isWindowsPracticeClient({ platform: 'Windows', userAgent: '' })).toBe(true)
    expect(isWindowsPracticeClient({
      platform: '',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    })).toBe(true)
    expect(isWindowsPracticeClient({
      platform: '',
      userAgent: 'Mozilla/5.0 (win32) AppleWebKit/537.36 jsdom/26.0.0',
    })).toBe(true)

    expect(isWindowsPracticeClient({ platform: 'Darwin', userAgent: 'Mozilla/5.0 (darwin)' })).toBe(false)
    expect(isWindowsPracticeClient({
      platform: 'MacIntel',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
    })).toBe(false)
    expect(isWindowsPracticeClient({
      platform: 'Linux x86_64',
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
    })).toBe(false)
    expect(isWindowsPracticeClient(null)).toBe(false)
    expect(isWindowsPracticeClient({})).toBe(false)
  })

  it('keeps zh and en locale keys symmetric for all path preview strings', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    const requiredKeys: readonly (keyof typeof zh)[] = [
      'practicePathPreviewLabel',
      'practicePathPreviewPlaceholder',
      'practicePathPreviewHint',
      'practicePathPreviewProtected',
      'practicePathPreviewAllowedOverride',
      'practicePathPreviewUnprotected',
    ]
    for (const key of requiredKeys) {
      expect(zh[key].trim().length, `zh.${key}`).toBeGreaterThan(0)
      expect(en[key].trim().length, `en.${key}`).toBeGreaterThan(0)
    }
  })

  describe('PracticeCapsule instant path tester UI', () => {
    let host: HTMLDivElement
    let root: Root | undefined

    beforeEach(() => {
      globalThis.IS_REACT_ACT_ENVIRONMENT = true
      host = document.createElement('div')
      document.body.append(host)
    })

    afterEach(async () => {
      if (root !== undefined) {
        await act(async () => { root?.unmount() })
        root = undefined
      }
      vi.restoreAllMocks()
      host.remove()
    })

    it('previews custom protected and allow patterns live before enabling protection with zero backend mutations', async () => {
      const sessionId = SessionId('practice-preview-draft')
      const watch = async function* (_id: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> {
        yield { active: false, updatedAt: null, protectedGlobs: [] }
        if (!signal.aborted) {
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => { resolve() }, { once: true })
          })
        }
      }
      const protect = vi.fn(async (): Promise<PracticeUiStatus> => ({ active: true, protectedGlobs: [], updatedAt: null }))
      const clear = vi.fn(async (): Promise<PracticeUiStatus> => ({ active: false, protectedGlobs: [], updatedAt: null }))

      root = createRoot(host)
      await act(async () => {
        root?.render(
          <PracticeCapsule
            sessionId={sessionId}
            t={formatZh}
            watch={watch}
            protect={protect}
            clear={clear}
            subscribeReset={() => () => {}}
            useDirectoryFlow={<T,>(select: (occupied: boolean) => T): T => select(false)}
            renderSlot={() => null}
          />,
        )
      })

      const details = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')
      assert(details)
      await act(async () => {
        details.open = true
        fireEvent(details, new Event('toggle'))
      })
      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')
      assert(dialog)

      const textarea = dialog.querySelector('textarea')
      const allowInput = dialog.querySelector('input')
      const previewBox = dialog.querySelector<HTMLElement>('[data-practice-path-preview]')
      const previewInput = previewBox?.querySelector<HTMLInputElement>('input')
      assert(textarea && allowInput && previewBox && previewInput)

      expect(previewBox.textContent).toContain(zh.practicePathPreviewHint)

      await act(async () => {
        fireEvent.change(textarea, { target: { value: 'src/**' } })
        fireEvent.change(allowInput, { target: { value: 'src/types.ts' } })
        fireEvent.change(previewInput, { target: { value: 'src\\algo.ts' } })
      })
      expect(previewBox.querySelector('[data-verdict]')?.getAttribute('data-verdict')).toBe('protected')
      expect(previewBox.textContent).toContain(formatZh('practicePathPreviewProtected', { rule: 'src/**' }))

      await act(async () => {
        fireEvent.change(previewInput, { target: { value: 'src\\types.ts' } })
      })
      expect(previewBox.querySelector('[data-verdict]')?.getAttribute('data-verdict')).toBe('allowed-override')
      expect(previewBox.textContent).toContain(formatZh('practicePathPreviewAllowedOverride', { rule: 'src/types.ts' }))

      await act(async () => {
        fireEvent.change(previewInput, { target: { value: 'tests\\algo.spec.ts' } })
      })
      expect(previewBox.querySelector('[data-verdict]')?.getAttribute('data-verdict')).toBe('unprotected')
      expect(previewBox.textContent).toContain(zh.practicePathPreviewUnprotected)

      expect(protect).not.toHaveBeenCalled()
      expect(clear).not.toHaveBeenCalled()
    })

    it('previews active protected and allow rules immediately when protection is active', async () => {
      const sessionId = SessionId('practice-preview-active')
      const updatedAt = '2026-12-07T00:00:00.000Z'
      const watch = async function* (_id: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> {
        yield {
          active: true,
          updatedAt,
          protectedGlobs: ['**'],
          allowGlobs: ['tests/**'],
        }
        if (!signal.aborted) {
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => { resolve() }, { once: true })
          })
        }
      }
      const protect = vi.fn(async (): Promise<PracticeUiStatus> => ({ active: true, protectedGlobs: ['**'], updatedAt }))
      const clear = vi.fn(async (): Promise<PracticeUiStatus> => ({ active: false, protectedGlobs: [], updatedAt: null }))
      const grantAllowPath = vi.fn(async (): Promise<PracticeUiStatus> => ({
        active: true, protectedGlobs: ['**'], allowGlobs: ['tests/**'], updatedAt,
      }))

      root = createRoot(host)
      await act(async () => {
        root?.render(
          <PracticeCapsule
            sessionId={sessionId}
            t={formatZh}
            watch={watch}
            protect={protect}
            clear={clear}
            grantAllowPath={grantAllowPath}
            subscribeReset={() => () => {}}
            useDirectoryFlow={<T,>(select: (occupied: boolean) => T): T => select(false)}
            renderSlot={() => null}
          />,
        )
      })

      const details = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')
      assert(details)
      await act(async () => {
        details.open = true
        fireEvent(details, new Event('toggle'))
      })
      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')
      assert(dialog)

      const previewBox = dialog.querySelector<HTMLElement>('[data-practice-path-preview]')
      const previewInput = previewBox?.querySelector<HTMLInputElement>('input')
      assert(previewBox && previewInput)

      await act(async () => {
        fireEvent.change(previewInput, { target: { value: 'src/algo.ts' } })
      })
      expect(previewBox.querySelector('[data-verdict]')?.getAttribute('data-verdict')).toBe('protected')
      expect(previewBox.textContent).toContain(formatZh('practicePathPreviewProtected', { rule: '**' }))

      await act(async () => {
        fireEvent.change(previewInput, { target: { value: 'tests\\algo.spec.ts' } })
      })
      expect(previewBox.querySelector('[data-verdict]')?.getAttribute('data-verdict')).toBe('allowed-override')
      expect(previewBox.textContent).toContain(formatZh('practicePathPreviewAllowedOverride', { rule: 'tests/**' }))

      await act(async () => {
        fireEvent.change(previewInput, { target: { value: '' } })
      })
      expect(previewBox.querySelector('[data-verdict]')).toBeNull()
      expect(previewBox.textContent).toContain(zh.practicePathPreviewHint)

      expect(protect).not.toHaveBeenCalled()
      expect(clear).not.toHaveBeenCalled()
      expect(grantAllowPath).not.toHaveBeenCalled()
    })

    it('matches brace globs case-insensitively on Windows clients and case-sensitively on POSIX clients', async () => {
      const renderActive = async (platform: string, userAgent: string): Promise<{
        readonly previewBox: HTMLElement
        readonly previewInput: HTMLInputElement
      }> => {
        vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform)
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent)

        const sessionId = SessionId(`practice-preview-platform-${platform}`)
        const updatedAt = '2026-12-07T00:00:00.000Z'
        const watch = async function* (_id: string, signal: AbortSignal): AsyncIterable<PracticeUiStatus> {
          yield {
            active: true,
            updatedAt,
            protectedGlobs: ['src/**/*.{ts,tsx}'],
            allowGlobs: ['src/types.ts'],
          }
          if (!signal.aborted) {
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => { resolve() }, { once: true })
            })
          }
        }
        const noopStatus = async (): Promise<PracticeUiStatus> => ({ active: true, protectedGlobs: [], updatedAt })

        if (root !== undefined) {
          await act(async () => { root?.unmount() })
        }
        root = createRoot(host)
        await act(async () => {
          root?.render(
            <PracticeCapsule
              sessionId={sessionId}
              t={formatZh}
              watch={watch}
              protect={noopStatus}
              clear={noopStatus}
              subscribeReset={() => () => {}}
              useDirectoryFlow={<T,>(select: (occupied: boolean) => T): T => select(false)}
              renderSlot={() => null}
            />,
          )
        })

        const details = host.querySelector<HTMLDetailsElement>('[data-avenlo-practice-capsule]')
        assert(details)
        await act(async () => {
          details.open = true
          fireEvent(details, new Event('toggle'))
        })
        const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')
        assert(dialog)
        const previewBox = dialog.querySelector<HTMLElement>('[data-practice-path-preview]')
        const previewInput = previewBox?.querySelector<HTMLInputElement>('input')
        assert(previewBox && previewInput)
        return { previewBox, previewInput }
      }

      // Windows client: case-insensitive matching with {ts,tsx} brace glob.
      const winView = await renderActive('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36')
      await act(async () => {
        fireEvent.change(winView.previewInput, { target: { value: 'SRC\\Core\\Algo.TSX' } })
      })
      expect(winView.previewBox.querySelector('[data-verdict]')?.getAttribute('data-verdict')).toBe('protected')
      expect(winView.previewBox.textContent).toContain(formatZh('practicePathPreviewProtected', { rule: 'src/**/*.{ts,tsx}' }))

      await act(async () => {
        fireEvent.change(winView.previewInput, { target: { value: 'SRC\\TYPES.TS' } })
      })
      expect(winView.previewBox.querySelector('[data-verdict]')?.getAttribute('data-verdict')).toBe('allowed-override')

      // Linux client: case-sensitive matching with {ts,tsx} brace glob.
      vi.restoreAllMocks()
      const linuxView = await renderActive('Linux x86_64', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36')
      await act(async () => {
        fireEvent.change(linuxView.previewInput, { target: { value: 'SRC/Core/Algo.TSX' } })
      })
      expect(linuxView.previewBox.querySelector('[data-verdict]')?.getAttribute('data-verdict')).toBe('unprotected')

      await act(async () => {
        fireEvent.change(linuxView.previewInput, { target: { value: 'src/core/Algo.tsx' } })
      })
      expect(linuxView.previewBox.querySelector('[data-verdict]')?.getAttribute('data-verdict')).toBe('protected')
    })
  })
})
