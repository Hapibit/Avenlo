// @vitest-environment jsdom
/** Unit tests for tool-card archetypes, pure helpers, {@link useAvenloVirtualizer}, and kit primitives. */
import { useCallback, useRef } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as kitClient from '../src/client/index.ts'
import {
  AvenloActionChip,
  AvenloKeyValueCard,
  AvenloScriptCard,
  AvenloToolRow,
  AvenloVisualCaptureCard,
  DisclosurePanel,
  EmptyState,
  InlineConfirmBar,
  MetricStrip,
  StatusPill,
  extractFirstTextContent,
  extractImageAttachments,
  formatCompactTime,
  isSafeVisualImageUrl,
  parseToolJsonObject,
  registerAvenloToolViews,
  resolveAvenloToolStatus,
  stripOpaqueIds,
  truncateInline,
  useAvenloVirtualizer,
  type AvenloToolStatus,
  type AvenloToolViewRegistration,
  type AvenloVisualImageSource,
} from '../src/client/index.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const TEST_ICON = <span data-testid="tool-icon">*</span>

function requireDisclosureRow(container: HTMLElement): Element {
  const row = container.querySelector('[data-disclosure-row]')
  if (row === null) {
    throw new Error('Expected [data-disclosure-row] element to be rendered')
  }
  return row
}

describe('tool-card pure helpers', () => {
  it('parses plain JSON objects and rejects arrays, primitives, and malformed JSON', () => {
    expect(parseToolJsonObject('{"ok":true,"count":3}')).toEqual({ ok: true, count: 3 })
    expect(parseToolJsonObject('   ')).toBeNull()
    expect(parseToolJsonObject('[1,2,3]')).toBeNull()
    expect(parseToolJsonObject('"hello"')).toBeNull()
    expect(parseToolJsonObject('{bad')).toBeNull()
  })

  it('extracts first text content block safely', () => {
    expect(extractFirstTextContent(undefined)).toBe('')
    expect(extractFirstTextContent([{ type: 'image' }, { type: 'text', text: 'first' }, { type: 'text', text: 'second' }]))
      .toBe('first')
    expect(extractFirstTextContent([{ type: 'text', text: 123 }])).toBe('')
  })

  it('extracts attachment, safe preview, MessageImageSource, and safe base64 images while rejecting remote and unsafe URIs', () => {
    const extracted = extractImageAttachments([
      { kind: 'attachment', id: 'att-1', width: 640, height: 360, name: 'screen.png' },
      { type: 'image', attachment: { attachmentId: 'att-2', width: 800, height: 600 }, label: 'capture' },
      { preview: { url: '/local/path.png', name: 'local' } },
      { kind: 'preview', url: 'blob:https://example.com/frame-1', name: 'blob' },
      { preview: { url: 'https://example.com/a.webp', name: 'remote-https' } },
      { kind: 'preview', url: 'http://127.0.0.1:8080/a.png', name: 'remote-http' },
      { kind: 'preview', url: 'http://' },
      { kind: 'preview', url: 'https://' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png', name: 'inline' },
      { type: 'image', data: 'PHN2Zz4=', mimeType: 'image/svg+xml' },
      { kind: 'preview', url: 'javascript:alert(1)' },
      { kind: 'preview', url: '//evil.example/x.png' },
      { kind: 'preview', url: '/\\evil.example/x.png' },
    ])

    expect(extracted).toEqual([
      { kind: 'attachment', id: 'att-1', width: 640, height: 360, name: 'screen.png' },
      { kind: 'attachment', id: 'att-2', width: 800, height: 600, name: 'capture' },
      { kind: 'preview', url: '/local/path.png', width: undefined, height: undefined, name: 'local' },
      { kind: 'preview', url: 'blob:https://example.com/frame-1', width: undefined, height: undefined, name: 'blob' },
      { kind: 'preview', url: 'data:image/png;base64,AAAA', width: undefined, height: undefined, name: 'inline' },
    ])
    expect(extractImageAttachments(undefined)).toEqual([])
  })

  it('validates safe visual image URLs and rejects remote http(s), protocol-relative, executable, and SVG URIs', () => {
    expect(isSafeVisualImageUrl('blob:https://example.com/frame-1')).toBe(true)
    expect(isSafeVisualImageUrl('/local/path.png')).toBe(true)
    expect(isSafeVisualImageUrl('/api/attachments/frame.webp')).toBe(true)
    expect(isSafeVisualImageUrl('data:image/png;base64,AAAA')).toBe(true)
    expect(isSafeVisualImageUrl('data:image/avif;base64,AAAA')).toBe(true)

    expect(isSafeVisualImageUrl('')).toBe(false)
    expect(isSafeVisualImageUrl('http://127.0.0.1:8080/frame.jpg')).toBe(false)
    expect(isSafeVisualImageUrl('https://example.com/frame.png')).toBe(false)
    expect(isSafeVisualImageUrl('http://')).toBe(false)
    expect(isSafeVisualImageUrl('https://')).toBe(false)
    expect(isSafeVisualImageUrl('//evil.example/x.png')).toBe(false)
    expect(isSafeVisualImageUrl('/\\evil.example/x.png')).toBe(false)
    expect(isSafeVisualImageUrl('/\\evil.example/a.png')).toBe(false)
    expect(isSafeVisualImageUrl('\\\\evil.example/a.png')).toBe(false)
    expect(isSafeVisualImageUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeVisualImageUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false)
    expect(isSafeVisualImageUrl('file:///etc/passwd')).toBe(false)
  })

  it('formats compact times and truncates UTF-16 surrogate pairs without splitting', () => {
    expect(formatCompactTime(Number.NaN)).toBe('')
    expect(formatCompactTime(1_700_000_000_000)).toMatch(/^\d{2}:\d{2}:\d{2}$/)

    expect(truncateInline('  hello \n  world  ', 20)).toBe('hello world')
    expect(truncateInline('abcdef', 0)).toBe('')
    expect(truncateInline('abcdef', 1)).toBe('…')

    // 'ab' (2 units) + '🚀' (2 units) = 4 units. Truncating to 4 keeps 'ab🚀' or to 3 keeps 'ab…' without lone surrogate.
    const truncated = truncateInline('ab🚀cd', 4)
    expect(truncated).toBe('ab…')
    for (let index = 0; index < truncated.length; index += 1) {
      const code = truncated.charCodeAt(index)
      expect(code < 0xD800 || code > 0xDBFF).toBe(true)
    }
  })

  it('resolves Avenlo tool lifecycle statuses with stopped taking precedence over error', () => {
    expect(resolveAvenloToolStatus('preparing', { isError: true })).toBe('preparing')
    expect(resolveAvenloToolStatus('start', { error: { code: 'interrupted' } })).toBe('running')
    expect(resolveAvenloToolStatus('result', null)).toBe('done')
    expect(resolveAvenloToolStatus(undefined)).toBe('done')
    expect(resolveAvenloToolStatus('result', { isError: true, error: { code: 'interrupted' } })).toBe('stopped')
    expect(resolveAvenloToolStatus('result', { stopped: true, isError: true })).toBe('stopped')
    expect(resolveAvenloToolStatus('result', { isStopped: true })).toBe('stopped')
    expect(resolveAvenloToolStatus('result', { status: 'aborted', is_error: true })).toBe('stopped')
    expect(resolveAvenloToolStatus('result', { status: 'stopped' })).toBe('stopped')
    expect(resolveAvenloToolStatus('result', { status: 'interrupted' })).toBe('stopped')
    expect(resolveAvenloToolStatus('result', { isError: true })).toBe('error')
    expect(resolveAvenloToolStatus('result', { is_error: true })).toBe('error')
    expect(resolveAvenloToolStatus('result', { status: 'error' })).toBe('error')
    expect(resolveAvenloToolStatus('result', { isError: false, error: { code: 'timeout' } })).toBe('done')
  })

  it('strips bounded UUIDs and 64-char hex tokens while preserving whitespace and non-bounded hex strings', () => {
    const uuid = '123e4567-e89b-12d3-a456-426614174000'
    const hex64 = 'a'.repeat(32) + 'B'.repeat(32)
    const hex65 = 'c'.repeat(65)
    const gluedUuid = `f${uuid}`
    const underscoreHex = `sha256_${hex64}`

    expect(stripOpaqueIds(`id=${uuid}\nhash=${hex64}`)).toBe('id=\nhash=')
    expect(stripOpaqueIds(`keep ${hex65}`)).toBe(`keep ${hex65}`)
    expect(stripOpaqueIds(`keep ${gluedUuid}`)).toBe(`keep ${gluedUuid}`)
    expect(stripOpaqueIds(underscoreHex)).toBe('sha256_')
    expect(stripOpaqueIds('  a   b\n  c  ')).toBe('  a   b\n  c  ')
  })

  it('registers toolviews atomically via a single generator inject and rejects incomplete slots hosts', () => {
    expect(registerAvenloToolViews(null, 'ns', [])).toBe(false)
    expect(registerAvenloToolViews({}, 'ns', [])).toBe(false)
    expect(registerAvenloToolViews({ inject: vi.fn() }, 'ns', [])).toBe(false)
    expect(registerAvenloToolViews({ register: vi.fn() }, 'ns', [])).toBe(false)

    const emptyInject = vi.fn()
    const emptyRegister = vi.fn()
    expect(registerAvenloToolViews({ inject: emptyInject, register: emptyRegister }, 'ns', [])).toBe(true)
    expect(emptyInject).not.toHaveBeenCalled()
    expect(emptyRegister).not.toHaveBeenCalled()

    const registered: Array<{ readonly descriptor: unknown; readonly component: unknown }> = []
    const yielded: unknown[] = []
    let receivedSlotName: unknown
    const slots = {
      inject(slotName: string, factory: () => Iterable<unknown>) {
        receivedSlotName = slotName
        for (const handle of factory()) {
          yielded.push(handle)
        }
      },
      register(descriptor: unknown, component: unknown) {
        const handle = { dispose: vi.fn(), index: registered.length }
        registered.push({ descriptor, component })
        return handle
      },
    }

    const CompA = () => null
    const CompB = () => null
    const injectFn = (sessionId: string) => ({ sessionId })
    const entries: readonly AvenloToolViewRegistration[] = [
      { key: 'avenlo_a', component: CompA },
      { key: 'avenlo_b', component: CompB, locale: 'otherNs', inject: injectFn },
    ]

    expect(registerAvenloToolViews(slots, 'defaultNs', entries)).toBe(true)
    expect(receivedSlotName).toBe('tool.call.toolview')
    expect(yielded).toHaveLength(2)
    expect(registered).toEqual([
      { descriptor: { name: 'tool.call.toolview', key: 'avenlo_a', locale: 'defaultNs' }, component: CompA },
      { descriptor: { name: 'tool.call.toolview', key: 'avenlo_b', locale: 'otherNs', inject: injectFn }, component: CompB },
    ])
  })
})

describe('tool-card archetypes', () => {
  it('renders AvenloToolRow across all five statuses, toggles disclosure, and wires InspectButton', () => {
    const onToggle = vi.fn()
    const onInspect = vi.fn()
    const statuses: readonly AvenloToolStatus[] = ['preparing', 'running', 'done', 'error', 'stopped']

    for (const status of statuses) {
      const view = render(
        <AvenloToolRow
          toolName="avenlo_probe"
          icon={TEST_ICON}
          title="Probe"
          summary="Checking state"
          status={status}
          statusLabel={`State:${status}`}
          open={status === 'done'}
          expandable
          onToggle={onToggle}
          inspect={onInspect}
          inspectLabel="Inspect"
        >
          <div>Expanded body</div>
        </AvenloToolRow>,
      )

      const root = view.container.querySelector('[data-avenlo-tool-card="avenlo_probe"]')
      expect(root?.getAttribute('data-status')).toBe(status)
      expect(root?.hasAttribute('data-inspect-scope')).toBe(true)
      expect(screen.getByText(`State:${status}`)).toBeDefined()
      if (status === 'done') {
        expect(screen.getByText('Expanded body')).toBeDefined()
      }
      fireEvent.click(screen.getByRole('button', { name: 'Inspect' }))
      cleanup()
    }
    expect(onInspect).toHaveBeenCalledTimes(statuses.length)

    // Dot-only status (no statusLabel) and header click toggle
    render(
      <AvenloToolRow
        toolName="avenlo_dot"
        icon={TEST_ICON}
        title="Dot row"
        status="running"
        open={false}
        expandable
        onToggle={onToggle}
      />,
    )
    fireEvent.click(screen.getByRole('button'))
    expect(onToggle).toHaveBeenCalledOnce()
  })

  it('renders AvenloKeyValueCard fields, items, note, error, and footer on toggle', () => {
    const view = render(
      <AvenloKeyValueCard
        toolName="memory_inspect"
        icon={TEST_ICON}
        title="Memory Snapshot"
        summary="2 fields"
        status="done"
        statusLabel="Done"
        fields={[
          { label: 'Scope', value: 'owner' },
          { label: 'Hash', value: 'a1b2c3', mono: true },
        ]}
        items={[
          { title: 'Rule A', meta: '0.94', detail: 'Pinned preference', tone: 'success' },
          { title: 'Rule B', tone: 'warn' },
        ]}
        note="Synced locally"
        errorText="Partial timeout"
        footer={<span>Footer slot</span>}
      />,
    )

    expect(screen.queryByText('Synced locally')).toBeNull()
    fireEvent.click(requireDisclosureRow(view.container))
    expect(screen.getByText('Scope')).toBeDefined()
    expect(screen.getByText('a1b2c3')).toBeDefined()
    expect(screen.getByText('Rule A')).toBeDefined()
    expect(screen.getByText('Pinned preference')).toBeDefined()
    expect(screen.getByText('Synced locally')).toBeDefined()
    expect(screen.getByRole('alert').textContent).toBe('Partial timeout')
    expect(screen.getByText('Footer slot')).toBeDefined()
  })

  it('keeps AvenloActionChip inline actions click-isolated from disclosure toggling', () => {
    const onUndo = vi.fn()
    const onToggle = vi.fn()
    const view = render(
      <AvenloActionChip
        toolName="memory_write"
        icon={TEST_ICON}
        title="Remembered fact"
        summary="Prefers dark roast"
        status="done"
        statusLabel="Saved"
        onToggle={onToggle}
        actions={<button type="button" onClick={onUndo}>Undo</button>}
        errorText="Sync delayed"
      >
        <p>Detail entry</p>
      </AvenloActionChip>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(onUndo).toHaveBeenCalledOnce()
    expect(onToggle).not.toHaveBeenCalled()
    expect(screen.queryByText('Detail entry')).toBeNull()

    fireEvent.click(requireDisclosureRow(view.container))
    expect(onToggle).toHaveBeenCalledOnce()
    expect(screen.getByText('Detail entry')).toBeDefined()
    expect(screen.getByRole('alert').textContent).toBe('Sync delayed')
  })

  it('loads AvenloVisualCaptureCard thumbnails lazily, aborts on unmount, and surfaces failures', async () => {
    const signals: AbortSignal[] = []
    let resolveFirst: ((url: string) => void) | undefined
    const loadImage = vi.fn((source: AvenloVisualImageSource, signal: AbortSignal) => {
      signals.push(signal)
      if (source.kind === 'attachment' && source.id === 'fail-img') {
        return Promise.reject(new Error('network unavailable'))
      }
      return new Promise<string>((resolve) => {
        resolveFirst = resolve
      })
    })

    const images: readonly AvenloVisualImageSource[] = [
      { kind: 'attachment', id: 'frame-1', width: 320, height: 180, name: 'Desktop frame' },
      { kind: 'attachment', id: 'fail-img' },
    ]

    const view = render(
      <AvenloVisualCaptureCard
        toolName="observe_desktop"
        icon={TEST_ICON}
        title="Desktop capture"
        summary="Display 1"
        status="done"
        statusLabel="Captured"
        images={images}
        loadImage={loadImage}
        altText="Captured frame"
        loadingLabel="Loading preview"
        imageFailedLabel="Preview unavailable"
        badges={[{ label: '1920x1080', tone: 'accent' }]}
        fields={[{ label: 'Monitor', value: 'Primary' }]}
      />,
    )

    // Collapsed initially: lazy loader must NOT run yet.
    expect(loadImage).not.toHaveBeenCalled()

    // Expand card -> starts loading both images.
    fireEvent.click(requireDisclosureRow(view.container))
    expect(loadImage).toHaveBeenCalledTimes(2)
    expect(screen.getByText('1920x1080')).toBeDefined()
    expect(screen.getAllByText('Loading preview')).toHaveLength(2)

    await act(async () => {
      resolveFirst?.('blob:frame-1')
      await Promise.resolve()
    })

    const img = screen.getByAltText('Desktop frame')
    expect(img.getAttribute('src')).toBe('blob:frame-1')
    expect(screen.getByText('Preview unavailable')).toBeDefined()

    // Unmount aborts signals cleanly.
    view.unmount()
    expect(signals.every(signal => signal.aborted)).toBe(true)
  })

  it('catches synchronous loadImage throws and rejects unsafe resolved URLs in AvenloVisualCaptureCard', async () => {
    const loadImage = vi.fn((source: AvenloVisualImageSource): Promise<string> => {
      if (source.kind !== 'attachment') return Promise.resolve('')
      if (source.id === 'sync-throw') {
        throw new Error('synchronous loader failure')
      }
      if (source.id === 'proto-relative') {
        return Promise.resolve('//evil.example/x.png')
      }
      if (source.id === 'js-uri') {
        return Promise.resolve('javascript:alert(1)')
      }
      if (source.id === 'remote-https') {
        return Promise.resolve('https://evil.example/track.png')
      }
      return Promise.resolve('/api/frames/safe.png')
    })

    const images: readonly AvenloVisualImageSource[] = [
      { kind: 'attachment', id: 'sync-throw', name: 'Broken sync' },
      { kind: 'attachment', id: 'proto-relative', name: 'Protocol relative' },
      { kind: 'attachment', id: 'js-uri', name: 'Script URI' },
      { kind: 'attachment', id: 'remote-https', name: 'Remote HTTPS' },
      { kind: 'attachment', id: 'safe-relative', name: 'Safe relative' },
    ]

    render(
      <AvenloVisualCaptureCard
        toolName="observe_desktop"
        icon={TEST_ICON}
        title="Hardened capture"
        status="done"
        images={images}
        loadImage={loadImage}
        altText="Captured frame"
        loadingLabel="Loading preview"
        imageFailedLabel="Preview unavailable"
        defaultOpen
      />,
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getAllByText('Preview unavailable')).toHaveLength(4)
    const safeImg = screen.getByAltText('Safe relative')
    expect(safeImg.getAttribute('src')).toBe('/api/frames/safe.png')
    expect(screen.queryByAltText('Broken sync')).toBeNull()
    expect(screen.queryByAltText('Protocol relative')).toBeNull()
    expect(screen.queryByAltText('Script URI')).toBeNull()
    expect(screen.queryByAltText('Remote HTTPS')).toBeNull()
  })

  it('renders AvenloScriptCard with purpose, metaLabel, CodeBlock, output, and error', () => {
    render(
      <AvenloScriptCard
        toolName="run_script"
        icon={TEST_ICON}
        title="Script"
        purpose="Summarize metrics"
        metaLabel="3 calls"
        status="done"
        statusLabel="Finished"
        code={'const total = 1 + 2\nconsole.log(total)\n'}
        language="ts"
        lineNumbers
        copyLabel="Copy"
        copiedLabel="Copied"
        outputLabel="Output"
        outputText="3"
        errorText="Warning: partial stream"
        defaultOpen
      />,
    )

    expect(screen.getByText('Summarize metrics')).toBeDefined()
    expect(screen.getByText('3 calls')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Copy' })).toBeDefined()
    expect(screen.getByText('Output')).toBeDefined()
    expect(screen.getByText('3')).toBeDefined()
    expect(screen.getByRole('alert').textContent).toBe('Warning: partial stream')
  })
})

describe('useAvenloVirtualizer', () => {
  function VirtualHarness({
    count,
    threshold,
    keepMountedIndices,
  }: {
    readonly count: number
    readonly threshold?: number
    readonly keepMountedIndices?: readonly number[]
  }) {
    const scrollRef = useRef<HTMLDivElement>(null)
    const getScrollElement = useCallback(() => scrollRef.current, [])
    const estimateSize = useCallback(() => 40, [])
    const result = useAvenloVirtualizer({
      count,
      getScrollElement,
      estimateSize,
      threshold,
      overscan: 2,
      initialViewportHeight: 200,
      keepMountedIndices,
    })

    return (
      <div ref={scrollRef} data-testid="scroll-root">
        <span data-testid="enabled">{String(result.enabled)}</span>
        <span data-testid="total-size">{String(result.totalSize)}</span>
        <span data-testid="indices">{result.virtualItems.map(item => item.index).join(',')}</span>
        <button type="button" onClick={() => { result.scrollToIndex(10) }}>Scroll</button>
      </div>
    )
  }

  it('stays disabled at or below threshold for flat semantic DOM', () => {
    render(<VirtualHarness count={40} threshold={40} />)
    expect(screen.getByTestId('enabled').textContent).toBe('false')
    expect(screen.getByTestId('total-size').textContent).toBe('0')
    expect(screen.getByTestId('indices').textContent).toBe('')
    expect(() => { fireEvent.click(screen.getByRole('button', { name: 'Scroll' })) }).not.toThrow()
  })

  it('activates above threshold and pins valid keepMountedIndices in sorted order', () => {
    render(<VirtualHarness count={100} threshold={40} keepMountedIndices={[95, -1, 100, 1.5, 95]} />)
    expect(screen.getByTestId('enabled').textContent).toBe('true')
    expect(screen.getByTestId('total-size').textContent).toBe('4000')
    const indices = screen.getByTestId('indices').textContent.split(',').map(Number)
    expect(indices.length).toBeGreaterThan(0)
    expect(indices.length).toBeLessThan(100)
    expect(indices).toContain(0)
    expect(indices).toContain(95)
    expect(indices).not.toContain(-1)
    expect(indices).not.toContain(100)
    expect([...indices].sort((a, b) => a - b)).toEqual(indices)
  })
})

describe('kit primitives and entry exports', () => {
  it('renders EmptyState, InlineConfirmBar, MetricStrip, StatusPill, and DisclosurePanel', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const onOpenChange = vi.fn()

    const { rerender } = render(
      <div>
        <EmptyState
          icon={TEST_ICON}
          title="No entries"
          description="Create a record to begin"
          action={<button type="button">Add</button>}
          compact
        />
        <InlineConfirmBar
          message="Delete this snapshot?"
          confirmLabel="Delete"
          cancelLabel="Keep"
          tone="danger"
          onConfirm={onConfirm}
          onCancel={onCancel}
        />
        <MetricStrip
          dense
          items={[
            { id: 'count', label: 'Records', value: '128', hint: '+12', tone: 'accent' },
            { id: 'errors', label: 'Errors', value: '0', tone: 'success' },
          ]}
        />
        <StatusPill label="Syncing" tone="running" />
        <StatusPill label="Idle" tone="neutral" dot={false} />
        <DisclosurePanel
          summary="Advanced options"
          meta="2 items"
          icon={TEST_ICON}
          defaultOpen
          onOpenChange={onOpenChange}
        >
          <span>Panel content</span>
        </DisclosurePanel>
      </div>,
    )

    expect(screen.getByText('No entries')).toBeDefined()
    expect(screen.getByText('Create a record to begin')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Add' })).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Keep' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(onCancel).toHaveBeenCalledOnce()
    expect(onConfirm).toHaveBeenCalledOnce()

    expect(screen.getByText('128')).toBeDefined()
    expect(screen.getByText('+12')).toBeDefined()
    expect(screen.getByText('Syncing')).toBeDefined()
    expect(screen.getByText('Idle')).toBeDefined()
    expect(screen.getByText('Advanced options')).toBeDefined()
    expect(screen.getByText('Panel content')).toBeDefined()

    // Busy confirm bar disables both buttons.
    rerender(
      <InlineConfirmBar
        message="Delete this snapshot?"
        confirmLabel="Delete"
        cancelLabel="Keep"
        tone="warn"
        busy
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    )
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete' }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Keep' }).disabled).toBe(true)
  })

  it('keeps an uncontrolled defaultOpen DisclosurePanel closed across parent re-renders after toggling closed', () => {
    const onOpenChange = vi.fn()
    const view = render(
      <DisclosurePanel
        summary="Diagnostics"
        meta="v1"
        defaultOpen
        onOpenChange={onOpenChange}
      >
        <span>Diagnostics body</span>
      </DisclosurePanel>,
    )

    const details = view.container.querySelector('details')
    if (details === null) {
      throw new Error('Expected <details> element to be rendered')
    }
    expect(details.open).toBe(true)

    details.open = false
    fireEvent(details, new Event('toggle'))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(details.open).toBe(false)

    // Re-render parent with unchanged defaultOpen={true} and new sibling prop; panel must stay closed.
    view.rerender(
      <DisclosurePanel
        summary="Diagnostics"
        meta="v2"
        defaultOpen
        onOpenChange={onOpenChange}
      >
        <span>Diagnostics body</span>
      </DisclosurePanel>,
    )

    expect(screen.getByText('v2')).toBeDefined()
    expect(details.open).toBe(false)
  })

  it('re-exports all new tool cards, virtualizer, helpers, and primitives from client index', () => {
    expect(kitClient.AvenloToolRow).toBe(AvenloToolRow)
    expect(kitClient.AvenloKeyValueCard).toBe(AvenloKeyValueCard)
    expect(kitClient.AvenloActionChip).toBe(AvenloActionChip)
    expect(kitClient.AvenloVisualCaptureCard).toBe(AvenloVisualCaptureCard)
    expect(kitClient.AvenloScriptCard).toBe(AvenloScriptCard)
    expect(kitClient.isSafeVisualImageUrl).toBe(isSafeVisualImageUrl)
    expect(kitClient.resolveAvenloToolStatus).toBe(resolveAvenloToolStatus)
    expect(kitClient.stripOpaqueIds).toBe(stripOpaqueIds)
    expect(kitClient.registerAvenloToolViews).toBe(registerAvenloToolViews)
    expect(kitClient.useAvenloVirtualizer).toBe(useAvenloVirtualizer)
    expect(kitClient.EmptyState).toBe(EmptyState)
    expect(kitClient.InlineConfirmBar).toBe(InlineConfirmBar)
    expect(kitClient.MetricStrip).toBe(MetricStrip)
    expect(kitClient.StatusPill).toBe(StatusPill)
    expect(kitClient.DisclosurePanel).toBe(DisclosurePanel)
  })
})
