// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import knowledgeRemote from '@deepseek-ai/dsh-avenlo-knowledge/remote'
import type { KnowledgeFileDiagnostic, KnowledgeIndexedFile } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import type { PreparingToolCall, StartedToolCall, ToolArgs, ToolResultNode, UseDisclosure } from '@deepseek-ai/dsh-client-ui-chat/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import {
  KNOWLEDGE_TOOLVIEW_ENTRIES,
  KNOWLEDGE_TOOLVIEW_NS,
  KnowledgeFileRows,
  KnowledgeOutlineToolView,
  KnowledgeReadToolView,
  KnowledgeSearchToolView,
  KnowledgeStatusToolView,
  KnowledgeSyncToolView,
  knowledgeToolviewEn,
  knowledgeToolviewZh,
  mountKnowledgeUi,
  type KnowledgeToolViewProps,
  type KnowledgeToolviewKey,
} from '../src/client/index.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

function makeTranslator(dict: Readonly<Record<KnowledgeToolviewKey, string>>): KnowledgeToolViewProps['t'] {
  return ((key: KnowledgeToolviewKey, params?: Record<string, string | number>): string => {
    let out = dict[key]
    if (params !== undefined) {
      for (const [k, v] of Object.entries(params)) {
        out = out.replaceAll(`{${k}}`, String(v))
      }
    }
    return out
  }) as KnowledgeToolViewProps['t']
}

const tZh = makeTranslator(knowledgeToolviewZh)
const tEn = makeTranslator(knowledgeToolviewEn)

function makePartialArgs(values: Readonly<Record<string, string>> = {}): ToolArgs {
  return Object.keys(values).length === 0 ? PartialArguments.EMPTY : PartialArguments.fromObject(values)
}

function makePreparing(name: string, partialValues: Readonly<Record<string, string>> = {}): PreparingToolCall {
  return {
    phase: 'preparing',
    callId: `call-${name}-prep`,
    name,
    turn: 1,
    step: 1,
    time: 1_700_000_000_000,
    subCalls: [],
    args: makePartialArgs(partialValues),
  }
}

function makeStarted(name: string, args: Record<string, unknown>): StartedToolCall {
  return {
    phase: 'start',
    callId: `call-${name}-start`,
    name,
    turn: 1,
    step: 1,
    time: 1_700_000_000_000,
    subCalls: [],
    args: makePartialArgs(),
    argsRaw: JSON.stringify(args),
  }
}

function makeResult(
  name: string,
  args: Record<string, unknown>,
  payload: unknown,
  options?: { readonly isError?: boolean; readonly error?: { name: string; code: string; reason?: string } },
): ToolResultNode {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return {
    kind: 'tool-result',
    seq: 2,
    time: 1_700_000_001_000,
    callId: `call-${name}-res`,
    name,
    args: makePartialArgs(),
    call: { name, argsRaw: JSON.stringify(args) },
    callTime: 1_700_000_000_000,
    content: [{ type: 'text', text }],
    isError: options?.isError ?? false,
    ...(options?.error === undefined ? {} : { error: options.error }),
    subCalls: [],
  }
}

function createUseDisclosure(initial = false): UseDisclosure {
  return () => {
    const [expanded, setExpanded] = useState(initial)
    return {
      expanded,
      setExpanded,
      toggle: () => { setExpanded(prev => !prev) },
    }
  }
}

describe('avenlo_kb_* tool.call.toolview cards and KnowledgeFileRows virtualization', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    if (root !== undefined) {
      act(() => { root?.unmount() })
      root = undefined
    }
    container.remove()
  })

  it('registers all 5 avenlo_kb_* toolviews on tool.call.toolview in mountKnowledgeUi', async () => {
    const registeredToolviews = new Map<string, { readonly locale?: string; readonly component: unknown }>()
    const registeredLocales = new Set<string>()
    const fakeCtx: Record<string, unknown> = {
      remote: {
        $mount: vi.fn(async () => async () => {}),
        avenloKnowledge: {},
      },
      fileUpload: {},
      locale: {
        register: vi.fn((ns: string) => {
          registeredLocales.add(ns)
          return () => {}
        }),
        bind: vi.fn(() => (key: string) => key),
      },
      uiSession: {
        adapter: {
          current: {
            getSnapshot: () => ({ key: 'sess-tv' }),
            subscribe: () => () => {},
          },
        },
      },
      configForms: {
        get: () => ({
          getSnapshot: () => ({ status: 'ready', value: {}, base: {}, user: {}, writable: true, revision: 1 }),
          subscribe: () => () => {},
          mutate: vi.fn(),
        }),
      },
      slots: {
        inject: (_name: string, fn: () => unknown) => {
          const result = fn()
          if (result !== null && typeof result === 'object' && Symbol.iterator in result) {
            return [...(result as Iterable<unknown>)]
          }
          return result
        },
        register: (options: { readonly name?: string; readonly key?: string; readonly locale?: string }, component: unknown) => {
          if (options.name === 'tool.call.toolview' && options.key !== undefined) {
            registeredToolviews.set(options.key, {
              ...(options.locale === undefined ? {} : { locale: options.locale }),
              component,
            })
          }
          return () => {}
        },
      },
      effect: (fn: () => unknown) => {
        fn()
        return () => {}
      },
      on: () => () => {},
      inject: (_deps: readonly string[], callback: (inner: Record<string, unknown>) => void) => {
        callback(fakeCtx)
        return Object.assign(Promise.resolve(), { dispose: async () => {} })
      },
    }

    const dispose = await mountKnowledgeUi(fakeCtx as never, knowledgeRemote)
    try {
      expect(registeredLocales.has(KNOWLEDGE_TOOLVIEW_NS)).toBe(true)
      expect([...registeredToolviews.keys()].sort()).toEqual([
        'avenlo_kb_outline',
        'avenlo_kb_read',
        'avenlo_kb_search',
        'avenlo_kb_status',
        'avenlo_kb_sync',
      ])
      for (const [wireName, component] of KNOWLEDGE_TOOLVIEW_ENTRIES) {
        expect(registeredToolviews.get(wireName)).toEqual({ locale: KNOWLEDGE_TOOLVIEW_NS, component })
      }
    } finally {
      await dispose()
    }
  })

  it('renders avenlo_kb_status without workspaceRoot or raw JSON', () => {
    const inspect = vi.fn()
    const props: KnowledgeToolViewProps = {
      phase: 'result',
      toolName: 'avenlo_kb_status',
      callId: 'c-status',
      useDisclosure: createUseDisclosure(true),
      t: tZh,
      inspect,
      block: makeResult('avenlo_kb_status', {}, {
        workspaceRoot: 'C:\\secret\\internal\\workspace\\root',
        workspaceHash: 'abcdef1234567890abcdef12',
        indexedFileCount: 14,
        totalChunks: 230,
        ocrRequiredFiles: [{ path: 'scans/form.pdf', diagnostic: 'No native text layer' }],
        errorFiles: [{ path: 'broken/corrupt.pdf', diagnostic: 'Parse error' }],
        ocrRequiredCount: 1,
        errorCount: 1,
        lastSyncedAt: '2026-06-01T08:30:45.000Z',
      }),
    }

    act(() => { root?.render(<KnowledgeStatusToolView {...props} />) })
    const text = container.textContent
    expect(text).toContain('知识库状态')
    expect(text).toContain('14 份文档 · 230 处切分')
    expect(text).toContain('scans/form.pdf')
    expect(text).toContain('broken/corrupt.pdf')
    expect(text).not.toContain('C:\\secret\\internal\\workspace\\root')
    expect(text).not.toContain('workspaceRoot')
    expect(text).not.toContain('abcdef1234567890abcdef12')

    const inspectBtn = Array.from(container.querySelectorAll('button')).find(
      btn => btn.textContent.trim() === '查看详情' || btn.getAttribute('aria-label') === '查看详情',
    )
    expect(inspectBtn).toBeDefined()
    act(() => { inspectBtn?.click() })
    expect(inspect).toHaveBeenCalledTimes(1)
  })

  it('renders avenlo_kb_sync delta summary and changed files in ZH and EN', () => {
    const syncPayload = {
      workspaceRoot: '/hidden/workspace',
      added: ['docs/new.md'],
      updated: ['docs/spec.pdf'],
      removed: ['docs/old.txt'],
      addedCount: 2,
      updatedCount: 1,
      removedCount: 1,
      ocrRequired: [{ path: 'scan.pdf', diagnostic: 'OCR needed' }],
      ocrRequiredCount: 1,
      errors: [],
      errorCount: 0,
      indexedFileCount: 8,
      totalChunks: 92,
      syncedAt: '2026-06-01T10:15:00.000Z',
    }
    const base = {
      phase: 'result' as const,
      toolName: 'avenlo_kb_sync',
      callId: 'c-sync',
      useDisclosure: createUseDisclosure(true),
      block: makeResult('avenlo_kb_sync', { paths: ['docs/'] }, syncPayload),
    }

    act(() => { root?.render(<KnowledgeSyncToolView {...base} t={tZh} />) })
    expect(container.textContent).toContain('+2 新增 · ~1 更新 · -1 移除')
    expect(container.textContent).toContain('docs/new.md')
    expect(container.textContent).toContain('docs/spec.pdf')
    expect(container.textContent).toContain('docs/old.txt')
    expect(container.textContent).not.toContain('/hidden/workspace')

    act(() => { root?.render(<KnowledgeSyncToolView {...base} t={tEn} />) })
    expect(container.textContent).toContain('+2 added · ~1 updated · -1 removed')
    expect(container.textContent).toContain('Added')
    expect(container.textContent).toContain('Updated')
    expect(container.textContent).toContain('Removed')
  })

  it('renders avenlo_kb_search with clickable openFile, OCR badge, and strips sha256/revisionId/verifiedSource/32KiB dumps', () => {
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'
    const rev = 'rev_01J9X2K3M4N5P6Q7R8S9T0VWXY'
    const hugeDump = 'VERIFIED_RAW_DUMP_'.repeat(1800)
    const openFile = vi.fn()

    const props: KnowledgeToolViewProps = {
      phase: 'result',
      toolName: 'avenlo_kb_search',
      callId: 'c-search',
      useDisclosure: createUseDisclosure(true),
      t: tZh,
      openFile,
      block: makeResult(
        'avenlo_kb_search',
        { query: '报销标准', path_prefix: 'policies/' },
        {
          workspaceRoot: '/private/ws',
          totalHits: 2,
          queryTokenGrounding: { verified: true, matchedTokens: ['报销标准', '500元'], unsupportedTokens: [] },
          hits: [
            {
              path: 'policies/travel.pdf',
              format: 'pdf',
              sha256: sha,
              revisionId: rev,
              page: 4,
              section: '差旅住宿',
              startLine: 18,
              endLine: 24,
              ocr: true,
              score: 0.94,
              snippet: `住宿费上限 500 元 ${sha} ${rev}`,
              verifiedSource: {
                path: 'policies/travel.pdf',
                currentSha256: sha,
                content: hugeDump,
                stale: false,
              },
            },
          ],
        },
      ),
    }

    act(() => { root?.render(<KnowledgeSearchToolView {...props} />) })
    const text = container.textContent
    expect(text).toContain('报销标准 · 2 条命中')
    expect(text).toContain('policies/travel.pdf')
    expect(text).toContain('第 4 页')
    expect(text).toContain('差旅住宿')
    expect(text).toContain('OCR')
    expect(text).not.toContain(sha)
    expect(text).not.toContain(rev)
    expect(text).not.toContain('queryTokenGrounding')
    expect(text).not.toContain('verifiedSource')
    expect(text).not.toContain('VERIFIED_RAW_DUMP_')
    expect(container.innerHTML.length).toBeLessThan(8000)

    const fileBtn = container.querySelector<HTMLButtonElement>('button[aria-label="打开文件 policies/travel.pdf"]')
    expect(fileBtn).not.toBeNull()
    act(() => { fileBtn?.click() })
    expect(openFile).toHaveBeenCalledWith('policies/travel.pdf', { line: 18 })
  })

  it('renders avenlo_kb_read with locator, excerpt, claim verification, and strips hashes/revisionId/nextOffsetChars', () => {
    const sha = 'f'.repeat(64)
    const rev = 'rev_01JABCDEFGHJKMNPQRSTVWXYZ1'
    const openFile = vi.fn()

    const props: KnowledgeToolViewProps = {
      phase: 'result',
      toolName: 'avenlo_kb_read',
      callId: 'c-read',
      useDisclosure: createUseDisclosure(true),
      t: tEn,
      openFile,
      block: makeResult(
        'avenlo_kb_read',
        {
          path: 'finance/budget.xlsx',
          expected_sha256: sha,
          expected_revision_id: rev,
          sheet: 'Q3',
          start_line: 10,
          end_line: 15,
        },
        {
          path: 'finance/budget.xlsx',
          format: 'xlsx',
          currentSha256: sha,
          indexedSha256: sha,
          revisionId: rev,
          stale: false,
          sheet: 'Q3',
          startLine: 10,
          endLine: 15,
          nextOffsetChars: 4000,
          content: 'Q3 Travel Budget totals $12,400 across engineering teams.',
          citationVerification: { verified: true, matchedTokens: ['$12,400'], unsupportedTokens: [] },
        },
      ),
    }

    act(() => { root?.render(<KnowledgeReadToolView {...props} />) })
    const text = container.textContent
    expect(text).toContain('finance/budget.xlsx')
    expect(text).toContain('Sheet Q3')
    expect(text).toContain('Lines 10–15')
    expect(text).toContain('Claim verified')
    expect(text).toContain('Q3 Travel Budget totals $12,400')
    expect(text).not.toContain(sha)
    expect(text).not.toContain(rev)
    expect(text).not.toContain('nextOffsetChars')
    expect(text).not.toContain('expected_sha256')
    expect(text).not.toContain('expected_revision_id')

    const btn = container.querySelector<HTMLButtonElement>('button[aria-label="Open file finance/budget.xlsx"]')
    act(() => { btn?.click() })
    expect(openFile).toHaveBeenCalledWith('finance/budget.xlsx', { line: 10 })
  })

  it('renders avenlo_kb_outline hierarchy and strips library_id', () => {
    const openFile = vi.fn()
    const props: KnowledgeToolViewProps = {
      phase: 'result',
      toolName: 'avenlo_kb_outline',
      callId: 'c-outline',
      useDisclosure: createUseDisclosure(true),
      t: tZh,
      openFile,
      block: makeResult(
        'avenlo_kb_outline',
        { path: 'docs/handbook.md', library_id: 'lib-secret-uuid-999' },
        {
          path: 'docs/handbook.md',
          libraryId: 'lib-secret-uuid-999',
          format: 'text',
          totalEntries: 2,
          entries: [
            { title: '第一章 总则', level: 1, startLine: 1, endLine: 20 },
            { title: '1.1 适用范围', level: 2, startLine: 5, endLine: 12 },
          ],
        },
      ),
    }

    act(() => { root?.render(<KnowledgeOutlineToolView {...props} />) })
    const text = container.textContent
    expect(text).toContain('docs/handbook.md · 2 个章节')
    expect(text).toContain('第一章 总则')
    expect(text).toContain('1.1 适用范围')
    expect(text).not.toContain('lib-secret-uuid-999')
    expect(text).not.toContain('library_id')

    const depthItems = container.querySelectorAll('li[data-depth]')
    expect(depthItems.length).toBe(2)
    expect(depthItems[0]?.getAttribute('data-depth')).toBe('0')
    expect(depthItems[1]?.getAttribute('data-depth')).toBe('1')

    const chapterBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '1.1 适用范围')
    expect(chapterBtn).toBeDefined()
    act(() => { chapterBtn?.click() })
    expect(openFile).toHaveBeenCalledWith('docs/handbook.md', { line: 5 })
  })

  it('handles preparing, start, error, and stopped states across ZH and EN locales', () => {
    // preparing (ZH)
    act(() => {
      root?.render(
        <KnowledgeSearchToolView
          phase="preparing"
          toolName="avenlo_kb_search"
          callId="c-prep"
          useDisclosure={createUseDisclosure(false)}
          t={tZh}
          block={makePreparing('avenlo_kb_search', { query: '年假制度' })}
        />,
      )
    })
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_kb_search"]')?.getAttribute('data-status')).toBe('preparing')
    expect(container.textContent).toContain('准备中')
    expect(container.textContent).toContain('年假制度')

    // start (EN)
    act(() => {
      root?.render(
        <KnowledgeReadToolView
          phase="start"
          toolName="avenlo_kb_read"
          callId="c-start"
          useDisclosure={createUseDisclosure(false)}
          t={tEn}
          block={makeStarted('avenlo_kb_read', { path: 'docs/guide.pdf', page: 2 })}
        />,
      )
    })
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_kb_read"]')?.getAttribute('data-status')).toBe('running')
    expect(container.textContent).toContain('Running')
    expect(container.textContent).toContain('docs/guide.pdf · Page 2')

    // error (ZH) - raw sha256 stripped from error reason
    const errSha = '9'.repeat(64)
    act(() => {
      root?.render(
        <KnowledgeStatusToolView
          phase="result"
          toolName="avenlo_kb_status"
          callId="c-err"
          useDisclosure={createUseDisclosure(true)}
          t={tZh}
          block={makeResult('avenlo_kb_status', {}, `读取失败 ${errSha}`, { isError: true })}
        />,
      )
    })
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_kb_status"]')?.getAttribute('data-status')).toBe('error')
    expect(container.textContent).toContain('失败')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('读取失败')
    expect(container.textContent).not.toContain(errSha)

    // stopped (EN)
    act(() => {
      root?.render(
        <KnowledgeSyncToolView
          phase="result"
          toolName="avenlo_kb_sync"
          callId="c-stop"
          useDisclosure={createUseDisclosure(true)}
          t={tEn}
          block={makeResult('avenlo_kb_sync', {}, '{"partial":true}', {
            isError: true,
            error: { name: 'AbortError', code: 'interrupted' },
          })}
        />,
      )
    })
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_kb_sync"]')?.getAttribute('data-status')).toBe('stopped')
    expect(container.textContent).toContain('Stopped')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Knowledge tool call interrupted')
    expect(container.textContent).not.toContain('{"partial":true}')
  })

  it('renders KnowledgeFileRows flat for <= 30 files and virtualizes a windowed subset for 120 files', () => {
    const makeIndexed = (count: number): KnowledgeIndexedFile[] =>
      Array.from({ length: count }, (_, i) => ({
        path: `docs/file-${String(i).padStart(3, '0')}.pdf`,
        format: 'pdf' as const,
        chunkCount: i + 1,
      }))
    const makeDiagnostics = (count: number): KnowledgeFileDiagnostic[] =>
      Array.from({ length: count }, (_, i) => ({
        path: `scans/scan-${String(i).padStart(3, '0')}.pdf`,
        diagnostic: `Page ${String(i + 1)} needs OCR`,
      }))

    // Flat when count === 30
    act(() => {
      root?.render(
        <KnowledgeFileRows
          kind="indexed"
          files={makeIndexed(30)}
          formatChunks={count => `${String(count)} chunks`}
        />,
      )
    })
    expect(container.querySelector('[data-virtualized="false"]')).not.toBeNull()
    expect(container.querySelectorAll('li').length).toBe(30)

    // Virtualized windowed subset when count === 120 (indexed)
    act(() => {
      root?.render(
        <KnowledgeFileRows
          kind="indexed"
          files={makeIndexed(120)}
          formatChunks={count => `${String(count)} chunks`}
        />,
      )
    })
    expect(container.querySelector('[data-virtualized="true"]')).not.toBeNull()
    const indexedMounted = container.querySelectorAll('li').length
    expect(indexedMounted).toBeGreaterThan(0)
    expect(indexedMounted).toBeLessThan(120)

    // Virtualized windowed subset when count === 120 (diagnostic / OCR files)
    act(() => {
      root?.render(<KnowledgeFileRows kind="diagnostic" files={makeDiagnostics(120)} />)
    })
    expect(container.querySelector('[data-virtualized="true"]')).not.toBeNull()
    const diagMounted = container.querySelectorAll('li').length
    expect(diagMounted).toBeGreaterThan(0)
    expect(diagMounted).toBeLessThan(120)
  })
})
