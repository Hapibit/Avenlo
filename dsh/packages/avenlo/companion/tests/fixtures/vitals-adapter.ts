/** Deterministic test-only model over the shipped Loader profile; no real provider. */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { CompanionSnapshot, VitalsState } from '../../src/types.ts'
import { readKvSnapshot } from './sqlite-test-helpers.ts'

export const name = 'avenlo-vitals-test-adapter'
export const inject = ['llm', 'agents', 'agentLoop']
class Adapter extends LlmAdapter {
  private step = 0
  private initial: VitalsState | undefined
  private untouched: (string | undefined)[] | undefined
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 128000 } })
  }
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const runtime = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
    const text = runtime?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
    const projection = /<current_plugin_state>\n([\s\S]*?)\n<\/current_plugin_state>/u.exec(text)![1]!
    const entries = JSON.parse(projection) as { domain: string; scope: { kind: string }; value: CompanionSnapshot }[]
    const global = entries.find(row => row.domain === 'avenlo-companion')!
    assert.equal(global.scope.kind, 'global'); assert(global.value.vitals?.simulated)
    assert.equal('current' in global.value.vitals, false)
    assert(request.tools?.some(tool => tool.name === 'avenlo_companion_vitals'))
    const home = process.env.DSH_HOME
    assert(home)
    const dbPath = join(home, 'avenlo', 'avenlo-core.sqlite')
    const sameFiles = readKvSnapshot(dbPath, ['persona_base', 'mood'])
    const [vitalsRaw] = readKvSnapshot(dbPath, ['vitals'])
    assert(vitalsRaw)
    const persisted = (JSON.parse(vitalsRaw) as { vitals: VitalsState }).vitals
    if (this.step === 0) { this.initial = persisted; this.untouched = sameFiles }
    else assert.deepEqual(sameFiles, this.untouched)
    const initial = this.initial!
    if (this.step >= 1) assert(Math.abs(persisted.current.hunger - Math.max(0, initial.current.hunger - 0.22)) < 1e-6)
    if (this.step >= 2) assert(Math.abs(persisted.current.thirst - Math.max(0, initial.current.thirst - 0.55)) < 1e-6)
    if (this.step >= 3) assert(Math.abs(persisted.current.sleepiness - Math.max(0, initial.current.sleepiness - 0.35)) < 1e-6)
    const step = this.step++
    if (step < 3) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(`loader-vitals-${step}`), name: 'avenlo_companion_vitals', arguments: JSON.stringify({ event: ['ate', 'drank', 'slept'][step] }) } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    assert.equal(step, 3)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'AVENLO_VITALS_LOADER_OK' } }
    if (process.env.AVENLO_VITALS_TEST_FAIL_AFTER_OUTPUT === '1') throw new Error('synthetic failure after marker')
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
export async function apply(ctx: Context): Promise<void> {
  const now = new Date(2026, 10, 12, 10).getTime(), original = Date.now
  Date.now = () => now
  ctx.effect(() => () => { Date.now = original })
  ctx.llm.registerAdapter(['avenlo-vitals-test'], new Adapter())
  const handle = await ctx.agents.create({
    sessionId: SessionId('main'),
    agentOptions: { provider: 'avenlo-vitals-test', model: 'avenlo-vitals-test' },
    meta: { agentPreset: 'chat', cwd: process.cwd() },
  })
  ctx.effect(() => () => handle.dispose())
}
