import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import * as companion from '../src/index.ts'

class Adapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  configure = false
  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    if (this.configure) {
      this.configure = false
      const calls = [
        { name: 'avenlo_companion_profile_set', arguments: JSON.stringify({ name: '一起探索的小鱼', description: '保持 {{literal}} 原样，尊重用户选择。' }) },
        { name: 'avenlo_companion_mood', arguments: JSON.stringify({ label: '专注', energy_delta: 0.3, reason: '本会话的当前模拟姿态' }) },
      ]
      for (const [index, call] of calls.entries()) {
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(`companion-${index}`), ...call } }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
function currentText(request: GenerateOptions): string {
  return JSON.stringify(request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')?.content ?? [])
}

it('loads the same persona with distinct Session mood, exposes only its own domain and cleans it on unload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-loop-'))
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(teaching)
    const provider = await ctx.plugin(companion)
    const adapter = new Adapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const first = await loop.create(SessionId('s1'), { provider: 'mock', model: 'mock' })
    const second = await loop.create(SessionId('s2'), { provider: 'mock', model: 'mock' })
    const send = async (agent: typeof first) => {
      agent.followup(createUserMessage({ content: [{ type: 'text', text: '按本次要求调整搭子设定。' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
    }
    adapter.configure = true
    await send(first)
    expect(currentText(adapter.requests.at(-1)!)).toContain('一起探索的小鱼')
    expect(currentText(adapter.requests.at(-1)!)).toContain('专注')
    expect(currentText(adapter.requests.at(-1)!)).toContain('{{literal}}')
    await send(second)
    expect(currentText(adapter.requests.at(-1)!)).toContain('一起探索的小鱼')
    expect(currentText(adapter.requests.at(-1)!)).not.toContain('专注')
    expect(currentText(adapter.requests.at(-1)!)).toContain('s2')
    const runtime = adapter.requests.at(-1)!.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
    const text = runtime?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
    const json = /<current_plugin_state>\n([\s\S]*?)\n<\/current_plugin_state>/.exec(text)?.[1]
    expect(json).toBeDefined()
    const plane = JSON.parse(json!)
    expect(plane[0]).toMatchInlineSnapshot({ value: { mood: { updatedAt: expect.any(Number) } } }, `
      {
        "domain": "avenlo-companion",
        "scope": {
          "id": "s2",
          "kind": "session",
        },
        "value": {
          "growth": [],
          "growthPolicy": "可编辑、可撤销的模拟成长附录，低于基础人设；不是用户事实或真实共同经历。",
          "mood": {
            "current": {
              "calm": 0.5,
              "energy": 0.5,
              "warmth": 0.3,
            },
            "label": "平静",
            "reason": "当前模拟状态，非用户情绪推断",
            "simulated": true,
            "updatedAt": Any<Number>,
          },
          "persona": {
            "description": "保持 {{literal}} 原样，尊重用户选择。",
            "name": "一起探索的小鱼",
            "style": {
              "action": 0,
              "custom": "",
              "cute": 0,
              "filler": false,
              "length": "normal",
              "sass": 0,
              "selfMock": false,
              "swearLevel": "off",
              "swearWords": [],
            },
          },
        },
      }
    `)
    const system = JSON.stringify(adapter.requests.at(-1)!.messages.filter(message => message.role === 'system'))
    expect(system).not.toContain('一起探索的小鱼')
    expect(system).toContain(teaching.TEACHING_POLICY_TEXT.split('\n')[1]!)
    expect(first.ctx.tools.get('avenlo_companion_mood', first)).toBeDefined()
    await provider.dispose()
    expect(first.ctx.tools.get('avenlo_companion_mood', first)).toBeUndefined()
    await send(first)
    expect(currentText(adapter.requests.at(-1)!)).not.toContain('avenlo-companion')
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-companion-loop-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})
