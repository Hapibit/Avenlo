// @vitest-environment jsdom
/** Theme switch transition suppression and AppearanceRow instant selection contracts (V-03). */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import { ThemeRuntime, type ThemeSettings } from '@deepseek-ai/dsh-client-ui-theme/client'

const baseCss = readFileSync(resolve(import.meta.dirname, '../src/styles/base.css'), 'utf8')
const appearanceCss = readFileSync(
  resolve(import.meta.dirname, '../src/client/AppearanceRow.module.css'),
  'utf8',
)

function installRafQueue() {
  let nextId = 1
  const queue = new Map<number, FrameRequestCallback>()
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => {
    const id = nextId++
    queue.set(id, cb)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number): void => {
    queue.delete(id)
  })
  return {
    pending: () => queue.size,
    flushOneFrame: () => {
      const batch = [...queue.entries()]
      queue.clear()
      for (const [, cb] of batch) cb(performance.now())
    },
  }
}

afterEach(() => {
  document.documentElement.removeAttribute('data-theme-switching')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('V-03 theme switching transition guard', () => {
  it('sets data-theme-switching before theme/change emits and clears it after two animation frames', () => {
    const raf = installRafQueue()
    const ctx = new Context()
    const host = stubConfigForm<ThemeSettings>()
    const seenDuringEmit: boolean[] = []
    ctx.on('theme/change', () => {
      seenDuringEmit.push(document.documentElement.hasAttribute('data-theme-switching'))
    })
    const theme = new ThemeRuntime(ctx, host.scope)

    theme.setTheme('dark')
    expect(seenDuringEmit).toEqual([true])
    expect(document.documentElement.hasAttribute('data-theme-switching')).toBe(true)

    raf.flushOneFrame()
    expect(document.documentElement.hasAttribute('data-theme-switching')).toBe(true)

    raf.flushOneFrame()
    expect(document.documentElement.hasAttribute('data-theme-switching')).toBe(false)
    expect(raf.pending()).toBe(0)
  })

  it('cancels pending frames on rapid consecutive switches and cleans up on context dispose', async () => {
    const raf = installRafQueue()
    const ctx = new Context()
    const host = stubConfigForm<ThemeSettings>()
    const theme = new ThemeRuntime(ctx, host.scope)

    theme.setTheme('dark')
    raf.flushOneFrame()
    theme.setTheme('light')

    // First frame after the second switch must keep the attribute active; stale frames were cancelled.
    raf.flushOneFrame()
    expect(document.documentElement.hasAttribute('data-theme-switching')).toBe(true)

    await ctx.fiber.dispose()
    expect(document.documentElement.hasAttribute('data-theme-switching')).toBe(false)
    expect(raf.pending()).toBe(0)
  })

  it('does not toggle data-theme-switching for font-only updates', () => {
    const raf = installRafQueue()
    const ctx = new Context()
    const host = stubConfigForm<ThemeSettings>()
    const theme = new ThemeRuntime(ctx, host.scope)

    theme.setFontSize('text', 16)
    expect(document.documentElement.hasAttribute('data-theme-switching')).toBe(false)
    expect(raf.pending()).toBe(0)
  })

  it('freezes transitions globally in base.css while data-theme-switching is active', () => {
    const pattern = new RegExp([
      String.raw`:root\[data-theme-switching\],\s*`,
      String.raw`:root\[data-theme-switching\] \*,\s*`,
      String.raw`:root\[data-theme-switching\] \*::before,\s*`,
      String.raw`:root\[data-theme-switching\] \*::after\s*\{\s*transition:\s*none !important;\s*\}`,
    ].join(''))
    expect(baseCss).toMatch(pattern)
  })

  it('removes color/background transitions from AppearanceRow .themeCube and respects reduced motion', () => {
    const themeCubeBody = /\.themeCube\s*\{([^}]*)\}/.exec(appearanceCss)?.[1] ?? ''
    const cubeTransition = /transition:\s*([^;]+);/.exec(themeCubeBody)?.[1]?.trim()
    expect(cubeTransition).toBe('transform 110ms cubic-bezier(0.22, 1, 0.36, 1)')
    expect(cubeTransition).not.toContain('background-color')
    expect(cubeTransition).not.toContain('color')

    expect(appearanceCss).toMatch(
      /:global\(html\[data-theme-switching\]\)\s+\.themeCube\s*\{\s*transition:\s*none;\s*\}/,
    )
    expect(appearanceCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.themeCube\s*\{\s*transition:\s*none;\s*\}/,
    )
    expect(appearanceCss).not.toContain('data-ds-dark-theme')
  })
})
