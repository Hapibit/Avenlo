import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AttachmentStore, { AttachmentError, AttachmentId } from '@deepseek-ai/dsh-attachment'
import type {
  ImageAttachmentLimits,
  ImageAttachmentRef,
  SaveImageAttachment,
  StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { createUserMessage, LlmAdapter, LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, ModelModality, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { ToolExecutionResult, ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import type { PeerId } from '@deepseek-ai/dsh-typert-protocol'
import * as observation from '../src/index.ts'
import type {
  ObservationAction,
  ObservationBackend,
  ObservationSnapshot,
  ScreenInspectionRequest,
  ScreenInspectionResult,
} from '../src/types.ts'

interface QueuedToolCall {
  readonly name: string
  readonly arguments: Record<string, unknown>
}

const VALID_1X1_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])

function makeTestPng(shade: number): Uint8Array {
  const magic = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const crc = (bytes: Uint8Array): number => {
    let c = 0xffffffff
    for (let i = 0; i < bytes.length; i += 1) {
      c ^= bytes[i] ?? 0
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
      }
    }
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length)
    const view = new DataView(out.buffer)
    view.setUint32(0, data.length, false)
    out[4] = type.charCodeAt(0)
    out[5] = type.charCodeAt(1)
    out[6] = type.charCodeAt(2)
    out[7] = type.charCodeAt(3)
    out.set(data, 8)
    view.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)), false)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const raw = Buffer.from([0, shade, shade, shade, 255])
  return Buffer.concat([magic, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0))])
}
function isValidPngBuffer(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 67) return false
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let i = 0; i < magic.length; i += 1) {
    if (bytes[i] !== magic[i]) return false
  }
  const hasIhdr = bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
  const tail = Buffer.from(bytes.subarray(bytes.byteLength - 12))
  const hasIend = tail[4] === 0x49 && tail[5] === 0x45 && tail[6] === 0x4e && tail[7] === 0x44
  return hasIhdr && hasIend
}

class RecordingAdapter extends LlmAdapter {
  readonly conversation: GenerateOptions[] = []
  readonly summaries: GenerateOptions[] = []
  readonly queuedToolCalls: QueuedToolCall[] = []

  constructor(private readonly inputModalities?: readonly ModelModality[]) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 8192 },
      ...(this.inputModalities === undefined ? {} : { inputModalities: [...this.inputModalities] }),
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const last = options.messages.at(-1)
    const summarizing = last?.content.some(
      block => block.type === 'text' && block.text.includes('acting as a compaction engine'),
    ) === true
    if (
      !summarizing
      && this.inputModalities?.includes('image') !== true
      && options.messages.some(message => message.content.some(block => block.type === 'image'))
    ) {
      throw new LlmError('model does not support image content', 'UNSUPPORTED_CONTENT')
    }
    if (summarizing) this.summaries.push(options)
    else this.conversation.push(options)
    if (!summarizing && this.queuedToolCalls.length > 0) {
      const nextCall = this.queuedToolCalls.shift()!
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId(`model-call-${String(this.conversation.length)}`),
          name: nextCall.name,
          arguments: JSON.stringify(nextCall.arguments),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = summarizing ? 'Earlier conversation history summarized.' : 'acknowledged'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface MemoryPngStoreOptions {
  readonly imageLimits?: Partial<ImageAttachmentLimits>
  readonly saveError?: unknown
}

class MemoryPngAttachmentStore extends AttachmentStore {
  readonly saved: SaveImageAttachment[] = []
  private counter = 0
  override readonly imageLimits: ImageAttachmentLimits
  private readonly saveError: unknown

  constructor(ctx: Context, options: MemoryPngStoreOptions = {}) {
    super(ctx)
    this.imageLimits = {
      maxImageBytes: 10 * 1024 * 1024,
      maxImagesPerMessage: 4,
      maxMessageImageBytes: 20 * 1024 * 1024,
      maxImagePixels: 16_000_000,
      maxImageDimension: 4096,
      mediaTypes: ['image/png'],
      ...options.imageLimits,
    }
    this.saveError = options.saveError
  }

  override async validateImage(input: SaveImageAttachment): Promise<void> {
    if (!isValidPngBuffer(input.data)) {
      throw new AttachmentError('expected structurally valid PNG with IHDR/IEND', 'INVALID_IMAGE')
    }
  }

  override async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    await this.validateImage(input)
    if (this.saveError !== undefined) {
      throw this.saveError
    }
    this.saved.push(input)
    this.counter += 1
    return {
      attachmentId: AttachmentId(`png-attachment-${String(this.counter)}`),
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1280,
      height: 720,
      ...(input.name === undefined ? {} : { name: input.name }),
    }
  }

  override async readImage(ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    return { ref, data: new Uint8Array(VALID_1X1_PNG) }
  }
}

function runtimeContextText(request: GenerateOptions): string {
  return request.messages
    .filter(message => message.role === 'user' && message.source?.kind === 'runtime-context')
    .flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
    .join('\n')
}

function parseResult(result: ToolExecutionResult): unknown {
  expect(result.isError, JSON.stringify(result)).toBe(false)
  if (
    result.isError
    || typeof result.value !== 'object'
    || result.value === null
    || Array.isArray(result.value)
    || typeof result.value.result !== 'string'
  ) {
    throw new Error('expected string JSON result payload')
  }
  return JSON.parse(result.value.result)
}

function parseSnapshot(result: ToolExecutionResult): ObservationSnapshot {
  const snapshot = parseResult(result)
  if (typeof snapshot !== 'object' || snapshot === null || !('observedAt' in snapshot) || !('target' in snapshot)) {
    throw new Error('expected observation snapshot')
  }
  return snapshot as ObservationSnapshot
}


function extractObservationPluginState(contextText: string): {
  readonly rawEntry: Record<string, unknown>
  readonly entryBytes: number
  readonly value: ObservationSnapshot & Record<string, unknown>
} {
  const match = Array.from(
    contextText.matchAll(/<current_plugin_state>\n([\s\S]*?)\n<\/current_plugin_state>/gu),
  ).at(-1)
  if (match?.[1] === undefined) {
    throw new Error(`missing <current_plugin_state> block in: ${contextText}`)
  }
  const entries = JSON.parse(match[1]) as Array<Record<string, unknown>>
  const entry = entries.find(item => item.domain === observation.OBSERVATION_STATE_DOMAIN)
  if (entry === undefined) {
    throw new Error(`missing ${observation.OBSERVATION_STATE_DOMAIN} entry in: ${match[1]}`)
  }
  return {
    rawEntry: entry,
    entryBytes: Buffer.byteLength(JSON.stringify(entry), 'utf8'),
    value: entry.value as ObservationSnapshot & Record<string, unknown>,
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
})

interface HarnessOptions {
  readonly withUserQuestions?: boolean
  readonly withAttachments?: boolean
  readonly attachmentStore?: MemoryPngStoreOptions
  readonly backend?: ObservationBackend
  readonly inputModalities?: readonly ModelModality[] | 'undeclared'
}

async function createHarness(options: HarnessOptions = {}) {
  const homeDir = await mkdtemp(join(tmpdir(), 'avenlo-obs-home-'))
  vi.stubEnv('DSH_HOME', homeDir)
  const ctx = new Context()
  cleanups.push(async () => {
    await ctx.fiber.dispose()
    await rm(homeDir, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
  })
  await ctx.plugin(PluginState)
  await ctx.plugin(TokenMeter)
  let attachmentStore: MemoryPngAttachmentStore | undefined
  if (options.withAttachments !== false) {
    await ctx.plugin(MemoryPngAttachmentStore, options.attachmentStore)
    const mounted = ctx.get('attachments')
    if (mounted instanceof MemoryPngAttachmentStore) {
      attachmentStore = mounted
    }
  }
  const askedQuestions: AskUserQuestionItem[] = []
  let answerSelector: (question: AskUserQuestionItem) => string = question =>
    question.options?.[0]?.label ?? observation.DENY_LABEL
  if (options.withUserQuestions !== false) {
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async (request) => {
      for (const question of request.questions) askedQuestions.push(question)
      return {
        answers: request.questions.map(question => ({
          id: question.id,
          selected: [answerSelector(question)],
        })),
      }
    })
  }
  if (options.backend !== undefined) {
    ctx.provide('avenloObservationBackend', options.backend)
  }
  const resolvedModalities = options.inputModalities === 'undeclared'
    ? undefined
    : (options.inputModalities ?? ['text', 'image'])
  const adapter = new RecordingAdapter(resolvedModalities)
  ctx.llm.registerAdapter(['mock'], adapter)
  const compaction = new BasicCompactionEngine(ctx, { auto: false, maxTokens: 64 })
  const pluginFiber = await ctx.plugin(observation)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('obs-root-1'), { provider: 'mock', model: 'mock' })

  const executeTool = (name: string, args: Record<string, unknown> = {}, caller: Agent = agent) =>
    ctx.tools.execute({
      name,
      callId: ToolCallId(`call-${name}-${String(askedQuestions.length)}`),
      arguments: args,
      agent: caller,
      signal: new AbortController().signal,
    })

  const executeDirect = (name: string, args: Record<string, unknown> = {}, caller: Agent = agent) => {
    const definition = caller.ctx.tools.get(name, caller)
    if (definition === undefined) throw new Error(`tool ${name} not registered`)
    const callId = ToolCallId(`direct-${name}`)
    const runCtx: ToolRunContext = {
      name,
      callId,
      rootCallId: callId,
      token: Symbol('direct') as ToolExecutionToken,
      arguments: args,
      agent: caller,
      signal: new AbortController().signal,
      deferContext() {},
      concludeTurn() {},
    }
    return definition.execute(args, runCtx)
  }

  const sendPrompt = async (targetAgent: Agent, text: string): Promise<void> => {
    targetAgent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await targetAgent.whenIdle()
  }

  return {
    ctx,
    agent,
    loop,
    adapter,
    attachmentStore,
    compaction,
    pluginFiber,
    askedQuestions,
    setAnswer: (selector: (question: AskUserQuestionItem) => string) => { answerSelector = selector },
    executeTool,
    executeDirect,
    sendPrompt,
  }
}

describe('@deepseek-ai/dsh-avenlo-observation', () => {
  it('writes avenlo-observation into pluginState on observe consent and retains it across compaction-basic compactNow', async () => {
    const pngBytes = new Uint8Array(VALID_1X1_PNG)
    const backend: ObservationBackend = {
      async listWindows() {
        return [
          { id: 101, processName: 'Code', title: 'Avenlo - Visual Studio Code' },
          { id: 202, processName: 'chrome', title: 'DeepSeek Harness Docs' },
        ]
      },
      async inspectScreen(request: ScreenInspectionRequest): Promise<ScreenInspectionResult> {
        return {
          target: request.target ?? 'screen',
          windows: [{ id: 101, processName: 'Code', title: 'Avenlo - Visual Studio Code' }],
          activeWindow: { id: 101, processName: 'Code', title: 'Avenlo - Visual Studio Code' },
          elementsSummary: 'Editor tab: observation.spec.ts, status bar: TypeScript 5.8',
          ...(request.includeScreenshot ? { screenshotPng: pngBytes } : {}),
        }
      },
    }
    const h = await createHarness({ backend })
    h.setAnswer(() => observation.OBSERVE_ALLOW_SESSION_LABEL)

    // Verify tool planAccess, exclusivity, and absence of outer 30s timeoutMs on consent-prompting tools.
    const winDef = h.agent.ctx.tools.get('avenlo_observe_windows', h.agent)
    const screenDef = h.agent.ctx.tools.get('avenlo_observe_screen', h.agent)
    const actDef = h.agent.ctx.tools.get('avenlo_observe_act', h.agent)
    expect(winDef?.planAccess).toBe('read')
    expect(screenDef?.planAccess).toBe('read')
    expect(actDef?.planAccess).toBeUndefined()
    expect(typeof winDef?.isConcurrencySafe).toBe('undefined')
    expect(typeof screenDef?.isConcurrencySafe).toBe('undefined')
    expect(winDef?.timeoutMs).toBeUndefined()
    expect(screenDef?.timeoutMs).toBeUndefined()
    expect(h.agent.ctx.tools.executionMode({
      signal: new AbortController().signal,
      callId: ToolCallId('mode-win'),
      name: 'avenlo_observe_windows',
      arguments: {},
    })).toEqual({ kind: 'exclusive' })
    expect(h.agent.ctx.tools.executionMode({
      signal: new AbortController().signal,
      callId: ToolCallId('mode-screen'),
      name: 'avenlo_observe_screen',
      arguments: {},
    })).toEqual({ kind: 'exclusive' })

    const winSnapshot = parseSnapshot(await h.executeTool('avenlo_observe_windows'))
    expect(h.askedQuestions).toHaveLength(1)
    expect(h.askedQuestions[0]?.options?.map(opt => opt.label)).toEqual([
      observation.OBSERVE_ALLOW_SESSION_LABEL,
      observation.OBSERVE_ALLOW_ONCE_LABEL,
      observation.DENY_LABEL,
    ])
    expect(winSnapshot.windows).toHaveLength(2)
    expect(winSnapshot.epistemicNote).toBe(observation.EPISTEMIC_NOTE)

    // Session observe grant for 'screen' is reused without a second prompt.
    const screenSnapshot = parseSnapshot(
      await h.executeTool('avenlo_observe_screen', { include_screenshot: true }),
    )
    expect(h.askedQuestions).toHaveLength(1)
    expect(screenSnapshot.screenshotAttachmentId).toBe('png-attachment-1')
    expect(screenSnapshot.elementsSummary).toContain('observation.spec.ts')
    expect(screenSnapshot.epistemicNote).toBe('仅代表当时可见界面，不自动证明用户情绪、卡住或程序正确')

    // Build multi-turn history so compactNow compacts and shadows earlier runtime-context snapshots.
    await h.sendPrompt(h.agent, `turn one ${'history '.repeat(45)}`)
    await h.sendPrompt(h.agent, `turn two ${'history '.repeat(45)}`)
    await h.sendPrompt(h.agent, `turn three ${'history '.repeat(45)}`)

    const firstReqContext = runtimeContextText(h.adapter.conversation[0]!)
    expect(firstReqContext).toContain('<current_plugin_state>')
    expect(firstReqContext).toContain('"domain":"avenlo-observation"')
    expect(firstReqContext).toContain('Avenlo - Visual Studio Code')

    const compacted = await h.compaction.compactNow(h.agent, new AbortController().signal)
    expect(compacted).not.toBeNull()
    expect(compacted?.shadowedSeqs.length).toBeGreaterThan(0)

    await h.sendPrompt(h.agent, 'post-compaction check')
    const afterCompactionContext = runtimeContextText(h.adapter.conversation.at(-1)!)
    expect(afterCompactionContext).toContain('<current_plugin_state>')
    expect(afterCompactionContext).toContain('"domain":"avenlo-observation"')
    expect(afterCompactionContext).toContain('Avenlo - Visual Studio Code')
    expect(afterCompactionContext).toContain('png-attachment-1')
    expect(afterCompactionContext).toContain(observation.EPISTEMIC_NOTE)
  })

  it('prevents other plugins and other sessions from reading or claiming avenlo-observation', async () => {
    const backend: ObservationBackend = {
      async listWindows() {
        return [{ id: 1, processName: 'Code', title: 'Private Workspace Window' }]
      },
      async inspectScreen() {
        return { target: 'screen', elementsSummary: 'Private summary' }
      },
    }
    const h = await createHarness({ backend })
    h.setAnswer(() => observation.OBSERVE_ALLOW_SESSION_LABEL)
    await h.executeTool('avenlo_observe_windows')

    let rivalCtx!: Context
    await h.ctx.plugin({
      name: 'rival-plugin',
      inject: ['pluginState'],
      apply(inner: Context) {
        rivalCtx = inner
      },
    })
    expect('read' in rivalCtx.pluginState).toBe(false)
    expect('getAll' in rivalCtx.pluginState).toBe(false)
    expect('snapshot' in rivalCtx.pluginState).toBe(false)
    expect(() =>
      rivalCtx.pluginState.register(observation.OBSERVATION_STATE_DOMAIN, {
        scope: { kind: 'session', id: h.agent.session.id },
      }),
    ).toThrow(/owned/)

    const secondAgent = await h.loop.create(SessionId('obs-root-2'), { provider: 'mock', model: 'mock' })
    const secondAssembly = await h.ctx.systemPrompt.assemble({ agent: secondAgent })
    expect(renderContextSnapshot(secondAssembly)).not.toContain('Private Workspace Window')
  })

  it('never treats observe consent as control consent and preserves read-only observation when control is denied', async () => {
    const actions: ObservationAction[] = []
    const backend: ObservationBackend = {
      async listWindows() {
        return [{ id: 77, processName: 'Notepad', title: 'Draft Notes' }]
      },
      async inspectScreen() {
        return { target: 'screen', elementsSummary: 'Notepad body' }
      },
      async performAction(action: ObservationAction) {
        actions.push(action)
        return { performed: action.kind }
      },
    }
    const h = await createHarness({ backend })
    h.setAnswer(() => observation.OBSERVE_ALLOW_SESSION_LABEL)

    await h.executeTool('avenlo_observe_windows')
    expect(h.askedQuestions).toHaveLength(1)

    // Now deny Tier 2 control when model attempts input control!
    h.setAnswer(() => observation.DENY_LABEL)
    await expect(
      h.executeDirect('avenlo_observe_act', { action: 'click', x: 120, y: 240 }),
    ).rejects.toThrow(/拒绝|denied|控制|操作/i)

    expect(h.askedQuestions).toHaveLength(2)
    expect(h.askedQuestions[1]?.options?.map(opt => opt.label)).toEqual([
      observation.CONTROL_ALLOW_ONCE_LABEL,
      observation.CONTROL_ALLOW_SESSION_LABEL,
      observation.DENY_LABEL,
    ])
    expect(actions).toHaveLength(0)

    // Read-only observation state AND session observe grant remain intact!
    const assembly = await h.ctx.systemPrompt.assemble({ agent: h.agent })
    expect(renderContextSnapshot(assembly)).toContain('Draft Notes')
    const repeatRead = parseSnapshot(await h.executeTool('avenlo_observe_windows'))
    expect(repeatRead.windows?.[0]?.title).toBe('Draft Notes')
    expect(h.askedQuestions).toHaveLength(2)

    // Granting single control action runs performAction once, then prompts again next time.
    h.setAnswer(() => observation.CONTROL_ALLOW_ONCE_LABEL)
    const actRes = parseResult(
      await h.executeTool('avenlo_observe_act', { action: 'type_text', text: 'hello' }),
    )
    expect(actRes).toMatchObject({ performed: 'type_text' })
    expect(actions).toEqual([{ kind: 'type_text', target: 'screen', text: 'hello' }])
    expect(h.askedQuestions).toHaveLength(3)
  })

  it('re-prompts after Allow once, clears state and grants on avenlo_observe_clear, and rejects delegated subagents', async () => {
    const backend: ObservationBackend = {
      async listWindows() {
        return [{ id: 88, processName: 'Terminal', title: 'Windows PowerShell' }]
      },
      async inspectScreen() {
        return {
          target: 'screen',
          elementsSummary: '界'.repeat(6000),
          windows: Array.from({ length: 40 }, (_, index) => ({
            id: index + 1,
            processName: `proc-${String(index)}`,
            title: `超长窗口标题-${String(index)}-${'测'.repeat(120)}`,
          })),
        }
      },
      async performAction(action) {
        return { performed: action.kind }
      },
    }
    const h = await createHarness({ backend })

    // 1. Allow once prompts again on the second observation, and oversized snapshot truncates <= 8192 bytes.
    h.setAnswer(() => observation.OBSERVE_ALLOW_ONCE_LABEL)
    const first = parseSnapshot(await h.executeTool('avenlo_observe_screen'))
    expect(h.askedQuestions).toHaveLength(1)
    expect(first.epistemicNote).toBe(observation.EPISTEMIC_NOTE)

    const second = parseSnapshot(await h.executeTool('avenlo_observe_windows'))
    expect(h.askedQuestions).toHaveLength(2)
    expect(second.windows?.[0]?.title).toBe('Windows PowerShell')

    // 2. Session grants + avenlo_observe_clear revokes grants and clears pluginState!
    h.setAnswer(question =>
      question.options?.some(opt => opt.label === observation.OBSERVE_ALLOW_SESSION_LABEL)
        ? observation.OBSERVE_ALLOW_SESSION_LABEL
        : observation.CONTROL_ALLOW_SESSION_LABEL,
    )
    await h.executeTool('avenlo_observe_windows')
    await h.executeTool('avenlo_observe_act', { action: 'press_key', key: 'Enter' })
    expect(h.askedQuestions).toHaveLength(4)
    expect(renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))).toContain('Windows PowerShell')

    const cleared = parseResult(await h.executeTool('avenlo_observe_clear'))
    expect(cleared).toMatchObject({ cleared: true })
    expect(renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))).not.toContain('avenlo-observation')

    // After clear, both observe and control require fresh consent!
    await h.executeTool('avenlo_observe_windows')
    await h.executeTool('avenlo_observe_act', { action: 'press_key', key: 'Escape' })
    expect(h.askedQuestions).toHaveLength(6)

    // 3. Delegated subagent caller is rejected without prompting userQuestions!
    const childHandle = await h.ctx.agents.create({
      sessionId: SessionId('obs-subagent-1'),
      parentAgent: h.agent,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => childHandle.dispose())
    expect(h.ctx.agents.roots().includes(childHandle.agent)).toBe(false)
    // Verify observation tools are NOT even registered on delegated subagents (zero tool-surface pollution).
    expect(childHandle.agent.ctx.tools.get('avenlo_observe_windows', childHandle.agent)).toBeUndefined()
    expect(childHandle.agent.ctx.tools.get('avenlo_observe_screen', childHandle.agent)).toBeUndefined()
    expect(childHandle.agent.ctx.tools.get('avenlo_observe_act', childHandle.agent)).toBeUndefined()
    expect(childHandle.agent.ctx.tools.get('avenlo_observe_clear', childHandle.agent)).toBeUndefined()

    const childObserve = await h.executeTool('avenlo_observe_windows', {}, childHandle.agent)
    expect(childObserve.isError).toBe(true)
    const childAct = await h.executeTool('avenlo_observe_act', { action: 'press_key', key: 'Enter' }, childHandle.agent)
    expect(childAct.isError).toBe(true)
    const childClear = await h.executeTool('avenlo_observe_clear', {}, childHandle.agent)
    expect(childClear.isError).toBe(true)
    expect(h.askedQuestions).toHaveLength(6)
  })

  it('fails closed without userQuestions and throws clear read-only error on default local backend performAction', async () => {
    const noQuestions = await createHarness({ withUserQuestions: false })
    const denied = await noQuestions.executeTool('avenlo_observe_windows')
    expect(denied.isError).toBe(true)

    // Default local backend without custom action provider omits performAction, omits avenlo_observe_act tool,
    // and rejects direct performControlAction calls BEFORE triggering consent.authorize (no red control capsule!).
    const defaultBackend = observation.createLocalObservationBackend({ platform: 'linux' })
    expect('performAction' in defaultBackend).toBe(false)
    expect(Reflect.get(defaultBackend, 'performAction')).toBeUndefined()

    const defaultBackendHarness = await createHarness()
    defaultBackendHarness.setAnswer(() => observation.CONTROL_ALLOW_ONCE_LABEL)
    expect(defaultBackendHarness.agent.ctx.tools.get('avenlo_observe_act', defaultBackendHarness.agent)).toBeUndefined()
    const disabledActResult = await defaultBackendHarness.executeTool('avenlo_observe_act', { action: 'press_key', key: 'Space' })
    expect(disabledActResult.isError).toBe(true)
    expect(defaultBackendHarness.askedQuestions).toHaveLength(0)

    const directConsent = new observation.ObservationConsentManager(defaultBackendHarness.ctx)
    const directStates = new observation.ObservationStateRegistry(defaultBackendHarness.ctx)
    const directController = new observation.ObservationController(
      defaultBackendHarness.ctx,
      directConsent,
      directStates,
      () => defaultBackend,
    )
    await expect(
      directController.performControlAction(
        defaultBackendHarness.agent,
        { action: 'press_key', key: 'Space' },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: 'ACTION_DRIVER_UNAVAILABLE',
      message: observation.READ_ONLY_ACTION_ERROR_MESSAGE,
    })
    expect(defaultBackendHarness.askedQuestions).toHaveLength(0)
    expect(directConsent.activeTargets(defaultBackendHarness.agent.session.id, 'control')).toEqual([])
    directConsent.dispose()
    await directStates.dispose()

    // With delegate.performAction present, createLocalObservationBackend preserves performAction and registers avenlo_observe_act.
    const actionEnabledBackend = observation.createLocalObservationBackend({
      platform: 'linux',
      delegate: {
        async listWindows() { return [] },
        async inspectScreen(req) { return { target: req.target ?? 'screen' } },
        async performAction(action) { return { kind: action.kind } },
      },
    })
    expect('performAction' in actionEnabledBackend).toBe(true)
    expect(typeof actionEnabledBackend.performAction).toBe('function')

    // Unit verify local backend CuaDriver window mapping and non-win32 fallback
    const singleProcessBackend = observation.createLocalObservationBackend({
      platform: 'win32',
      loadCuaDriver: async () => ({
        CuaDriver: {
          create: () => ({
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => '{"tools":[]}',
            listWindows: async () => ({
              windows: [
                {
                  windowId: 420n,
                  pid: 42,
                  appName: 'explorer',
                  title: 'File Explorer',
                  bounds: { x: 0, y: 0, width: 800, height: 600 },
                  isOnScreen: true,
                },
              ],
            }),
            getWindowState: async input => ({ pid: input.pid, windowId: input.windowId, images: [] }),
            click: async () => ({ effect: 0, route: 0 }),
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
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
    expect(await singleProcessBackend.listWindows(new AbortController().signal)).toEqual([
      {
        id: 42,
        processName: 'explorer',
        title: 'File Explorer',
        windowId: '420',
        isForeground: false,
      },
    ])

    const linuxBackend = observation.createLocalObservationBackend({ platform: 'linux' })
    expect(await linuxBackend.listWindows(new AbortController().signal)).toEqual([])
  })

  it('confines single-window observe consent so unconsented window titles never leak into tool output or pluginState', async () => {
    const localBackend = observation.createLocalObservationBackend({
      platform: 'win32',
      loadCuaDriver: async () => ({
        CuaDriver: {
          create: () => ({
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => '{"tools":[]}',
            listWindows: async () => ({
              windows: [
                {
                  windowId: 1010n,
                  pid: 101,
                  appName: 'Code',
                  title: 'Avenlo - Visual Studio Code',
                  bounds: { x: 0, y: 0, width: 1200, height: 800 },
                  isOnScreen: true,
                },
                {
                  windowId: 2020n,
                  pid: 202,
                  appName: 'chrome',
                  title: 'Secret Personal Banking',
                  bounds: { x: 0, y: 0, width: 1200, height: 800 },
                  isOnScreen: true,
                },
                {
                  windowId: 3030n,
                  pid: 303,
                  appName: 'KeePass',
                  title: 'Master Password Vault',
                  bounds: { x: 0, y: 0, width: 800, height: 600 },
                  isOnScreen: true,
                },
              ],
            }),
            getWindowState: async input => ({ pid: input.pid, windowId: input.windowId, images: [] }),
            click: async () => ({ effect: 0, route: 0 }),
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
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
    const signal = new AbortController().signal

    const byName = await localBackend.inspectScreen({ target: 'code' }, signal)
    expect(byName.windows).toEqual([
      {
        id: 101,
        processName: 'Code',
        title: 'Avenlo - Visual Studio Code',
        windowId: '1010',
        isForeground: false,
      },
    ])
    expect(byName.activeWindow).toEqual({
      id: 101,
      processName: 'Code',
      title: 'Avenlo - Visual Studio Code',
      windowId: '1010',
      isForeground: false,
    })
    expect(byName.elementsSummary).toContain('Avenlo - Visual Studio Code')
    expect(byName.elementsSummary).not.toContain('Secret Personal Banking')
    expect(byName.elementsSummary).not.toContain('Master Password Vault')

    const byId = await localBackend.inspectScreen({ target: '202' }, signal)
    expect(byId.windows).toEqual([
      {
        id: 202,
        processName: 'chrome',
        title: 'Secret Personal Banking',
        windowId: '2020',
        isForeground: false,
      },
    ])
    expect(byId.elementsSummary).toContain('Secret Personal Banking')
    expect(byId.elementsSummary).not.toContain('Avenlo - Visual Studio Code')
    expect(byId.elementsSummary).not.toContain('Master Password Vault')

    const unmatched = await localBackend.inspectScreen({ target: 'nonexistent-window' }, signal)
    expect(unmatched.windows).toEqual([])
    expect(unmatched.activeWindow).toBeUndefined()
    expect(unmatched.elementsSummary).not.toContain('Secret Personal Banking')
    expect(unmatched.elementsSummary).not.toContain('Master Password Vault')

    // Also enforce target confinement in ObservationController.observeScreen even if a custom backend returns all windows.
    const leakyBackend: ObservationBackend = {
      async listWindows() {
        return [
          { id: 101, processName: 'Code', title: 'Avenlo - Visual Studio Code' },
          { id: 202, processName: 'chrome', title: 'Secret Personal Banking' },
        ]
      },
      async inspectScreen(request) {
        return {
          target: request.target ?? 'screen',
          windows: [
            { id: 101, processName: 'Code', title: 'Avenlo - Visual Studio Code' },
            { id: 202, processName: 'chrome', title: 'Secret Personal Banking' },
          ],
          activeWindow: { id: 202, processName: 'chrome', title: 'Secret Personal Banking' },
          elementsSummary: '可见窗口：[Code] Avenlo - Visual Studio Code；[chrome] Secret Personal Banking',
        }
      },
    }
    const h = await createHarness({ backend: leakyBackend })
    h.setAnswer(() => observation.OBSERVE_ALLOW_ONCE_LABEL)
    const snapshot = parseSnapshot(
      await h.executeTool('avenlo_observe_screen', { target: 'Code' }),
    )
    expect(snapshot.windows).toEqual([{ id: 101, processName: 'Code', title: 'Avenlo - Visual Studio Code' }])
    expect(snapshot.activeWindow).toEqual({ id: 101, processName: 'Code', title: 'Avenlo - Visual Studio Code' })
    expect(JSON.stringify(snapshot)).not.toContain('Secret Personal Banking')

    const projected = renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))
    expect(projected).toContain('Avenlo - Visual Studio Code')
    expect(projected).not.toContain('Secret Personal Banking')
  })

  it('disposes the per-session pluginState child fiber on agent/disposed and drops stale mid-flight observations after clear or disposal', async () => {
    let winGate: ReturnType<typeof Promise.withResolvers<readonly observation.ObservedWindow[]>> | undefined
    let screenGate: ReturnType<typeof Promise.withResolvers<ScreenInspectionResult>> | undefined

    const backend: ObservationBackend = {
      async listWindows() {
        if (winGate !== undefined) return winGate.promise
        return [{ id: 11, processName: 'Code', title: 'Initial Window' }]
      },
      async inspectScreen(request) {
        if (screenGate !== undefined) return screenGate.promise
        return {
          target: request.target ?? 'screen',
          windows: [{ id: 11, processName: 'Code', title: 'Initial Window' }],
          elementsSummary: 'Initial summary',
        }
      },
    }

    const h = await createHarness({ backend })
    h.setAnswer(() => observation.OBSERVE_ALLOW_SESSION_LABEL)

    // 1. Mid-flight revocation during observeWindows must NOT overwrite cleared pluginState.
    await h.executeTool('avenlo_observe_windows')
    expect(renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))).toContain('Initial Window')

    winGate = Promise.withResolvers<readonly observation.ObservedWindow[]>()
    const pendingWindows = h.executeTool('avenlo_observe_windows')
    await Promise.resolve()
    await Promise.resolve()

    const clearDuringWin = parseResult(await h.executeTool('avenlo_observe_clear'))
    expect(clearDuringWin).toMatchObject({ cleared: true })

    winGate.resolve([{ id: 99, processName: 'SecretApp', title: 'Stale Window After Clear' }])
    winGate = undefined
    const staleWinResult = await pendingWindows
    expect(staleWinResult.isError).toBe(true)
    expect(renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))).not.toContain('avenlo-observation')
    expect(renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))).not.toContain('Stale Window After Clear')

    // 2. Mid-flight revocation during observeScreen must NOT overwrite cleared pluginState.
    await h.executeTool('avenlo_observe_windows')
    screenGate = Promise.withResolvers<ScreenInspectionResult>()
    const pendingScreen = h.executeTool('avenlo_observe_screen')
    await Promise.resolve()
    await Promise.resolve()

    await h.executeTool('avenlo_observe_clear')
    screenGate.resolve({
      target: 'screen',
      windows: [{ id: 98, processName: 'SecretApp', title: 'Stale Screen After Clear' }],
      elementsSummary: 'Stale Screen Summary After Clear',
    })
    screenGate = undefined
    const staleScreenResult = await pendingScreen
    expect(staleScreenResult.isError).toBe(true)
    expect(renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))).not.toContain('avenlo-observation')
    expect(renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))).not.toContain('Stale Screen Summary After Clear')

    // 3. Disposing a root Agent disposes its child pluginState fiber so another plugin can claim avenlo-observation for that sessionId,
    //    even when an observation was in flight across agent disposal.
    const disposableSessionId = SessionId('obs-disposable-root')
    const disposableHandle = await h.ctx.agents.create({
      sessionId: disposableSessionId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    let disposedEmitted = false
    h.ctx.on('agent/disposed', ({ agent }) => {
      if (agent === disposableHandle.agent) disposedEmitted = true
    })

    await h.executeTool('avenlo_observe_windows', {}, disposableHandle.agent)
    expect(renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: disposableHandle.agent }))).toContain('Initial Window')

    winGate = Promise.withResolvers<readonly observation.ObservedWindow[]>()
    const inFlightAcrossDispose = h.executeTool('avenlo_observe_windows', {}, disposableHandle.agent)
    await Promise.resolve()
    await Promise.resolve()

    await disposableHandle.dispose()
    expect(disposedEmitted).toBe(true)

    winGate.resolve([{ id: 77, processName: 'Ghost', title: 'Post-Dispose Ghost Window' }])
    winGate = undefined
    const postDisposeResult = await inFlightAcrossDispose
    expect(postDisposeResult.isError).toBe(true)

    let claimedByIndependentPlugin = false
    const independentFiber = await h.ctx.plugin({
      name: 'independent-reclaimer',
      inject: ['pluginState'],
      apply(inner: Context) {
        const reclaimed = inner.pluginState.register(observation.OBSERVATION_STATE_DOMAIN, {
          scope: { kind: 'session', id: disposableSessionId },
          maxBytes: 4096,
        })
        expect(reclaimed.read()).toBeUndefined()
        reclaimed.write({ reclaimed: true })
        expect(reclaimed.read()).toEqual({ reclaimed: true })
        claimedByIndependentPlugin = true
      },
    })
    expect(claimedByIndependentPlugin).toBe(true)
    await independentFiber.dispose()
  })

  it('blocks performControlAction when consent is revoked mid-prompt or turn/end (aborted) revokes control grants', async () => {
    const executedActions: ObservationAction[] = []
    const backend: ObservationBackend = {
      async listWindows() {
        return [{ id: 10, processName: 'Code', title: 'Editor' }]
      },
      async inspectScreen() {
        return { target: 'screen', elementsSummary: 'Editor ready' }
      },
      async performAction(action) {
        executedActions.push(action)
        return { ok: true, kind: action.kind }
      },
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(PluginState)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    ctx.provide('avenloObservationBackend', backend)

    let questionGate: ReturnType<typeof Promise.withResolvers<string>> | undefined
    ctx.on('user-questions/request', async (request) => {
      const selected = questionGate !== undefined
        ? await questionGate.promise
        : (request.questions[0]?.options?.[0]?.label ?? observation.DENY_LABEL)
      return {
        answers: request.questions.map(q => ({ id: q.id, selected: [selected] })),
      }
    })

    ctx.llm.registerAdapter(['mock'], new RecordingAdapter())
    await ctx.plugin(observation)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-race-root'), { provider: 'mock', model: 'mock' })

    // 1. Mid-prompt revocation race: while userQuestions.ask is suspended awaiting human confirmation,
    //    `avenlo_observe_clear` (or UI revoke) runs; even if the prompt subsequently resolves with Allow,
    //    `performControlAction` MUST check expectedGeneration and refuse to execute `performAction`!
    questionGate = Promise.withResolvers<string>()
    const pendingAct = ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('call-race-act'),
      arguments: { action: 'click', x: 50, y: 60 },
      agent,
      signal: new AbortController().signal,
    })

    await new Promise(resolve => setTimeout(resolve, 25))
    const clearResult = await ctx.tools.execute({
      name: 'avenlo_observe_clear',
      callId: ToolCallId('call-race-clear'),
      arguments: {},
      agent,
      signal: new AbortController().signal,
    })
    expect(clearResult.isError).toBe(false)

    questionGate.resolve(observation.CONTROL_ALLOW_SESSION_LABEL)
    questionGate = undefined

    const settledAct = await pendingAct
    expect(settledAct.isError).toBe(true)
    expect(executedActions).toHaveLength(0)

    // 2. Session `turn/end` with `reason.kind === 'aborted'` revokes high-risk `control` grants while keeping `observe`!
    let nextChoice = observation.OBSERVE_ALLOW_SESSION_LABEL
    questionGate = undefined
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map(q => ({ id: q.id, selected: [nextChoice] })),
    }), { prepend: true })

    const obsOk = await ctx.tools.execute({
      name: 'avenlo_observe_windows',
      callId: ToolCallId('call-obs-before-abort'),
      arguments: {},
      agent,
      signal: new AbortController().signal,
    })
    expect(obsOk.isError).toBe(false)

    nextChoice = observation.CONTROL_ALLOW_SESSION_LABEL
    const actBeforeAbort = await ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('call-act-before-abort'),
      arguments: { action: 'press_key', key: 'Enter' },
      agent,
      signal: new AbortController().signal,
    })
    expect(actBeforeAbort.isError).toBe(false)
    expect(executedActions).toHaveLength(1)

    // Append an aborted turn lifecycle on the root session -> must automatically revoke `control` grant!
    agent.session.append('turn/start', { turn: 99 })
    agent.session.append('turn/end', {
      turn: 99,
      reason: { kind: 'aborted', reason: { kind: 'user' } },
    })

    // Next control call must prompt again (and fail when human denies), proving the session control grant was revoked!
    nextChoice = observation.DENY_LABEL
    const actAfterAbort = await ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('call-act-after-abort'),
      arguments: { action: 'press_key', key: 'Space' },
      agent,
      signal: new AbortController().signal,
    })
    expect(actAfterAbort.isError).toBe(true)
    expect(executedActions).toHaveLength(1)

    // Meanwhile read-only `observe` session grant survived without re-prompting!
    const obsAfterAbort = await ctx.tools.execute({
      name: 'avenlo_observe_windows',
      callId: ToolCallId('call-obs-after-abort'),
      arguments: {},
      agent,
      signal: new AbortController().signal,
    })
    expect(obsAfterAbort.isError).toBe(false)
  })

  it('keeps primary, all-display, and numbered-display query scopes explicit', async () => {
    const backend = observation.createLocalObservationBackend({
      platform: 'win32',
      loadCuaDriver: async () => ({
        CuaDriver: {
          create: () => ({
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => '{"tools":[]}',
            listWindows: async () => ({
              windows: [
                {
                  windowId: 880n,
                  pid: 88,
                  appName: 'Editor',
                  title: 'Work',
                  bounds: { x: 0, y: 0, width: 1200, height: 800 },
                  isOnScreen: true,
                },
              ],
            }),
            getWindowState: async () => {
              throw new Error('fixture screenshot not captured')
            },
            click: async () => ({ effect: 0, route: 0 }),
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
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
    const signal = new AbortController().signal
    const primary = await backend.inspectScreen({ target: 'screen' }, signal)
    expect(primary.target).toBe('screen')
    expect(primary.elementsSummary).toContain('Work')

    const all = await backend.inspectScreen({ target: 'SCREEN:ALL' }, signal)
    expect(all.target).toBe('screen:all')
    expect(all.elementsSummary).toContain('Work')

    const secondary = await backend.inspectScreen({ target: 'screen:2' }, signal)
    expect(secondary.target).toBe('screen:2')
    expect(secondary.elementsSummary).toContain('fixture screenshot not captured')
  })

  it('degrades cleanly on window capture failure and returns only the requested window metadata', async () => {
    const requestedWindowIds: bigint[] = []
    const backend = observation.createLocalObservationBackend({
      platform: 'win32',
      loadCuaDriver: async () => ({
        CuaDriver: {
          create: () => ({
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => '{"tools":[]}',
            listWindows: async () => ({
              windows: [
                {
                  windowId: 420n,
                  pid: 42,
                  appName: 'code',
                  title: 'Target Workspace',
                  bounds: { x: 0, y: 0, width: 1200, height: 800 },
                  isOnScreen: true,
                },
                {
                  windowId: 540n,
                  pid: 54,
                  appName: 'overlay',
                  title: 'Private Overlay',
                  bounds: { x: 0, y: 0, width: 800, height: 600 },
                  isOnScreen: true,
                },
              ],
            }),
            getWindowState: async (input) => {
              requestedWindowIds.push(input.windowId)
              throw new Error('window capture unsupported by fixture')
            },
            click: async () => ({ effect: 0, route: 0 }),
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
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
    const captured = await backend.inspectScreen({ target: 'Target Workspace' }, new AbortController().signal)
    expect(requestedWindowIds).toEqual([420n])
    expect(captured.screenshotPng).toBeUndefined()
    expect(captured.windows?.map(window => window.title)).toEqual(['Target Workspace'])
    expect(captured.elementsSummary).toContain('window capture unsupported by fixture')
    expect(captured.elementsSummary).not.toContain('Private Overlay')
  })

  it('requires separate consent for a numbered monitor and all monitors', async () => {
    const requested: string[] = []
    const h = await createHarness({
      backend: {
        listWindows: async () => [],
        inspectScreen: async ({ target }) => {
          if (target === undefined) throw new Error('missing observation target')
          requested.push(target)
          return { target, windows: [] }
        },
      },
    })
    const questions: string[] = []
    h.setAnswer((question) => {
      questions.push(question.question)
      return observation.OBSERVE_ALLOW_SESSION_LABEL
    })
    for (const target of ['screen', 'SCREEN:ALL', 'screen:2', 'screen:2']) {
      await h.executeTool('avenlo_observe_screen', { target, include_screenshot: false })
    }
    expect(requested).toEqual(['screen', 'screen:all', 'screen:2', 'screen:2'])
    expect(questions).toHaveLength(3)
    expect(questions[0]).toContain('主屏幕')
    expect(questions[1]).toContain('全部屏幕')
    expect(questions[2]).toContain('屏幕 2')
  })

  it('captures decoded PNG bytes + dimensions on win32 inspectScreen, tolerates headless/corrupt output, and serves ObservationUiRemote', async () => {
    const validPngBytes = Buffer.from(VALID_1X1_PNG)

    let stateCallCount = 0
    const winBackend = observation.createLocalObservationBackend({
      platform: 'win32',
      loadCuaDriver: async () => ({
        CuaDriver: {
          create: () => ({
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => '{"tools":[]}',
            listWindows: async () => ({
              windows: [
                {
                  windowId: 5120n,
                  pid: 512,
                  appName: 'Code',
                  title: 'Avenlo Workspace',
                  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
                  isOnScreen: true,
                },
              ],
            }),
            getWindowState: async (input) => {
              stateCallCount += 1
              return {
                pid: input.pid,
                windowId: input.windowId,
                screenshotWidth: 1920,
                screenshotHeight: 1080,
                images: [{ mimeType: 'image/png', dataBase64: validPngBytes.toString('base64') }],
              }
            },
            click: async () => ({ effect: 0, route: 0 }),
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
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
    const signal = new AbortController().signal
    const captured = await winBackend.inspectScreen({ target: 'Code' }, signal)
    expect(stateCallCount).toBe(1)
    expect(captured.screenshotWidth).toBe(1920)
    expect(captured.screenshotHeight).toBe(1080)
    expect(captured.screenshotPng).toBeInstanceOf(Uint8Array)
    expect(Array.from(captured.screenshotPng!.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(captured.elementsSummary).toContain('1920x1080 PNG')

    // Explicit `includeScreenshot: false` skips the screenshot capture call
    const skippedShot = await winBackend.inspectScreen({ target: 'Code', includeScreenshot: false }, signal)
    expect(skippedShot.screenshotPng).toBeUndefined()
    expect(stateCallCount).toBe(1)

    // Corrupt / non-PNG / oversized / headless outputs degrade cleanly without throwing
    expect(observation.parsePowerShellScreenshotJson('').ok).toBe(false)
    expect(observation.parsePowerShellScreenshotJson('not-json').ok).toBe(false)
    expect(observation.parsePowerShellScreenshotJson(JSON.stringify({ ok: false, error: 'headless session' }))).toEqual({
      ok: false,
      reason: 'headless session',
    })
    expect(
      observation.parsePowerShellScreenshotJson(
        JSON.stringify({ ok: true, width: 99999, height: 100, pngBase64: validPngBytes.toString('base64') }),
      ).ok,
    ).toBe(false)
    expect(
      observation.parsePowerShellScreenshotJson(
        JSON.stringify({ ok: true, width: 100, height: 100, pngBase64: Buffer.from('not-a-png').toString('base64') }),
      ).ok,
    ).toBe(false)

    // Verify `ObservationUiRemote` status, watch stream, owner gating, and instant `revoke` clearing pluginState
    const h = await createHarness({
      backend: {
        async listWindows() {
          return [{ id: 101, processName: 'Code', title: 'Visual Studio Code' }]
        },
        async inspectScreen() {
          return { target: 'Visual Studio Code', elementsSummary: 'Active window' }
        },
      },
    })
    h.setAnswer(() => observation.OBSERVE_ALLOW_SESSION_LABEL)

    const makeInvocation = (principal: NonNullable<Context['invocation']>['peer']['principal']): NonNullable<Context['invocation']> => ({
      request: { namespace: 'avenloObservation', method: 'status', args: {} },
      service: 'avenloObservationUi',
      peer: {
        id: 'obs-peer' as PeerId,
        ctx: h.ctx,
        principal,
        interactions: 'none',
        signal,
        dispose: async () => {},
      },
      signal,
      uplink: <In>(): AsyncIterable<In> => ({
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
      }),
    })

    const guestCtx = h.ctx.extend({ invocation: makeInvocation({ kind: 'test-guest', guest: 'anon' }) })
    expect(() => guestCtx.avenloObservationUi.status(h.agent.session.id, signal)).toThrow(/拥有者/)

    const ownerCtx = h.ctx.extend({ invocation: makeInvocation({ kind: 'owner' }) })

    const streamAbort = new AbortController()
    const frames: observation.ObservationUiStatus[] = []
    const readerTask = (async () => {
      for await (const frame of ownerCtx.avenloObservationUi.watch(h.agent.session.id, streamAbort.signal)) {
        frames.push(frame)
        if (frames.length >= 2 && !frame.active) break
      }
    })()

    await new Promise(resolve => setTimeout(resolve, 15))
    expect(frames[0]?.active).toBe(false)

    await h.executeTool('avenlo_observe_screen', { target: 'Visual Studio Code' })
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(ownerCtx.avenloObservationUi.status(h.agent.session.id, signal).active).toBe(true)
    expect(ownerCtx.avenloObservationUi.status(h.agent.session.id, signal).observeTargets).toEqual(['Visual Studio Code'])
    expect(renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))).toContain('Visual Studio Code')

    const revoked = await ownerCtx.avenloObservationUi.revoke(h.agent.session.id, signal)
    expect(revoked.active).toBe(false)
    expect(renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))).not.toContain('avenlo-observation')

    await readerTask
    streamAbort.abort()
    expect(frames[0]?.active).toBe(false)
    expect(frames.some(f => f.active)).toBe(true)
    expect(frames.at(-1)?.active).toBe(false)
  })

  it('immediately aborts in-flight backend calls and promises with ABORTED on revoke or turn abort', async () => {
    let observedSignal: AbortSignal | undefined
    let abortedHandlerCalled = false
    const callStarted = Promise.withResolvers<boolean>()

    const backend = observation.createLocalObservationBackend({
      platform: 'win32',
      loadCuaDriver: async () => ({
        CuaDriver: {
          create: () => ({
            isAvailable: () => true,
            metadata: async () => ({ driverVersion: '0.28.0', contractVersion: '1' }),
            listToolsJson: async () => '{"tools":[]}',
            listWindows: async (_input, asyncOpts) => {
              observedSignal = asyncOpts?.signal
              callStarted.resolve(true)
              return new Promise((_resolve, reject) => {
                if (asyncOpts?.signal.aborted) {
                  abortedHandlerCalled = true
                  reject(observation.toAbortedObservationError(asyncOpts.signal.reason))
                  return
                }
                asyncOpts?.signal.addEventListener('abort', () => {
                  abortedHandlerCalled = true
                  reject(observation.toAbortedObservationError(asyncOpts.signal.reason))
                }, { once: true })
              })
            },
            getWindowState: async input => ({ pid: input.pid, windowId: input.windowId, images: [] }),
            click: async () => ({ effect: 0, route: 0 }),
            drag: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            typeText: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            pressKey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            hotkey: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            scroll: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            moveCursor: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
            callTool: async () => ({ text: 'ok', rawJson: '{}', isError: false }),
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

    const h = await createHarness({ backend })
    h.setAnswer(() => observation.OBSERVE_ALLOW_SESSION_LABEL)

    const ownerCtx = h.ctx.extend({
      invocation: {
        request: { namespace: 'avenloObservation', method: 'revoke', args: {} },
        service: 'avenloObservationUi',
        peer: {
          id: 'obs-abort-peer' as PeerId,
          ctx: h.ctx,
          principal: { kind: 'owner' },
          interactions: 'none',
          signal: new AbortController().signal,
          dispose: async () => {},
        },
        signal: new AbortController().signal,
        uplink: <In>(): AsyncIterable<In> => ({
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        }),
      },
    })

    const pendingScreen = h.executeDirect('avenlo_observe_screen', { target: 'screen' })
    await callStarted.promise
    expect(observedSignal?.aborted).toBe(false)

    const startedAt = Date.now()
    const revoked = await ownerCtx.avenloObservationUi.revoke(h.agent.session.id, new AbortController().signal)
    expect(revoked.active).toBe(false)

    await expect(pendingScreen).rejects.toMatchObject({
      code: 'ABORTED',
    })
    expect(Date.now() - startedAt).toBeLessThan(2000)
    expect(observedSignal?.aborted).toBe(true)
    expect(abortedHandlerCalled).toBe(true)

    // Verify turn/end (aborted) also immediately aborts an in-flight performAction with ABORTED
    let controlSignalSeen: AbortSignal | undefined
    const controlGate = Promise.withResolvers<boolean>()
    const actionBackend: ObservationBackend = {
      async listWindows() { return [] },
      async inspectScreen() { return { target: 'screen' } },
      async performAction(_action, signal) {
        controlSignalSeen = signal
        controlGate.resolve(true)
        return new Promise(() => {})
      },
    }
    const hCtrl = await createHarness({ backend: actionBackend })
    hCtrl.setAnswer(() => observation.CONTROL_ALLOW_SESSION_LABEL)

    const pendingAction = hCtrl.executeDirect('avenlo_observe_act', { action: 'press_key', key: 'Enter' })
    await controlGate.promise
    expect(controlSignalSeen?.aborted).toBe(false)

    hCtrl.agent.session.append('turn/start', { turn: 7 })
    hCtrl.agent.session.append('turn/end', {
      turn: 7,
      reason: { kind: 'aborted', reason: { kind: 'user' } },
    })

    await expect(pendingAction).rejects.toMatchObject({
      code: 'ABORTED',
    })
    expect(controlSignalSeen?.aborted).toBe(true)
  })

  it('delivers both text and image blocks to image-capable routes while keeping pluginState ID-only and <= 8192 bytes', async () => {
    const pngBytes = makeTestPng(120)
    const pngBytesTurn2 = makeTestPng(220)
    let shotSeq = 0
    const backend: ObservationBackend = {
      async listWindows() {
        return [{ id: 101, processName: 'Code', title: 'Avenlo Editor' }]
      },
      async inspectScreen(request) {
        shotSeq += 1
        const frame = shotSeq === 1 ? pngBytes : pngBytesTurn2
        return {
          target: request.target ?? 'screen',
          windows: [{ id: 101, processName: 'Code', title: 'Avenlo Editor' }],
          activeWindow: { id: 101, processName: 'Code', title: 'Avenlo Editor' },
          elementsSummary: 'Visual screen ready',
          ...(request.includeScreenshot ? { screenshotPng: frame, screenshotWidth: 1280, screenshotHeight: 720 } : {}),
        }
      },
    }

    const h = await createHarness({ backend, inputModalities: ['text', 'image'] })
    h.setAnswer(() => observation.OBSERVE_ALLOW_SESSION_LABEL)

    const toolRes = await h.executeTool('avenlo_observe_screen', { include_screenshot: true })
    expect(toolRes.isError).toBe(false)
    expect(toolRes.content).toHaveLength(2)
    expect(toolRes.content[0]?.type).toBe('text')
    const directSnapshot = parseSnapshot(toolRes)
    expect(directSnapshot.screenshotAttachmentId).toBe('png-attachment-1')
    expect(directSnapshot.screenshotOmittedReason).toBeUndefined()
    expect(toolRes.content[1]).toMatchObject({
      type: 'image',
      attachment: {
        attachmentId: 'png-attachment-1',
        mediaType: 'image/png',
        bytes: pngBytes.byteLength,
        width: 1280,
        height: 720,
        name: 'avenlo-observation.png',
      },
    })

    h.adapter.queuedToolCalls.push({
      name: 'avenlo_observe_screen',
      arguments: { include_screenshot: true },
    })
    await h.sendPrompt(h.agent, 'Please inspect my screen')

    expect(h.adapter.conversation).toHaveLength(2)
    const nextRequest = h.adapter.conversation[1]!
    const toolMessage = nextRequest.messages.find(message => message.role === 'tool')
    if (!toolMessage) throw new Error('expected tool message in nextRequest.messages')
    expect(toolMessage.content.some(block => block.type === 'text')).toBe(true)
    const imageBlock = toolMessage.content.find(block => block.type === 'image')
    expect(imageBlock).toMatchObject({
      type: 'image',
      attachment: {
        attachmentId: 'png-attachment-2',
        mediaType: 'image/png',
        bytes: pngBytesTurn2.byteLength,
        width: 1280,
        height: 720,
      },
    })

    const state = extractObservationPluginState(runtimeContextText(nextRequest))
    expect(state.entryBytes).toBeLessThanOrEqual(observation.OBSERVATION_MAX_BYTES)
    expect(state.value.screenshotAttachmentId).toBe('png-attachment-2')
    expect('observedAt' in state.value).toBe(false)
    expect('image' in state.value).toBe(false)
    expect('screenshotPng' in state.value).toBe(false)
    expect('bytes' in state.value).toBe(false)
  })

  it.each([
    ['text-only model', ['text'] as const],
    ['undeclared-modality model', 'undeclared' as const],
  ])('omits image block and sets model_not_image_capable for %s without UNSUPPORTED_CONTENT', async (_label, inputModalities) => {
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
      0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
      0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
      0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
      0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
      0x42, 0x60, 0x82,
    ])
    const backend: ObservationBackend = {
      async listWindows() {
        return [{ id: 102, processName: 'Code', title: 'Text Mode Editor' }]
      },
      async inspectScreen(request) {
        return {
          target: request.target ?? 'screen',
          windows: [{ id: 102, processName: 'Code', title: 'Text Mode Editor' }],
          elementsSummary: 'Text-only observation summary',
          ...(request.includeScreenshot ? { screenshotPng: pngBytes } : {}),
        }
      },
    }

    const h = await createHarness({ backend, inputModalities })
    h.setAnswer(() => observation.OBSERVE_ALLOW_SESSION_LABEL)

    const toolRes = await h.executeTool('avenlo_observe_screen', { include_screenshot: true })
    expect(toolRes.isError).toBe(false)
    expect(toolRes.content).toHaveLength(1)
    expect(toolRes.content.every(block => block.type === 'text')).toBe(true)
    const snap = parseSnapshot(toolRes)
    expect(snap.screenshotAttachmentId).toBeUndefined()
    expect(snap.screenshotOmittedReason).toBe('model_not_image_capable')
    expect(h.attachmentStore?.saved ?? []).toHaveLength(0)

    h.adapter.queuedToolCalls.push({
      name: 'avenlo_observe_screen',
      arguments: { include_screenshot: true },
    })
    await h.sendPrompt(h.agent, 'Observe screen in text mode')
    await h.sendPrompt(h.agent, 'Next turn follow-up')

    expect(h.adapter.conversation).toHaveLength(3)
    for (const req of h.adapter.conversation) {
      expect(req.messages.some(message => message.content.some(block => block.type === 'image'))).toBe(false)
    }
    const toolMessage = h.adapter.conversation[1]?.messages.find(message => message.role === 'tool')
    const toolText = toolMessage?.content.find(block => block.type === 'text')
    expect(toolText?.type === 'text' ? JSON.parse(toolText.text) : undefined).toMatchObject({
      screenshotOmittedReason: 'model_not_image_capable',
    })
    const errorTurns = h.agent.session.snapshotEvents().filter(
      event => event.type === 'turn/end' && event.data.reason.kind === 'error',
    )
    expect(errorTurns).toHaveLength(0)
  })

  it('degrades smoothly to text-only snapshot with screenshotOmittedReason when byte limits are exceeded or saveImage throws AttachmentError', async () => {
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
      0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
      0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
      0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
      0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
      0x42, 0x60, 0x82,
    ])
    const backend: ObservationBackend = {
      async listWindows() {
        return [{ id: 103, processName: 'Code', title: 'Oversized Window' }]
      },
      async inspectScreen(request) {
        return {
          target: request.target ?? 'screen',
          windows: [{ id: 103, processName: 'Code', title: 'Oversized Window' }],
          elementsSummary: 'Window text metadata preserved',
          ...(request.includeScreenshot ? { screenshotPng: pngBytes } : {}),
        }
      },
    }

    // 1. Exceeds maxImageBytes -> skipped before saveImage, no broken attachment reference.
    const hMaxImage = await createHarness({
      backend,
      inputModalities: ['text', 'image'],
      attachmentStore: { imageLimits: { maxImageBytes: 4, maxMessageImageBytes: 1024 } },
    })
    hMaxImage.setAnswer(() => observation.OBSERVE_ALLOW_SESSION_LABEL)
    const resMaxImage = await hMaxImage.executeTool('avenlo_observe_screen', { include_screenshot: true })
    expect(resMaxImage.isError).toBe(false)
    expect(resMaxImage.content).toHaveLength(1)
    expect(resMaxImage.content[0]?.type).toBe('text')
    const snapMaxImage = parseSnapshot(resMaxImage)
    expect(snapMaxImage.screenshotAttachmentId).toBeUndefined()
    expect(snapMaxImage.screenshotOmittedReason).toBe('screenshot_exceeds_max_image_bytes')
    expect(hMaxImage.attachmentStore?.saved ?? []).toHaveLength(0)
    const stateMaxImage = extractObservationPluginState(
      renderContextSnapshot(await hMaxImage.ctx.systemPrompt.assemble({ agent: hMaxImage.agent })),
    )
    expect(stateMaxImage.value.screenshotAttachmentId).toBeUndefined()

    // 2. Exceeds maxMessageImageBytes -> skipped before saveImage, no broken attachment reference.
    const hMaxMsg = await createHarness({
      backend,
      inputModalities: ['text', 'image'],
      attachmentStore: { imageLimits: { maxImageBytes: 1024, maxMessageImageBytes: 4 } },
    })
    hMaxMsg.setAnswer(() => observation.OBSERVE_ALLOW_SESSION_LABEL)
    const resMaxMsg = await hMaxMsg.executeTool('avenlo_observe_screen', { include_screenshot: true })
    expect(resMaxMsg.isError).toBe(false)
    expect(resMaxMsg.content).toHaveLength(1)
    expect(resMaxMsg.content[0]?.type).toBe('text')
    const snapMaxMsg = parseSnapshot(resMaxMsg)
    expect(snapMaxMsg.screenshotAttachmentId).toBeUndefined()
    expect(snapMaxMsg.screenshotOmittedReason).toBe('screenshot_exceeds_max_message_image_bytes')
    expect(hMaxMsg.attachmentStore?.saved ?? []).toHaveLength(0)
    const stateMaxMsg = extractObservationPluginState(
      renderContextSnapshot(await hMaxMsg.ctx.systemPrompt.assemble({ agent: hMaxMsg.agent })),
    )
    expect(stateMaxMsg.value.screenshotAttachmentId).toBeUndefined()

    // 3. saveImage throws AttachmentError -> smooth degradation, zero broken references.
    const hSaveError = await createHarness({
      backend,
      inputModalities: ['text', 'image'],
      attachmentStore: {
        saveError: new AttachmentError('Image dimensions exceed limit.', 'IMAGE_DIMENSION_TOO_LARGE'),
      },
    })
    hSaveError.setAnswer(() => observation.OBSERVE_ALLOW_SESSION_LABEL)
    const resSaveError = await hSaveError.executeTool('avenlo_observe_screen', { include_screenshot: true })
    expect(resSaveError.isError).toBe(false)
    expect(resSaveError.content).toHaveLength(1)
    expect(resSaveError.content[0]?.type).toBe('text')
    const snapSaveError = parseSnapshot(resSaveError)
    expect(snapSaveError.screenshotAttachmentId).toBeUndefined()
    expect(snapSaveError.screenshotOmittedReason).toContain('IMAGE_DIMENSION_TOO_LARGE')
    expect(snapSaveError.elementsSummary).toContain('Window text metadata preserved')
    const stateSaveError = extractObservationPluginState(
      renderContextSnapshot(await hSaveError.ctx.systemPrompt.assemble({ agent: hSaveError.agent })),
    )
    expect(stateSaveError.value.screenshotAttachmentId).toBeUndefined()
    await hSaveError.sendPrompt(hSaveError.agent, 'Continue with text snapshot')
    expect(hSaveError.adapter.conversation.at(-1)?.messages.some(
      message => message.content.some(block => block.type === 'image'),
    )).toBe(false)
  })

  it('does not abort avenlo_observe_windows or avenlo_observe_screen when consent prompt waits past 30s', async () => {
    const backend: ObservationBackend = {
      async listWindows() {
        return [{ id: 201, processName: 'Code', title: 'Delayed Consent Window' }]
      },
      async inspectScreen(request) {
        return {
          target: request.target ?? 'screen',
          windows: [{ id: 201, processName: 'Code', title: 'Delayed Consent Window' }],
          elementsSummary: 'Screen captured after slow consent',
        }
      },
    }

    const h = await createHarness({ backend, withUserQuestions: false })
    await h.ctx.plugin(UserQuestions)
    h.ctx.on('user-questions/request', async (request) => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 35_000)
      })
      return {
        answers: request.questions.map(question => ({
          id: question.id,
          selected: [observation.OBSERVE_ALLOW_ONCE_LABEL],
        })),
      }
    })

    vi.useFakeTimers()
    try {
      const pendingWindows = h.executeTool('avenlo_observe_windows')
      await vi.advanceTimersByTimeAsync(35_000)
      const winSnap = parseSnapshot(await pendingWindows)
      expect(winSnap.windows).toHaveLength(1)

      const pendingScreen = h.executeTool('avenlo_observe_screen')
      await vi.advanceTimersByTimeAsync(35_000)
      const screenSnap = parseSnapshot(await pendingScreen)
      expect(screenSnap.elementsSummary).toBe('Screen captured after slow consent')
    } finally {
      vi.useRealTimers()
    }
  })

  it('omits volatile observedAt from pluginState and keeps <current_plugin_state> byte-identical across unchanged re-observations', async () => {
    const backend: ObservationBackend = {
      async listWindows() {
        return [{ id: 301, processName: 'Code', title: 'Stable Editor Window' }]
      },
      async inspectScreen(request) {
        return {
          target: request.target ?? 'screen',
          windows: [{ id: 301, processName: 'Code', title: 'Stable Editor Window' }],
          activeWindow: { id: 301, processName: 'Code', title: 'Stable Editor Window' },
          elementsSummary: 'Stable editor summary',
        }
      },
    }

    const h = await createHarness({ backend })
    h.setAnswer(() => observation.OBSERVE_ALLOW_SESSION_LABEL)

    const firstSnap = parseSnapshot(await h.executeTool('avenlo_observe_windows'))
    const firstContext = renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))
    const firstPluginState = extractObservationPluginState(firstContext)
    expect('observedAt' in firstPluginState.value).toBe(false)
    expect(typeof firstSnap.observedAt).toBe('string')

    await new Promise(resolve => setTimeout(resolve, 15))
    const secondSnap = parseSnapshot(await h.executeTool('avenlo_observe_windows'))
    expect(secondSnap.observedAt).not.toBe(firstSnap.observedAt)
    const secondContext = renderContextSnapshot(await h.ctx.systemPrompt.assemble({ agent: h.agent }))
    expect(secondContext).toBe(firstContext)

    // A transient handle.write failure must not poison ObservationStateRegistry's dedup cache.
    const ctxRetry = new Context()
    cleanups.push(() => ctxRetry.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxRetry, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctxRetry.plugin(PluginState)
    let obsWrites = 0
    let obsStored: unknown
    const origRegister = ctxRetry.pluginState.register.bind(ctxRetry.pluginState)
    vi.spyOn(ctxRetry.pluginState, 'register').mockImplementation((domain, opts) => {
      const realHandle = origRegister(domain, opts)
      return {
        ...realHandle,
        write: (value) => {
          obsWrites += 1
          if (obsWrites === 1) throw new Error('transient obs write error')
          obsStored = value
          realHandle.write(value)
        },
      }
    })
    const obsStates = new observation.ObservationStateRegistry(ctxRetry)
    cleanups.push(() => obsStates.dispose())
    const retrySid = SessionId('obs-retry-session')
    await obsStates.attach(retrySid)
    expect(() => obsStates.write(retrySid, {
      observedAt: '2026-12-10T00:00:00.000Z',
      target: 'screen',
      elementsSummary: 'Stable',
    })).toThrow('transient obs write error')
    obsStates.write(retrySid, {
      observedAt: '2026-12-10T00:00:01.000Z',
      target: 'screen',
      elementsSummary: 'Stable',
    })
    expect(obsWrites).toBe(2)
    expect(obsStored).toMatchObject({ target: 'screen', elementsSummary: 'Stable' })
    obsStates.write(retrySid, {
      observedAt: '2026-12-10T00:00:02.000Z',
      target: 'screen',
      elementsSummary: 'Stable',
    })
    expect(obsWrites).toBe(2)
  })
})
