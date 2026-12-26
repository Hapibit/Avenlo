// @vitest-environment jsdom
/** Rendering, lazy-loading, security, and stylesheet-isolation tests for {@link katex}. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { StrictMode } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  cleanup()
  vi.doUnmock('katex')
  vi.doUnmock('../src/client/katex-runtime.ts')
  vi.restoreAllMocks()
})

describe('katex lazy renderer', () => {
  it('renders plain fallback before preload and upgrades TexMath after preloadTexRenderer resolves', async () => {
    vi.resetModules()
    const mod = await import('../src/client/katex.tsx')

    const view = render(<div><mod.TexMath value="x^2 + 1" /></div>)
    expect(view.container.querySelector('.katex-fallback')?.textContent).toBe('x^2 + 1')
    expect(view.container.querySelector('.katex')).toBeNull()

    await act(async () => {
      await mod.preloadTexRenderer()
    })
    expect(view.container.querySelector('.katex')).not.toBeNull()
    expect(view.container.querySelector('.katex-fallback')).toBeNull()
  })

  it('triggers preload in useEffect with zero render-phase side effects and upgrades TexMath asynchronously', async () => {
    vi.resetModules()
    let loadCalls = 0
    vi.doMock('../src/client/katex-runtime.ts', () => {
      loadCalls += 1
      return {
        default: {
          renderToString: (value: string) => `<span class="katex">${value}</span>`,
        },
      }
    })
    const mod = await import('../src/client/katex.tsx')

    const ssrHtml = renderToString(<mod.TexMath value="a + b" />)
    expect(ssrHtml).toContain('katex-fallback')
    expect(ssrHtml).toContain('a + b')
    expect(loadCalls).toBe(0)

    expect(renderToString(<>{mod.renderTexToReact('c + d', false)}</>)).toContain('katex-fallback')
    expect(loadCalls).toBe(0)

    const view = render(<div><mod.TexMath value="a + b" /></div>)
    await act(async () => {
      await Promise.resolve()
    })
    expect(loadCalls).toBe(1)
    expect(view.container.querySelector('.katex')?.textContent).toBe('a + b')
    expect(view.container.querySelector('.katex-fallback')).toBeNull()
  })

  it('renders inline and display TeX formulas synchronously once preloaded', async () => {
    vi.resetModules()
    const { preloadTexRenderer, renderTexToReact } = await import('../src/client/katex.tsx')
    await preloadTexRenderer()

    const inlineView = render(<div>{renderTexToReact('x^2 + 1', false)}</div>)
    expect(inlineView.container.querySelector('.katex')).not.toBeNull()
    expect(inlineView.container.querySelector('.katex-display')).toBeNull()

    const displayView = render(<div>{renderTexToReact('\\frac{a}{b}', true)}</div>)
    expect(displayView.container.querySelector('.katex-display')).not.toBeNull()

    const complexView = render(
      <div>{renderTexToReact('\\sqrt[3]{x} + \\xrightarrow{hi} + \\boxed{y} + \\begin{matrix}a&b\\\\c&d\\end{matrix}', true)}</div>,
    )
    expect(complexView.container.querySelector('math')).not.toBeNull()
    expect(complexView.container.querySelector('svg path')).not.toBeNull()
  })

  it('preloads once and upgrades cleanly under React StrictMode double-mount', async () => {
    vi.resetModules()
    let loadCalls = 0
    vi.doMock('../src/client/katex-runtime.ts', () => {
      loadCalls += 1
      return {
        default: {
          renderToString: (value: string) => `<span class="katex">${value}</span>`,
        },
      }
    })
    const mod = await import('../src/client/katex.tsx')

    const expr = 'e^{i\\pi}+1=0'
    const view = render(<StrictMode><mod.TexMath value={expr} /></StrictMode>)
    await act(async () => {
      await Promise.resolve()
    })
    expect(loadCalls).toBe(1)
    expect(view.container.querySelector('.katex')?.textContent).toBe(expr)
    expect(view.container.querySelector('.katex-fallback')).toBeNull()
  })

  it('falls back to permissive rendering instead of throwing on invalid TeX', async () => {
    vi.resetModules()
    const { preloadTexRenderer, renderTexToReact } = await import('../src/client/katex.tsx')
    await preloadTexRenderer()

    const parseErrorView = render(<div>{renderTexToReact('\\frac{', false)}</div>)
    expect(parseErrorView.container.querySelector('.katex-error')).not.toBeNull()

    const permissiveView = render(<div>{renderTexToReact('\\unknowncommand{1}', false)}</div>)
    expect(permissiveView.container.querySelector('.katex')).not.toBeNull()
  })

  it('enforces trust: false and maxSize: 20 and strips dangerous attributes in domToReact', async () => {
    vi.resetModules()
    const { preloadTexRenderer, renderTexToReact } = await import('../src/client/katex.tsx')
    await preloadTexRenderer()

    const hrefView = render(<div>{renderTexToReact('\\href{javascript:alert(1)}{click}', false)}</div>)
    expect(hrefView.container.querySelector('a')).toBeNull()
    expect(hrefView.container.querySelector('[href]')).toBeNull()

    const sizedView = render(<div>{renderTexToReact('\\rule{1000em}{1000em}', false)}</div>)
    const rule = sizedView.container.querySelector('.katex-rule') as HTMLElement | null
    expect(rule).not.toBeNull()
    expect(rule?.style.borderRightWidth).toBe('20em')

    vi.resetModules()
    vi.doMock('katex', () => ({
      default: {
        renderToString: () => (
          '<span onclick="alert(1)" href="javascript:x" xlink:href="javascript:y" '
          + 'src="evil" srcdoc="<script></script>" srcset="evil 2x" '
          + 'formaction="bad" action="bad" poster="bad" background="bad" data="bad" '
          + 'class="katex">ok</span>'
        ),
      },
    }))
    const mocked = await import('../src/client/katex.tsx')
    await mocked.preloadTexRenderer()
    const sanitizedView = render(<div>{mocked.renderTexToReact('ok', false)}</div>)
    const span = sanitizedView.container.querySelector('.katex')
    expect(span).not.toBeNull()
    for (const attr of [
      'onclick',
      'href',
      'xlink:href',
      'src',
      'srcdoc',
      'srcset',
      'formaction',
      'action',
      'poster',
      'background',
      'data',
    ]) {
      expect(span?.getAttribute(attr)).toBeNull()
    }
  })

  it('strips disallowed tags and unsafe CSS property values in domToReact', async () => {
    vi.resetModules()
    vi.doMock('katex', () => ({
      default: {
        renderToString: () => (
          '<span class="katex" style="color: red; background: url(https://evil.example/x); '
          + 'border-image: @import url(x); font-family: \\61 bc; width: expression(alert(1)); '
          + 'background-image: image-set(\'https://evil.example/x.png\' 1x); '
          + 'list-style-image: src(\'https://evil.example/y.png\'); padding: 2px">'
          + '<script>alert(1)</script>'
          + '<iframe src="https://evil.example"></iframe>'
          + '<object data="evil.swf"></object>'
          + '<embed src="evil.swf" />'
          + '<a href="https://evil.example">link</a>'
          + '<style>.x{color:red}</style>'
          + '<link rel="stylesheet" href="evil.css" />'
          + '<meta http-equiv="refresh" content="0" />'
          + '<base href="https://evil.example/" />'
          + '<form><input /><button>go</button></form>'
          + '<math><mglyph src="https://evil.example/g.png" /></math>'
          + '<svg><foreignObject><div>bad</div></foreignObject>'
          + '<image href="https://evil.example/p.png" />'
          + '<use href="#bad" /><animate attributeName="x" /><set attributeName="x" />'
          + '<path d="M0 0L1 1" fill="url(https://evil.example/f)" stroke="url(https://evil.example/s)" '
          + 'filter="url(https://evil.example/flt)" mask="url(https://evil.example/m)" '
          + 'clip-path="url(https://evil.example/c)" />'
          + '<rect width="1" height="1" fill="currentColor" /></svg>'
          + 'ok</span>'
        ),
      },
    }))
    const mocked = await import('../src/client/katex.tsx')
    await mocked.preloadTexRenderer()
    const view = render(<div>{mocked.renderTexToReact('ok', false)}</div>)
    const span = view.container.querySelector('.katex') as HTMLElement | null
    expect(span).not.toBeNull()
    expect(span?.style.color).toBe('red')
    expect(span?.style.padding).toBe('2px')
    expect(span?.style.background).toBe('')
    expect(span?.style.backgroundImage).toBe('')
    expect(span?.style.listStyleImage).toBe('')
    expect(span?.style.borderImage).toBe('')
    expect(span?.style.fontFamily).toBe('')
    expect(span?.style.width).toBe('')
    for (const selector of [
      'script', 'iframe', 'object', 'embed', 'a', 'style', 'link', 'meta', 'base',
      'form', 'input', 'button', 'mglyph', 'foreignObject', 'image', 'use', 'animate', 'set',
    ]) {
      expect(view.container.querySelector(selector)).toBeNull()
    }
    expect(view.container.querySelector('math')).not.toBeNull()
    const path = view.container.querySelector('svg path')
    expect(path).not.toBeNull()
    for (const attr of ['fill', 'stroke', 'filter', 'mask', 'clip-path']) {
      expect(path?.getAttribute(attr)).toBeNull()
    }
    expect(view.container.querySelector('svg rect')?.getAttribute('fill')).toBe('currentColor')
  })

  it('clears pendingLoad when preload rejects so a subsequent retry succeeds', async () => {
    vi.resetModules()
    const loadFailure = new Error('temporary katex chunk failure')
    vi.doMock('../src/client/katex-runtime.ts', () => {
      throw loadFailure
    })
    const mod = await import('../src/client/katex.tsx')

    await expect(mod.preloadTexRenderer()).rejects.toMatchObject({ cause: loadFailure })

    vi.doMock('../src/client/katex-runtime.ts', () => ({
      default: {
        renderToString: (value: string) => `<span class="katex">${value}</span>`,
      },
    }))
    await expect(mod.preloadTexRenderer()).resolves.toBeUndefined()

    const view = render(<div>{mod.renderTexToReact('x + y', false)}</div>)
    expect(view.container.querySelector('.katex')?.textContent).toBe('x + y')
  })

  it('does not import katex stylesheet directly or hardcode error hex color', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../src/client/katex.tsx'), 'utf8')
    expect(source).not.toMatch(/import\s+['"]katex\/dist\//)
    expect(source).not.toMatch(/from\s+['"]katex['"]/)
    expect(source).not.toContain('#cc0000')
    expect(source).toContain('var(--dsw-alias-state-error-primary)')

    const inlineSource = readFileSync(resolve(import.meta.dirname, '../src/client/MathInlineText.tsx'), 'utf8')
    expect(inlineSource).not.toMatch(/import\s+['"]katex\/dist\//)
    expect(inlineSource).not.toMatch(/from\s+['"]katex['"]/)
  })

  it('splits and renders inline/display TeX via MathInlineText without breaking escaped dollars', async () => {
    vi.resetModules()
    const { preloadTexRenderer } = await import('../src/client/katex.tsx')
    const { MathInlineText, splitMathSegments } = await import('../src/client/MathInlineText.tsx')
    expect(splitMathSegments('plain text')).toEqual([{ kind: 'text', value: 'plain text' }])
    expect(splitMathSegments('price \\$5 and $x^2$ plus $$\\frac{1}{2}$$')).toEqual([
      { kind: 'text', value: 'price \\$5 and ' },
      { kind: 'inline', value: 'x^2' },
      { kind: 'text', value: ' plus ' },
      { kind: 'display', value: '\\frac{1}{2}' },
    ])

    await preloadTexRenderer()
    const view = render(<div><MathInlineText text="Euler $e^{i\pi}+1=0$ and $$\sum_{k=1}^n k$$" /></div>)
    expect(view.container.querySelector('.avenlo-math-inline .katex')).not.toBeNull()
    expect(view.container.querySelector('.avenlo-math-block .katex-display')).not.toBeNull()
  })
})
