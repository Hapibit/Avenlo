/**
 * Opt Round 7 benchmark suite: Tool execution layer (`fileOperation` list/edit),
 * large-repo search (`parseGrepMatches` / `retainGrepMatches` / `sampleAcrossTopLevel`),
 * MCP `syncTools` (schema compaction + Ajv output validation + snapshot digest),
 * and QQ OneBot client / codec / turn-queue / coalescer / voice-queue throughput.
 *
 * @module scripts/bench-avenlo-opt-r7
 */

import * as nodeFs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as nodePath from 'node:path'
import { performance } from 'node:perf_hooks'
import { Context } from '@deepseek-ai/cordis'
import { fileOperation, type FileOperationEnv } from '../packages/util/file-operations/src/index.ts'
import { sampleAcrossTopLevel } from '../packages/fs/tool-fs-search/src/glob.ts'
import { parseGrepMatches } from '../packages/fs/tool-fs-search/src/grep.ts'
import { retainGrepMatches, type GrepMatch } from '../packages/fs/tool-fs-search/src/search-core.ts'
import { syncTools, type FrozenToolSnapshot, type ToolDisposers } from '../packages/mcp/mcp-client/src/tools.ts'
import type { McpToolRegistrar } from '../packages/mcp/mcp-client/src/status.ts'
import { isNearDuplicateGroupReply } from '../packages/avenlo/qq/src/group-coalescer.ts'
import { QqOneBotClient, type WebSocketLike } from '../packages/avenlo/qq/src/onebot-client.ts'
import { ScopeTurnQueue } from '../packages/avenlo/qq/src/scope-turn-queue.ts'
import { createQqVoiceQueue } from '../packages/avenlo/qq/src/voice-queue.ts'
import type { MetricSummary } from './bench-avenlo-opt.ts'

type SyncToolsClient = Parameters<typeof syncTools>[0]
type McpListedTool = Awaited<ReturnType<SyncToolsClient['listTools']>>['tools'][number]

type SummarizeFn = (
  name: string,
  unit: MetricSummary['unit'],
  values: readonly number[],
  note?: string,
) => MetricSummary

function buildFakeRgJsonOutput(fileCount: number, matchesPerFile: number): string {
  const lines: string[] = []
  for (let f = 0; f < fileCount; f += 1) {
    const filePath = `packages/module-${String(f % 40)}/src/component-${String(f)}.ts`
    lines.push(JSON.stringify({ type: 'begin', data: { path: { text: filePath } } }))
    for (let m = 0; m < matchesPerFile; m += 1) {
      const lineNumber = (m + 1) * 7
      lines.push(JSON.stringify({
        type: 'match',
        data: {
          path: { text: filePath },
          lines: { text: `  const result_${String(m)} = computeSearchMetric(input, ${String(lineNumber)})\r\n` },
          line_number: lineNumber,
        },
      }))
    }
    lines.push(JSON.stringify({ type: 'end', data: { path: { text: filePath }, stats: { matched_lines: matchesPerFile } } }))
  }
  lines.push(JSON.stringify({ type: 'summary', data: { stats: { matched_lines: fileCount * matchesPerFile } } }))
  return `${lines.join('\n')}\n`
}

function buildFlatGrepMatches(count: number): GrepMatch[] {
  const out: GrepMatch[] = []
  for (let i = 0; i < count; i += 1) {
    out.push({
      path: `packages/avenlo/mod-${String(i % 64)}/src/file-${String(i % 200)}.ts`,
      lineNumber: (i % 500) + 1,
      line: `export function handler_${String(i)}(ctx: Context, payload: Readonly<Record<string, unknown>>): Promise<void> {`,
    })
  }
  return out
}

function buildContextGrepMatches(matchGroups: number): GrepMatch[] {
  const out: GrepMatch[] = []
  for (let g = 0; g < matchGroups; g += 1) {
    const path = `packages/core/pkg-${String(g % 50)}/src/item-${String(g)}.ts`
    const baseLine = (g % 30) * 15 + 10
    for (let offset = -2; offset <= 2; offset += 1) {
      if (offset === 0) {
        out.push({ path, lineNumber: baseLine, line: `  const target = runMatchedOperation(ctx, ${String(g)})` })
      } else {
        out.push({ path, lineNumber: baseLine + offset, line: `  // surrounding context line ${String(offset)}`, isContext: true })
      }
    }
  }
  return out
}

function buildGlobPaths(count: number): string[] {
  const out: string[] = []
  for (let i = 0; i < count; i += 1) {
    const top = `packages/area-${String(i % 25)}`
    out.push(`${top}/sub-${String(i % 12)}/file-${String(i)}.ts`)
  }
  return out
}

function buildMcpFixtureTools(count: number): McpListedTool[] {
  const tools: McpListedTool[] = []
  for (let i = 0; i < count; i += 1) {
    tools.push({
      name: `repo_query_tool_${String(i)}`,
      description: `Execute structured query operation #${String(i)} against repository index`,
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $id: `https://example.invalid/tools/${String(i)}`,
        $comment: 'Generated metadata comment stripped by compaction',
        type: 'object',
        additionalProperties: false,
        required: ['query', 'scope'],
        properties: {
          query: {
            type: 'string',
            title: 'Query',
            description: '  Search query expression  ',
            examples: ['foo', 'bar'],
            deprecated: false,
          },
          scope: {
            type: 'object',
            title: 'Scope',
            additionalProperties: false,
            properties: {
              root: { type: 'string', title: 'Root', description: '   ' },
              maxDepth: { type: 'integer', title: 'Max Depth', minimum: 1, maximum: 20, deprecated: false },
              tags: {
                type: 'array',
                title: 'Tags',
                items: { type: 'string', minLength: 1, $comment: 'tag item' },
              },
            },
          },
          mode: {
            type: 'string',
            enum: ['fast', 'exact', 'semantic'],
            title: 'Mode',
            deprecated: false,
          },
        },
      },
      outputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'items'],
        properties: {
          ok: { type: 'boolean' },
          total: { type: 'integer', minimum: 0 },
          items: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'score'],
              properties: {
                id: { type: 'string' },
                score: { type: 'number' },
                excerpt: { type: 'string' },
              },
            },
          },
        },
      },
    })
  }
  return tools
}

class MemoryBenchWebSocket implements WebSocketLike {
  readyState = 1
  #onMessage?: (data: Buffer | string) => void

  send(data: string): void {
    const parsed = JSON.parse(data) as { echo?: string; action?: string }
    if (typeof parsed.echo === 'string') {
      const reply = JSON.stringify({
        status: 'ok',
        retcode: 0,
        echo: parsed.echo,
        data: { message_id: 900_001 },
      })
      queueMicrotask(() => {
        this.#onMessage?.(reply)
      })
    }
  }

  close(): void {
    this.readyState = 3
  }

  on(event: 'open', listener: () => void): void
  on(event: 'close', listener: (code?: number, reason?: Buffer | string) => void): void
  on(event: 'message', listener: (data: Buffer | string) => void): void
  on(event: 'error', listener: (err: Error) => void): void
  on(
    event: 'open' | 'close' | 'message' | 'error',
    listener:
      | (() => void)
      | ((code?: number, reason?: Buffer | string) => void)
      | ((data: Buffer | string) => void)
      | ((err: Error) => void),
  ): void {
    if (event === 'message') {
      this.#onMessage = listener as (data: Buffer | string) => void
    }
  }

  emitInbound(payload: string): void {
    this.#onMessage?.(payload)
  }
}

function buildInboundOneBotFrames(count: number): string[] {
  const frames: string[] = []
  for (let i = 0; i < count; i += 1) {
    if (i % 20 === 0) {
      // Include 64-bit snowflake id frames (~5%) to verify full fidelity
      frames.push(
        `{"post_type":"message","message_type":"group","group_id":90071992547409931,"user_id":90071992547409955,"message_id":${String(10_000 + i)},"raw_message":"[CQ:at,qq=10001] 你好 &#91;test&#93;","sender":{"nickname":"SnowflakeUser"}}`,
      )
    } else if (i % 3 === 0) {
      frames.push(JSON.stringify({
        post_type: 'message',
        message_type: 'group',
        group_id: 550001 + (i % 8),
        user_id: 200001 + (i % 30),
        message_id: 20_000 + i,
        raw_message: `[CQ:face,id=319] 今天一起写代码吗 ${String(i)}`,
        sender: { card: `群友${String(i % 30)}`, nickname: `nick${String(i % 30)}` },
      }))
    } else {
      frames.push(JSON.stringify({
        post_type: 'message',
        message_type: 'private',
        user_id: 300001 + (i % 20),
        message_id: 30_000 + i,
        message: [
          { type: 'text', data: { text: `普通私聊消息测试第 ${String(i)} 条` } },
          { type: 'face', data: { id: '319' } },
        ],
        raw_message: `普通私聊消息测试第 ${String(i)} 条`,
        sender: { nickname: `好友${String(i % 20)}` },
      }))
    }
  }
  return frames
}

async function benchFsList(summarize: SummarizeFn): Promise<MetricSummary> {
  const dir = await nodeFs.mkdtemp(nodePath.join(tmpdir(), 'avenlo-opt-r7-fs-'))
  try {
    const createOps: Array<Promise<void>> = []
    for (let i = 0; i < 300; i += 1) {
      const name = `file-${String(i).padStart(3, '0')}.ts`
      createOps.push(nodeFs.writeFile(nodePath.join(dir, name), `export const id = ${String(i)}\n`, 'utf8'))
    }
    for (let d = 0; d < 10; d += 1) {
      createOps.push(nodeFs.mkdir(nodePath.join(dir, `subdir-${String(d).padStart(2, '0')}`)).then(() => undefined))
    }
    await Promise.all(createOps)
    const realDir = await nodeFs.realpath(dir)
    const env: FileOperationEnv = {
      fs: nodeFs,
      path: nodePath,
      platform: process.platform,
      cwd: realDir,
    }
    for (let w = 0; w < 2; w += 1) {
      const warm = await fileOperation({ op: 'list', path: realDir, display: realDir }, env)
      if (warm.length !== 310) {
        /* plain-error: benchmark setup assertion */
        throw new Error(`unexpected list count: ${String(warm.length)}`)
      }
    }
    const times: number[] = []
    let entryCount = 0
    for (let s = 0; s < 10; s += 1) {
      const start = performance.now()
      const entries = await fileOperation({ op: 'list', path: realDir, display: realDir }, env)
      times.push(performance.now() - start)
      entryCount = entries.length
    }
    return summarize(
      'r7.fs_list_310entries_ms',
      'ms',
      times,
      `fileOperation(op="list") on real temp directory (300 files + 10 subdirs, returned=${String(entryCount)})`,
    )
  } finally {
    await nodeFs.rm(dir, { recursive: true, force: true })
  }
}

function benchGrepAndGlob(summarize: SummarizeFn): MetricSummary {
  const rgStdout = buildFakeRgJsonOutput(250, 12)
  const flatMatches = buildFlatGrepMatches(8_000)
  const ctxMatches = buildContextGrepMatches(800)
  const globPaths = buildGlobPaths(4_000)

  const runOnce = (): number => {
    const parsed = parseGrepMatches(rgStdout, false)
    const rFlat = retainGrepMatches(flatMatches, 250, 2_000)
    const rCtx = retainGrepMatches(ctxMatches, 250, 2_000, 2)
    const sampled = sampleAcrossTopLevel(globPaths, 100, '.')
    return parsed.length + rFlat.items.length + rCtx.items.length + sampled.items.length
  }

  let checkSum = 0
  for (let w = 0; w < 3; w += 1) checkSum = runOnce()

  const times: number[] = []
  for (let s = 0; s < 15; s += 1) {
    const start = performance.now()
    checkSum = runOnce()
    times.push(performance.now() - start)
  }
  return summarize(
    'r7.search_parse_retain_sample_ms',
    'ms',
    times,
    `parseGrepMatches(3k matches) + retainGrepMatches(8k flat + 4k ctx) + sampleAcrossTopLevel(4k paths) (checksum=${String(checkSum)})`,
  )
}

async function benchMcpSyncReconnect(summarize: SummarizeFn): Promise<MetricSummary> {
  const fixtureTools = buildMcpFixtureTools(40)
  const fakeClient: SyncToolsClient = {
    getServerCapabilities: () => ({ tools: {} }),
    listTools: () => Promise.resolve({ tools: fixtureTools }),
    callTool: () => Promise.resolve({ content: [] }),
  }
  const fakeCtx = new Context()
  const registrar: McpToolRegistrar = {
    register: () => () => undefined,
  }

  const runCycles = async (): Promise<number> => {
    const controller = new AbortController()
    let prev: ToolDisposers = new Map()
    let frozen: FrozenToolSnapshot | undefined
    for (let cycle = 0; cycle < 5; cycle += 1) {
      prev = await syncTools(fakeClient, fakeCtx, {
        serverName: 'bench-server',
        toolCallTimeoutMs: 5_000,
        signal: controller.signal,
        registrar,
        schemaCompact: true,
        ...(frozen === undefined ? {} : { frozenSnapshot: frozen }),
        onSnapshot: (snap) => {
          frozen ??= snap
        },
      }, prev)
    }
    const count = prev.size
    for (const dispose of prev.values()) dispose()
    return count
  }

  let registeredCount = await runCycles()
  const times: number[] = []
  for (let s = 0; s < 10; s += 1) {
    const start = performance.now()
    registeredCount = await runCycles()
    times.push(performance.now() - start)
  }
  return summarize(
    'r7.mcp_sync_40tools_5cycles_ms',
    'ms',
    times,
    `syncTools x 5 reconnect cycles over 40 tools with nested inputSchema + Ajv outputSchema (registered=${String(registeredCount)})`,
  )
}

async function benchQqOneBotDecodeAndRpc(summarize: SummarizeFn): Promise<MetricSummary> {
  const frames = buildInboundOneBotFrames(500)

  const runOnce = async (): Promise<number> => {
    const socket = new MemoryBenchWebSocket()
    let received = 0
    const client = new QqOneBotClient({
      wsUrl: 'ws://127.0.0.1:0',
      selfQqId: '10001',
      createSocket: () => Promise.resolve(socket),
      onMessage: () => {
        received += 1
      },
    })
    try {
      await client.connect()
      for (const frame of frames) {
        socket.emitInbound(frame)
      }
      const rpcCalls: Array<Promise<unknown>> = []
      for (let i = 0; i < 200; i += 1) {
        rpcCalls.push(client.callAction('get_status', { seq: i }, 5_000))
      }
      await Promise.all(rpcCalls)
      return received + rpcCalls.length
    } finally {
      client.dispose()
    }
  }

  let opsCount = 0
  for (let w = 0; w < 3; w += 1) opsCount = await runOnce()
  const times: number[] = []
  for (let s = 0; s < 15; s += 1) {
    const start = performance.now()
    opsCount = await runOnce()
    times.push(performance.now() - start)
  }
  return summarize(
    'r7.qq_onebot_500frames_200rpc_ms',
    'ms',
    times,
    `QqOneBotClient 500 inbound frames (array+CQ+64-bit IDs) + 200 concurrent RPC calls (ops=${String(opsCount)})`,
  )
}

async function benchQqQueueCoalesceVoice(summarize: SummarizeFn): Promise<MetricSummary> {
  const recentReplies = [
    '我刚刚帮你把代码结构整理好了，待会可以一起看看测试结果。',
    '今天天气不错，要不要出去散散步或者喝杯咖啡放松一下？',
    '这个报错是因为类型守卫在边界处没有收窄，改成断言函数会干净很多。',
    '收到啦，晚上八点提醒你开会，记得提前五分钟准备资料哦。',
    '刚才顺手看了一下性能指标，缓存命中率已经明显提上来了。',
    '晚安，早点休息，明天继续把最后几项验收打绿。',
  ]
  const candidates = [
    '我刚才帮你把代码结构梳理好了，待会儿一起看看单测结果吧。',
    '完全不同的话题：周末想看什么电影或者去哪家新开的书店？',
    '这个报错主要是边界类型守卫没收窄，抽个辅助函数会清晰很多。',
    '早安，今天准备先推进哪一块核心任务？',
  ]
  const pcmStub = Buffer.alloc(4_800, 7)

  const runOnce = async (): Promise<number> => {
    const queue = new ScopeTurnQueue()
    const pending: Array<Promise<string>> = []
    let executed = 0
    let superseded = 0
    for (let scopeIdx = 0; scopeIdx < 8; scopeIdx += 1) {
      const scopeKey = `social_group:${String(scopeIdx)}`
      for (let burst = 0; burst < 10; burst += 1) {
        pending.push(queue.enqueue(
          scopeKey,
          async () => {
            await Promise.resolve()
            executed += 1
            return 'ran'
          },
          () => {
            superseded += 1
            return 'superseded'
          },
        ))
      }
    }
    await Promise.all(pending)
    queue.dispose()

    let dupHits = 0
    for (let i = 0; i < 150; i += 1) {
      const candidate = candidates[i % candidates.length] ?? ''
      if (isNearDuplicateGroupReply(candidate, recentReplies)) dupHits += 1
    }

    const voiceQueue = createQqVoiceQueue({
      synthesizeSegmentToPcm24k: () => Promise.resolve(pcmStub),
      voiceSignature: () => 'bench-voice-v1',
    })
    let voiceCacheHits = 0
    for (let i = 0; i < 20; i += 1) {
      const res = await voiceQueue.synthesizeReply('你好，今天状态很棒，我们继续加油！', '继续')
      if (res.ok && res.cacheHit) voiceCacheHits += 1
    }
    return executed + superseded + dupHits + voiceCacheHits
  }

  let checkTotal = 0
  for (let w = 0; w < 2; w += 1) checkTotal = await runOnce()
  const times: number[] = []
  for (let s = 0; s < 15; s += 1) {
    const start = performance.now()
    checkTotal = await runOnce()
    times.push(performance.now() - start)
  }
  return summarize(
    'r7.qq_queue_coalesce_voice_ms',
    'ms',
    times,
    `ScopeTurnQueue(8x10 bursts) + 150x isNearDuplicateGroupReply + 20x QqVoiceQueue cached synthesizeReply (total=${String(checkTotal)})`,
  )
}

/**
 * Execute all Opt Round 7 same-baseline benchmarks and return structured summaries.
 * @param summarize - Statistical summary formatter supplied by `bench-avenlo-opt.ts`.
 * @returns Array of 5 Opt Round 7 metric summaries.
 */
export async function benchRound7(summarize: SummarizeFn): Promise<MetricSummary[]> {
  const fsList = await benchFsList(summarize)
  const search = benchGrepAndGlob(summarize)
  const mcp = await benchMcpSyncReconnect(summarize)
  const onebot = await benchQqOneBotDecodeAndRpc(summarize)
  const qqQueue = await benchQqQueueCoalesceVoice(summarize)
  return [fsList, search, mcp, onebot, qqQueue]
}
