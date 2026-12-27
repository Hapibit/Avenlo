import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  isSessionIncognito,
  renderCompanionContext,
  renderRecentConversationContext,
} from '../src/companion-context.js'
import { admitAndEnqueueVoiceMessage, buildVoiceUserMessage } from '../src/controller-helpers.js'
import { registerVoiceHangupTool, ToolArgsError, VOICE_HANGUP_TOOL_NAME } from '../src/hangup-tool.js'
import { createRealtimeFrameReader, encodePreviewJpegLocal } from '../src/realtime-frame.js'
import { createTestAgent } from './test-doubles.ts'

const VALID_1X1_PNG = Uint8Array.from(
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==', 'base64'),
)

afterEach(() => {
  vi.restoreAllMocks()
})

describe('R3-W1 voice realtime frame, privacy lens, goal admission, and hangup args', () => {
  it('encodes realtime screen frames via local Sharp JPEG fallback when LocalAttachmentStore lacks encodePreviewJpeg, and warns on corrupt/empty payloads', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const warnSpy = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    let now = 200_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    const frame = { capturedAt: now, target: 'Editor Window', pngBytes: VALID_1X1_PNG }
    const pulseKey: string = 'avenloDesktopPulse'
    const attachmentsKey: string = 'attachments'
    ctx.provide(pulseKey, {
      peekLiveFrame: () => frame,
      isLiveFrameCurrent: () => true,
    })
    // Simulate LocalAttachmentStore which does NOT expose encodePreviewJpeg.
    ctx.provide(attachmentsKey, { saveImage: vi.fn() })

    const controller = new AbortController()
    const read = createRealtimeFrameReader(ctx, 'sess-frame-fallback', controller.signal)

    now += 10
    frame.capturedAt = now
    const encoded = await read()
    expect(encoded).toBeDefined()
    expect(encoded!.data.byteLength).toBeGreaterThan(2)
    expect(encoded!.data.byteLength).toBeLessThanOrEqual(190 * 1024)
    expect(encoded!.data[0]).toBe(0xff)
    expect(encoded!.data[1]).toBe(0xd8)
    expect(encoded!.current()).toBe(true)
    expect(warnSpy).not.toHaveBeenCalled()

    // Empty bytes must warn and return undefined without forging.
    now += 10
    frame.capturedAt = now
    frame.pngBytes = new Uint8Array()
    expect(await read()).toBeUndefined()
    expect(warnSpy).toHaveBeenCalled()

    // Corrupted non-image bytes must warn and return undefined without forging.
    warnSpy.mockClear()
    now += 10
    frame.capturedAt = now
    frame.pngBytes = Uint8Array.of(0x00, 0x11, 0x22, 0x33)
    expect(await read()).toBeUndefined()
    expect(warnSpy).toHaveBeenCalled()

    // Direct local helper validates invalid maxBytes cleanly.
    warnSpy.mockClear()
    expect(await encodePreviewJpegLocal(VALID_1X1_PNG, 0, ctx)).toBeUndefined()
    expect(warnSpy).toHaveBeenCalled()
  })

  it('never injects growth, relationship, or ambientNow.duePromises under incognito or workspace lenses, and truncates UTF-16 surrogate pairs safely', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    let lens: unknown = 'full'
    const companionKey: string = 'avenloCompanion'
    const memoryKey: string = 'avenloMemoryContext'
    ctx.provide(companionKey, {
      snapshotFor: () => ({
        persona: {
          name: '小鲸',
          description: '陪你写代码的搭子',
          style: { custom: '私密口头禅', userAddresses: [{ name: '宝贝', scene: 'casual' }] },
        },
        growthEnabled: true,
        growth: [{ text: '私密成长印记', enabled: true, pinned: true }],
      }),
      relationshipSummary: () => ({ stageLabel: '亲密老友', toneHint: '很熟络' }),
      recentPetMoment: () => ({ kind: 'petting', summary: '刚才摸了头' }),
      learningTrailFor: () => [{ kind: 'explored', topic: 'TS', title: 'Types', detail: 'narrowing' }],
      ambientNow: () => ({
        activity: '喝茶',
        location: '书房',
        start: '14:05',
        end: '14:20',
        duePromises: [{ id: 'p-1', text: '晚上九点提醒我买药', targetDate: '2026-12-27', dueAt: 100 }],
      }),
    })
    ctx.provide(memoryKey, {
      getSessionLens: () => lens,
    })

    // Full lens includes growth, relationship, and duePromises.
    const full = renderCompanionContext(ctx, 's-lens')
    expect(full).toContain('Growth: 私密成长印记')
    expect(full).toContain('Relationship: 亲密老友')
    expect(full).toContain('due: 晚上九点提醒我买药')

    // Workspace lens isolates cross-session personal history (growth, relationship, duePromises) while not marking session incognito.
    lens = 'workspace'
    expect(isSessionIncognito(ctx, 's-lens')).toBe(false)
    const workspace = renderCompanionContext(ctx, 's-lens')
    expect(workspace).not.toContain('Growth:')
    expect(workspace).not.toContain('私密成长印记')
    expect(workspace).not.toContain('Relationship:')
    expect(workspace).not.toContain('亲密老友')
    expect(workspace).not.toContain('due:')
    expect(workspace).not.toContain('晚上九点提醒我买药')
    expect(workspace).toContain('Now (simulated): 喝茶 @ 书房')

    // Incognito and unrecognized lenses fail closed and exclude all personal history + custom style + pet moment + learning.
    for (const mode of ['incognito', 'corrupted-lens']) {
      lens = mode
      expect(isSessionIncognito(ctx, 's-lens')).toBe(true)
      const hidden = renderCompanionContext(ctx, 's-lens')
      expect(hidden).not.toContain('Growth:')
      expect(hidden).not.toContain('私密成长印记')
      expect(hidden).not.toContain('Relationship:')
      expect(hidden).not.toContain('due:')
      expect(hidden).not.toContain('晚上九点提醒我买药')
      expect(hidden).not.toContain('私密口头禅')
      expect(hidden).not.toContain('宝贝')
      expect(hidden).not.toContain('Recent pet moment')
      expect(hidden).not.toContain('Learning (')
    }

    // Surrogate-pair boundary safety across body budget (1750) and recent conversation line budget (900).
    lens = 'full'
    const emojiCtx = new Context()
    onTestFinished(() => emojiCtx.fiber.dispose())
    emojiCtx.provide(companionKey, {
      snapshot: () => ({
        persona: {
          name: 'N',
          description: `${'d'.repeat(390)}🚀`,
          style: { custom: `${'c'.repeat(190)}🚀` },
        },
        growthEnabled: true,
        growth: Array.from({ length: 6 }, (_, index) => ({
          text: `G${String(index)}-${'x'.repeat(110)}🚀`,
          enabled: true,
        })),
        mood: { label: `${'m'.repeat(115)}🚀`, current: { energy: 0.8 } },
        vitals: { label: `${'v'.repeat(115)}🚀`, hints: [`${'h'.repeat(115)}🚀`, `${'j'.repeat(115)}🚀`] },
        posture: { label: `${'p'.repeat(115)}🚀` },
      }),
      ambientNow: () => ({
        activity: `${'a'.repeat(58)}🚀`,
        location: `${'l'.repeat(28)}🚀`,
        start: '09:00',
        end: '10:00',
        duePromises: [
          { id: '1', text: `${'q'.repeat(38)}🚀` },
          { id: '2', text: `${'r'.repeat(38)}🚀` },
        ],
      }),
    })
    const emojiCompanion = renderCompanionContext(emojiCtx, 's-emoji')
    expect(emojiCompanion.isWellFormed()).toBe(true)

    const agentsKey: string = 'agents'
    emojiCtx.provide(agentsKey, {
      list: () => [{
        session: {
          id: 's-emoji',
          header: { origin: 'user' },
          deriveMessages: () => [{
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: `${'u'.repeat(159)}🚀tail` }],
          }],
        },
      }],
    })
    const emojiRecent = renderRecentConversationContext(emojiCtx, 's-emoji')
    expect(emojiRecent.isWellFormed()).toBe(true)
  })

  it('logs missing openHostPromptAdmission on standard goals service instead of pretending admission succeeded, while keeping custom admission hooks working', async () => {
    const built = createTestAgent('s-goal-probe')
    onTestFinished(() => built.ctx.fiber.dispose())
    const debugSpy = vi.spyOn(built.ctx.logger, 'debug').mockImplementation(() => {})
    const goalsKey: string = 'goals'
    built.ctx.provide(goalsKey, { get: () => undefined })

    const message = buildVoiceUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })

    expect(admitAndEnqueueVoiceMessage({
      hostCtx: built.ctx,
      agent: built.agent,
      sessionId: 's-goal-probe',
      message,
      onError: vi.fn(),
    })).toBe(true)
    expect(built.followup).toHaveBeenCalledTimes(1)
    expect(debugSpy).toHaveBeenCalledWith(
      '[avenlo-voice] goals service lacks openHostPromptAdmission; enqueueing voice message directly',
    )

    // Repeated calls on the same goals service do not spam duplicate warnings.
    expect(admitAndEnqueueVoiceMessage({
      hostCtx: built.ctx,
      agent: built.agent,
      sessionId: 's-goal-probe',
      message,
      onError: vi.fn(),
    })).toBe(true)
    expect(debugSpy).toHaveBeenCalledTimes(1)
  })

  it('throws ToolArgsError (HarnessError with INVALID_ARGS and self-correction hints) for invalid avenlo_voice_hangup arguments', async () => {
    const built = createTestAgent('voice-hangup-args-test')
    onTestFinished(() => built.ctx.fiber.dispose())
    const registered = new Map<string, { execute(args: unknown, exec: { agent: Agent }): Promise<{ result: string }> }>()
    const toolsKey: string = 'tools'
    built.ctx.provide(toolsKey, {
      register: (def: { name: string; execute(args: unknown, exec: { agent: Agent }): Promise<{ result: string }> }) => {
        registered.set(def.name, def)
        return () => { registered.delete(def.name) }
      },
    })

    const reqSpy = vi.fn()
    const dispose = registerVoiceHangupTool({
      agent: built.agent,
      isCallActive: () => true,
      requestHangup: reqSpy,
    })
    onTestFinished(dispose)

    const tool = registered.get(VOICE_HANGUP_TOOL_NAME)
    expect(tool).toBeDefined()

    const badPayloads: readonly unknown[] = [
      null,
      'farewell',
      ['farewell'],
      { unknown: true },
      { reason: 123 },
      { immediate: 'true' },
    ]
    for (const payload of badPayloads) {
      let caught: unknown
      try {
        await tool!.execute(payload, { agent: built.agent })
      } catch (error: unknown) {
        caught = error
      }
      expect(caught).toBeInstanceOf(ToolArgsError)
      expect(caught).toBeInstanceOf(HarnessError)
      const typed = caught as ToolArgsError
      expect(typed.name).toBe('ToolArgsError')
      expect(typed.code).toBe('INVALID_ARGS')
      expect(typed.violations.length).toBeGreaterThan(0)
      expect(typed.message).toContain('avenlo_voice_hangup')
    }
    expect(reqSpy).not.toHaveBeenCalled()
  })
})
