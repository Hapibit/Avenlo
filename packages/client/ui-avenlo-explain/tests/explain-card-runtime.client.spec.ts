// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { ExplainRuntimeError } from '../src/client/bridge.ts'
import {
  appendUniqueExplainRuntimeError,
  buildExplainDevMenuItems,
  deriveReactionTopic,
  ExplainFrameMessageRouter,
  extractExplainErrorReason,
  extractTeachingStyleFromEventDetail,
  isExplainImeComposing,
  isExplainTeachingStyle,
  resolveCompanionPillKey,
  resolveQuickBreakdownPromptKey,
  runtimeErrorDedupKey,
  type ExplainTranslate,
} from '../src/client/explain-card-runtime.ts'
import { MAX_EXPLAIN_ERROR_REPORTS, MAX_EXPLAIN_REACTION_TOPIC_CHARS } from '../src/client/frame.ts'
import { zh } from '../src/client/locales.ts'

const zhMessages = new Map<string, string>(Object.entries(zh))
const formatZh: ExplainTranslate = (key, params) => {
  let text = zhMessages.get(key) ?? key
  if (params !== undefined) {
    for (const [param, value] of Object.entries(params)) {
      text = text.replaceAll(`{${param}}`, String(value))
    }
  }
  return text
}

describe('explain-card-runtime pure helpers and message router', () => {
  it('validates teaching styles and extracts them from event detail payloads', () => {
    expect(isExplainTeachingStyle('balanced')).toBe(true)
    expect(isExplainTeachingStyle('analogy-first')).toBe(true)
    expect(isExplainTeachingStyle('hands-on-lab')).toBe(true)
    expect(isExplainTeachingStyle('concise-direct')).toBe(true)
    expect(isExplainTeachingStyle('other')).toBe(false)
    expect(isExplainTeachingStyle(null)).toBe(false)

    expect(extractTeachingStyleFromEventDetail({ style: 'hands-on-lab' })).toBe('hands-on-lab')
    expect(extractTeachingStyleFromEventDetail({ teachingStyle: 'concise-direct' })).toBe('concise-direct')
    expect(extractTeachingStyleFromEventDetail({ style: 'unknown' })).toBeUndefined()
    expect(extractTeachingStyleFromEventDetail(null)).toBeUndefined()
    expect(extractTeachingStyleFromEventDetail('balanced')).toBeUndefined()
  })

  it('deduplicates and caps captured runtime errors while keeping reference identity on no-ops', () => {
    const first: ExplainRuntimeError = { sourceKind: 'error', message: 'boom', line: 10, col: 4 }
    const duplicate: ExplainRuntimeError = { sourceKind: 'error', message: 'boom', line: 10, col: 4 }
    expect(runtimeErrorDedupKey(first)).toBe('error|boom|10|4')

    const list1 = appendUniqueExplainRuntimeError([], first)
    expect(list1).toHaveLength(1)
    const listDup = appendUniqueExplainRuntimeError(list1, duplicate)
    expect(listDup).toBe(list1)

    let capped: readonly ExplainRuntimeError[] = []
    for (let i = 0; i < MAX_EXPLAIN_ERROR_REPORTS + 2; i += 1) {
      capped = appendUniqueExplainRuntimeError(capped, {
        sourceKind: 'error',
        message: `err-${String(i)}`,
        line: i,
      })
    }
    expect(capped).toHaveLength(MAX_EXPLAIN_ERROR_REPORTS)
  })

  it('derives bounded reaction topics and extracts error reasons in priority order', () => {
    expect(deriveReactionTopic('Step 2 · detail info', 'Fallback Title')).toBe('Step 2')
    expect(deriveReactionTopic('   ', '   Widget Title   ')).toBe('Widget Title')
    expect(deriveReactionTopic('', '   ')).toBe('explain')
    const longTopic = deriveReactionTopic('a'.repeat(MAX_EXPLAIN_REACTION_TOPIC_CHARS + 20), 'T')
    expect(longTopic.length).toBeLessThanOrEqual(MAX_EXPLAIN_REACTION_TOPIC_CHARS)

    expect(extractExplainErrorReason({
      phase: 'result',
      callId: 'c1',
      content: [{ type: 'text', text: 'Explicit error text' }],
      isError: true,
      error: { name: 'ToolError', code: 'E_FAIL', reason: 'Fallback reason' },
    }, 'Unknown')).toBe('Explicit error text')

    expect(extractExplainErrorReason({
      phase: 'result',
      callId: 'c2',
      content: [],
      isError: true,
      error: { name: 'ToolError', code: 'E_FAIL', reason: 'Reason text' },
    }, 'Unknown')).toBe('Reason text')

    expect(extractExplainErrorReason({
      phase: 'result',
      callId: 'c3',
      content: [],
      isError: true,
    }, 'Unknown')).toBe('Unknown')
  })

  it('resolves companion pill keys, breakdown prompt keys, IME state, and overflow menu items', () => {
    expect(resolveCompanionPillKey('aha')).toBe('companionPillAha')
    expect(resolveCompanionPillKey('confused')).toBe('companionPillConfused')
    expect(resolveCompanionPillKey('explored')).toBe('companionPillExplored')
    expect(resolveCompanionPillKey(null)).toBe('companionPillIdle')

    expect(resolveQuickBreakdownPromptKey('counterexample', true)).toBe('quickBreakCounterexampleWithStatePrompt')
    expect(resolveQuickBreakdownPromptKey('counterexample', false)).toBe('quickBreakCounterexamplePrompt')
    expect(resolveQuickBreakdownPromptKey('trace', true)).toBe('quickBreakTraceWithStatePrompt')
    expect(resolveQuickBreakdownPromptKey('trace', false)).toBe('quickBreakTracePrompt')
    expect(resolveQuickBreakdownPromptKey('analogy', true)).toBe('quickBreakAnalogyWithStatePrompt')
    expect(resolveQuickBreakdownPromptKey('analogy', false)).toBe('quickBreakAnalogyPrompt')

    expect(isExplainImeComposing({ isComposing: true })).toBe(true)
    expect(isExplainImeComposing({ keyCode: 229 })).toBe(true)
    expect(isExplainImeComposing({ nativeEvent: { isComposing: true } })).toBe(true)
    expect(isExplainImeComposing({ nativeEvent: { keyCode: 229 } })).toBe(true)
    expect(isExplainImeComposing({ isComposing: false, keyCode: 13 })).toBe(false)

    const disabledExport = buildExplainDevMenuItems({
      t: formatZh,
      hasExportableHtml: false,
      showSource: false,
      hasInspect: false,
    })
    expect(disabledExport.map(item => item.id)).toEqual(['export-html', 'copy-source', 'export-sep', 'source'])
    expect(disabledExport[0]).toMatchObject({ id: 'export-html', disabled: true })
    expect(disabledExport[3]).toMatchObject({ id: 'source', label: zh.showSource })

    const fullItems = buildExplainDevMenuItems({
      t: formatZh,
      hasExportableHtml: true,
      showSource: true,
      hasInspect: true,
    })
    expect(fullItems.map(item => item.id)).toEqual(['export-html', 'copy-source', 'export-sep', 'source', 'inspect'])
    expect(fullItems[3]).toMatchObject({ id: 'source', label: zh.hideSource })
  })

  it('routes window messages exclusively by frameToken and cleans up subscribers idempotently', () => {
    const router = new ExplainFrameMessageRouter()
    const onAlpha = vi.fn()
    const onBeta = vi.fn()

    const offAlpha = router.subscribe('token-alpha', onAlpha)
    const offBeta = router.subscribe('token-beta', onBeta)
    expect(router.subscriberCount()).toBe(2)

    window.dispatchEvent(new MessageEvent('message', { data: { token: 'token-alpha', type: 'ping' } }))
    window.dispatchEvent(new MessageEvent('message', { data: { token: '', type: 'ignored' } }))
    window.dispatchEvent(new MessageEvent('message', { data: null }))

    expect(onAlpha).toHaveBeenCalledTimes(1)
    expect(onBeta).not.toHaveBeenCalled()

    offAlpha()
    offAlpha()
    expect(router.subscriberCount()).toBe(1)

    offBeta()
    expect(router.subscriberCount()).toBe(0)
  })
})
