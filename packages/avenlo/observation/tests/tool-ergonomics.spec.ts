import { executeSingleTool, mountChatAgentLoopTestHarness, mountPlanModeToggle } from './_test-barrel.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { ObservationConsentManager } from '../src/consent.ts'
import { createBrowserLaneProvider } from '../src/browser-lane.ts'
import * as observationPlugin from './_test-barrel.ts'
import { createPtcGuiBindings, registerPtcGuiTool, PTC_GUI_TOOL_NAME } from '../src/ptc-gui-bridge.ts'
import { createDesktopSkillStore } from '../src/skill-store.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import { ObservationController } from '../src/tools.ts'
import { extractBatchStepRaw, isReadOnlyL1Operation, normalizeActToolArgs, normalizeL1ConnectorParams, parseDesktopSkillSteps, parseObservationAction } from '../src/tools-schemas-parse.ts'
import { CONTROL_ALLOW_SESSION_LABEL, OBSERVE_ALLOW_SESSION_LABEL, ObservationError } from '../src/types.ts'
import type { ObservationAction } from '../src/types.ts'
import { normalizeSinglePressKey } from '../src/ui-tree-utils.ts'

describe('observation tool ergonomics regressions', () => {
  let tempDir = ''
  const cleanups: Array<() => Promise<void>> = []

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'avenlo-obs-ergo-'))
    vi.stubEnv('DSH_HOME', tempDir)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    if (tempDir.length > 0) {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('accepts camelCase step aliases in avenlo_observe_act batch and documents WinCOM targets in avenlo_observe_l1', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async (req) => {
      const q = req.questions[0]!
      const label = q.id === 'avenlo-skill-save-confirm'
        ? '确认保存技能配方 (Save skill recipe)'
        : (q.id.includes('control') ? CONTROL_ALLOW_SESSION_LABEL : OBSERVE_ALLOW_SESSION_LABEL)
      return { answers: [{ id: q.id, selected: [label] }] }
    })

    const receivedActions: ObservationAction[] = []
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 101, processName: 'Editor', title: 'Editor', windowId: '101', isForeground: true }],
      inspectScreen: async () => ({ target: 'Editor' }),
      performAction: async (action: ObservationAction) => {
        receivedActions.push(action)
        return { performed: action.kind }
      },
    })
    await ctx.plugin(observationPlugin, { enableControl: true })
    const ext = ctx.get('avenloObservationExtensions')!
    ext.registerL1Connector({
      id: 'wincom',
      supports: () => true,
      execute: async () => ({ handled: true, ok: true, data: {} }),
    })

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-ergo-batch'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    // camelCase step aliases must pass JSON schema validation (steps.items.additionalProperties: true)
    // and normalize cleanly inside normalizeActToolArgs.
    const batchRes = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('batch-camel-aliases'),
      arguments: {
        action: 'batch',
        target: 'Editor',
        steps: [
          { action: 'click', x: 40, y: 50, coordinateSpace: 'screen' },
          { action: 'wait', durationMs: 60 },
          { action: 'drag', x: 10, y: 20, toX: 80, toY: 90 },
        ],
      },
      agent,
      signal: sig,
    })
    expect(batchRes.isError, JSON.stringify(batchRes)).toBe(false)
    expect(receivedActions.map(a => a.kind)).toEqual(['click', 'wait', 'drag'])
    expect(receivedActions[1]).toMatchObject({ kind: 'wait', durationMs: 60 })
    expect(receivedActions[2]).toMatchObject({ kind: 'drag', toX: 80, toY: 90 })

    // avenlo_observe_l1 schema documents WinCOM target values & core operations, and planAccess gates read-only ops only.
    const l1Tool = ctx.tools.get('avenlo_observe_l1', agent)
    const l1Schema = l1Tool?.parameters as {
      properties?: Record<string, { description?: string }>
    } | undefined
    expect(l1Schema?.properties?.target?.description).toMatch(/excel/i)
    expect(l1Schema?.properties?.operation?.description).toMatch(/read_range/i)
    expect(isReadOnlyL1Operation('wincom', 'read_range')).toBe(true)
    expect(isReadOnlyL1Operation('win11_mcp', 'get_auth_token')).toBe(false)
    const planMode = mountPlanModeToggle(ctx, true)
    try {
      const readL1 = await executeSingleTool(ctx, {
        name: 'avenlo_observe_l1',
        callId: ToolCallId('l1-plan-read'),
        arguments: { connector: 'wincom', target: 'excel', operation: 'read_range', params: { app: 'excel', range: 'A1' } },
        agent,
        signal: sig,
      })
      expect(readL1.isError, JSON.stringify(readL1)).toBe(false)
      const writeL1 = await executeSingleTool(ctx, {
        name: 'avenlo_observe_l1',
        callId: ToolCallId('l1-plan-write'),
        arguments: { connector: 'win11_mcp', operation: 'get_auth_token', params: {} },
        agent,
        signal: sig,
      })
      expect(writeL1.isError).toBe(true)
    } finally {
      planMode.setRestricted(false)
    }

    // Batch rejects non-boolean fromZoom instead of silently ignoring it.
    const badBatchBool = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('batch-bad-bool'),
      arguments: {
        action: 'batch',
        target: 'Editor',
        steps: [{ action: 'click', x: 10, y: 10, fromZoom: 'true' }],
      },
      agent,
      signal: sig,
    })
    expect(badBatchBool.isError).toBe(true)

    // C2: DesktopSkillStore round-trips `open_url` steps cleanly (skillStepJsonSchema shares SKILL_ATOMIC_ACTIONS).
    const skillStore = createDesktopSkillStore({ dshHome: tempDir })
    const nowIso = new Date().toISOString()
    await skillStore.saveSkill({
      id: 'open-docs',
      name: '打开文档',
      description: '打开官方文档站',
      steps: [{ stepIndex: 0, action: 'open_url', riskTier: 'R1', textTemplate: 'https://example.com' }],
      parameters: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    }, true)
    const reloaded = await skillStore.getSkill('open-docs')
    expect(reloaded?.steps[0]?.action).toBe('open_url')

    // P2: avenlo_browser_act accepts flat browser_dialog(action:'dismiss') without turning into R2 accept,
    // and rejects browser_dialog with missing action.
    const browserCalls: Array<{ toolName: string; args: Record<string, unknown> }> = []
    const browserConsent = new ObservationConsentManager(ctx)
    cleanups.push(async () => { browserConsent.dispose() })
    ext.registerBrowserLane(createBrowserLaneProvider({
      ctx,
      consent: browserConsent,
      resolveBackend: () => ({
        browserTool: async (toolName, toolArgs) => {
          browserCalls.push({ toolName, args: toolArgs })
          return { ok: true, text: 'ok', rawJson: '{}', isError: false }
        },
      }),
    }))
    const flatDismiss = await executeSingleTool(ctx, {
      name: 'avenlo_browser_act',
      callId: ToolCallId('browser-flat-dismiss'),
      arguments: { tool_name: 'browser_dialog', action: 'dismiss' },
      agent,
      signal: sig,
    })
    expect(flatDismiss.isError, JSON.stringify(flatDismiss)).toBe(false)
    expect(browserCalls[0]).toEqual({ toolName: 'browser_dialog', args: { action: 'dismiss' } })

    const missingDialogAction = await executeSingleTool(ctx, {
      name: 'avenlo_browser_act',
      callId: ToolCallId('browser-empty-dialog'),
      arguments: { tool_name: 'browser_dialog', args: {} },
      agent,
      signal: sig,
    })
    expect(missingDialogAction.isError).toBe(true)
  })

  it('forwards description and query aliases in PTC gui.zoom when instruction is omitted', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('ptc-zoom-alias'), { provider: 'mock', model: 'mock' })

    const states = new ObservationStateRegistry(ctx, 8192)
    const consent = new ObservationConsentManager(ctx)
    cleanups.push(async () => {
      consent.dispose()
      await states.dispose()
    })
    const controller = new ObservationController(ctx, consent, states, () => ({
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen' }),
    }))

    const zoomInputs: Array<{ description?: string; query?: string }> = []
    vi.spyOn(controller, 'zoomScreen').mockImplementation(async (_caller, input) => {
      zoomInputs.push({
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.query === undefined ? {} : { query: input.query }),
      })
      return {
        zoomId: 'z-1',
        target: 'screen',
        pid: 1,
        windowId: '1',
        fromZoom: true,
        untrustedUiWarning: 'untrusted',
      }
    })

    const { api } = createPtcGuiBindings({
      agent,
      controller,
      consent,
      signal: new AbortController().signal,
    })

    await api.zoom({ x1: 0, y1: 0, x2: 100, y2: 100, description: '登录按钮' })
    await api.zoom({ x1: 0, y1: 0, x2: 100, y2: 100, query: '搜索框' })
    await api.zoom({ x1: 0, y1: 0, x2: 100, y2: 100, instruction: '   ', description: '空串回退目标' })
    await api.zoom({ x1: 0, y1: 0, x2: 100, y2: 100, instruction: '提交按钮', description: 'fallback' })

    expect(zoomInputs).toEqual([
      { description: '登录按钮' },
      { description: '搜索框' },
      { description: '空串回退目标' },
      { description: '提交按钮' },
    ])
  })

  it('rejects unknown keys and dual alias conflicts in normalizeActToolArgs and normalizes L1 snake_case params', () => {
    expect(() => normalizeActToolArgs({ action: 'click', coordinates: [10, 20] } as never))
      .toThrow('坐标请分别传数值 x 与 y')
    expect(() => normalizeActToolArgs({ action: 'click', selector: '#save' } as never))
      .toThrow('控件定位请传 element_id')
    expect(() => normalizeActToolArgs({ action: 'click', x: 10, y: 20, from_zoom: true, fromZoom: true }))
      .toThrow('请勿同时传入 from_zoom 与别名 fromZoom')

    expect(normalizeL1ConnectorParams({ max_chars: 4000, output_path: 'out.pdf', sheet: 'Sheet1' }))
      .toEqual({ maxChars: 4000, outputPath: 'out.pdf', sheet: 'Sheet1' })
    expect(() => normalizeL1ConnectorParams({ maxChars: 100, max_chars: 200 }))
      .toThrow('请勿同时传入 maxChars 与别名 max_chars')
    expect(() => normalizeL1ConnectorParams({ max_chars: '4000' }))
      .toThrow(ToolArgsError)
    expect(() => normalizeActToolArgs({ action: 'click', elementId: 123 } as never))
      .toThrow(ToolArgsError)
    expect(() => extractBatchStepRaw({ action: 'click', coordinates: [10, 20] }, 0))
      .toThrow(ToolArgsError)
    expect(() => extractBatchStepRaw({ action: 'click', element_id: 'e1', elementId: 'e2' }, 0))
      .toThrow(ToolArgsError)
  })

  it('documents all 9 gui.* PTC methods, enforces per-tool_name browser sub-args, guides press_key/L1/act schemas, and rejects wrong-typed skill step subfields', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async (req) => {
      const q = req.questions[0]!
      const label = q.id === 'avenlo-skill-save-confirm'
        ? '确认保存技能配方 (Save skill recipe)'
        : (q.id.includes('control') ? CONTROL_ALLOW_SESSION_LABEL : OBSERVE_ALLOW_SESSION_LABEL)
      return { answers: [{ id: q.id, selected: [label] }] }
    })

    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 101, processName: 'Editor', title: 'Editor', windowId: '101', isForeground: true }],
      inspectScreen: async () => ({ target: 'Editor' }),
      performAction: async (action: ObservationAction) => ({ performed: action.kind }),
    })
    await ctx.plugin(observationPlugin, { enableControl: true })
    const ext = ctx.get('avenloObservationExtensions')!
    ext.registerL1Connector({
      id: 'wincom',
      supports: () => true,
      execute: async () => ({ handled: true, ok: true, data: {} }),
    })
    const browserConsent = new ObservationConsentManager(ctx)
    cleanups.push(async () => { browserConsent.dispose() })
    ext.registerBrowserLane(createBrowserLaneProvider({
      ctx,
      consent: browserConsent,
      resolveBackend: () => ({
        browserTool: async () => ({ ok: true, text: 'ok', rawJson: '{}', isError: false }),
      }),
    }))

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-ergo-v3'), { provider: 'mock', model: 'mock' })
    const states = new ObservationStateRegistry(ctx, 8192)
    cleanups.push(async () => { await states.dispose() })
    const controller = new ObservationController(ctx, browserConsent, states, () => ({
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen' }),
    }))
    const ptcDispose = registerPtcGuiTool(agent, controller, browserConsent, new AbortController().signal)
    cleanups.push(async () => { ptcDispose() })

    // 1) avenlo_observe_ptc embeds 1-line signatures for all 9 gui.* methods and contrasts avenlo_readonly_ptc
    const ptcTool = ctx.tools.get(PTC_GUI_TOOL_NAME, agent)
    const ptcDesc = ptcTool?.description ?? ''
    for (const sig of [
      'avenlo_readonly_ptc', 'gui.observeWindows({})', 'gui.observeScreen(', 'gui.zoom({x1,y1,x2,y2',
      'gui.ocr(', 'gui.act(', 'gui.verifyState({expect:[', 'gui.browser({toolName,args?})',
      'gui.l1({connector:', 'gui.replaySkill({skillId',
    ]) {
      expect(ptcDesc, `missing "${sig}" in avenlo_observe_ptc.description`).toContain(sig)
    }

    // 2) avenlo_browser_act documents per-tool_name args cheat-sheet & returns exact missing required keys
    const browserTool = ctx.tools.get('avenlo_browser_act', agent)
    const browserArgsDesc = ((browserTool?.parameters as { properties?: { args?: { description?: string } } } | undefined)?.properties?.args?.description) ?? ''
    for (const keyDoc of ['get_browser_state', 'browser_navigate({url})', 'browser_click({selector}', 'browser_type(', 'browser_dialog(', 'browser_set_input_files(', 'browser_download(', 'browser_pointer(']) {
      expect(browserArgsDesc, `missing "${keyDoc}" in browser args cheat-sheet`).toContain(keyDoc)
    }
    const sig = new AbortController().signal
    const missingCases: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
      ['browser_navigate', {}, 'args.url'],
      ['browser_click', {}, 'args.selector'],
      ['browser_type', { selector: '#q' }, 'args.text'],
      ['browser_dialog', {}, 'args.action'],
      ['browser_set_input_files', { selector: 'input[type=file]' }, 'args.files'],
      ['browser_set_input_files', { files: ['a.txt'] }, 'args.selector'],
      ['browser_download', {}, 'args.url'],
      ['browser_pointer', { x: 10 }, 'args.y'],
    ]
    for (const [idx, [toolName, subArgs, expectedHint]] of missingCases.entries()) {
      const res = await executeSingleTool(ctx, {
        name: 'avenlo_browser_act',
        callId: ToolCallId(`browser-missing-${String(idx)}`),
        arguments: { tool_name: toolName, args: subArgs },
        agent,
        signal: sig,
      })
      expect(res.isError, `${toolName} should fail on missing required sub-args`).toBe(true)
      const text = res.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(text, `${toolName} should report ${expectedHint}`).toContain(expectedHint)
    }

    // 3) avenlo_observe_act key examples, cruise vs standard, per-action required line, and close key hints
    const actTool = ctx.tools.get('avenlo_observe_act', agent)
    type ActParamSpec = { description?: string; examples?: readonly string[] }
    const actProps = (actTool?.parameters as { properties?: Record<string, ActParamSpec> } | undefined)?.properties ?? {}
    expect(actProps.key?.examples).toEqual(expect.arrayContaining(['Enter', 'Escape', 'Tab', 'PageDown']))
    expect(actProps.key?.description).toContain('Ctrl+S')
    expect(actProps.return_screenshot?.description).toContain('cruise')
    expect(actProps.return_screenshot?.description).toContain('standard')
    expect(actTool?.description).toContain('必填:')
    expect(actTool?.description).toContain('hotkey(keys[])')

    expect(() => normalizeSinglePressKey('Entr')).toThrow(ObservationError)
    expect(() => normalizeSinglePressKey('Entr')).toThrow(/Enter/)
    expect(() => normalizeSinglePressKey('Page_Down')).toThrow(/PageDown/)
    expect(() => normalizeSinglePressKey('PgDown')).toThrow(/PageDown/)
    expect(() => normalizeSinglePressKey('Arrow_Up')).toThrow(/ArrowUp/)
    expect(() => normalizeSinglePressKey('{RETURN}')).toThrow(/Enter/)
    expect(() => normalizeSinglePressKey('Ctrl+S')).toThrow(/hotkey/)

    // 4) avenlo_observe_save_skill typed steps.items.properties + throws ToolArgsError on wrong-typed subfields
    const saveSkillTool = ctx.tools.get('avenlo_observe_save_skill', agent)
    const saveStepProps = (saveSkillTool?.parameters as {
      properties?: { steps?: { items?: { properties?: Record<string, unknown> } } }
    } | undefined)?.properties?.steps?.items?.properties ?? {}
    for (const field of ['action', 'riskTier', 'targetSelector', 'elementSelector', 'coords', 'textTemplate', 'keys', 'expectedState']) {
      expect(Object.hasOwn(saveStepProps, field), `save_skill steps.items missing ${field}`).toBe(true)
    }
    expect(() => parseDesktopSkillSteps([{ action: 'click', coords: { x: '10', y: 20 } }])).toThrow(ToolArgsError)
    expect(() => parseDesktopSkillSteps([{ action: 'click', coords: [10, 20] }])).toThrow(ToolArgsError)
    expect(() => parseDesktopSkillSteps([{ action: 'click', elementSelector: 'btnSave' }])).toThrow(ToolArgsError)
    expect(() => parseDesktopSkillSteps([{ action: 'click', elementSelector: { role: 123 } }])).toThrow(ToolArgsError)
    expect(() => parseDesktopSkillSteps([{ action: 'hotkey', keys: 'Ctrl+S' }])).toThrow(ToolArgsError)
    expect(() => parseDesktopSkillSteps([{ action: 'hotkey', keys: ['Ctrl', 1] }])).toThrow(ToolArgsError)
    expect(parseDesktopSkillSteps([{
      action: 'click',
      coords: { x: 10, y: 20 },
      elementSelector: { role: 'button', name: '保存' },
      keys: ['Ctrl', 'S'],
    }])[0]).toMatchObject({
      action: 'click',
      coords: { x: 10, y: 20 },
      elementSelector: { role: 'button', name: '保存' },
      keys: ['Ctrl', 'S'],
    })

    // 5) avenlo_observe_l1 documents list_sheets, get_workbook_info, get_document_info & win11_mcp guidance
    const l1Tool = ctx.tools.get('avenlo_observe_l1', agent)
    for (const token of ['list_sheets', 'get_workbook_info', 'get_document_info', 'win11_mcp', 'appId']) {
      expect(l1Tool?.description, `avenlo_observe_l1 missing "${token}"`).toContain(token)
    }
  })

  it('maps observation argument errors to ToolArgsError (INVALID_ARGS), documents save_skill step fields, and normalizes snake/camel aliases in save_skill & PTC', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async (req) => {
      const q = req.questions[0]!
      const label = q.id === 'avenlo-skill-save-confirm'
        ? '确认保存技能配方 (Save skill recipe)'
        : (q.id.includes('control') ? CONTROL_ALLOW_SESSION_LABEL : OBSERVE_ALLOW_SESSION_LABEL)
      return { answers: [{ id: q.id, selected: [label] }] }
    })

    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [{ id: 101, processName: 'Editor', title: 'Editor', windowId: '101', isForeground: true }],
      inspectScreen: async () => ({ target: 'Editor' }),
      performAction: async (action: ObservationAction) => ({ performed: action.kind }),
    })
    await ctx.plugin(observationPlugin, { enableControl: true })
    const ext = ctx.get('avenloObservationExtensions')!
    const browserCalls: Array<{ toolName: string; args: Record<string, unknown> }> = []
    const browserConsent = new ObservationConsentManager(ctx)
    cleanups.push(async () => { browserConsent.dispose() })
    const browserLane = createBrowserLaneProvider({
      ctx,
      consent: browserConsent,
      resolveBackend: () => ({
        browserTool: async (toolName, toolArgs) => {
          browserCalls.push({ toolName, args: toolArgs })
          return { ok: true, text: 'ok', rawJson: '{}', isError: false }
        },
      }),
    })
    ext.registerBrowserLane(browserLane)

    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-optfix-2'), { provider: 'mock', model: 'mock' })
    const states = new ObservationStateRegistry(ctx, 8192)
    cleanups.push(async () => { await states.dispose() })
    const controller = new ObservationController(ctx, browserConsent, states, () => ({
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen' }),
    }))
    const ptcDispose = registerPtcGuiTool(agent, controller, browserConsent, new AbortController().signal)
    cleanups.push(async () => { ptcDispose() })
    const sig = new AbortController().signal

    // P0-2: Tool boundary maps INVALID_ACTION / INVALID_TARGET to ToolArgsError (INVALID_ARGS) for 1-hop repair.
    const badAct = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('optfix2-bad-act'),
      arguments: { action: 'click', target: 'Editor' },
      agent,
      signal: sig,
    })
    expect(badAct.isError).toBe(true)
    expect(badAct.isError && badAct.error.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })

    const badTarget = await executeSingleTool(ctx, {
      name: 'avenlo_observe_screen',
      callId: ToolCallId('optfix2-bad-target'),
      arguments: { target: 'Chrome*' },
      agent,
      signal: sig,
    })
    expect(badTarget.isError).toBe(true)
    expect(badTarget.isError && badTarget.error.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })

    const emptyPtc = await executeSingleTool(ctx, {
      name: PTC_GUI_TOOL_NAME,
      callId: ToolCallId('optfix2-empty-ptc'),
      arguments: { code: '   ' },
      agent,
      signal: sig,
    })
    expect(emptyPtc.isError).toBe(true)
    expect(emptyPtc.isError && emptyPtc.error.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })

    // P0-4: save_skill.steps schema fields carry clear descriptions and normalize snake_case step keys before strict validation.
    const saveTool = ctx.tools.get('avenlo_observe_save_skill', agent)
    type StepPropMap = Record<string, { description?: string; properties?: Record<string, { description?: string }> }>
    const stepProps = ((saveTool?.parameters as { properties?: { steps?: { items?: { properties?: StepPropMap } } } } | undefined)
      ?.properties?.steps?.items?.properties) ?? {}
    for (const key of ['action', 'riskTier', 'targetSelector', 'elementSelector', 'coords', 'toCoords', 'button', 'deltaX', 'deltaY', 'durationMs', 'textTemplate', 'keys', 'expectedState']) {
      expect(typeof stepProps[key]?.description, `save_skill.steps.${key} missing description`).toBe('string')
      expect((stepProps[key]?.description ?? '').length).toBeGreaterThan(0)
    }

    const snakeSave = await executeSingleTool(ctx, {
      name: 'avenlo_observe_save_skill',
      callId: ToolCallId('optfix2-save-snake'),
      arguments: {
        id: 'snake-skill',
        name: '蛇形测试',
        description: '验证蛇形键归一化',
        parameterValues: { msg: 'hello' },
        steps: [
          { action: 'type_text', risk_tier: 'R1', target_selector: 'Editor', text_template: 'hello' },
          { action: 'invoke_element', element_selector: { automation_id: 'btnOk', name: '确定' } },
          { action: 'drag', coords: { x: 1, y: 2 }, to_coords: { x: 8, y: 9 } },
          { action: 'scroll', delta_x: 0, delta_y: -2 },
          { action: 'wait', duration_ms: 100, expected_state: { ok: true } },
        ],
      },
      agent,
      signal: sig,
    })
    expect(snakeSave.isError, JSON.stringify(snakeSave)).toBe(false)

    const conflictSave = await executeSingleTool(ctx, {
      name: 'avenlo_observe_save_skill',
      callId: ToolCallId('optfix2-save-conflict'),
      arguments: {
        id: 'conflict-skill',
        name: '冲突',
        description: '冲突测试',
        steps: [{ action: 'wait', durationMs: 100, duration_ms: 200 }],
      },
      agent,
      signal: sig,
    })
    expect(conflictSave.isError).toBe(true)
    expect(conflictSave.isError && conflictSave.error.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })

    // P1-7: ptc-gui-bridge normalizes tool_name/toolName, browser snake sub-args, and skill_id/skillId.
    const replaySpy = vi.spyOn(controller, 'replayDesktopSkill').mockResolvedValue({
      ok: true, skillId: 'snake-skill', completedSteps: 1, totalSteps: 1, elapsedMs: 1,
    })
    const { api } = createPtcGuiBindings({
      agent,
      controller,
      consent: browserConsent,
      browserLane,
      signal: sig,
    })
    await api.browser({ tool_name: 'browser_dialog', action: 'dismiss', prompt_text: 'ignored' })
    expect(browserCalls.at(-1)).toEqual({ toolName: 'browser_dialog', args: { action: 'dismiss', promptText: 'ignored' } })
    await expect(api.browser({ toolName: 'browser_click', tool_name: 'browser_click', selector: '#a' })).rejects.toThrow(ToolArgsError)
    await expect(api.browser({ tool_name: 'unknown_tool' })).rejects.toThrow(ToolArgsError)

    await api.replaySkill({ skill_id: 'snake-skill', params: { msg: 'hi' } })
    expect(replaySpy).toHaveBeenCalledWith(agent, { skillId: 'snake-skill', params: { msg: 'hi' } }, expect.anything())
    await expect(api.replaySkill({})).rejects.toThrow(ToolArgsError)
  })

  it('provides actionable enum and example guidance for invalid button, hotkey keys, and unknown action', async () => {
    expect(() => parseObservationAction({ action: 'click', x: 10, y: 20, button: 'side' }, 'Editor'))
      .toThrow(/left.*right.*middle/u)
    expect(() => parseObservationAction({ action: 'hotkey' }, 'Editor'))
      .toThrow(/\["Ctrl","c"\]/u)
    expect(() => parseObservationAction({ action: 'hotkey', keys: [] }, 'Editor'))
      .toThrow(/\["Ctrl","c"\]/u)
    const nonStringKeys: readonly string[] = JSON.parse('[123]') as readonly string[]
    expect(() => parseObservationAction({ action: 'hotkey', keys: nonStringKeys }, 'Editor'))
      .toThrow(/\["Ctrl","c"\]/u)
    expect(() => parseObservationAction({ action: 'swipe' }, 'Editor'))
      .toThrow(/click.*hotkey.*batch/u)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map(q => ({ id: q.id, selected: [CONTROL_ALLOW_SESSION_LABEL] })),
    }))
    ctx.provide('avenloObservationBackend', {
      listWindows: async () => [],
      inspectScreen: async req => ({ target: req.target ?? 'Editor', windows: [] }),
      performAction: async () => ({ performed: 'ok' }),
    })
    await ctx.plugin(observationPlugin, { enableControl: true })
    const loop = await mountChatAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-self-correct-args'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    const badButton = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('ergo-bad-button'),
      arguments: { action: 'click', target: 'Editor', x: 10, y: 20, button: 'side' },
      agent,
      signal: sig,
    })
    expect(badButton.isError).toBe(true)
    expect(badButton.isError && badButton.error.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(badButton.isError && badButton.error.message).toMatch(/left.*right.*middle/u)

    const badHotkey = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('ergo-bad-hotkey'),
      arguments: { action: 'hotkey', target: 'Editor', keys: [] },
      agent,
      signal: sig,
    })
    expect(badHotkey.isError).toBe(true)
    expect(badHotkey.isError && badHotkey.error.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(badHotkey.isError && badHotkey.error.message).toContain('["Ctrl","c"]')

    const badAction = await executeSingleTool(ctx, {
      name: 'avenlo_observe_act',
      callId: ToolCallId('ergo-bad-action'),
      arguments: { action: 'swipe', target: 'Editor' },
      agent,
      signal: sig,
    })
    expect(badAction.isError).toBe(true)
    expect(badAction.isError && badAction.error.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(badAction.isError && badAction.error.message).toContain('hotkey')
  })
})
