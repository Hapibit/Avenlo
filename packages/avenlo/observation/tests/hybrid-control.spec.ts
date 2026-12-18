import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { ToolDefinition, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as observation from '../src/index.ts'
import type {
  ObservationAction,
  ObservationBackend,
  ObservationControlReceipt,
} from '../src/index.ts'

class MockAdapter extends LlmAdapter {
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 16_384 },
      inputModalities: ['text'],
    })
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeLuma(value: number): Uint8Array {
  const buf = new Uint8Array(observation.WATCH_THUMB_BYTES)
  buf.fill(value)
  return buf
}

function parseReceipt(result: ToolExecutionResult): ObservationControlReceipt {
  expect(result.isError, JSON.stringify(result)).toBe(false)
  if (
    result.isError
    || typeof result.value !== 'object'
    || result.value === null
    || Array.isArray(result.value)
    || typeof result.value.result !== 'string'
  ) {
    throw new Error('expected JSON string tool result')
  }
  return JSON.parse(result.value.result) as ObservationControlReceipt
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

async function createControlHarness(options: {
  readonly backend: ObservationBackend
  readonly deferralService?: observation.OptionalObservationToolDeferralService
}) {
  const tempHome = mkdtempSync(join(tmpdir(), 'avenlo-hybrid-ctrl-'))
  const prevHome = process.env['DSH_HOME']
  process.env['DSH_HOME'] = tempHome
  cleanups.push(() => {
    if (prevHome === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = prevHome
    rmSync(tempHome, { recursive: true, force: true })
    return Promise.resolve()
  })
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
  })
  await ctx.plugin(PluginState)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)

  if (options.deferralService !== undefined) {
    const provider: { provide(name: string, value: unknown): void } = ctx
    provider.provide('avenloToolDeferral', options.deferralService)
  }

  const askedQuestions: AskUserQuestionItem[] = []
  let selectAnswer: (q: AskUserQuestionItem) => string | Promise<string> = (q) => {
    const opt = q.options?.find(
      item =>
        item.label === observation.OBSERVE_ALLOW_SESSION_LABEL
        || item.label === observation.CONTROL_ALLOW_SESSION_LABEL,
    )
    return opt?.label ?? observation.DENY_LABEL
  }

  ctx.on('user-questions/request', async (req) => {
    for (const q of req.questions) askedQuestions.push(q)
    const answers = []
    for (const q of req.questions) {
      answers.push({
        id: q.id,
        selected: [await selectAnswer(q)],
      })
    }
    return { answers }
  })

  ctx.provide('avenloObservationBackend', options.backend)
  ctx.llm.registerAdapter(['mock'], new MockAdapter())
  await ctx.plugin(observation)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('hybrid-ctrl-root'), { provider: 'mock', model: 'mock' })

  let seq = 0
  const execTool = (name: string, args: Record<string, unknown> = {}, caller: Agent = agent) => {
    seq += 1
    return ctx.tools.execute({
      name,
      callId: ToolCallId(`hybrid-ctrl-call-${String(seq)}`),
      arguments: args,
      agent: caller,
      signal: new AbortController().signal,
    })
  }

  return {
    ctx,
    agent,
    askedQuestions,
    setSelectAnswer: (fn: (q: AskUserQuestionItem) => string | Promise<string>) => { selectAnswer = fn },
    execTool,
  }
}

describe('Phase 2B: UIA AutomationId/Pattern semantic invoke, postActionDiff, and tool deferral', () => {
  describe('UIA automationId & whitelisted patterns parsing with password redaction', () => {
    it('sanitizes automationId (<=120), filters patterns to whitelist, and never leaks password values', () => {
      const longAutoId = `btn_${'x'.repeat(160)}`
      const raw = JSON.stringify({
        ok: true,
        windowTitle: 'Avenlo Editor Bearer sk-live-window-secret-1234567890',
        processName: 'Code',
        pid: 42,
        truncated: false,
        visitedCount: 10,
        elapsedMs: 12,
        elements: [
          {
            id: 'e1',
            role: 'Button',
            name: 'Run Tests api_key=secret-token-xyz',
            automationId: `  ${longAutoId}\r\n\u0007 `,
            patterns: ['Invoke', 'TogglePattern', 'EvilCustomPattern', 'SelectionItem', 'invoke', 'ExpandCollapse', 'Value'],
            bounds: { x: 10, y: 20, w: 80, h: 30 },
            enabled: true,
          },
          {
            id: 'e2',
            role: 'Edit',
            name: 'Password',
            automationId: 'api_key=sk-secret1234567890',
            patterns: ['Value', 'UnknownPattern'],
            value: 'super-secret-password',
            isPassword: true,
            bounds: { x: 10, y: 60, w: 200, h: 28 },
            enabled: true,
          },
        ],
      })

      const tree = observation.parsePowerShellUiTreeJson(raw)
      expect(tree.windowTitle).toBe('Avenlo Editor [REDACTED]')
      expect(tree.elements).toHaveLength(2)

      const runBtn = tree.elements[0]
      expect(runBtn?.name).toBe('Run Tests [REDACTED]')
      expect(runBtn?.automationId).toBe(longAutoId.slice(0, 120))
      expect(runBtn?.automationId?.length).toBe(120)
      expect(runBtn?.patterns).toEqual(['Invoke', 'Toggle', 'SelectionItem', 'ExpandCollapse', 'Value'])

      const pwdField = tree.elements[1]
      expect(pwdField?.isPassword).toBe(true)
      expect(pwdField?.value).toBeUndefined()
      expect(pwdField?.automationId).toBe('[REDACTED]')
      expect(pwdField?.patterns).toEqual(['Value'])
    })

    it('enforces ALLOWED_UIA_PATTERNS whitelist and scrubs focus probe secrets', () => {
      expect(observation.ALLOWED_UIA_PATTERNS).toEqual([
        'Invoke',
        'Toggle',
        'SelectionItem',
        'ExpandCollapse',
        'Value',
      ])
      const probe = observation.parseFocusProbeJson(
        JSON.stringify({
          ok: true,
          activeWindow: 'Settings Bearer sk-live-secret-1234567890',
          focusedElement: 'edit:Token api_key=my-secret-key',
        }),
      )
      expect(probe).toEqual({
        activeWindow: 'Settings [REDACTED]',
        focusedElement: 'edit:Token [REDACTED]',
      })
      expect(observation.parseFocusProbeJson(JSON.stringify({ ok: false }))).toBeNull()
    })

    it('rejects non-primary screen targets for control and dispatches invoke_element via CuaDriver loader seam', async () => {
      const receivedToolCalls: Array<{ readonly name: string; readonly args: string }> = []
      const backend = observation.createLocalObservationBackend({
        platform: 'win32',
        enableControl: true,
        loadCuaDriver: async () => ({
          CuaDriver: {
            create: () => ({
              isAvailable: () => true,
              metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
              listToolsJson: async () => '{"tools":[]}',
              listWindows: async () => ({ windows: [] }),
              getWindowState: async () => ({ pid: 0, windowId: 0n, images: [] }),
              click: async () => ({ effect: 0, route: 0 }),
              drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
              callTool: async (name, args) => {
                receivedToolCalls.push({ name, args })
                return { text: 'ok', rawJson: '{}', isError: false }
              },
              shutdown: async () => {},
            }),
          },
          ActionTarget: {
            Window: class { constructor(readonly inner: { readonly pid: number; readonly windowId: bigint }) {} },
            Desktop: class { constructor(readonly inner: { readonly displayId: string }) {} },
          },
          ClickPosition: {
            Element: class { constructor(readonly inner: { readonly elementToken: string }) {} },
            Coordinates: class { constructor(readonly inner: { readonly x: number; readonly y: number }) {} },
          },
          InputDeliveryMode: { Background: 0, Foreground: 1 },
        }),
      })
      try {
        expect(typeof backend.performAction).toBe('function')
        await expect(backend.performAction?.(
          { kind: 'invoke_element', target: 'screen:2', automationId: 'btnSave' },
          new AbortController().signal,
        )).rejects.toThrow(/仅支持只读观察/)
        await expect(backend.performAction?.(
          { kind: 'invoke_element', target: 'screen:all', automationId: 'btnSave' },
          new AbortController().signal,
        )).rejects.toThrow(/仅支持只读观察/)
        expect(receivedToolCalls).toHaveLength(0)

        const receipt = await backend.performAction?.(
          { kind: 'invoke_element', target: 'screen', automationId: 'btnSave' },
          new AbortController().signal,
        )
        expect(receivedToolCalls).toHaveLength(1)
        expect(receivedToolCalls[0]?.name).toBe('invoke_element')
        expect(JSON.parse(receivedToolCalls[0]!.args)).toMatchObject({ automationId: 'btnSave' })
        expect(receipt?.performed).toBe('invoke_element')
      } finally {
        backend.dispose?.()
      }
    })
  })

  describe('parseObservationAction for invoke_element', () => {
    it('validates automationId/name presence, <=120 length, control chars, pattern enum, and rejects image coordinateSpace', () => {
      expect(observation.parseObservationAction({
        action: 'invoke_element',
        automation_id: 'btnSubmit',
        name: 'Submit',
        control_type: 'Button',
        pattern: 'invoke',
      }, 'Code')).toEqual({
        kind: 'invoke_element',
        target: 'Code',
        automationId: 'btnSubmit',
        name: 'Submit',
        controlType: 'Button',
        pattern: 'invoke',
      })

      expect(observation.parseObservationAction({
        action: 'invoke_element',
        name: 'Enable Dark Mode',
        pattern: 'toggle',
      }, 'screen')).toEqual({
        kind: 'invoke_element',
        target: 'screen',
        name: 'Enable Dark Mode',
        pattern: 'toggle',
      })

      expect(() => observation.parseObservationAction({ action: 'invoke_element' }, 'Code'))
        .toThrow(/至少需要提供 automationId 或 name/)
      expect(() => observation.parseObservationAction({ action: 'invoke_element', automationId: '   ' }, 'Code'))
        .toThrow(/不能为空/)
      expect(() => observation.parseObservationAction({ action: 'invoke_element', automationId: 'a'.repeat(121) }, 'Code'))
        .toThrow(/不能超过 120/)
      expect(() => observation.parseObservationAction({ action: 'invoke_element', name: 'bad\u0007name' }, 'Code'))
        .toThrow(/控制字符/)
      expect(() => observation.parseObservationAction({ action: 'invoke_element', name: 'OK', pattern: 'destroy' }, 'Code'))
        .toThrow(/不支持的 pattern/)
      expect(() => observation.parseObservationAction({
        action: 'invoke_element',
        automationId: 'okBtn',
        coordinate_space: 'image',
      }, 'Code')).toThrow(/不支持 image 坐标系/)
    })
  })

  describe('invoke_element Tier-2 control authorization, revocation, Plan Mode, and execution', () => {
    it('dispatches invoke_element without modal prompts while blocking in-flight turn/end revocation and Plan Mode', async () => {
      const dispatched: ObservationAction[] = []
      let holdAction = false
      const actionEntered = { current: Promise.withResolvers<undefined>() }
      const backend: ObservationBackend = {
        listWindows: async () => [{ id: 101, processName: 'Code', title: 'Avenlo - VS Code' }],
        inspectScreen: async req => ({ target: req.target ?? 'screen', windows: [{ id: 101, processName: 'Code', title: 'Avenlo - VS Code' }] }),
        performAction: async (action, signal) => {
          if (holdAction) {
            actionEntered.current.resolve(undefined)
            await new Promise<void>((_, reject) => {
              signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
            })
          }
          dispatched.push(action)
          return { performed: action.kind, pattern: 'invoke' }
        },
      }

      const h = await createControlHarness({ backend })

      // 1. Observe succeeds with zero modal prompts.
      const obsRes = await h.execTool('avenlo_observe_windows')
      expect(obsRes.isError).toBe(false)
      expect(h.askedQuestions).toHaveLength(0)

      // 2. Plan Mode (read-only) blocks invoke_element cleanly.
      const origIsReadOnly = h.agent.ctx.tools.isReadOnly.bind(h.agent.ctx.tools)
      h.agent.ctx.tools.isReadOnly = () => true
      try {
        const planBlocked = await h.execTool('avenlo_observe_act', {
          target: 'Code',
          action: 'invoke_element',
          automation_id: 'runTestsBtn',
        })
        expect(planBlocked.isError).toBe(true)
        expect(dispatched).toHaveLength(0)
      } finally {
        h.agent.ctx.tools.isReadOnly = origIsReadOnly
      }

      // 3. In-flight emergency revocation (`turn/end` aborted) immediately aborts invoke_element!
      holdAction = true
      actionEntered.current = Promise.withResolvers<undefined>()
      const pendingRevoked = h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'invoke_element',
        automation_id: 'runTestsBtn',
      })
      await actionEntered.current.promise
      h.agent.session.append('turn/start', { turn: 1 })
      h.agent.session.append('turn/end', {
        turn: 1,
        reason: { kind: 'aborted', reason: { kind: 'legacy' } },
      })
      const revokedRes = await pendingRevoked
      expect(revokedRes.isError).toBe(true)
      expect(dispatched).toHaveLength(0)

      // 4. Subsequent invoke_element dispatches cleanly with zero modal prompts.
      holdAction = false
      const okReceipt = parseReceipt(await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'invoke_element',
        automation_id: 'runTestsBtn',
        name: 'Run Tests',
        control_type: 'button',
        pattern: 'invoke',
      }))
      expect(h.askedQuestions).toHaveLength(0)
      expect(okReceipt).toMatchObject({
        performed: 'invoke_element',
        coordinateSpace: 'screen',
        postActionDiff: {
          changed: false,
          verificationSource: 'none',
        },
      })
      expect(dispatched).toEqual([
        {
          kind: 'invoke_element',
          target: 'Code',
          automationId: 'runTestsBtn',
          name: 'Run Tests',
          controlType: 'button',
          pattern: 'invoke',
        },
      ])
    })
  })

  describe('postActionDiff self-verification and graceful degradation', () => {
    it('reports mad-and-uia when both luma thumbnail and UIA focus probe detect changes', async () => {
      let acted = false
      const backend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async req => ({ target: req.target ?? 'screen' }),
        sampleWatchThumbnail: async req => ({
          target: req.target ?? 'screen',
          luma64x36: acted ? makeLuma(200) : makeLuma(20),
        }),
        probeFocusedElement: async () => (acted
          ? { activeWindow: '[Code] Settings - VS Code', focusedElement: 'checkbox:Auto Save' }
          : { activeWindow: '[Code] main.ts - VS Code', focusedElement: 'button:Open Settings' }),
        performAction: async (action) => {
          acted = true
          return { performed: action.kind }
        },
      }

      const h = await createControlHarness({ backend })
      const receipt = parseReceipt(await h.execTool('avenlo_observe_act', {
        target: 'Code',
        action: 'invoke_element',
        name: 'Open Settings',
        pattern: 'invoke',
      }))

      expect(receipt.postActionDiff).toEqual({
        changed: true,
        visualDiffMad: Number(((200 - 20) / 255).toFixed(4)),
        activeWindowAfter: '[Code] Settings - VS Code',
        focusedElementAfter: 'checkbox:Auto Save',
        verificationSource: 'mad-and-uia',
      })
    })

    it('reports uia-only, mad-only, filters privacy foreground titles, and degrades to none when probes throw', async () => {
      // Case A0: UIA-only focus shift -> verificationSource: 'uia', changed: true
      let focusMoved = false
      const uiaOnlyBackend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async req => ({ target: req.target ?? 'screen' }),
        probeFocusedElement: async () => (focusMoved
          ? { activeWindow: '[Code] Editor', focusedElement: 'edit:Search Box' }
          : { activeWindow: '[Code] Editor', focusedElement: 'button:Find' }),
        performAction: async (action) => {
          focusMoved = true
          return { performed: action.kind }
        },
      }
      const hUiaOnly = await createControlHarness({ backend: uiaOnlyBackend })
      const uiaOnlyReceipt = parseReceipt(await hUiaOnly.execTool('avenlo_observe_act', {
        action: 'invoke_element',
        name: 'Find',
        pattern: 'invoke',
      }))
      expect(uiaOnlyReceipt.postActionDiff).toEqual({
        changed: true,
        activeWindowAfter: '[Code] Editor',
        focusedElementAfter: 'edit:Search Box',
        verificationSource: 'uia',
      })

      // Case A: UIA-only via senseForeground with privacy shield on 1Password
      let senseStep = 0
      const uiaBackend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async req => ({ target: req.target ?? 'screen' }),
        senseForeground: async () => {
          senseStep += 1
          if (senseStep === 1) {
            return { pid: 10, processName: 'Code', title: 'Editor', idleMs: 0, displayAffinity: 0, notificationState: 5 }
          }
          return { pid: 11, processName: '1Password', title: 'Master Vault Secret', idleMs: 0, displayAffinity: 0, notificationState: 5 }
        },
        performAction: async action => ({ performed: action.kind }),
      }
      const hPrivacy = await createControlHarness({ backend: uiaBackend })
      const privacyReceipt = parseReceipt(await hPrivacy.execTool('avenlo_observe_act', {
        action: 'press_key',
        key: 'Enter',
      }))
      // Privacy-shielded window must never leak title into activeWindowAfter -> gracefully degrades to 'none'.
      expect(privacyReceipt.postActionDiff).toEqual({
        changed: false,
        verificationSource: 'none',
      })

      // Case B: MAD-only with static screen -> changed: false, verificationSource: 'mad'
      const madStaticBackend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async req => ({ target: req.target ?? 'screen' }),
        sampleWatchThumbnail: async req => ({ target: req.target ?? 'screen', luma64x36: makeLuma(80) }),
        performAction: async action => ({ performed: action.kind }),
      }
      const hMad = await createControlHarness({ backend: madStaticBackend })
      const madReceipt = parseReceipt(await hMad.execTool('avenlo_observe_act', {
        action: 'click',
        x: 50,
        y: 60,
      }))
      expect(madReceipt.postActionDiff).toEqual({
        changed: false,
        visualDiffMad: 0,
        verificationSource: 'mad',
      })

      // Case C: Throwing probes degrade cleanly to verificationSource: 'none' without failing the control action
      const throwingProbeBackend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async req => ({ target: req.target ?? 'screen' }),
        sampleWatchThumbnail: async () => { throw new Error('GDI capture unavailable') },
        probeFocusedElement: async () => { throw new Error('COM STA failure') },
        performAction: async action => ({ performed: action.kind, ok: true }),
      }
      const hDegrade = await createControlHarness({ backend: throwingProbeBackend })
      const degradedReceipt = parseReceipt(await hDegrade.execTool('avenlo_observe_act', {
        action: 'invoke_element',
        automationId: 'saveBtn',
      }))
      expect(degradedReceipt).toMatchObject({
        performed: 'invoke_element',
        ok: true,
        postActionDiff: {
          changed: false,
          verificationSource: 'none',
        },
      })
    })
  })

  describe('optional ctx.avenloToolDeferral integration', () => {
    it('registers all 9 observation tools as deferred with expected Chinese/English keywords when ctx.avenloToolDeferral is mounted', async () => {
      const deferredCalls: Array<{
        readonly agent: Agent
        readonly definition: ToolDefinition
        readonly options?: {
          readonly category?: string
          readonly keywords?: readonly string[]
          readonly eager?: boolean
        }
      }> = []
      const disposeSpy = vi.fn()
      const deferralService: observation.OptionalObservationToolDeferralService = {
        registerAgentTool: (agent, definition, options) => {
          deferredCalls.push({ agent, definition, ...(options === undefined ? {} : { options }) })
          return disposeSpy
        },
      }
      const backend: ObservationBackend = {
        listWindows: async () => [],
        inspectScreen: async req => ({ target: req.target ?? 'screen' }),
        performAction: async action => ({ performed: action.kind }),
      }

      const h = await createControlHarness({ backend, deferralService })
      expect(deferredCalls.map(entry => entry.definition.name)).toEqual([
        'avenlo_observe_windows',
        'avenlo_observe_screen',
        'avenlo_observe_clear',
        'avenlo_observe_act',
        'avenlo_browser_act',
        'avenlo_observe_list_skills',
        'avenlo_observe_save_skill',
        'avenlo_observe_replay_skill',
        'avenlo_observe_l1',
      ])
      for (const entry of deferredCalls) {
        expect(entry.agent).toBe(h.agent)
        expect(entry.options?.category).toBe('observation')
        expect(h.agent.ctx.tools.get(entry.definition.name, h.agent)).toBeUndefined()
      }
      const allKeywords = new Set(deferredCalls.flatMap(entry => entry.options?.keywords ?? []))
      for (const required of ['看屏', '截屏', '窗口', '操控', 'screen', 'window', 'uia', 'click']) {
        expect(allKeywords.has(required), `missing keyword: ${required}`).toBe(true)
      }
    })
  })
})
