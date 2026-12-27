// @vitest-environment jsdom
import type { KnowledgeSearchResponse } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KnowledgeEntry } from '../src/client/KnowledgeEntry.tsx'
import { KnowledgeIndexSearch } from '../src/client/KnowledgeIndexSearch.tsx'
import { en, zh } from '../src/client/locales.ts'
import {
  describeRelevanceScore,
  extractSearchHighlightTokens,
  formatRelevanceBadge,
  formatSearchHitCitation,
  MAX_HIGHLIGHT_TOKENS,
  MAX_RECENT_SEARCH_QUERIES,
  recordRecentSearchQuery,
  tokenizeSearchHighlight,
} from '../src/client/search-highlight.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

function formatZh(key: string, params?: Readonly<Record<string, unknown>>): string {
  const dictionary: Readonly<Record<string, string>> = zh
  let text = dictionary[key] ?? key
  if (params !== undefined) {
    for (const [paramKey, paramValue] of Object.entries(params)) {
      text = text.replaceAll(`{${paramKey}}`, String(paramValue))
    }
  }
  return text
}

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('Knowledge Base Search Pro pure helpers', () => {
  it('tokenizes English, numeric, and Chinese queries case-insensitively and bounds token count <= 16', () => {
    const englishSegments = tokenizeSearchHighlight(
      'TCP Slow Start doubles cwnd on EMP-9165 every RTT.',
      'tcp emp-9165 rtt',
    )
    expect(englishSegments.filter(seg => seg.matched).map(seg => seg.text)).toEqual(['TCP', 'EMP-9165', 'RTT'])
    expect(englishSegments.map(seg => seg.text).join('')).toBe('TCP Slow Start doubles cwnd on EMP-9165 every RTT.')

    const mixedSegments = tokenizeSearchHighlight(
      '红黑树结合 TCP 拥塞控制实现 v1.5 检索',
      'TCP拥塞控制 红黑树 v1.5',
    )
    expect(mixedSegments.filter(seg => seg.matched).map(seg => seg.text)).toEqual(['红黑树', 'TCP', '拥塞控制', 'v1.5'])
    expect(mixedSegments.map(seg => seg.text).join('')).toBe('红黑树结合 TCP 拥塞控制实现 v1.5 检索')

    // Single-char ASCII requires word boundary while CJK matches substrings cleanly
    const boundarySegments = tokenizeSearchHighlight('C 语言与 balance 中的 a + b = 1', 'c a 1 语')
    expect(boundarySegments.filter(seg => seg.matched).map(seg => seg.text)).toEqual(['C', '语', 'a', '1'])

    // Bounded to MAX_HIGHLIGHT_TOKENS (16) and deduplicated case-insensitively
    const manyTokensQuery = Array.from({ length: 24 }, (_, idx) => `kw${String(idx + 1).padStart(2, '0')}`).join(' ')
    const extracted = extractSearchHighlightTokens(`KW01 kw01 ${manyTokensQuery}`)
    expect(extracted).toHaveLength(MAX_HIGHLIGHT_TOKENS)
    expect(extracted[0]).toBe('kw01')
    expect(extracted[MAX_HIGHLIGHT_TOKENS - 1]).toBe('kw16')

    const boundedText = Array.from({ length: 20 }, (_, idx) => `kw${String(idx + 1).padStart(2, '0')}`).join(' ')
    const boundedSegments = tokenizeSearchHighlight(boundedText, manyTokensQuery)
    expect(boundedSegments.filter(seg => seg.matched).map(seg => seg.text)).toHaveLength(16)
    expect(boundedSegments.filter(seg => seg.matched).map(seg => seg.text)).not.toContain('kw17')
  })

  it('handles XSS payloads, regex metacharacters, empty inputs, and Unicode case folding safely', () => {
    expect(tokenizeSearchHighlight('', 'abc')).toEqual([])
    expect(tokenizeSearchHighlight('plain text', '   !!! ---   ')).toEqual([{ text: 'plain text', matched: false }])

    const xssSnippet = '<script>alert("xss")</script><img src=x onerror=alert(1)>'
    const xssSegments = tokenizeSearchHighlight(xssSnippet, '<script> alert')
    expect(xssSegments.map(seg => seg.text).join('')).toBe(xssSnippet)
    expect(xssSegments.filter(seg => seg.matched).map(seg => seg.text)).toEqual(['script', 'alert', 'script', 'alert'])

    const regexChars = 'Expression a+b (c)* [d]^$ matches fast.'
    const regexSegments = tokenizeSearchHighlight(regexChars, 'a+b (c)* [d]^$ fast')
    expect(regexSegments.map(seg => seg.text).join('')).toBe(regexChars)
    expect(regexSegments.filter(seg => seg.matched).map(seg => seg.text)).toEqual(['a', 'b', 'c', 'd', 'fast'])

    // Dotted capital I ('İ') expands length on toLowerCase(); ensure original slice alignment stays intact
    const unicodeText = 'İstanbul guide for search'
    const unicodeSegments = tokenizeSearchHighlight(unicodeText, 'guide')
    expect(unicodeSegments.map(seg => seg.text).join('')).toBe(unicodeText)
    expect(unicodeSegments.filter(seg => seg.matched).map(seg => seg.text)).toEqual(['guide'])
  })

  it('formats relevance scores cleanly for 0..1 percentages and positive rank scores without NaN', () => {
    expect(formatRelevanceBadge(0.86)).toBe('86%')
    expect(formatRelevanceBadge(0.944)).toBe('94%')
    expect(formatRelevanceBadge(1)).toBe('100%')
    expect(formatRelevanceBadge(0)).toBe('0%')
    expect(formatRelevanceBadge(0.004)).toBe('1%')
    expect(formatRelevanceBadge(2.4512)).toBe('2.45')
    expect(formatRelevanceBadge(4.2)).toBe('4.2')
    expect(formatRelevanceBadge(12.84)).toBe('12.8')
    expect(formatRelevanceBadge(105.4)).toBe('105')
    expect(formatRelevanceBadge(Number.NaN)).toBeNull()
    expect(formatRelevanceBadge(Number.POSITIVE_INFINITY)).toBeNull()
    expect(formatRelevanceBadge(Number.NEGATIVE_INFINITY)).toBeNull()
    expect(formatRelevanceBadge(-0.1)).toBeNull()
    expect(formatRelevanceBadge(undefined)).toBeNull()
  })

  it('formats crisp copyable citation blocks with and without location metadata', () => {
    expect(
      formatSearchHitCitation(
        { path: 'docs/tcp.pdf', snippet: 'Slow start doubles cwnd each RTT.' },
        '第 3 页',
      ),
    ).toBe('[docs/tcp.pdf · 第 3 页]\nSlow start doubles cwnd each RTT.')

    expect(
      formatSearchHitCitation(
        { path: 'notes/readme.md', snippet: 'Overview paragraph.' },
        '   ',
      ),
    ).toBe('[notes/readme.md]\nOverview paragraph.')

    expect(
      formatSearchHitCitation(
        { path: 'notes/empty.md', snippet: '  ' },
        '行 1–4',
      ),
    ).toBe('[notes/empty.md · 行 1–4]')
  })

  it('maintains bounded, deduplicated in-session recent search queries', () => {
    let recent: readonly string[] = []
    for (const q of ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta']) {
      recent = recordRecentSearchQuery(recent, q)
    }
    expect(recent).toHaveLength(MAX_RECENT_SEARCH_QUERIES)
    expect(recent).toEqual(['zeta', 'epsilon', 'delta', 'gamma', 'beta'])

    // Case-insensitive deduplication moves existing query to front
    recent = recordRecentSearchQuery(recent, '  GAMMA  ')
    expect(recent).toEqual(['GAMMA', 'zeta', 'epsilon', 'delta', 'beta'])

    // Blank queries are ignored
    expect(recordRecentSearchQuery(recent, '   ')).toBe(recent)
  })
})

describe('KnowledgeIndexSearch Search Pro UI', () => {
  let container: HTMLDivElement
  let root: Root | undefined
  let originalClipboard: PropertyDescriptor | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    if (root !== undefined) {
      act(() => { root?.unmount() })
      root = undefined
    }
    container.remove()
    if (originalClipboard !== undefined) {
      Object.defineProperty(navigator, 'clipboard', originalClipboard)
    } else {
      Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('keeps symmetric non-empty zh and en locale keys for Search Pro controls', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    expect(zh.searchCopyCitation).toBe('复制引用')
    expect(en.searchCopyCitation).toBe('Copy Citation')
    expect(zh.searchCitationCopied).toBe('已复制')
    expect(en.searchCitationCopied).toBe('Copied')
    expect(zh.searchRecentQueriesLabel.length).toBeGreaterThan(0)
    expect(en.searchRecentQueriesLabel.length).toBeGreaterThan(0)
  })

  it('renders safe <mark> highlights (including XSS text), relevance badges, and working copy-citation feedback with timer cleanup', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const search = vi.fn(async (): Promise<KnowledgeSearchResponse> => ({
      workspaceRoot: '/repo/demo',
      autoSynced: false,
      totalHits: 3,
      hits: [
        {
          path: 'docs/network.pdf',
          format: 'pdf',
          page: 4,
          score: 0.86,
          snippet: 'TCP 拥塞控制包含慢启动与拥塞避免阶段。',
        },
        {
          path: 'notes/security.md',
          format: 'text',
          startLine: 10,
          endLine: 12,
          score: 2.4512,
          snippet: '防御 <script>alert(1)</script> 对 TCP 服务的注入攻击。',
        },
        {
          path: 'notes/unscored.md',
          format: 'text',
          score: Number.NaN,
          snippet: '无有效分数的 TCP 补充说明。',
        },
      ],
    }))

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <KnowledgeIndexSearch targetId="ws-pro" search={search} t={formatZh} />,
      )
    })

    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => {
      setInputValue(input, 'tcp 拥塞控制')
    })
    await act(async () => {
      input.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    const items = Array.from(container.querySelectorAll('ol li'))
    expect(items).toHaveLength(3)

    // 1. Safe <mark> highlights for both English and Chinese tokens, zero XSS DOM injection
    const firstMarks = Array.from(items[0]!.querySelectorAll('mark')).map(el => el.textContent)
    expect(firstMarks).toEqual(['TCP', '拥塞控制'])
    expect(items[0]!.querySelector('p')?.textContent).toBe('TCP 拥塞控制包含慢启动与拥塞避免阶段。')

    expect(items[1]!.querySelector('script')).toBeNull()
    expect(items[1]!.querySelector('p')?.textContent).toBe('防御 <script>alert(1)</script> 对 TCP 服务的注入攻击。')
    expect(Array.from(items[1]!.querySelectorAll('mark')).map(el => el.textContent)).toEqual(['TCP'])

    // 2. Relevance badges distinguish [0, 1] ratio ("匹配度 XX%") from >1 raw scores ("相关分 X.XX")
    expect(describeRelevanceScore(0.86)).toEqual({ kind: 'ratio', value: '86%' })
    expect(describeRelevanceScore(2.45)).toEqual({ kind: 'score', value: '2.45' })
    expect(describeRelevanceScore(undefined)).toBeNull()
    const firstBadge = items[0]!.querySelector('[data-avenlo-kb-score]')
    const secondBadge = items[1]!.querySelector('[data-avenlo-kb-score]')
    expect(firstBadge?.textContent).toBe('匹配度 86%')
    expect(firstBadge?.getAttribute('data-score-kind')).toBe('ratio')
    expect(secondBadge?.textContent).toBe('相关分 2.45')
    expect(secondBadge?.getAttribute('data-score-kind')).toBe('score')
    expect(items[2]!.querySelector('[data-avenlo-kb-score]')).toBeNull()

    // 3. Copy citation button copies formatted citation block and shows transient "已复制" badge
    const copyBtn = items[0]!.querySelector<HTMLButtonElement>('[data-avenlo-kb-copy-citation]')!
    expect(copyBtn.textContent).toBe(zh.searchCopyCitation)

    await act(async () => {
      copyBtn.click()
      await Promise.resolve()
    })

    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith(
      '[docs/network.pdf · 第 4 页]\nTCP 拥塞控制包含慢启动与拥塞避免阶段。',
    )
    expect(copyBtn.textContent).toBe(zh.searchCitationCopied)
    expect(copyBtn.getAttribute('data-copied')).toBe('true')

    // Reverts cleanly after timeout
    await act(async () => { vi.advanceTimersByTime(2100) })
    expect(copyBtn.textContent).toBe(zh.searchCopyCitation)
    expect(copyBtn.getAttribute('data-copied')).toBeNull()

    // Clipboard failure shows copy-failed feedback without throwing, and unmount cleans up pending timer
    writeText.mockRejectedValueOnce(new Error('clipboard blocked'))
    await act(async () => {
      copyBtn.click()
      await Promise.resolve()
    })
    expect(copyBtn.textContent).toBe(zh.searchCopyCitationFailed)

    await act(async () => {
      root?.unmount()
      root = undefined
    })
    // Advancing timers after unmount must not trigger any state update errors
    await act(async () => { vi.advanceTimersByTime(5000) })
  })

  it('tracks up to 5 unique recent queries and executes 1-click re-query from pill buttons', async () => {
    const search = vi.fn(async (_id: string, query: string): Promise<KnowledgeSearchResponse> => ({
      workspaceRoot: '/repo/demo',
      autoSynced: false,
      totalHits: 1,
      hits: [
        {
          path: 'docs/guide.md',
          format: 'text',
          score: 0.91,
          snippet: `命中结果：${query}`,
        },
      ],
    }))

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <KnowledgeIndexSearch targetId="ws-recent" search={search} t={formatZh} />,
      )
    })

    expect(container.querySelector('[data-avenlo-kb-recent-queries]')).toBeNull()

    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!
    const runQuery = async (text: string): Promise<void> => {
      await act(async () => { setInputValue(input, text) })
      await act(async () => {
        input.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })
    }

    for (const q of ['红黑树', 'TCP', '梯度下降', '向量索引', 'RAGFlow', '注意力机制']) {
      await runQuery(q)
    }

    const pills = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-avenlo-kb-recent-query]'))
    expect(pills.map(pill => pill.textContent)).toEqual(['注意力机制', 'RAGFlow', '向量索引', '梯度下降', 'TCP'])

    // Click the "TCP" recent-query pill -> updates input, re-runs search in 1 click, and moves "TCP" to front
    const tcpPill = pills.find(pill => pill.textContent === 'TCP')!
    await act(async () => { tcpPill.click() })

    expect(search).toHaveBeenLastCalledWith('ws-recent', 'TCP', expect.any(AbortSignal))
    expect(input.value).toBe('TCP')
    const reorderedPills = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-avenlo-kb-recent-query]'))
    expect(reorderedPills.map(pill => pill.textContent)).toEqual(['TCP', '注意力机制', 'RAGFlow', '向量索引', '梯度下降'])
    expect(Array.from(container.querySelectorAll('ol li mark')).map(el => el.textContent)).toEqual(['TCP'])
  })

  it('provides inline excerpt preview drawer with Ask and Take-Note actions for non-PDF hits', async () => {
    const onAskCurrentPage = vi.fn(async (_draft: string) => {})
    const search = vi.fn(async (): Promise<KnowledgeSearchResponse> => ({
      workspaceRoot: '/repo/demo',
      autoSynced: false,
      totalHits: 2,
      hits: [
        {
          path: 'src/scheduler.ts',
          format: 'text',
          startLine: 12,
          endLine: 20,
          score: 0.91,
          snippet: 'export function scheduleRetry(ms: number) {\n  return Math.min(ms * 2, 15000)\n}',
        },
        {
          path: 'docs/paper.pdf',
          format: 'pdf',
          page: 3,
          score: 0.85,
          snippet: 'PDF 原文摘录',
        },
      ],
    }))

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <KnowledgeIndexSearch
          inline
          compactFilters
          targetId="ws-preview"
          sessionId="sess-kb-preview"
          search={search}
          onAskCurrentPage={onAskCurrentPage}
          t={formatZh}
        />,
      )
    })

    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!
    const filters = input.form?.querySelector('details')
    expect(filters?.open).toBe(false)
    expect(input.closest('details')).toBeNull()
    await act(async () => { setInputValue(input, 'scheduleRetry') })
    await act(async () => {
      input.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    const items = Array.from(container.querySelectorAll('ol li'))
    expect(items).toHaveLength(2)

    // Non-PDF hit gets Preview Excerpt button; PDF hit uses KnowledgeCitations instead
    const previewToggle = items[0]!.querySelector<HTMLButtonElement>('[data-avenlo-kb-preview-toggle]')
    expect(previewToggle).not.toBeNull()
    expect(previewToggle?.textContent).toBe(zh.searchPreviewExcerpt)
    expect(items[1]!.querySelector('[data-avenlo-kb-preview-toggle]')).toBeNull()

    // Expand inline preview drawer -> renders code block with highlight + Ask & Note buttons
    await act(async () => { previewToggle!.click() })
    expect(previewToggle?.textContent).toBe(zh.searchHideExcerpt)
    const drawer = items[0]!.querySelector('[data-avenlo-kb-preview-drawer]')
    expect(drawer).not.toBeNull()
    expect(drawer?.querySelector('pre code')?.textContent).toContain('scheduleRetry')

    const askBtn = drawer!.querySelector<HTMLButtonElement>('[data-avenlo-kb-ask-hit]')!
    await act(async () => {
      askBtn.click()
      await Promise.resolve()
    })
    expect(onAskCurrentPage).toHaveBeenCalledTimes(1)
    expect(onAskCurrentPage.mock.calls[0]?.[0]).toContain('src/scheduler.ts')
    expect(onAskCurrentPage.mock.calls[0]?.[0]).toContain('scheduleRetry')

    const noteBtn = drawer!.querySelector<HTMLButtonElement>('[data-avenlo-kb-note-hit]')!
    await act(async () => {
      noteBtn.click()
      await Promise.resolve()
    })
    expect(onAskCurrentPage).toHaveBeenCalledTimes(2)
    expect(onAskCurrentPage.mock.calls[1]?.[0]).toContain('笔记')
  })

  it('surfaces Manage Settings, inline New Library creation, and retrieval/OCR readiness pills in KnowledgeEntry popover', async () => {
    const openSettings = vi.fn()
    const createLibrary = vi.fn(async (name: string) => ({
      id: '11111111-1111-4111-8111-111111111111',
      name,
      fileCount: 0,
      indexedFileCount: 0,
      totalChunks: 0,
      lastSyncedAt: null,
      attachedWorkspaceIds: [],
    }))
    const status = vi.fn(async () => ({
      raglite: true as const,
      workspaceRoot: '',
      workspaceHash: 'global',
      indexedFileCount: 2,
      ocrRequiredFiles: [],
      errorFiles: [],
      skippedLargeFiles: 0,
      totalChunks: 8,
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      libraries: [],
    }))
    const field = (value: string) => ({
      value,
      text: value,
      saved: value,
      inherited: undefined,
      source: 'user' as const,
      overridden: false,
      dirty: false,
      invalid: false,
    })
    const embeddingSnapshot = {
      available: true,
      writable: true,
      dirty: false,
      invalid: false,
      saving: false,
      failed: false,
      endpoint: field('http://127.0.0.1:11434/v1/embeddings'),
      model: field('bge-m3'),
      incomplete: false,
      configured: true,
      showLocal: true,
      mode: 'local',
      savedMode: 'local',
      region: 'beijing',
      bailianModel: 'text-embedding-v4',
      workspaceIds: [],
    }
    const embeddingSettings = {
      getSnapshot: () => embeddingSnapshot,
      subscribe: () => () => {},
    }
    const localPdfOcrStatus = vi.fn(async () => ({
      source: 'bundled' as const,
      bundledAvailable: true,
    }))

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <KnowledgeEntry
          sessionId={'sess-entry-1' as never}
          useSession={select => select({ subagent: null, blank: false } as never)}
          useSessions={select => select({ byId: {} } as never)}
          useWorkspaces={select => select({ items: [] } as never)}
          status={status}
          sync={vi.fn(async () => ({
            workspaceRoot: '',
            workspaceHash: 'global',
            added: [],
            updated: [],
            removed: [],
            unchangedCount: 0,
            ocrRequired: [],
            errors: [],
            skippedLargeFiles: 0,
            indexedFileCount: 2,
            totalChunks: 8,
            syncedAt: '2026-01-01T00:00:00.000Z',
          }))}
          openSettings={openSettings}
          embeddingSettings={embeddingSettings}
          localPdfOcrStatus={localPdfOcrStatus}
          libraries={{
            workspaceLibraries: vi.fn(async () => ({ workspaceId: 'ws', attachedLibraryIds: [], defaultLibraryId: null, libraries: [] })),
            setWorkspaceLibraries: vi.fn(async () => ({ workspaceId: 'ws', attachedLibraryIds: [], defaultLibraryId: null, libraries: [] })),
            createLibrary,
          }}
          t={formatZh}
        />,
      )
      await Promise.resolve()
    })

    const trigger = container.querySelector<HTMLButtonElement>('button')!
    await act(async () => {
      trigger.click()
      await Promise.resolve()
    })

    // Retrieval & OCR readiness pills clearly shown on first open
    const readiness = document.body.querySelector('[data-avenlo-kb-readiness]')
    expect(readiness?.textContent).toContain(zh.readinessSemanticLocal)
    expect(readiness?.textContent).toContain(zh.readinessOcrBundled)

    // Inline create library workflow
    const createToggle = document.body.querySelector<HTMLButtonElement>('[data-avenlo-kb-quick-create-toggle]')!
    await act(async () => { createToggle.click() })
    const nameInput = document.body.querySelector<HTMLInputElement>('input[aria-label="' + zh.quickCreateLibraryPlaceholder + '"]')!
    await act(async () => { setInputValue(nameInput, '操作系统课件') })
    const submitBtn = document.body.querySelector<HTMLButtonElement>('[data-avenlo-kb-quick-create-submit]')!
    await act(async () => {
      submitBtn.click()
      await Promise.resolve()
    })
    expect(createLibrary).toHaveBeenCalledWith('操作系统课件', expect.any(AbortSignal))

    // Manage settings shortcut opens Knowledge Base settings and closes popover
    const settingsBtn = document.body.querySelector<HTMLButtonElement>('[data-avenlo-kb-open-settings]')!
    await act(async () => { settingsBtn.click() })
    expect(openSettings).toHaveBeenCalledTimes(1)
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  it('displays 1-based ordinal citations instead of raw database chunkId while keeping data-chunk-id attribute', async () => {
    const search = vi.fn(async () => ({
      workspaceRoot: '/repo',
      autoSynced: false,
      totalHits: 2,
      hits: [
        {
          path: 'docs/manual.md',
          format: 'text' as const,
          score: 0.9,
          snippet: 'First remote passage',
          source: { provider: 'ragflow' as const, documentId: 'doc_manual', chunkId: 'db_raw_chunk_9f8a7b' },
        },
        {
          path: 'docs/manual.md',
          format: 'text' as const,
          score: 0.7,
          snippet: 'Second remote passage',
          source: { provider: 'ragflow' as const, documentId: 'doc_manual', chunkId: 'db_raw_chunk_1c2d3e' },
        },
      ],
    }))
    root = createRoot(container)
    await act(async () => {
      root?.render(<KnowledgeIndexSearch targetId="ws-ord" search={search} t={formatZh} />)
    })

    const input = container.querySelector<HTMLInputElement>('input[type="search"]')
    if (!input) throw new Error('expected search input')
    await act(async () => { setInputValue(input, 'passage') })
    await act(async () => {
      input.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    const items = Array.from(container.querySelectorAll('ol li'))
    expect(items).toHaveLength(2)
    expect(items[0]?.textContent).toContain('片段 #1')
    expect(items[0]?.textContent).not.toContain('db_raw_chunk_9f8a7b')
    expect(items[0]?.getAttribute('data-chunk-id')).toBe('db_raw_chunk_9f8a7b')
    expect(items[1]?.textContent).toContain('片段 #2')
    expect(items[1]?.textContent).not.toContain('db_raw_chunk_1c2d3e')
    expect(items[1]?.getAttribute('data-chunk-id')).toBe('db_raw_chunk_1c2d3e')
  })
})
