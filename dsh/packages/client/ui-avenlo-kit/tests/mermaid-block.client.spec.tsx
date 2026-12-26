// @vitest-environment jsdom
/** Sandboxing, fallback, and object-URL lifecycle tests for {@link MermaidBlock}. */
import { StrictMode } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MermaidBlock, type MermaidLabels } from '../src/client/MermaidBlock.tsx'

const engine = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(),
  render: vi.fn(),
}))
vi.mock('mermaid', () => ({ default: engine }))

const labels: MermaidLabels = {
  imageAlt: 'Mermaid diagram',
  invalidSource: 'Could not render this diagram.',
  unsafeSource: 'Preview blocked.',
}

const SAFE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="1" y="4">Ready</text></svg>'
const createObjectURL = vi.fn((_blob: Blob) => 'blob:dsh-test-diagram')
const revokeObjectURL = vi.fn<(url: string) => void>()

beforeEach(() => {
  vi.clearAllMocks()
  engine.parse.mockResolvedValue({ diagramType: 'flowchart-v2' })
  engine.render.mockResolvedValue({ svg: SAFE_SVG, bindFunctions: vi.fn() })
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = createObjectURL
    static override revokeObjectURL = revokeObjectURL
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('MermaidBlock', () => {
  it('initializes mermaid once per module across StrictMode double-mount and remounts', async () => {
    const source = 'flowchart LR\n  A --> B'
    const view = render(
      <StrictMode>
        <MermaidBlock
          source={source}
          labels={labels}
          fallback={<pre><code>{source}</code></pre>}
        />
      </StrictMode>,
    )
    const image = await screen.findByRole('img', { name: labels.imageAlt })
    expect(image.getAttribute('src')).toBe('blob:dsh-test-diagram')
    expect(engine.initialize).toHaveBeenCalledTimes(1)
    expect(engine.initialize).toHaveBeenCalledWith(expect.objectContaining({
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
    }))
    view.unmount()

    const secondView = render(
      <MermaidBlock
        source={source}
        labels={labels}
        fallback={<pre><code>{source}</code></pre>}
      />,
    )
    await screen.findByRole('img', { name: labels.imageAlt })
    expect(engine.initialize).toHaveBeenCalledTimes(1)
    secondView.unmount()
  })

  it('renders a safe diagram as a blob image and revokes the URL on unmount', async () => {
    const source = 'flowchart LR\n  A --> B'
    const view = render(
      <MermaidBlock
        source={source}
        labels={labels}
        fallback={<pre><code>{source}</code></pre>}
      />,
    )
    const image = await screen.findByRole('img', { name: labels.imageAlt })
    expect(image.getAttribute('src')).toBe('blob:dsh-test-diagram')
    expect(view.container.querySelector('svg text')).toBeNull()
    view.unmount()
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:dsh-test-diagram')
  })

  it('keeps fallback source and localized explanation when syntax is invalid', async () => {
    engine.parse.mockResolvedValueOnce(false)
    const source = 'flowchart LR\n  A ---['
    const view = render(
      <MermaidBlock
        source={source}
        labels={labels}
        fallback={<pre><code>{source}</code></pre>}
      />,
    )
    expect(await screen.findByText(labels.invalidSource)).toBeTruthy()
    expect(view.container.querySelector('pre code')?.textContent).toBe(source)
    expect(engine.render).not.toHaveBeenCalled()
  })

  it('logs a warning, revokes the failed blob URL immediately, and falls back to invalid notice when the rendered image fails to load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const source = 'flowchart LR\n  A --> B'
      const view = render(
        <MermaidBlock
          source={source}
          labels={labels}
          fallback={<pre><code>{source}</code></pre>}
        />,
      )
      const image = await screen.findByRole('img', { name: labels.imageAlt })
      fireEvent.error(image)
      const notice = await screen.findByText(labels.invalidSource)
      expect(notice.getAttribute('data-mermaid-error')).toBe('invalid')
      expect(warn).toHaveBeenCalledWith('[ui-avenlo-kit] failed to load rendered Mermaid image')
      expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:dsh-test-diagram')
      view.unmount()
      expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:dsh-test-diagram')
    } finally {
      warn.mockRestore()
    }
  })

  it('allows normal Mermaid hex color styles and harmless &amp; entities', async () => {
    const source = 'flowchart LR\n  A[Start &amp; End] --> B[Done]\n  style A fill:#fff;'
    const view = render(
      <MermaidBlock
        source={source}
        labels={labels}
        fallback={<pre><code>{source}</code></pre>}
      />,
    )
    const image = await screen.findByRole('img', { name: labels.imageAlt })
    expect(image.getAttribute('src')).toBe('blob:dsh-test-diagram')
    view.unmount()
  })

  it.each([
    '%%{init: {"securityLevel":"loose"}}%%\nflowchart LR\nA --> B',
    '---\nconfig:\n  securityLevel: loose\n---\nflowchart LR\nA --> B',
    'flowchart LR\nA --> B; click B callback',
    'flowchart LR\nA --> B\rclick B callback',
    'flowchart LR\nA --> B\rlink B foo',
    'flowchart LR\nA --> B\rlinks B foo',
    'flowchart LR\nA["<img src=x>"]',
    'flowchart LR\nA["&lt;img src=x&gt;"]',
    'flowchart LR\nA["&colon;"]',
    'flowchart LR\nA["&sol;"]',
    'flowchart LR\nA["&bsol;"]',
    'flowchart LR\nA["&lpar;x&rpar;"]',
    'flowchart LR\nA["&semi;&quot;&apos;"]',
    'flowchart LR\nA["#sol;"]',
    'flowchart LR\nA["#bsol;"]',
    'flowchart LR\nA["#lpar;"]',
    'flowchart LR\nA["#60;script#62;"]',
    'flowchart LR\nA["#x3c;script#x3e;"]',
    'flowchart LR\nA[vbscript:alert(1)]',
    'flowchart LR\nA@{ img: "/tracking.png" }',
    'flowchart LR\nA --> B\nclassDef A fill:url(/tracking.svg)',
    'flowchart LR\nA --> B\nstyle A fill:u/*x*/rl(/tracking.svg)',
    'flowchart LR\nA --> B\nclassDef A fill:red /* comment */',
    'flowchart LR\nA --> B\nlinkStyle 0 stroke:u/*x*/rl(/tracking.svg)',
    `flowchart LR\n${'A --> B\r'.repeat(301)}`,
    `flowchart LR\nA[${'x'.repeat(30_000)}]`,
  ])('keeps disallowed or oversized source inert on the first frame', (source) => {
    const view = render(
      <MermaidBlock
        source={source}
        labels={labels}
        fallback={<pre><code>{source}</code></pre>}
      />,
    )
    expect(screen.getByText(labels.unsafeSource)).toBeTruthy()
    expect(view.container.querySelector('pre code')?.textContent).toBe(source)
    expect(engine.parse).not.toHaveBeenCalled()
    expect(createObjectURL).not.toHaveBeenCalled()
  })

  it('blocks scriptable elements, external references, and unclosed url() in generated SVG output', async () => {
    engine.render.mockResolvedValueOnce({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/><image href="https://example.test/pixel.png"/></svg>',
    })
    const source = 'flowchart LR\nA --> B'
    const first = render(
      <MermaidBlock
        source={source}
        labels={labels}
        fallback={<pre><code>{source}</code></pre>}
      />,
    )
    expect(await screen.findByText(labels.unsafeSource)).toBeTruthy()
    expect(createObjectURL).not.toHaveBeenCalled()
    expect(screen.queryByRole('img')).toBeNull()
    first.unmount()

    engine.render.mockResolvedValueOnce({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:url(https://example.test/x</style></svg>',
    })
    const second = render(
      <MermaidBlock
        source={source}
        labels={labels}
        fallback={<pre><code>{source}</code></pre>}
      />,
    )
    expect(await screen.findByText(labels.unsafeSource)).toBeTruthy()
    expect(createObjectURL).not.toHaveBeenCalled()
    second.unmount()

    for (const unsafeSvg of [
      '<svg xmlns="http://www.w3.org/2000/svg"><use href="#target"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><style>.a{background-image:image-set("https://example.test/x.png" 1x)}</style></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><style>.a{background:src("https://example.test/x.png")}</style></svg>',
    ]) {
      engine.render.mockResolvedValueOnce({
        svg: unsafeSvg,
      })
      const view = render(
        <MermaidBlock
          source={source}
          labels={labels}
          fallback={<pre><code>{source}</code></pre>}
        />,
      )
      expect(await screen.findByText(labels.unsafeSource)).toBeTruthy()
      expect(createObjectURL).not.toHaveBeenCalled()
      view.unmount()
    }
  })

  it('logs a warning and renders invalid fallback when engine rendering rejects', async () => {
    const renderFailure = new Error('mermaid render boom')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    engine.render.mockRejectedValueOnce(renderFailure)
    try {
      const source = 'flowchart LR\n  A --> B'
      render(
        <MermaidBlock
          source={source}
          labels={labels}
          fallback={<pre><code>{source}</code></pre>}
        />,
      )
      const notice = await screen.findByText(labels.invalidSource)
      expect(notice.getAttribute('data-mermaid-error')).toBe('invalid')
      expect(warn).toHaveBeenCalledWith('[ui-avenlo-kit] failed to render Mermaid diagram', renderFailure)
    } finally {
      warn.mockRestore()
    }
  })

  it('renders load-error fallback and logs a warning when the mermaid engine fails to load', async () => {
    const loadFailure = new Error('mermaid chunk load failed')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.resetModules()
    vi.doMock('mermaid', () => {
      throw loadFailure
    })
    try {
      const { MermaidBlock: FailingMermaidBlock } = await import('../src/client/MermaidBlock.tsx')
      const source = 'flowchart LR\n  A --> B'
      const view = render(
        <FailingMermaidBlock
          source={source}
          labels={{ ...labels, loadError: 'Diagram engine failed to load.' }}
          fallback={<pre><code>{source}</code></pre>}
        />,
      )
      const notice = await screen.findByText('Diagram engine failed to load.')
      expect(notice.getAttribute('data-mermaid-error')).toBe('load-error')
      expect(view.container.querySelector('pre code')?.textContent).toBe(source)
      expect(warn).toHaveBeenCalledWith(
        '[ui-avenlo-kit] failed to load mermaid engine:',
        expect.objectContaining({ cause: loadFailure }),
      )
      view.unmount()

      const fallbackView = render(
        <FailingMermaidBlock
          source={source}
          labels={labels}
          fallback={<pre><code>{source}</code></pre>}
        />,
      )
      const fallbackNotice = await screen.findByText(labels.invalidSource)
      expect(fallbackNotice.getAttribute('data-mermaid-error')).toBe('load-error')
      fallbackView.unmount()
    } finally {
      vi.doMock('mermaid', () => ({ default: engine }))
      warn.mockRestore()
    }
  })
})
