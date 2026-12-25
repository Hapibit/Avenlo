import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { formatExactDeferredActivationMessage } from '../src/tool-call-diagnostics.ts'
import AvenloToolDeferralService, { detectPlainLanguageToolPrewarm } from '../src/tool-deferral.ts'

class NoopAdapter extends LlmAdapter {
  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const okOutput = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } } as const,
  render: () => [{ type: 'text' as const, text: 'ok' }],
}

describe('Carbon-Fix Worker A explain/deferral regressions', () => {
  it('prewarms expanded Pet, Skill, KB, Schedule, QQ, and Companion persona rules accurately', () => {
    expect(detectPlainLanguageToolPrewarm('让桌宠停下休息')).toEqual(
      expect.arrayContaining(['avenlo_pet_stop', 'avenlo_pet_grow']),
    )
    expect(detectPlainLanguageToolPrewarm('保存这个桌面技能方便以后用')).toContain('avenlo_observe_save_skill')
    expect(detectPlainLanguageToolPrewarm('帮我看看这份论文里的核心结论')).toEqual(
      expect.arrayContaining(['avenlo_kb_outline', 'avenlo_kb_search', 'avenlo_kb_read']),
    )
    expect(detectPlainLanguageToolPrewarm('Check the uploaded slides for Q3 targets')).toEqual(
      expect.arrayContaining(['avenlo_kb_outline', 'avenlo_kb_search', 'avenlo_kb_read']),
    )
    expect(detectPlainLanguageToolPrewarm('帮我同步一下知识库索引')).toEqual(
      expect.arrayContaining(['avenlo_kb_sync', 'avenlo_kb_status']),
    )
    expect(detectPlainLanguageToolPrewarm('把明天的提醒取消掉')).toEqual(
      expect.arrayContaining(['schedule_list', 'schedule_update', 'schedule_delete']),
    )
    expect(detectPlainLanguageToolPrewarm('在QQ给老王留言说晚点到')).toEqual(
      expect.arrayContaining(['avenlo_qq_send', 'avenlo_qq_list_contacts']),
    )
    expect(detectPlainLanguageToolPrewarm('给QQ邮箱发邮件确认')).not.toContain('avenlo_qq_send')
    expect(detectPlainLanguageToolPrewarm('以后叫我老板')).toEqual(
      expect.arrayContaining(['avenlo_companion_profile_set', 'avenlo_companion_get', 'avenlo_companion_posture']),
    )
    expect(detectPlainLanguageToolPrewarm('说话别太啰嗦')).toEqual(
      expect.arrayContaining(['avenlo_companion_profile_set', 'avenlo_companion_get', 'avenlo_companion_posture']),
    )
    expect(detectPlainLanguageToolPrewarm('老板叫我改这个React组件')).not.toContain('avenlo_companion_profile_set')
  })

  it('suppresses false missing-required preflight warnings for camelCase->snake_case aliases while flagging real errors', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'expected_hash'],
      properties: {
        path: { type: 'string' },
        expected_hash: { type: 'string' },
      },
    }
    const aliased = formatExactDeferredActivationMessage({
      name: 'avenlo_graph_patch',
      description: 'Patch graph',
      parameters: schema,
      rawArgs: { path: 'a.graph.json', expectedHash: 'abc123' },
      ptcMode: false,
    })
    expect(aliased).not.toContain('Preflight argument check')
    expect(aliased).not.toContain('missing required property')

    const conflict = formatExactDeferredActivationMessage({
      name: 'avenlo_graph_patch',
      description: 'Patch graph',
      parameters: schema,
      rawArgs: { path: 'a.graph.json', expected_hash: 'a', expectedHash: 'b' },
      ptcMode: false,
    })
    expect(conflict).toContain('Preflight argument check')

    const wrongType = formatExactDeferredActivationMessage({
      name: 'avenlo_graph_patch',
      description: 'Patch graph',
      parameters: schema,
      rawArgs: { path: 'a.graph.json', expectedHash: 42 },
      ptcMode: false,
    })
    expect(wrongType).toContain('Preflight argument check')
  })

  it('registers a static avenlo_tools_search discovery section only when tool deferral is enabled', async () => {
    const ctxOff = new Context()
    await mountAgentLoopTestDependencies(ctxOff, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    ctxOff.llm.registerAdapter(['mock'], new NoopAdapter())
    await ctxOff.plugin(AvenloToolDeferralService, { enabled: false })
    const loopOff = await mountAgentLoopTestHarness(ctxOff)
    const agentOff = await loopOff.create(SessionId('deferral-sec-off'), { provider: 'mock', model: 'mock' })
    const offPrompt = renderPrompt(await ctxOff.systemPrompt.assemble({ scope: agentOff, agent: agentOff }))
    expect(offPrompt).not.toContain('avenlo_tools_search')
    await ctxOff.fiber.dispose()

    const ctxOn = new Context()
    await mountAgentLoopTestDependencies(ctxOn, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    ctxOn.llm.registerAdapter(['mock'], new NoopAdapter())
    await ctxOn.plugin(AvenloToolDeferralService, { enabled: true })
    const loopOn = await mountAgentLoopTestHarness(ctxOn)
    const agentOn = await loopOn.create(SessionId('deferral-sec-on'), { provider: 'mock', model: 'mock' })
    ctxOn.get('avenloToolDeferral')!.registerAgentTool(agentOn, defineTool({
      name: 'avenlo_companion_mood',
      description: 'Mood tool',
      parameters: {},
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    }), { category: 'companion' })
    const onPrompt = renderPrompt(await ctxOn.systemPrompt.assemble({ scope: agentOn, agent: agentOn }))
    expect(onPrompt).toContain('avenlo_tools_search')
    await ctxOn.fiber.dispose()
  })
})
