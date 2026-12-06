// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MarkdownText, type MarkdownLabels } from '../src/markdown/MarkdownText.tsx'

const engine = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(),
  render: vi.fn(),
}))
vi.mock('mermaid', () => ({ default: engine }))

const labels = {
  code: { copyLabel: 'Copy', copiedLabel: 'Copied' },
  footnotes: 'Footnotes',
  mermaid: { imageAlt: 'Mermaid diagram', invalidSource: 'Could not render this diagram.', unsafeSource: 'Preview blocked.' },
} satisfies MarkdownLabels & { mermaid: { imageAlt: string; invalidSource: string; unsafeSource: string } }

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="1" y="4">Ready</text></svg>'
const createObjectURL = vi.fn((_blob: Blob) => 'blob:dsh-test-diagram')
const revokeObjectURL = vi.fn<(url: string) => void>()

beforeEach(() => {
  vi.clearAllMocks()
  engine.parse.mockResolvedValue({ diagramType: 'flowchart-v2' })
  engine.render.mockResolvedValue({ svg, bindFunctions: vi.fn() })
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = createObjectURL
    static override revokeObjectURL = revokeObjectURL
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function fence(source: string): string {
  return `\`\`\`mermaid\n${source}\n\`\`\``
}

it('renders a settled Mermaid fence as an image and leaves the streaming fence as source', async () => {
  const text = fence('flowchart LR\n  A --> B')
  const view = render(<MarkdownText text={text} streaming labels={labels} />)
  expect(view.container.querySelector('pre code')?.textContent).toContain('A --> B')
  expect(engine.parse).not.toHaveBeenCalled()
  view.rerender(<MarkdownText text={text} labels={labels} />)
  const image = await screen.findByRole('img', { name: labels.mermaid.imageAlt })
  expect(image.getAttribute('src')).toBe('blob:dsh-test-diagram')
  expect(view.container.querySelector('svg text')).toBeNull()
  expect(engine.initialize).toHaveBeenCalledWith(expect.objectContaining({
    startOnLoad: false,
    securityLevel: 'strict',
    htmlLabels: false,
  }))
  view.unmount()
  expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:dsh-test-diagram')
})

it('keeps the source and localized explanation when the syntax is invalid', async () => {
  engine.parse.mockResolvedValueOnce(false)
  const view = render(<MarkdownText text={fence('flowchart LR\n  A ---[')} labels={labels} />)
  expect(await screen.findByText(labels.mermaid.invalidSource)).toBeTruthy()
  expect(view.container.querySelector('pre code')?.textContent).toContain('A ---[')
  expect(engine.render).not.toHaveBeenCalled()
})

it.each([
  '%%{init: {"securityLevel":"loose"}}%%\nflowchart LR\nA --> B',
  '---\nconfig:\n  securityLevel: loose\n---\nflowchart LR\nA --> B',
  'flowchart LR\nA --> B; click B callback',
  'flowchart LR\nA["<img src=x>"]',
  'flowchart LR\nA@{ img: "/tracking.png" }',
  'flowchart LR\nA --> B\nclassDef A fill:url(/tracking.svg)',
  `flowchart LR\nA[${'x'.repeat(30_000)}]`,
])('keeps disallowed or oversized input inert', async (source) => {
  const view = render(<MarkdownText text={fence(source)} labels={labels} />)
  expect(await screen.findByText(labels.mermaid.unsafeSource)).toBeTruthy()
  expect(view.container.querySelector('pre code')?.textContent).toBe(source)
  expect(engine.parse).not.toHaveBeenCalled()
  expect(createObjectURL).not.toHaveBeenCalled()
})

it('refuses scriptable and external references in the generated image', async () => {
  engine.render.mockResolvedValueOnce({
    svg: '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/><image href="https://example.test/pixel.png"/></svg>',
  })
  render(<MarkdownText text={fence('flowchart LR\nA --> B')} labels={labels} />)
  expect(await screen.findByText(labels.mermaid.unsafeSource)).toBeTruthy()
  expect(createObjectURL).not.toHaveBeenCalled()
  expect(screen.queryByRole('img')).toBeNull()
})
