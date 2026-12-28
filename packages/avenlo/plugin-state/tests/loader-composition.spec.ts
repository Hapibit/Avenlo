import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { ModuleLoaderV2 } from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import LlmRuntime, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import Tools from '@deepseek-ai/dsh-tools'
import PluginState from '../src/index.ts'

class Adapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it('loads real kernel services through YAML and reprojects after the writer fiber unloads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-state-loader-'))
  const ctx = new Context()
  try {
    const names = [
      'plugin-state',
      'test-writer',
      'llm',
      'session-data',
      'session-store',
      'session-projection',
      'system-prompt',
      'tools',
      'tool-registry-native',
      'agent',
      'agent-loop',
    ]
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, names.map(name => `- name: '${name}'`).join('\n') + '\n')
    ctx.baseUrl = pathToFileURL(root).href + '/'
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['plugin-state', PluginState],
      ['llm', LlmRuntime],
      ['session-data', MemorySessionDataService],
      ['session-store', SessionStore],
      ['session-projection', SessionProjectionRegistry],
      ['system-prompt', SystemPrompt],
      ['tools', Tools],
      ['tool-registry-native', NativeToolRegistry],
      ['agent', AgentRegistry],
      ['agent-loop', AgentLoop],
      ['test-writer', { inject: ['pluginState'], apply(owner: Context) {
        owner.pluginState.register('alpha').write({ current: 'from-loader' })
      } }],
    ])
    const internal: ModuleLoaderV2 = {
      version: 'v2',
      get loadCache(): never { throw new Error('fixture does not use loadCache') },
      async import(name: string) {
        if (!modules.has(name)) throw new Error(`unexpected Loader import: ${name}`)
        return modules.get(name)
      },
      register() { throw new Error('fixture does not register hooks') },
      async getOrCreateModuleJob() { throw new Error('fixture does not create module jobs') },
      resolveSync() { throw new Error('fixture does not resolve modules') },
      async load() { throw new Error('fixture does not load sources') },
    }
    ctx.loader.internal = internal
    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await ctx.loader.await()
    expect([...ctx.loader.entries()].filter(entry => entry.fiber === undefined && !entry.disabled)).toEqual([])
    const adapter = new Adapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const { agent } = await ctx.agents.create({
      sessionId: SessionId('loader-session'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const send = async () => {
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
      await agent.whenIdle()
    }
    await send()
    const request = adapter.requests[0]!
    expect(request.messages.some(message => message.role === 'user' && message.source?.kind === 'runtime-context'
      && JSON.stringify(message.content).includes('from-loader'))).toBe(true)
    const system = request.messages.find(message => message.role === 'system')
    expect(JSON.stringify(system)).not.toContain('from-loader')
    const writer = [...ctx.loader.entries()].find(entry => entry.options.name === 'test-writer')?.fiber
    expect(writer).toBeDefined()
    await writer!.dispose()
    await send()
    const last = adapter.requests[1]!.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
    expect(JSON.stringify(last)).not.toContain('from-loader')
  } finally {
    await ctx.fiber.dispose()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'dsh-state-loader-')) throw new Error('unexpected test cleanup path')
    await rm(root, { recursive: true, force: true })
  }
})
