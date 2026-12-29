/**
 * Shared runtime harnesses, network/LLM zero-call guards, SQLite seeding,
 * and latency statistics helpers for `scripts/eval-memory-sota.ts`.
 *
 * @module scripts/eval-memory-sota-helpers
 */

import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as AvenloMemory from '../packages/avenlo/memory/src/index.ts'
import { closeCoreDb, openCoreDb } from '../packages/avenlo/memory/src/core-db.ts'
import { bumpMemoryDocRevInTx, upsertMemoryRecordInTx } from '../packages/avenlo/memory/src/core-memory-dao.ts'
import { memoryId } from '../packages/avenlo/memory/src/durable.ts'
import type { MemoryRecord } from '../packages/avenlo/memory/src/types.ts'

const TEMP_DIR_PREFIX = 'dsh-eval-memory-sota-'

/** Workspace registry stub entry used by isolated SOTA benchmark hosts. */
export interface WorkspaceRegistryEntry {
  readonly id: WorkspaceId
  readonly path: string
  readonly sessionIds: SessionId[]
}

/** Zero-call LLM adapter that fails verification if any scenario triggers a model call. */
export class CountingZeroCallAdapter extends LlmAdapter {
  callCount = 0

  override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.callCount += 1
    await Promise.resolve()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'unexpected' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Intercept `fetch`/`http`/`https` calls during benchmark execution to enforce 0-network isolation. */
export async function withNetworkSpy<T>(
  fn: () => Promise<T>,
): Promise<{ readonly value: T; readonly networkCallCount: number }> {
  let networkCallCount = 0
  const prevFetch = globalThis.fetch
  const prevHttpRequest = http.request
  const prevHttpGet = http.get
  const prevHttpsRequest = https.request
  const prevHttpsGet = https.get

  const blockFetch: typeof globalThis.fetch = async (input) => {
    networkCallCount += 1
    await Promise.resolve()
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    throw new Error(`eval-memory-sota: unexpected fetch call intercepted (${target})`)
  }
  const blockRequest = (kind: string): typeof http.request => () => {
    networkCallCount += 1
    throw new Error(`eval-memory-sota: unexpected ${kind} call intercepted`)
  }

  globalThis.fetch = blockFetch
  http.request = blockRequest('http.request')
  http.get = blockRequest('http.get')
  https.request = blockRequest('https.request')
  https.get = blockRequest('https.get')
  try {
    const value = await fn()
    return { value, networkCallCount }
  } finally {
    globalThis.fetch = prevFetch
    http.request = prevHttpRequest
    http.get = prevHttpGet
    https.request = prevHttpsRequest
    https.get = prevHttpsGet
  }
}

/** Create and deterministically clean up a prefixed temporary directory under OS tmpdir. */
export async function withTempDirectory<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), TEMP_DIR_PREFIX))
  try {
    return await fn(dir)
  } finally {
    const resolvedDir = resolve(dir)
    const expectedPrefix = resolve(tmpdir()) + sep + TEMP_DIR_PREFIX
    if (resolvedDir.startsWith(expectedPrefix)) {
      await rm(resolvedDir, { recursive: true, force: true })
    }
  }
}

/** Boot an isolated Cordis host with `AvenloMemory`, mock zero-call LLM adapter, and temporary `DSH_HOME`. */
export async function withIsolatedCordisMemoryHost<T>(
  options: {
    readonly beforePlugin?: (ctx: Context, home: string) => void | Promise<void>
    readonly workspaces?: readonly WorkspaceRegistryEntry[]
  },
  fn: (runtime: {
    readonly ctx: Context
    readonly home: string
    readonly adapter: CountingZeroCallAdapter
    readonly loop: Awaited<ReturnType<typeof mountAgentLoopTestHarness>>
  }) => Promise<T>,
): Promise<T> {
  return withTempDirectory(async (home) => {
    const prevHome = process.env['DSH_HOME']
    process.env['DSH_HOME'] = home
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx, {
        systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
      })
      await ctx.plugin(TokenMeter)
      await ctx.plugin(UserQuestions)
      if (options.workspaces !== undefined) {
        const entries = options.workspaces
        const provideFn: unknown = Reflect.get(ctx, 'provide')
        if (typeof provideFn === 'function') {
          Reflect.apply(provideFn, ctx, ['workspaceRegistry', {
            list: () => entries,
            get: (id: WorkspaceId) => entries.find(entry => entry.id === id),
          }])
        }
      }
      if (options.beforePlugin !== undefined) {
        await options.beforePlugin(ctx, home)
      }
      await ctx.plugin(AvenloMemory, { recallStrategy: 'lexical' })
      const adapter = new CountingZeroCallAdapter()
      ctx.llm.registerAdapter(['mock'], adapter)
      const loop = await mountAgentLoopTestHarness(ctx)
      return await fn({ ctx, home, adapter, loop })
    } finally {
      await ctx.fiber.dispose()
      if (prevHome === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = prevHome
    }
  })
}

/** Extract an XML-like tagged block (`<tag>...</tag>`) from rendered prompt text. */
export function extractTagContent(text: string, tag: string): string {
  const match = new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'u').exec(text)
  return match?.[0] ?? ''
}

/** Extract `{ id, text }` items from an `avenlo_memory_search` tool output value. */
export function extractSearchRecords(value: unknown): readonly { readonly id: string; readonly text: string }[] {
  if (typeof value !== 'object' || value === null || !('records' in value)) return []
  const rawRecords = (value as { readonly records?: unknown }).records
  if (!Array.isArray(rawRecords)) return []
  const out: { readonly id: string; readonly text: string }[] = []
  for (const item of rawRecords) {
    if (typeof item === 'object' && item !== null && 'id' in item && 'text' in item) {
      const id = (item as { readonly id?: unknown }).id
      const text = (item as { readonly text?: unknown }).text
      if (typeof id === 'string' && typeof text === 'string') {
        out.push({ id, text })
      }
    }
  }
  return out
}

/** Round a millisecond measurement to 3 decimal places. */
export function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000
}

/** Compute the nearest-rank percentile on an ascending numeric sample array. */
export function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(sortedAsc.length * p) - 1))
  return sortedAsc[idx] ?? 0
}

/** Build a deterministic active seed {@link MemoryRecord} for SOTA scenarios. */
export function buildSeedRecord(params: {
  readonly id: string
  readonly text: string
  readonly scope: MemoryRecord['scope']
  readonly sessionId: SessionId
  readonly domain?: MemoryRecord['domain']
  readonly kind?: MemoryRecord['kind']
  readonly topic?: string
  readonly tags?: readonly string[]
  readonly createdAt?: string
  readonly serialNo?: number
}): MemoryRecord {
  const branded = memoryId(params.id)
  const createdAt = params.createdAt ?? '2026-10-01T00:00:00.000Z'
  return {
    id: branded,
    factId: branded,
    category: 'user_fact',
    text: params.text,
    source: { sessionId: params.sessionId, seqs: [1], detail: 'seed', nature: 'reported' },
    scope: params.scope,
    createdAt,
    lastUsedAt: createdAt,
    useCount: 0,
    status: 'active',
    approvedBy: 'direct',
    ...(params.domain === undefined ? {} : { domain: params.domain }),
    ...(params.kind === undefined ? {} : { kind: params.kind }),
    ...(params.topic === undefined ? {} : { topic: params.topic }),
    ...(params.tags === undefined ? {} : { tags: params.tags }),
    ...(params.serialNo === undefined ? {} : { serialNo: params.serialNo }),
  }
}

/** Seed memory records directly into the core SQLite database in one immediate transaction. */
export function seedMemoryDocument(dirOrDbPath: string, records: readonly MemoryRecord[]): void {
  const coreDb = openCoreDb(dirOrDbPath)
  try {
    coreDb.withImmediateTx((_db, prepare) => {
      let maxSerial = 0
      for (const rec of records) {
        upsertMemoryRecordInTx(prepare, rec)
        if (rec.serialNo !== undefined && rec.serialNo > maxSerial) maxSerial = rec.serialNo
      }
      if (maxSerial > 0) prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('commit_seq', ?)").run(String(maxSerial))
      bumpMemoryDocRevInTx(prepare)
    })
  } finally { closeCoreDb(coreDb.dbPath) }
}
