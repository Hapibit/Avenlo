import { afterEach, describe, expect, it } from 'vitest'
import type { AssistantMessageEvent, Model, ToolCall } from '@earendil-works/pi-ai'
import { stream as streamAnthropic } from '@earendil-works/pi-ai/api/anthropic-messages'
import { stream as streamCompletions } from '@earendil-works/pi-ai/api/openai-completions'
import { stream as streamResponses } from '@earendil-works/pi-ai/api/openai-responses'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { toStreamChunks } from '../src/stream.ts'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { anthropicFrame as frame, anthropicMessageStart, closeMockServers, mockServer } from './mock-server.ts'

afterEach(closeMockServers)

/** A write call whose arguments arrive in many small deltas. */
const args = { file_path: 'notes.md', content: 'x'.repeat(2048) }
const argsJson = JSON.stringify(args)
const fragments = argsJson.match(/.{1,7}/gs) ?? []

function model<A extends 'anthropic-messages' | 'openai-completions' | 'openai-responses'>(api: A, baseUrl: string): Model<A> {
  return {
    id: 'm', name: 'm', api, provider: 'test', baseUrl, reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024,
  }
}

/** The arguments each `toolcall_delta` partial carries, and the finalized arguments. */
async function collect(events: AsyncIterable<AssistantMessageEvent>): Promise<{ partials: unknown[]; final: unknown }> {
  const partials: unknown[] = []
  let final: unknown
  for await (const event of events) {
    if (event.type === 'toolcall_delta' && event.delta.length > 0) {
      const block = event.partial.content[event.contentIndex]
      partials.push(block?.type === 'toolCall' ? block.arguments : undefined)
    } else if (event.type === 'toolcall_end') {
      final = event.toolCall.arguments
    } else if (event.type === 'error') {
      throw new Error(event.error.errorMessage)
    }
  }
  return { partials, final }
}

const context = normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 0 }] })

describe('streamed tool-call arguments (patched pi-ai)', () => {
  it('preserves an empty Responses message after parallel tool calls with its replay metadata', async () => {
    const calls = [0, 1, 2].map(index => ({ type: 'function_call', call_id: `call_${index}`, id: `item_${index}`, name: 'read', arguments: '{}' }))
    const empty = { type: 'message', id: 'message_empty', role: 'assistant', content: [{ type: 'output_text', text: '', annotations: [] }] }
    const server = await mockServer([{ events: [
      '{"type":"response.created","response":{"id":"response_empty_text"}}',
      ...[...calls, empty].flatMap((item, output_index) => [
        JSON.stringify({ type: 'response.output_item.added', output_index, item }),
        JSON.stringify({ type: 'response.output_item.done', output_index, item }),
      ]),
      JSON.stringify({ type: 'response.completed', response: {
        id: 'response_empty_text', status: 'completed', output: [...calls, empty], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
      } }),
    ] }])
    const assembler = new BlockAssembler()
    for await (const chunk of toStreamChunks(streamResponses(model('openai-responses', server.url), context, { apiKey: 'test-key' }))) {
      assembler.push(chunk)
    }
    expect(assembler.blocks()).toEqual([
      ...calls.map(call => ({ type: 'tool-call', id: `${call.call_id}|${call.id}`, name: 'read', arguments: '{}' })),
      { type: 'text', text: '' },
    ])
    expect(assembler.replayState?.blocks).toEqual([
      ...calls.map(() => ({ type: 'tool-call' })),
      { type: 'text', textSignature: JSON.stringify({ v: 1, id: 'message_empty' }) },
    ])
    expect(assembler.finish).toEqual({ kind: 'tool-calls' })
    expect(server.requests).toHaveLength(1)
  })

  it('openai-completions parses arguments once, at the end of the call', async () => {
    const server = await mockServer([{ events: [
      JSON.stringify({ choices: [{
        delta: {
          role: 'assistant',
          tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write', arguments: '' } }],
        },
        index: 0, finish_reason: null,
      }] }),
      ...fragments.map(fragment => JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: fragment } }] }, index: 0, finish_reason: null }],
      })),
      '{"choices":[{"delta":{},"index":0,"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
      '[DONE]',
    ] }])
    const events = streamCompletions(model('openai-completions', server.url), context, { apiKey: 'test-key' })
    const { partials, final } = await collect(events)
    expect(partials).toHaveLength(fragments.length)
    expect(partials.every(partial => JSON.stringify(partial) === '{}')).toBe(true)
    expect(final).toEqual(args)
  })

  it('anthropic-messages parses arguments once, at the end of the call', async () => {
    const server = await mockServer([{ events: [
      anthropicMessageStart,
      frame({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'write', input: {} } }),
      ...fragments.map(fragment => frame({
        type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: fragment },
      })),
      frame({ type: 'content_block_stop', index: 0 }),
      frame({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } }),
      frame({ type: 'message_stop' }),
    ] }])
    const events = streamAnthropic(model('anthropic-messages', server.url), context, { apiKey: 'test-key' })
    const { partials, final } = await collect(events)
    expect(partials).toHaveLength(fragments.length)
    expect(partials.every(partial => JSON.stringify(partial) === '{}')).toBe(true)
    expect(final).toEqual(args)
  })

  it('openai-responses parses arguments once, at the end of the call', async () => {
    const item = { type: 'function_call', call_id: 'call_1', id: 'fc_1', name: 'write' }
    const server = await mockServer([{ events: [
      '{"type":"response.created","response":{"id":"resp_1"}}',
      JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } }),
      ...fragments.map(fragment => JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 0, delta: fragment })),
      JSON.stringify({ type: 'response.function_call_arguments.done', output_index: 0, arguments: argsJson }),
      JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { ...item, arguments: argsJson } }),
      JSON.stringify({ type: 'response.completed', response: {
        id: 'resp_1', status: 'completed', output: [], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
      } }),
    ] }])
    const events = streamResponses(model('openai-responses', server.url), context, { apiKey: 'test-key' })
    const { partials, final } = await collect(events)
    expect(partials).toHaveLength(fragments.length)
    expect(partials.every(partial => JSON.stringify(partial) === '{}')).toBe(true)
    expect(final).toEqual(args)
  })
})

describe('toStreamChunks malformed and non-object tool argument fidelity', () => {
  const zeroUsage = {
    input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }

  function makeToolCallMessage(id: string, name: string, parsedArgs: ToolCall['arguments']) {
    return {
      role: 'assistant' as const,
      content: [{ type: 'toolCall' as const, id, name, arguments: parsedArgs }],
      api: 'openai-completions' as const,
      provider: 'test',
      model: 'm',
      usage: zeroUsage,
      stopReason: 'toolUse' as const,
      timestamp: 0,
    }
  }

  async function runToolStream(options: {
    id: string
    name: string
    deltas?: readonly string[]
    parsedArgs: ToolCall['arguments']
  }): Promise<string> {
    const partial = makeToolCallMessage(options.id, options.name, {})
    const finalMessage = makeToolCallMessage(options.id, options.name, options.parsedArgs)
    async function* events(): AsyncGenerator<AssistantMessageEvent> {
      yield { type: 'start', partial }
      yield { type: 'toolcall_start', contentIndex: 0, partial }
      for (const delta of options.deltas ?? []) {
        yield { type: 'toolcall_delta', contentIndex: 0, delta, partial }
      }
      yield {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', id: options.id, name: options.name, arguments: options.parsedArgs },
        partial: finalMessage,
      }
      yield { type: 'done', reason: 'toolUse', message: finalMessage }
    }

    const assembler = new BlockAssembler()
    for await (const chunk of toStreamChunks(events())) {
      assembler.push(chunk)
    }
    const block = assembler.blocks()[0]
    if (block?.type !== 'tool-call') throw new Error('expected tool-call block')
    return block.arguments
  }

  it('serializes valid streamed JSON objects via parsed arguments', async () => {
    const raw = await runToolStream({
      id: 'tc-valid',
      name: 'avenlo_memory_search',
      deltas: ['{"query":', '"coffee"}'],
      parsedArgs: { query: 'coffee' },
    })
    expect(raw).toBe('{"query":"coffee"}')
  })

  it('keeps standard 0-arg tools as "{}" when no deltas or only empty/whitespace deltas arrive', async () => {
    const noDelta = await runToolStream({
      id: 'tc-no-delta',
      name: 'avenlo_pet_stop',
      parsedArgs: {},
    })
    expect(noDelta).toBe('{}')

    const emptyDelta = await runToolStream({
      id: 'tc-empty-delta',
      name: 'avenlo_pet_stop',
      deltas: ['', '   '],
      parsedArgs: {},
    })
    expect(emptyDelta).toBe('{}')
  })

  it('preserves raw truncated, syntax-corrupted, and non-object JSON verbatim instead of coercing to "{}"', async () => {
    const truncated = await runToolStream({
      id: 'tc-trunc',
      name: 'avenlo_memory_search',
      deltas: ['{"query":', '"foo'],
      parsedArgs: { query: 'foo' },
    })
    expect(truncated).toBe('{"query":"foo')

    const malformed = await runToolStream({
      id: 'tc-bad',
      name: 'avenlo_pet_stop',
      deltas: ['{bad'],
      parsedArgs: {},
    })
    expect(malformed).toBe('{bad')

    const arrayJson = await runToolStream({
      id: 'tc-arr',
      name: 'avenlo_memory_search',
      deltas: ['[1,', '2]'],
      parsedArgs: {},
    })
    expect(arrayJson).toBe('[1,2]')

    const nullJson = await runToolStream({
      id: 'tc-null',
      name: 'avenlo_pet_stop',
      deltas: ['null'],
      parsedArgs: {},
    })
    expect(nullJson).toBe('null')
  })
})
