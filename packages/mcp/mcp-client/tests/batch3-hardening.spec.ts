import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { disposeToolGeneration, publicToolName, syncTools, type ToolBridgeOptions } from '../src/tools.ts'

const testSignal = new AbortController().signal

async function mountRegistry(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  return ctx
}

function makeMockClient(tools: { name: string; description?: string; inputSchema: Record<string, unknown> }[]) {
  return {
    listTools: vi.fn(async () => ({ tools, nextCursor: undefined })),
    callTool: vi.fn(async (req: { name: string; arguments: Record<string, unknown> }) => ({
      content: [{ type: 'text', text: JSON.stringify(req.arguments) }],
    })),
    getServerCapabilities: (): object => ({ tools: {} }),
  }
}

const baseOpts: ToolBridgeOptions = {
  registrationFailure: 'throw',
  serverName: 'gh',
  toolCallTimeoutMs: 12_000,
  readCacheTtlMs: 0,
}

describe('MCP batch 3 architecture hardening', () => {
  it('promotes deferred MCP tools to active declarations when matched via search_tools and cleans up cleanly', async () => {
    const ctx = await mountRegistry()
    const tools = [
      {
        name: 'create_issue',
        description: 'Create a GitHub issue',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
      },
      ...Array.from({ length: 9 }, (_, i) => ({
        name: `aux_tool_${i + 1}`,
        description: `Auxiliary utility ${i + 1}`,
        inputSchema: { type: 'object', properties: {} },
      })),
    ]
    const client = makeMockClient(tools)
    const disposers = await syncTools(client as never, ctx, baseOpts, new Map())

    const issuePublic = publicToolName('gh', 'create_issue')
    const searchPublic = publicToolName('gh', 'search_tools')
    expect(ctx.tools.schemas().find(s => s.name === issuePublic)?.deferLoading).toBe(true)
    expect(ctx.tools.get(issuePublic)?.timeoutMs).toBe(17_000)

    const res = await ctx.tools.execute({
      name: searchPublic,
      callId: ToolCallId('search-activate'),
      arguments: { query: 'create_issue', limit: 2 },
      signal: testSignal,
    })
    expect(res.isError).toBe(false)
    if (res.isError) throw new Error('expected search_tools success')
    const payload = res.value as { activated?: string[]; totalDeferred: number; matches: { name: string; deferred: boolean }[] }
    expect(payload.activated).toContain(issuePublic)
    expect(payload.matches[0]?.deferred).toBe(false)
    expect(ctx.tools.schemas().find(s => s.name === issuePublic)?.deferLoading).toBeUndefined()

    const invoke = await ctx.tools.execute({
      name: issuePublic,
      callId: ToolCallId('call-activated'),
      arguments: { title: 'Bug report' },
      signal: testSignal,
    })
    expect(invoke.isError).toBe(false)
    expect(client.callTool).toHaveBeenCalledWith(
      { name: 'create_issue', arguments: { title: 'Bug report' } },
      expect.anything(),
    )

    disposeToolGeneration(disposers)
    expect(ctx.tools.get(issuePublic)).toBeUndefined()
    expect(ctx.tools.get(searchPublic)).toBeUndefined()
  })

  it('rescues double-encoded JSON object strings and safely coerces arrays to empty objects', async () => {
    const ctx = await mountRegistry()
    const client = makeMockClient([
      { name: 'echo_args', inputSchema: { type: 'object', properties: { owner: { type: 'string' } } } },
    ])
    await syncTools(client as never, ctx, baseOpts, new Map())
    const pub = publicToolName('gh', 'echo_args')

    await ctx.tools.execute({
      name: pub,
      callId: ToolCallId('double-encoded'),
      arguments: '{"owner":"avenlo","count":2}',
      signal: testSignal,
    })
    expect(client.callTool).toHaveBeenLastCalledWith(
      { name: 'echo_args', arguments: { owner: 'avenlo', count: 2 } },
      expect.anything(),
    )

    await ctx.tools.execute({
      name: pub,
      callId: ToolCallId('array-args'),
      arguments: ['unexpected', 'array'],
      signal: testSignal,
    })
    expect(client.callTool).toHaveBeenLastCalledWith(
      { name: 'echo_args', arguments: {} },
      expect.anything(),
    )
  })
})
