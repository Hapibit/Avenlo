/**
 * Dual-source CJK token estimation consistency tests verifying that `dsh-llm`
 * (`estimateRequestInputTokens` / output-cap fitting) and `dsh-token-meter`
 * (`TokenMeter.measure`, `estimateMessage`, `estimateToolsTokens`, and
 * `contextBreakdown`) agree within < 5% (0% exact parity) across English,
 * Chinese, Kana/Hangul, and mixed CJK/code/tool-schema payloads.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { Message, ToolSchema } from '@deepseek-ai/dsh-llm'
import { estimateRequestInputTokens } from '@deepseek-ai/dsh-llm/message'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore, { canonicalHeader } from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { estimateMessage, estimateToolsTokens } from '../src/estimate.ts'

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

const MIXED_TOOLS: ToolSchema[] = [
  {
    name: 'search_memory',
    description: '检索长期记忆并返回相关中文或英文片段（支持混合查询）。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '查询关键词 / search keyword' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['query'],
    },
  },
  {
    name: 'run_diagnostics',
    description: 'Execute TypeScript & Vitest diagnostics for packages/llm.',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string' },
      },
    },
  },
]

interface CorpusCase {
  readonly name: string
  readonly system: string
  readonly messages: readonly Message[]
  readonly tools?: readonly ToolSchema[]
}

const CORPUS: readonly CorpusCase[] = [
  {
    name: 'pure English prompt',
    system: '  You are a concise engineering assistant. Answer directly with exact code references.  ',
    messages: [
      createUserMessage({
        content: [{ type: 'text', text: 'Explain how bounded LRU eviction prevents unbounded memory growth across turns.' }],
        source: { kind: 'user' },
      }),
      createAssistantMessage({
        content: [
          { type: 'reasoning', text: 'Check byte budget and entry count eviction order.' },
          { type: 'text', text: 'Deleting and re-inserting on hit keeps Map iteration ordered from LRU to MRU.' },
        ],
        source: { provider: 'mock', model: 'mock-model' },
      }),
    ],
  },
  {
    name: 'pure Chinese prompt with fullwidth punctuation',
    system: '\n  你是一个严谨的系统架构师，请使用简体中文回答并给出清晰结论。  \n',
    messages: [
      createUserMessage({
        content: [{ type: 'text', text: '请分析中英文混合提示词在按四字符估算时的偏差，并说明为什么需要统一估算器。' }],
        source: { kind: 'user' },
      }),
      createAssistantMessage({
        content: [
          { type: 'reasoning', text: '中文单字通常接近一个 token，若按四个字符折算会低估四倍。' },
          { type: 'text', text: '统一单一真相源后，输出上限裁剪与上下文计量将完全一致，避免长中文对话触发超窗报错。' },
        ],
        source: { provider: 'mock', model: 'mock-model' },
      }),
    ],
  },
  {
    name: 'Japanese Kana and Korean Hangul prompt',
    system: '日本語と韓国語のトークン推定を確認します。한국어 프롬프트도 정확하게 계산합니다.',
    messages: [
      createUserMessage({
        content: [{ type: 'text', text: 'こんにちは世界！안녕하세요 세계！カタカナとひらがな。' }],
        source: { kind: 'user' },
      }),
    ],
  },
  {
    name: 'mixed CJK, English, TypeScript code, tool calls, and tool schemas',
    system: '  默认使用简洁中文交流；保持 `estimateRequestInputTokens` 与 `TokenMeter` 零分歧。  ',
    messages: [
      createUserMessage({
        content: [{
          type: 'text',
          text: [
            '请审查下面这段 TypeScript 函数：',
            '```ts',
            'export function fit(room: number, max: number): number {',
            '  return Math.min(max, Math.floor(room - Math.min(32_768, room / 4)))',
            '}',
            '```',
            '同时查询记忆中关于“视觉缓存与上下文窗口”的记录。',
          ].join('\n'),
        }],
        source: { kind: 'user' },
      }),
      createAssistantMessage({
        content: [
          { type: 'reasoning', text: '先调用 search_memory 检索相关历史，再结合代码分析。' },
          {
            type: 'tool-call',
            id: brandString<ToolCallId>('call_cjk_1'),
            name: 'search_memory',
            arguments: JSON.stringify({ query: '视觉缓存 Base64 LRU 64MiB', limit: 5 }),
          },
        ],
        source: { provider: 'mock', model: 'mock-model' },
      }),
      createToolResultMessage({
        callId: brandString<ToolCallId>('call_cjk_1'),
        content: [{ type: 'text', text: '{"hits":[{"title":"图片编码缓存","summary":"共享64MiB上限与NUL分隔键"}]}' }],
        isError: false,
      }),
    ],
    tools: MIXED_TOOLS,
  },
]

describe('CJK dual-source token estimator consistency (dsh-llm vs dsh-token-meter)', () => {
  it.each(CORPUS)('agrees with 0%% (< 5%%) divergence on $name', async ({ name, system, messages, tools }) => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)

    const session = await createLiveSession(ctx, { id: brandString<SessionId>(`cjk-consistency-${name}`) })
    const systemMessage = createSystemMessage(system)
    session.append('system/message', { turn: 1, step: 1, message: systemMessage }, { surfaceOp: 'append' })

    const header = canonicalHeader({
      config: { provider: 'mock', model: 'mock-model' },
      ...tools === undefined ? {} : { tools: [...tools] },
    })
    session.append('request/header', { header, reason: 'initial' })

    for (const message of messages) {
      if (message.role === 'user') {
        session.append('user/message', message, { surfaceOp: 'append' })
      } else if (message.role === 'assistant') {
        session.append('step/start', { turn: 1, step: 1 })
        session.append('assistant/message', { stream: [], turn: 1, step: 1, message }, { surfaceOp: 'append' })
        session.append('step/end', { turn: 1, step: 1 })
      } else if (message.role === 'tool') {
        session.append('tool/result', { turn: 1, step: 1, message }, { surfaceOp: 'append' })
      }
    }

    // 1. dsh-llm output-cap estimate using options.system (with raw whitespace) + messages + tools
    const llmWithOptionSystem = estimateRequestInputTokens({
      system,
      messages: [...messages],
      ...tools === undefined ? {} : { tools: [...tools] },
    })
    // 2. dsh-llm output-cap estimate using system-role message in history + tools
    const llmWithSystemMessage = estimateRequestInputTokens({
      messages: [systemMessage, ...messages],
      ...tools === undefined ? {} : { tools: [...tools] },
    })
    // 3. dsh-token-meter live session measurement
    const meterTotal = ctx.tokenMeter.measure(session).totalTokens
    // 4. dsh-token-meter pure estimateMessage + estimateToolsTokens sum
    const pureMeterTotal = estimateMessage(systemMessage)
      + messages.reduce((sum, message) => sum + estimateMessage(message), 0)
      + estimateToolsTokens(header)
    // 5. contextBreakdown projection total
    const breakdown = ctx.sessionProjections.getProjections(session).values.contextBreakdown!
    const breakdownTotal = breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens

    expect(llmWithOptionSystem).toBe(meterTotal)
    expect(llmWithSystemMessage).toBe(meterTotal)
    expect(pureMeterTotal).toBe(meterTotal)
    expect(breakdownTotal).toBe(meterTotal)

    const divergence = Math.abs(llmWithOptionSystem - meterTotal) / Math.max(1, meterTotal)
    expect(divergence).toBeLessThan(0.05)
  })
})
