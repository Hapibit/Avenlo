// @vitest-environment jsdom
import type { KnowledgeSearchResponse } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KnowledgeIndexSearch } from '../src/client/KnowledgeIndexSearch.tsx'
import { en, zh } from '../src/client/locales.ts'
import {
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

    // 2. Relevance badges on finite non-negative scores only
    expect(items[0]!.querySelector('[data-avenlo-kb-score]')?.textContent).toBe('86%')
    expect(items[1]!.querySelector('[data-avenlo-kb-score]')?.textContent).toBe('2.45')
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
})
