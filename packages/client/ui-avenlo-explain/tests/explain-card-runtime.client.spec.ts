// @vitest-environment jsdom
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import type { ExplainRuntimeError } from '../src/client/bridge.ts'
import {
  appendUniqueExplainRuntimeError,
  buildExplainDevMenuItems,
  deriveReactionTopic,
  ExplainFrameMessageRouter,
  ExplainStateSnapshotStore,
  extractExplainErrorReason,
  extractTeachingStyleFromEventDetail,
  isExplainTeachingStyle,
  resolveCompanionPillKey,
  resolveQuickBreakdownPromptKey,
  runtimeErrorDedupKey,
  type ExplainTranslate,
} from '../src/client/explain-card-runtime.ts'
import {
  buildExplainFrameDoc,
  buildExplainShellDoc,
  EXPLAIN_RESTORE_STATE_WIRE_KIND,
  MAX_EXPLAIN_ERROR_REPORTS,
  MAX_EXPLAIN_REACTION_TOPIC_CHARS,
} from '../src/client/frame.ts'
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

  it('resolves companion pill keys, breakdown prompt keys, and overflow menu items', () => {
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

  it('retains bounded ExplainStateSnapshotStore snapshots with LRU eviction and deep cloning', () => {
    const store = new ExplainStateSnapshotStore(2)
    store.setSnapshot('k1', { summary: 's1', step: 1, params: { rate: 2 }, controls: { 'id:r': '2' } })
    store.setSnapshot('k2', { summary: 's2', step: 2 })
    // Refresh k1 so k2 becomes oldest
    store.setSnapshot('k1', { summary: 's1-updated', step: 3, params: { rate: 5 }, controls: { 'id:r': '5' } })
    store.setSnapshot('k3', { summary: 's3' })

    expect(store.getSnapshot('k2')).toBeNull()
    const snap1 = store.getSnapshot('k1')
    expect(snap1).toEqual({ summary: 's1-updated', step: 3, params: { rate: 5 }, controls: { 'id:r': '5' } })
    // Returned snapshot is cloned so caller mutations cannot poison store
    if (snap1?.controls !== undefined) {
      Reflect.set(snap1.controls, 'id:r', '999')
    }
    expect(store.getSnapshot('k1')?.controls?.['id:r']).toBe('5')

    store.deleteSnapshot('k1')
    expect(store.getSnapshot('k1')).toBeNull()
  })

  it('supports window.avenloExplain.getSnapshot / restoreSnapshot inside the sandboxed frame and replays restore through outer shell load', () => {
    const innerDoc = buildExplainFrameDoc({
      html: '<input id="gain" type="range" value="1"><input id="mute" type="checkbox">',
      token: 'tok-snap-1',
      theme: { colorScheme: 'light', vars: {} },
    })
    const bridgeCode = innerDoc.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? ''
    const fakeBody = document.createElement('body')
    fakeBody.innerHTML = '<input id="gain" type="range" value="1"><input id="mute" type="checkbox">'
    const gainInput = fakeBody.querySelector<HTMLInputElement>('#gain')!
    const muteInput = fakeBody.querySelector<HTMLInputElement>('#mute')!
    const messageListeners: ((ev: { source: unknown; data: unknown }) => void)[] = []
    const restoredPayloads: unknown[] = []
    const fakeParent = { postMessage: vi.fn() }
    const fakeWin: {
      parent: typeof fakeParent
      addEventListener: (type: string, cb: (ev: { source: unknown; data: unknown }) => void) => void
      dispatchEvent: (ev: Event) => boolean
      avenloExplain?: {
        setState(payload: unknown): boolean
        getSnapshot(): Record<string, unknown> | null
        restoreSnapshot(snapshot: unknown): boolean
      }
    } = {
      parent: fakeParent,
      addEventListener: (type, cb) => {
        if (type === 'message') messageListeners.push(cb)
      },
      dispatchEvent: (ev) => {
        restoredPayloads.push((ev as CustomEvent<unknown>).detail)
        return true
      },
    }
    runInNewContext(bridgeCode, {
      window: fakeWin,
      parent: fakeParent,
      document: {
        readyState: 'complete',
        documentElement: document.createElement('html'),
        body: fakeBody,
        addEventListener: () => {},
        currentScript: null,
      },
      navigator: { userActivation: { isActive: false } },
      Event,
      CustomEvent,
    })

    // 1. Capture state snapshot via setState + DOM controls
    gainInput.value = '7'
    muteInput.checked = true
    expect(fakeWin.avenloExplain?.setState({ step: 'step-2', summary: '滤波器调节', params: { gain: 7 } })).toBe(true)
    const captured = fakeWin.avenloExplain?.getSnapshot()
    expect(captured).toEqual({
      summary: 'step-2 · 滤波器调节 · gain=7',
      step: 'step-2',
      params: { gain: 7 },
      controls: { 'id:gain': '7', 'id:mute': true },
    })

    // 2. Reset DOM values and restore via parent postMessage (EXPLAIN_RESTORE_STATE_WIRE_KIND)
    gainInput.value = '1'
    muteInput.checked = false
    const onMessage = messageListeners[0]
    expect(onMessage).toBeDefined()
    onMessage?.({
      source: fakeParent,
      data: { type: EXPLAIN_RESTORE_STATE_WIRE_KIND, snapshot: captured },
    })
    expect(gainInput.value).toBe('7')
    expect(muteInput.checked).toBe(true)
    expect(restoredPayloads).toHaveLength(1)

    // 3. Outer shell doc caches latest restore message and replays it when inner iframe fires load
    const shellDoc = buildExplainShellDoc({ innerDoc, token: 'tok-snap-1', colorScheme: 'light' })
    const relayCode = [...shellDoc.matchAll(/<script>([\s\S]*?)<\/script>/gu)].at(-1)?.[1] ?? ''
    const innerWin = { postMessage: vi.fn() }
    const shellParent = { postMessage: vi.fn() }
    const shellMsgHandlers: ((ev: { source: unknown; data: unknown }) => void)[] = []
    const innerLoadHandlers: (() => void)[] = []
    const shellWin = {
      parent: shellParent,
      addEventListener: (type: string, cb: (ev: { source: unknown; data: unknown }) => void) => {
        if (type === 'message') shellMsgHandlers.push(cb)
      },
    }
    const shellFakeDoc = {
      getElementById: () => ({
        contentWindow: innerWin,
        addEventListener: (type: string, cb: () => void) => {
          if (type === 'load') innerLoadHandlers.push(cb)
        },
      }),
      currentScript: null,
    }
    runInNewContext(relayCode, {
      window: shellWin,
      document: shellFakeDoc,
    })
    const restoreMsg = { type: EXPLAIN_RESTORE_STATE_WIRE_KIND, snapshot: captured }
    shellMsgHandlers[0]?.({ source: shellParent, data: restoreMsg })
    expect(innerWin.postMessage).toHaveBeenCalledTimes(1)
    expect(innerWin.postMessage).toHaveBeenLastCalledWith(restoreMsg, '*')
    innerLoadHandlers[0]?.()
    expect(innerWin.postMessage).toHaveBeenCalledTimes(2)
    expect(innerWin.postMessage).toHaveBeenLastCalledWith(restoreMsg, '*')
  })

  it('excludes password and file inputs from fallback DOM summary postMessage payloads', () => {
    const innerDoc = buildExplainFrameDoc({
      html: '<input id="pw" type="password" aria-label="Password" value="secret"><input id="up" type="file" aria-label="Upload" value="C:\\\\secret.pdf"><input id="note" type="text" aria-label="Note" value="hello">',
      token: 'tok-pw-1',
      theme: { colorScheme: 'light', vars: {} },
    })
    const bridgeCode = innerDoc.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? ''
    const fakeBody = document.createElement('body')
    fakeBody.innerHTML = '<input id="pw" type="password" aria-label="Password"><input id="up" type="file" aria-label="Upload"><input id="note" type="text" aria-label="Note" value="hello">'
    const pwInput = fakeBody.querySelector<HTMLInputElement>('#pw')!
    pwInput.value = 'SECRET_VALUE'
    const upInput = fakeBody.querySelector<HTMLInputElement>('#up')!
    Object.defineProperty(upInput, 'value', { configurable: true, value: 'C:\\private.pem' })
    const docListeners = new Map<string, (() => void)[]>()
    const posted: unknown[] = []
    const fakeParent = { postMessage: (msg: unknown) => { posted.push(msg) } }
    const fakeWin = {
      parent: fakeParent,
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    runInNewContext(bridgeCode, {
      window: fakeWin,
      parent: fakeParent,
      document: {
        readyState: 'complete',
        documentElement: document.createElement('html'),
        body: fakeBody,
        addEventListener: (name: string, cb: () => void) => {
          const list = docListeners.get(name) ?? []
          list.push(cb)
          docListeners.set(name, list)
        },
        currentScript: null,
      },
      navigator: { userActivation: { isActive: false } },
      Event,
      CustomEvent,
      Date,
      setTimeout: (cb: () => void) => { cb(); return 1 },
      clearTimeout: () => {},
    })

    for (const cb of docListeners.get('input') ?? []) cb()
    expect(posted).toHaveLength(1)
    expect(JSON.stringify(posted[0])).not.toContain('SECRET_VALUE')
    expect(JSON.stringify(posted[0])).not.toContain('private.pem')
    expect(posted[0]).toMatchObject({
      summary: 'Note=hello',
      snapshot: { summary: 'Note=hello', controls: { 'id:note': 'hello' } },
    })
  })
})
