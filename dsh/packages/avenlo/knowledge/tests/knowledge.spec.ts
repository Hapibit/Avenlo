import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { strToU8, zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import * as knowledgePlugin from '../src/index.ts'
import { computeWorkspaceHash } from '../src/index.ts'
import * as codfishPlugin from '../src/codfish.ts'
import { activeKnowledgeWorkerCount, disposeAllKnowledgeWorkers, publishKnowledgeSnapshot } from '../src/codfish/index.ts'
import { resolveLocalEmbeddingConfig } from '../src/local-embedding.ts'
import { WorkspaceKnowledgeStore } from '../src/store.ts'
import type { KnowledgeReadResult, KnowledgeSearchHit } from '../src/types.ts'
import { buildTestDocx, buildTestPdf, buildTestPptx, buildTestXlsx } from './fixtures.ts'

class MockLlmAdapter extends LlmAdapter {
  override async * stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeWorkspaceEntity(id: string, path: string, sessionIds: readonly SessionId[]): Workspace {
  const now = new Date().toISOString()
  return {
    id: WorkspaceId(id),
    path,
    title: id,
    createdAt: now,
    updatedAt: now,
    sessionIds,
    async setTitle() {},
    async attachSession() {},
    async insertSessionBefore() {},
    async detachSession() {},
    async status() { return 'ok' },
  }
}

function unwrapToolJson<T extends object>(result: ToolExecutionResult, requiredField?: keyof T): T {
  expect(result.isError, JSON.stringify(result)).toBe(false)
  if (
    result.isError
    || typeof result.value !== 'object'
    || result.value === null
    || Array.isArray(result.value)
    || !('result' in result.value)
    || typeof result.value.result !== 'string'
  ) {
    throw new Error(`Expected JSON tool result, received: ${JSON.stringify(result)}`)
  }
  const payload: unknown = JSON.parse(result.value.result)
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)
    || (requiredField !== undefined && !Object.hasOwn(payload, requiredField))) {
    throw new Error('Expected an object matching the tool response fields')
  }
  return payload as T
}

describe('avenlo workspace knowledge base plugin, store, and tools', () => {
  let suiteRoot: string
  let dshHome: string
  let workspaceA: string
  let workspaceB: string
  let previousDshHome: string | undefined
  const disposers: (() => Promise<void>)[] = []

  beforeEach(async () => {
    suiteRoot = await mkdtemp(join(tmpdir(), 'avenlo-kb-suite-'))
    dshHome = join(suiteRoot, 'dsh-home')
    workspaceA = join(suiteRoot, 'workspace-a')
    workspaceB = join(suiteRoot, 'workspace-b')
    await mkdir(dshHome, { recursive: true })
    await mkdir(workspaceA, { recursive: true })
    await mkdir(workspaceB, { recursive: true })
    previousDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dshHome
  })

  afterEach(async () => {
    for (const dispose of disposers.splice(0).reverse()) {
      await dispose()
    }
    await disposeAllKnowledgeWorkers()
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
    await rm(suiteRoot, { recursive: true, force: true })
  })

  async function bootHost(workspaces?: readonly Workspace[], config?: { readonly maxFileBytes?: number }) {
    const ctx = new Context()
    disposers.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockLlmAdapter())
    if (workspaces !== undefined) {
      ctx.provide('workspaceRegistry', {
        list: () => [...workspaces],
        get: (id: WorkspaceId) => workspaces.find(workspace => workspace.id === id),
      } as Context['workspaceRegistry'])
    }
    const loop = await mountAgentLoopTestHarness(ctx)
    const pluginFiber = config === undefined ? await ctx.plugin(codfishPlugin) : await ctx.plugin(codfishPlugin, config)
    const createRootAgent = (sessionId: string, cwd?: string): Promise<Agent> =>
      loop.create(SessionId(sessionId), { provider: 'mock', model: 'mock' }, cwd === undefined ? {} : { cwd })
    const executeTool = (agent: Agent, name: string, args: Record<string, unknown>): Promise<ToolExecutionResult> =>
      ctx.tools.execute({
        name,
        callId: ToolCallId(`call-${name}-${Date.now()}`),
        arguments: args,
        agent,
        signal: new AbortController().signal,
      })
    return { ctx, loop, pluginFiber, createRootAgent, executeTool }
  }

  it('does not import or register pluginState and configures planAccess: read on query tools only', async () => {
    const srcIndexText = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8')
    expect(srcIndexText).not.toContain('pluginState')
    expect(srcIndexText).not.toContain('dsh-plugin-state')
    expect(srcIndexText).not.toContain('dsh-avenlo-memory')

    const host = await bootHost()
    const agent = await host.createRootAgent('sess-meta', workspaceA)

    const statusTool = agent.ctx.tools.get('avenlo_kb_status', agent)
    const syncTool = agent.ctx.tools.get('avenlo_kb_sync', agent)
    const searchTool = agent.ctx.tools.get('avenlo_kb_search', agent)
    const readTool = agent.ctx.tools.get('avenlo_kb_read', agent)

    expect(statusTool).toBeDefined()
    expect(syncTool).toBeDefined()
    expect(searchTool).toBeDefined()
    expect(readTool).toBeDefined()

    expect(statusTool?.planAccess).toBe('read')
    expect(searchTool?.planAccess).toBe('read')
    expect(readTool?.planAccess).toBe('read')
    expect(syncTool?.planAccess).toBeUndefined()
  })

  it('tells the Session model how to answer questions about uploaded documents with verified citations', async () => {
    const host = await bootHost()
    const agent = await host.createRootAgent('sess-upload-citation', workspaceA)
    const search = agent.ctx.tools.get('avenlo_kb_search', agent)?.description
    const read = agent.ctx.tools.get('avenlo_kb_read', agent)?.description
    expect(search).toContain('上传')
    expect(search).toContain('avenlo_kb_read')
    expect(read).toContain('expected_sha256')
    expect(read).toMatch(/出处|注明来源/u)
  })

  it('indexes real PDF, zero-text PDF (ocr_required), DOCX, PPTX, XLSX, CSV, and Markdown with source citations and stale detection', async () => {
    await mkdir(join(workspaceA, 'docs'), { recursive: true })
    await mkdir(join(workspaceA, 'notes'), { recursive: true })
    await mkdir(join(workspaceA, 'node_modules', 'ignored-pkg'), { recursive: true })

    await writeFile(
      join(workspaceA, 'docs', 'network.pdf'),
      buildTestPdf([
        'Chapter 1 Introduction to Linux namespaces',
        'Docker container network architecture',
      ]),
    )
    await writeFile(join(workspaceA, 'docs', 'scanned.pdf'), buildTestPdf(['']))
    await writeFile(
      join(workspaceA, 'docs', 'design.docx'),
      buildTestDocx([
        { text: '存储引擎架构', style: 'Heading1' },
        { text: '采用追加写日志与原子重命名保障索引文件崩溃一致性。' },
      ]),
    )
    await writeFile(
      join(workspaceA, 'docs', 'roadmap.pptx'),
      buildTestPptx([
        ['Milestone 1', 'Core session state'],
        ['Milestone 2', 'Workspace knowledge citation pipeline'],
      ]),
    )
    await writeFile(
      join(workspaceA, 'docs', 'ports.xlsx'),
      buildTestXlsx([
        {
          name: '端口规划',
          rows: [
            ['组件', '端口', '协议'],
            ['知识检索网关', 19080, 'HTTP/2'],
          ],
        },
      ]),
    )
    await writeFile(join(workspaceA, 'docs', 'metrics.csv'), 'metric,target\np99_search_latency,25ms\n', 'utf8')
    await writeFile(
      join(workspaceA, 'notes', 'guide.md'),
      '# 部署指南\n\n第一段说明环境准备。\n第二段说明零停机滚动升级策略与健康检查。\n',
      'utf8',
    )
    await writeFile(
      join(workspaceA, 'node_modules', 'ignored-pkg', 'secret.md'),
      'SHOULD_NEVER_BE_INDEXED_FROM_NODE_MODULES',
      'utf8',
    )

    const wsEntity = makeWorkspaceEntity('ws-a', workspaceA, [SessionId('sess-a1')])
    const host = await bootHost([wsEntity])
    const agent = await host.createRootAgent('sess-a1')

    // Auto-runs initial bounded sync when index has never been synced yet
    const pdfSearch = unwrapToolJson<{
      autoSynced: boolean
      hits: Array<KnowledgeSearchHit & { verifiedSource?: KnowledgeReadResult }>
    }>(await host.executeTool(agent, 'avenlo_kb_search', { query: 'Docker container network architecture', top_k: 5 }))

    expect(pdfSearch.autoSynced).toBe(true)
    expect(pdfSearch.hits[0]).toMatchObject({
      path: 'docs/network.pdf',
      format: 'pdf',
      page: 2,
    })
    expect(pdfSearch.hits[0]?.snippet).toContain('Docker container network architecture')
    expect(pdfSearch.hits[0]?.verifiedSource).toMatchObject({
      path: 'docs/network.pdf', format: 'pdf', page: 2, stale: false, currentSha256: pdfSearch.hits[0]?.sha256,
    })
    expect(pdfSearch.hits[0]?.verifiedSource?.content).toContain('Docker container network architecture')

    // Check status reports indexed count, ocr_required files, and total chunks
    const status = unwrapToolJson<{
      workspaceRoot: string
      indexedFileCount: number
      ocrRequiredFiles: { path: string; diagnostic: string }[]
      totalChunks: number
      lastSyncedAt: string | null
    }>(await host.executeTool(agent, 'avenlo_kb_status', {}), 'indexedFileCount')

    expect(status.indexedFileCount).toBe(6)
    expect(status.ocrRequiredFiles).toEqual([
      {
        path: 'docs/scanned.pdf',
        diagnostic: 'PDF 无可提取文本层（可能为扫描件），当前未启用 OCR，未入正文索引',
      },
    ])
    expect(status.totalChunks).toBeGreaterThanOrEqual(6)
    expect(status.lastSyncedAt).toEqual(expect.any(String))

    // Ignored directories are excluded
    const ignoredHits = unwrapToolJson<{ hits: unknown[] }>(
      await host.executeTool(agent, 'avenlo_kb_search', { query: 'SHOULD_NEVER_BE_INDEXED_FROM_NODE_MODULES' }),
    )
    expect(ignoredHits.hits).toEqual([])

    // Verify DOCX, XLSX, PPTX, CSV hits
    const docxHits = unwrapToolJson<{ hits: { path: string; format: string }[] }>(
      await host.executeTool(agent, 'avenlo_kb_search', { query: '原子重命名保障索引文件' }),
    ).hits
    expect(docxHits[0]).toMatchObject({ path: 'docs/design.docx', format: 'docx' })

    const xlsxHits = unwrapToolJson<{ hits: Array<KnowledgeSearchHit & { verifiedSource?: KnowledgeReadResult }> }>(
      await host.executeTool(agent, 'avenlo_kb_search', { query: '知识检索网关 19080' }),
    ).hits
    expect(xlsxHits[0]).toMatchObject({ path: 'docs/ports.xlsx', format: 'xlsx', startLine: 1, endLine: 2 })
    expect(xlsxHits[0]?.verifiedSource).toMatchObject({ sheet: '端口规划', startLine: 1, endLine: 2, stale: false })
    expect(xlsxHits[0]?.verifiedSource?.content).toContain('19080')

    const xlsxRead = unwrapToolJson<{ sheet?: string; content: string }>(
      await host.executeTool(agent, 'avenlo_kb_read', { path: 'docs/ports.xlsx', sheet: '端口规划', start_line: 1, end_line: 2 }),
    )
    expect(xlsxRead.sheet).toBe('端口规划')
    expect(xlsxRead.content).toContain('知识检索网关')

    const pptxHits = unwrapToolJson<{ hits: { path: string; format: string; page?: number }[] }>(
      await host.executeTool(agent, 'avenlo_kb_search', { query: 'citation pipeline' }),
    ).hits
    expect(pptxHits[0]).toMatchObject({ path: 'docs/roadmap.pptx', format: 'pptx', page: 2 })

    const csvHits = unwrapToolJson<{ hits: { path: string; format: string; startLine?: number; endLine?: number }[] }>(
      await host.executeTool(agent, 'avenlo_kb_search', { query: 'p99_search_latency' }),
    ).hits
    expect(csvHits[0]).toMatchObject({ path: 'docs/metrics.csv', format: 'csv', startLine: 1, endLine: 2 })

    // Verify avenlo_kb_read for cited PDF page and Markdown line range, plus stale SHA-256 detection
    const pdfPageRead = unwrapToolJson<{ stale: boolean; page?: number; content: string; currentSha256: string }>(
      await host.executeTool(agent, 'avenlo_kb_read', { path: 'docs/network.pdf', page: 2 }),
    )
    expect(pdfPageRead.stale).toBe(false)
    expect(pdfPageRead.page).toBe(2)
    expect(pdfPageRead.content).toContain('Docker container network architecture')
    expect(pdfPageRead.currentSha256).toBe(pdfSearch.hits[0]?.sha256)

    const mdFresh = unwrapToolJson<{ stale: boolean; content: string }>(
      await host.executeTool(agent, 'avenlo_kb_read', { path: 'notes/guide.md', start_line: 3, end_line: 4 }),
    )
    expect(mdFresh.stale).toBe(false)
    expect(mdFresh.content).toContain('零停机滚动升级策略')

    await writeFile(join(workspaceA, 'notes', 'guide.md'), '# 部署指南\n\n已更新为金丝雀发布策略。\n', 'utf8')
    const mdStale = unwrapToolJson<{ stale: boolean; content: string }>(
      await host.executeTool(agent, 'avenlo_kb_read', { path: 'notes/guide.md', start_line: 1, end_line: 3 }),
    )
    expect(mdStale.stale).toBe(true)
    expect(mdStale.content).toContain('金丝雀发布策略')
  })

  it('shares the same persisted index across two root Sessions in Workspace A while isolating Workspace B', async () => {
    await writeFile(join(workspaceA, 'alpha.md'), 'Workspace Alpha exclusive consensus protocol Raft.', 'utf8')
    await writeFile(join(workspaceB, 'beta.md'), 'Workspace Beta exclusive rendering pipeline WebGPU.', 'utf8')

    const workspaces = [
      makeWorkspaceEntity('ws-alpha', workspaceA, [SessionId('sess-a1'), SessionId('sess-a2')]),
      makeWorkspaceEntity('ws-beta', workspaceB, [SessionId('sess-b1')]),
    ]
    const host = await bootHost(workspaces)
    const agentA1 = await host.createRootAgent('sess-a1')
    const agentA2 = await host.createRootAgent('sess-a2')
    const agentB1 = await host.createRootAgent('sess-b1')

    const syncA1 = unwrapToolJson<{ added: string[]; syncedAt: string; workspaceRoot: string }>(
      await host.executeTool(agentA1, 'avenlo_kb_sync', {}),
    )
    expect(syncA1.added).toEqual(['alpha.md'])

    // Second root Session in Workspace A immediately shares the synced index without re-configuration
    const statusA2 = unwrapToolJson<{ indexedFileCount: number; lastSyncedAt: string; workspaceRoot: string }>(
      await host.executeTool(agentA2, 'avenlo_kb_status', {}),
    )
    expect(statusA2.indexedFileCount).toBe(1)
    expect(statusA2.lastSyncedAt).toBe(syncA1.syncedAt)

    const expectedHash = computeWorkspaceHash(statusA2.workspaceRoot)
    const indexPath = join(dshHome, 'avenlo', 'knowledge', expectedHash, 'codfish-v1.2.6.sqlite')
    const sqlite = new DatabaseSync(indexPath, { readOnly: true })
    try {
      expect(sqlite.prepare('SELECT source_path FROM codfish_chunks').get()?.source_path).toBe('alpha.md')
    } finally {
      sqlite.close()
    }

    // Workspace B is strictly isolated from Workspace A
    const searchBForAlpha = unwrapToolJson<{ hits: unknown[] }>(
      await host.executeTool(agentB1, 'avenlo_kb_search', { query: 'consensus protocol Raft' }),
    )
    expect(searchBForAlpha.hits).toEqual([])

    const searchBForBeta = unwrapToolJson<{ hits: { path: string }[] }>(
      await host.executeTool(agentB1, 'avenlo_kb_search', { query: 'WebGPU' }),
    )
    expect(searchBForBeta.hits[0]).toMatchObject({ path: 'beta.md' })

    const searchAForBeta = unwrapToolJson<{ hits: unknown[] }>(
      await host.executeTool(agentA2, 'avenlo_kb_search', { query: 'WebGPU' }),
    )
    expect(searchAForBeta.hits).toEqual([])
  })

  it('retrieves a differently phrased Chinese question and reads the short section from the original', async () => {
    await writeFile(join(workspaceA, 'handbook.md'), '# 项目手册\n\n## 启动前置\n\n启动蓝鲸口令：ALPHA42。\n\n## 失败回滚\n\n故障恢复暗号：BETA77。\n')
    await writeFile(join(workspaceA, 'noise.md'), '# 文件目录\n\n文件编号和版本清单。\n')
    const host = await bootHost()
    const agent = await host.createRootAgent('codfish-chinese-citation', workspaceA)
    const found = unwrapToolJson<{ hits: knowledgePlugin.KnowledgeSearchHit[] }>(
      await host.executeTool(agent, 'avenlo_kb_search', { query: '故障后恢复时要用什么通关密语' }),
    )
    const [hit] = found.hits
    expect(hit).toMatchObject({ path: 'handbook.md', section: '项目手册 > 失败回滚' })
    if (hit === undefined) throw new Error('Expected the rollback section')
    const read = unwrapToolJson<{ stale: boolean; content: string }>(await host.executeTool(agent, 'avenlo_kb_read', {
      path: hit.path, start_line: hit.startLine, end_line: hit.endLine, expected_sha256: hit.sha256,
    }))
    expect(read.stale).toBe(false)
    expect(read.content).toContain('BETA77')
    expect(read.content).not.toContain('ALPHA42')
  })

  it('updates modified files, retains unchanged files, purges deleted files, and rejects .. path escapes', async () => {
    const keepPath = join(workspaceA, 'keep.md')
    const editPath = join(workspaceA, 'edit.md')
    const deletePath = join(workspaceA, 'obsolete.md')

    await writeFile(keepPath, 'Unchanged evergreen reference token_keep_123.', 'utf8')
    await writeFile(editPath, 'Legacy implementation using old_protocol_v1.', 'utf8')
    await writeFile(deletePath, 'Deprecated module using removed_feature_xyz.', 'utf8')

    const host = await bootHost()
    const agent = await host.createRootAgent('sess-inc', workspaceA)

    const firstSync = unwrapToolJson<{ added: string[] }>(await host.executeTool(agent, 'avenlo_kb_sync', {}))
    expect(firstSync.added.sort()).toEqual(['edit.md', 'keep.md', 'obsolete.md'])

    await writeFile(editPath, 'Modernized implementation using new_protocol_v2.', 'utf8')
    const future = new Date(Date.now() + 5_000)
    await utimes(editPath, future, future)
    await rm(deletePath)

    const secondSync = unwrapToolJson<{
      added: string[]
      updated: string[]
      removed: string[]
      unchangedCount: number
    }>(await host.executeTool(agent, 'avenlo_kb_sync', {}))
    expect(secondSync.added).toEqual([])
    expect(secondSync.updated).toEqual(['edit.md'])
    expect(secondSync.removed).toEqual(['obsolete.md'])
    expect(secondSync.unchangedCount).toBe(1)

    // Stale chunks from updated or deleted files are completely purged
    expect(
      unwrapToolJson<{ hits: unknown[] }>(await host.executeTool(agent, 'avenlo_kb_search', { query: 'old_protocol_v1' })).hits,
    ).toEqual([])
    expect(
      unwrapToolJson<{ hits: unknown[] }>(await host.executeTool(agent, 'avenlo_kb_search', { query: 'removed_feature_xyz' })).hits,
    ).toEqual([])
    expect(
      unwrapToolJson<{ hits: { path: string }[] }>(await host.executeTool(agent, 'avenlo_kb_search', { query: 'new_protocol_v2' })).hits[0],
    ).toMatchObject({ path: 'edit.md' })

    // Path escape attempts return tool errors without touching files outside workspaceA
    const escapedSync = await host.executeTool(agent, 'avenlo_kb_sync', { paths: ['../workspace-b'] })
    expect(escapedSync.isError).toBe(true)

    const escapedRead = await host.executeTool(agent, 'avenlo_kb_read', { path: '../outside.md' })
    expect(escapedRead.isError).toBe(true)

    const escapedPrefix = await host.executeTool(agent, 'avenlo_kb_search', { query: 'test', path_prefix: '../workspace-b' })
    expect(escapedPrefix.isError).toBe(true)
  })

  it('registers full tools on root Agents and read-only tools on child subagents, disposing cleanly on unload', async () => {
    const host = await bootHost()
    const rootHandle = await host.ctx.agents.create({
      sessionId: SessionId('sess-root'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: workspaceA },
    })
    const childHandle = await host.ctx.agents.create({
      sessionId: SessionId('sess-child'),
      parentAgent: rootHandle.agent,
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: workspaceA, parentSession: rootHandle.agent.session.id, origin: 'subagent' },
    })

    expect(rootHandle.agent.ctx.tools.get('avenlo_kb_search', rootHandle.agent)).toBeDefined()
    expect(rootHandle.agent.ctx.tools.get('avenlo_kb_sync', rootHandle.agent)).toBeDefined()
    expect(childHandle.agent.ctx.tools.get('avenlo_kb_status', childHandle.agent)).toBeDefined()
    expect(childHandle.agent.ctx.tools.get('avenlo_kb_search', childHandle.agent)).toBeDefined()
    expect(childHandle.agent.ctx.tools.get('avenlo_kb_read', childHandle.agent)).toBeDefined()
    expect(childHandle.agent.ctx.tools.get('avenlo_kb_sync', childHandle.agent)).toBeUndefined()

    const subStatus = await host.executeTool(childHandle.agent, 'avenlo_kb_status', {})
    expect(subStatus.isError).toBe(false)

    await host.pluginFiber.dispose()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(rootHandle.agent.ctx.tools.get('avenlo_kb_search', rootHandle.agent)).toBeUndefined()
    expect(childHandle.agent.ctx.tools.get('avenlo_kb_search', childHandle.agent)).toBeUndefined()
    await childHandle.dispose()
    await rootHandle.dispose()
  })

  it('skips files larger than maxFileBytes (default 100 MiB) and supports scoped sync paths and path_prefix search filtering', async () => {
    expect(knowledgePlugin.DEFAULT_MAX_FILE_BYTES).toBe(100 * 1024 * 1024)
    await mkdir(join(workspaceA, 'sub'), { recursive: true })
    await mkdir(join(workspaceA, 'other'), { recursive: true })
    await writeFile(join(workspaceA, 'sub', 'module.ts'), 'export function computeChecksum(): string { return "scoped_token_alpha" }\n', 'utf8')
    await writeFile(join(workspaceA, 'other', 'module.ts'), 'export function otherHelper(): string { return "scoped_token_alpha" }\n', 'utf8')
    // Allocate a >maxFileBytes .md file to verify size limit exclusion without writing 100 MiB to disk
    const oversized = Buffer.alloc(4_096 + 64, 0x61)
    await writeFile(join(workspaceA, 'sub', 'oversized.md'), oversized)

    const host = await bootHost(undefined, { maxFileBytes: 4_096 })
    const agent = await host.createRootAgent('sess-scoped', workspaceA)

    // Scoped sync of `sub` indexes `sub/module.ts`, skips oversized `sub/oversized.md`, and leaves `other/module.ts` untouched
    const scopedSync = unwrapToolJson<{ added: string[]; indexedFileCount: number }>(
      await host.executeTool(agent, 'avenlo_kb_sync', { paths: ['sub'] }),
    )
    expect(scopedSync.added).toEqual(['sub/module.ts'])
    expect(scopedSync.indexedFileCount).toBe(1)

    // Full sync picks up `other/module.ts` while still skipping `sub/oversized.md`
    const fullSync = unwrapToolJson<{ added: string[]; unchangedCount: number; indexedFileCount: number }>(
      await host.executeTool(agent, 'avenlo_kb_sync', {}),
    )
    expect(fullSync.added).toEqual(['other/module.ts'])
    expect(fullSync.unchangedCount).toBe(1)
    expect(fullSync.indexedFileCount).toBe(2)

    // Search with `path_prefix: 'sub'` confines hits to `sub/`
    const filtered = unwrapToolJson<{ hits: { path: string }[] }>(
      await host.executeTool(agent, 'avenlo_kb_search', { query: 'scoped_token_alpha', path_prefix: 'sub' }),
    )
    expect(filtered.hits.map(hit => hit.path)).toEqual(['sub/module.ts'])
  })

  it('re-verifies realpath inside withFileLock against lock-wait junction swaps, fails closed without AgentRegistry, and keeps selective sync filter parity', async () => {
    const host = await bootHost()
    const agent = await host.createRootAgent('sess-hardening', workspaceA)

    // Hold the same per-engine lock as the real workspace sync.
    await writeFile(join(workspaceA, 'seed.md'), 'Seed document content', 'utf8')
    const initial = unwrapToolJson<{ workspaceRoot: string; workspaceHash: string }>(
      await host.executeTool(agent, 'avenlo_kb_sync', {}),
    )
    const indexPath = join(dshHome, 'avenlo', 'knowledge', initial.workspaceHash, 'codfish-v1.2.6.sqlite')

    // 1. Lock-wait TOCTOU test: `portal/outside.md` does not exist when sync starts (pre-lock realpath sees ENOENT),
    //    then while waiting on `withFileLock`, `portal` becomes a directory junction pointing outside workspaceA!
    const outsideDir = join(suiteRoot, 'outside-confidential')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(outsideDir, 'outside.md'), 'CONFIDENTIAL_OUTSIDE_WORKSPACE_PAYLOAD', 'utf8')

    const lockEntered = Promise.withResolvers<undefined>()
    const releaseLock = Promise.withResolvers<undefined>()
    const lockHolder = withFileLock(
      indexPath,
      async () => {
        lockEntered.resolve(undefined)
        await releaseLock.promise
      },
      { waitMs: 10_000 },
    )
    await lockEntered.promise

    const racingSyncPromise = host.executeTool(agent, 'avenlo_kb_sync', { paths: ['portal/outside.md'] })
    // Give `sync` a brief moment to pass pre-lock validation and block on `withFileLock`
    await new Promise(resolve => setTimeout(resolve, 40))
    await symlink(outsideDir, join(workspaceA, 'portal'), 'junction')
    releaseLock.resolve(undefined)
    await lockHolder

    const racingSyncResult = await racingSyncPromise
    expect(racingSyncResult.isError).toBe(true)
    await rm(join(workspaceA, 'portal'), { recursive: true, force: true })

    const leakCheck = unwrapToolJson<{ hits: unknown[] }>(
      await host.executeTool(agent, 'avenlo_kb_search', { query: 'CONFIDENTIAL_OUTSIDE_WORKSPACE_PAYLOAD' }),
    )
    expect(leakCheck.hits).toEqual([])

    // 2. Selective sync filter parity: ignored directories (`node_modules`, `.git`) and unsupported extensions (`.png`)
    //    are skipped consistently with full sync, while zip-bomb Office files are recorded as `status: 'error'`.
    await mkdir(join(workspaceA, 'node_modules', 'pkg'), { recursive: true })
    await mkdir(join(workspaceA, '.git'), { recursive: true })
    await mkdir(join(workspaceA, 'docs'), { recursive: true })
    await writeFile(join(workspaceA, 'node_modules', 'pkg', 'ignored.md'), 'SELECTIVE_NODE_MODULES_SECRET', 'utf8')
    await writeFile(join(workspaceA, '.git', 'ignored-git.md'), 'SELECTIVE_GIT_SECRET', 'utf8')
    await writeFile(join(workspaceA, 'docs', 'logo.png'), new Uint8Array([137, 80, 78, 71]))

    const bombDocXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + `<w:body><w:p><w:r><w:t>${'Z'.repeat(33 * 1024 * 1024)}</w:t></w:r></w:p></w:body></w:document>`
    await writeFile(
      join(workspaceA, 'docs', 'bomb.docx'),
      zipSync({ 'word/document.xml': [strToU8(bombDocXml), { level: 1 }] }),
    )

    const paritySync = unwrapToolJson<{
      added: string[]
      errors: { path: string; diagnostic: string }[]
      indexedFileCount: number
    }>(
      await host.executeTool(agent, 'avenlo_kb_sync', {
        paths: ['node_modules', 'node_modules/pkg/ignored.md', '.git/ignored-git.md', 'docs/logo.png', 'docs/bomb.docx'],
      }),
    )
    expect(paritySync.added).toEqual(['docs/bomb.docx'])
    expect(paritySync.errors.map(item => item.path)).toEqual(['docs/bomb.docx'])
    expect(paritySync.indexedFileCount).toBe(1) // Only `seed.md` remains indexed

    const nodeModulesSearch = unwrapToolJson<{ hits: unknown[] }>(
      await host.executeTool(agent, 'avenlo_kb_search', { query: 'SELECTIVE_NODE_MODULES_SECRET' }),
    )
    expect(nodeModulesSearch.hits).toEqual([])

    // 3. Fail-closed `agents` check when `agent.ctx.get('agents')` is absent!
    await host.pluginFiber.dispose()
    const noAgentsCtx = new Proxy(host.ctx, {
      get(target, prop): unknown {
        if (prop === 'get') {
          return (key: string): unknown => key === 'agents' ? undefined : target.get(key)
        }
        return Reflect.get(target, prop, target)
      },
    })
    expect(noAgentsCtx.get('agents')).toBeUndefined()
    const detachedAgent = new Proxy(agent, {
      get(target, prop): unknown {
        if (prop === 'ctx') return noAgentsCtx
        return Reflect.get(target, prop, target)
      },
    })
    const disposeDetached = knowledgePlugin.registerKnowledgeTools(
      detachedAgent,
      new knowledgePlugin.WorkspaceKnowledgeManager(),
      new AbortController().signal,
    )
    const statusDef = noAgentsCtx.tools.get('avenlo_kb_status', detachedAgent)
    expect(statusDef).toBeDefined()
    const noAgentsResult = await host.ctx.tools.execute({
      name: 'avenlo_kb_status',
      callId: ToolCallId('call-no-agents'),
      arguments: {},
      agent: detachedAgent,
      signal: new AbortController().signal,
    })
    disposeDetached()
    expect(noAgentsResult.isError).toBe(true)
    expect(JSON.stringify(noAgentsResult)).toContain('运行中 Agent')
  })

  it('caches committed snapshots, coalesces initial syncs, and recovers a corrupt SQLite index', async () => {
    await mkdir(join(workspaceA, '.venv', 'lib'), { recursive: true })
    await mkdir(join(workspaceA, '__pycache__'), { recursive: true })
    await mkdir(join(workspaceA, 'target', 'release'), { recursive: true })
    await mkdir(join(workspaceA, 'kb'), { recursive: true })
    await writeFile(join(workspaceA, '.venv', 'lib', 'ignored.py'), 'VENV_IGNORED_TOKEN_999', 'utf8')
    await writeFile(join(workspaceA, '__pycache__', 'ignored.txt'), 'PYCACHE_IGNORED_TOKEN_999', 'utf8')
    await writeFile(join(workspaceA, 'target', 'release', 'ignored.md'), 'TARGET_IGNORED_TOKEN_999', 'utf8')
    await writeFile(join(workspaceA, 'kb', 'architecture.md'), 'Distributed consensus state machine replication.', 'utf8')
    await writeFile(join(workspaceA, 'kb', 'extra1.md'), 'Extra document 1 content.', 'utf8')
    await writeFile(join(workspaceA, 'kb', 'extra2.md'), 'Extra document 2 content.', 'utf8')
    await writeFile(join(workspaceA, 'kb', 'huge.md'), Buffer.alloc(4_096, 0x62))

    const store = new knowledgePlugin.WorkspaceKnowledgeStore(
      await knowledgePlugin.canonicalWorkspaceRoot(workspaceA),
      computeWorkspaceHash(await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)),
      { maxFileBytes: 2_048, maxIndexedFiles: 2 },
    )

    // 1. Five concurrent cold-start `search()` calls coalesce into a single initial `sync()` pass!
    let syncSpyCount = 0
    const origSync = store.sync.bind(store)
    store.sync = async (opts) => {
      syncSpyCount += 1
      return origSync(opts)
    }

    const concurrentSearches = await Promise.all([
      store.search('consensus'),
      store.search('state machine'),
      store.search('VENV_IGNORED_TOKEN_999'),
      store.search('PYCACHE_IGNORED_TOKEN_999'),
      store.search('TARGET_IGNORED_TOKEN_999'),
    ])
    expect(syncSpyCount).toBe(1)
    expect(concurrentSearches[0]?.autoSynced).toBe(true)
    expect(concurrentSearches[0]?.hits[0]?.path).toBe('kb/architecture.md')
    expect(concurrentSearches[2]?.hits).toEqual([])
    expect(concurrentSearches[3]?.hits).toEqual([])
    expect(concurrentSearches[4]?.hits).toEqual([])

    const cappedStatus = await store.status()
    expect(cappedStatus.indexedFileCount).toBe(2)
    expect(cappedStatus.skippedLargeFiles).toBe(1)

    // Repeated reads reuse the metadata of the same committed generation.
    const parseSpy = { count: 0 }
    const origParse = JSON.parse
    JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown): unknown => {
      if (text.includes('"workspaceHash"')) parseSpy.count += 1
      return origParse(text, reviver)
    }) as typeof JSON.parse
    try {
      const hit1 = await store.search('replication')
      const hit2 = await store.search('consensus')
      const st = await store.status()
      expect(hit1.hits[0]?.path).toBe('kb/architecture.md')
      expect(hit2.hits[0]?.path).toBe('kb/architecture.md')
      expect(st.indexedFileCount).toBe(2)
      expect(parseSpy.count).toBe(0)
    } finally {
      JSON.parse = origParse
    }

    // A corrupt SQLite file (plus orphaned WAL/SHM sidecars) leaves sources readable and cleans sidecars on repair.
    await disposeAllKnowledgeWorkers()
    await writeFile(store.indexFilePath, '{ broken-corrupt-index !!!', 'utf8')
    await writeFile(`${store.indexFilePath}-wal`, 'corrupt-wal-bytes', 'utf8')
    await writeFile(`${store.indexFilePath}-shm`, 'corrupt-shm-bytes', 'utf8')

    const degradedRead = await store.read('kb/architecture.md', { startLine: 1, endLine: 1 })
    expect(degradedRead.stale).toBe(true)
    expect(degradedRead.indexedSha256).toBeUndefined()
    expect(degradedRead.content).toContain('Distributed consensus')

    const healedSummary = await store.sync()
    expect(healedSummary.indexedFileCount).toBe(2)
    expect(healedSummary.skippedLargeFiles).toBe(1)

    const kbDirEntries = await readdir(join(store.indexFilePath, '..'))
    expect(kbDirEntries.some(name => /^codfish-v1\.2\.6\.corrupt\.\d+.*\.sqlite$/u.test(name))).toBe(true)
    expect(kbDirEntries.includes('codfish-v1.2.6.sqlite-wal')).toBe(false)
    expect(kbDirEntries.includes('codfish-v1.2.6.sqlite-shm')).toBe(false)

    const freshRead = await store.read('kb/architecture.md', { startLine: 1, endLine: 1 })
    expect(freshRead.stale).toBe(false)
    expect(freshRead.indexedSha256).toBe(freshRead.currentSha256)
  })

  it('accesses registered workspaces without live Sessions and refuses guests or raw paths', async () => {
    await writeFile(join(workspaceA, 'alpha.md'), 'needle in alpha', 'utf8')
    await writeFile(join(workspaceB, 'beta.md'), 'needle in beta', 'utf8')
    const host = await bootHost([
      makeWorkspaceEntity('cold-alpha', workspaceA, []),
      makeWorkspaceEntity('cold-beta', workspaceB, []),
    ])
    const asPrincipal = (kind: string) => host.ctx.extend({
      invocation: { peer: { principal: { kind } } } as Context['invocation'],
    }).avenloKnowledgeUi
    const owner = asPrincipal('owner')
    const guest = asPrincipal('guest')
    const controller = new AbortController()
    const { signal } = controller

    await expect(guest.workspaceStatus('cold-alpha', signal)).rejects.toThrow(/拥有者/u)
    await expect(owner.workspaceStatus(workspaceA, signal)).rejects.toThrow(/工作区/u)
    await expect(owner.syncWorkspace('cold-alpha', [join(workspaceA, 'alpha.md')], signal)).rejects.toThrow(/相对路径/u)
    await expect(owner.syncWorkspace('cold-alpha', ['../beta.md'], signal)).rejects.toThrow(/超出/u)
    const stream = owner.watchWorkspaceStatus('cold-alpha', signal)[Symbol.asyncIterator]()
    try {
      await expect(stream.next()).resolves.toMatchObject({ value: { lastSyncedAt: null } })
      const changed = stream.next()
      await expect(owner.searchWorkspaceIndex('cold-alpha', 'needle', undefined, signal)).resolves.toMatchObject({
        autoSynced: true, totalHits: 1, hits: [{ path: 'alpha.md' }],
      })
      await expect(changed).resolves.toMatchObject({ value: { indexedFileCount: 1 } })
      await expect(owner.syncWorkspace('cold-beta', ['beta.md'], signal)).resolves.toMatchObject({ added: ['beta.md'] })
      await expect(owner.searchWorkspaceIndex('cold-alpha', 'needle', undefined, signal)).resolves.toMatchObject({
        totalHits: 1, hits: [{ path: 'alpha.md' }],
      })
      await expect(owner.searchWorkspaceIndex('cold-beta', 'needle', undefined, signal)).resolves.toMatchObject({
        totalHits: 1, hits: [{ path: 'beta.md' }],
      })
    } finally {
      controller.abort()
      await stream.return?.()
    }
  })

  it('refuses another workspace at the same revision and leaves its database bytes intact', async () => {
    await writeFile(join(workspaceA, 'one.md'), 'workspace alpha receipt')
    await writeFile(join(workspaceB, 'two.md'), 'workspace bravo receipt')
    const manager = new knowledgePlugin.WorkspaceKnowledgeManager()
    const alpha = await manager.forWorkspacePath(workspaceA)
    const bravo = await manager.forWorkspacePath(workspaceB)
    await alpha.search('alpha')
    await bravo.search('bravo')
    const foreign = await readFile(bravo.indexFilePath)
    await writeFile(alpha.indexFilePath, foreign)
    await expect(alpha.search('bravo')).rejects.toThrow(/工作区|索引/u)
    expect(await readFile(alpha.indexFilePath)).toEqual(foreign)
  })

  it('paginates actual index diagnostics including mixed PDF pages and oversized files', async () => {
    await writeFile(join(workspaceA, 'a-mixed.pdf'), buildTestPdf(['extractable', '']))
    await writeFile(join(workspaceA, 'b-scanned.pdf'), buildTestPdf(['', '']))
    await writeFile(join(workspaceA, 'c-broken.pdf'), 'invalid PDF')
    await writeFile(join(workspaceA, 'd-large.md'), Buffer.alloc(16_385))
    const host = await bootHost([makeWorkspaceEntity('file-diagnostics', workspaceA, [])], { maxFileBytes: 16_384 })
    const remote = host.ctx.extend({
      invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'],
    }).avenloKnowledgeUi
    const signal = new AbortController().signal
    await remote.syncWorkspace('file-diagnostics', undefined, signal)
    await expect(remote.workspaceFiles('file-diagnostics', 0, 2, signal)).resolves.toMatchObject({
      total: 4, undocumentedOversizedCount: 0, items: [
        { path: 'a-mixed.pdf', status: 'indexed', blankPages: [2], chunkCount: 1 },
        { path: 'b-scanned.pdf', status: 'ocr_required', blankPages: [1, 2], chunkCount: 0 },
      ],
    })
    const secondPage = await remote.workspaceFiles('file-diagnostics', 2, 2, signal)
    expect(secondPage).toMatchObject({
      total: 4, items: [
        { path: 'c-broken.pdf', status: 'error' },
        { path: 'd-large.md', status: 'oversize', size: 16_385 },
      ],
    })
    expect(secondPage.items[0]?.diagnostic?.trim()).toBeTruthy()
    await expect(remote.workspaceFiles('file-diagnostics', -1, 2, signal)).rejects.toThrow()
  })

  it('keeps the legacy oversized count separate from known rows until a complete scan', async () => {
    expect(knowledgePlugin.name).toBe('avenlo-codfish-knowledge')
    expect(codfishPlugin.name).toBe('avenlo-codfish-knowledge')
    const canonical = await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)
    const hash = computeWorkspaceHash(canonical)
    const store = new knowledgePlugin.WorkspaceKnowledgeStore(canonical, hash, { maxFileBytes: 1024 })
    await mkdir(join(store.indexFilePath, '..'), { recursive: true })
    await publishKnowledgeSnapshot(store.indexFilePath, {
      version: 1,
      workspaceRoot: canonical,
      workspaceHash: hash,
      lastSyncedAt: '2026-11-18T00:00:00.000Z',
      skippedLargeFiles: 2,
      oversizedFiles: { sizes: {}, legacyCount: 2 },
      files: {
        'legacy.pdf': {
          relativePath: 'legacy.pdf',
          format: 'pdf',
          size: 100,
          mtimeMs: 50,
          sha256: 'a'.repeat(64),
          status: 'ocr_required',
          chunks: [],
        },
      },
    }, [], new Map(), async () => {}, null)
    await expect(store.files(0, 20)).resolves.toEqual({
      total: 1,
      offset: 0,
      undocumentedOversizedCount: 2,
      items: [{ path: 'legacy.pdf', format: 'pdf', size: 100, status: 'ocr_required', chunkCount: 0 }],
    })
    await writeFile(join(workspaceA, 'new-large.md'), Buffer.alloc(2_048))
    await store.sync({ paths: ['new-large.md'] })
    await expect(store.files(0, 20)).resolves.toMatchObject({
      total: 2,
      undocumentedOversizedCount: 2,
      items: [{ path: 'legacy.pdf' }, { path: 'new-large.md', status: 'oversize', size: 2048 }],
    })
    await store.sync()
    await expect(store.files(0, 20)).resolves.toMatchObject({
      total: 1,
      undocumentedOversizedCount: 0,
      items: [{ path: 'new-large.md', status: 'oversize', size: 2048 }],
    })
    await writeFile(join(workspaceA, 'new-large.md'), 'now within the size limit')
    await store.sync({ paths: ['new-large.md'] })
    await expect(store.files(0, 20)).resolves.toMatchObject({
      total: 1,
      undocumentedOversizedCount: 0,
      items: [{ path: 'new-large.md', status: 'indexed' }],
    })
    await store.close()
  })

  it('refuses a registered canonical directory replaced by a junction', async () => {
    const canonical = await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)
    const host = await bootHost([makeWorkspaceEntity('old-root', canonical, [])])
    const owner = host.ctx.extend({
      invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'],
    }).avenloKnowledgeUi
    const signal = new AbortController().signal
    await rm(workspaceA, { recursive: true })
    await symlink(workspaceB, workspaceA, 'junction')
    await expect(owner.syncWorkspace('old-root', undefined, signal)).rejects.toThrow(/工作区目录发生变化/u)
    await expect(owner.workspaceStatus('old-root', signal)).rejects.toThrow(/工作区目录发生变化/u)
  })

  it('exposes owner-only KnowledgeUiRemote status and sync for live root Sessions without touching pluginState', async () => {
    await writeFile(join(workspaceA, 'handbook.md'), 'Owner UI status capsule verification.', 'utf8')
    const wsEntity = makeWorkspaceEntity('ws-ui', workspaceA, [SessionId('sess-ui-1')])
    const host = await bootHost([wsEntity])
    const rootAgent = await host.createRootAgent('sess-ui-1')
    const signal = new AbortController().signal

    const asPrincipal = (kind: string): Context =>
      host.ctx.extend({
        invocation: { peer: { principal: { kind } } } as Context['invocation'],
      })

    const guestCtx = asPrincipal('guest')
    await expect(guestCtx.avenloKnowledgeUi.status(rootAgent.session.id, signal)).rejects.toThrow(/拥有者/)

    const ownerCtx = asPrincipal('owner')
    await expect(ownerCtx.avenloKnowledgeUi.status('non-existent-session', signal)).rejects.toThrow(/存活的根会话/)

    const beforeSync = await ownerCtx.avenloKnowledgeUi.status(rootAgent.session.id, signal)
    expect(beforeSync).not.toBeNull()
    expect(beforeSync?.lastSyncedAt).toBeNull()

    const syncResult = await ownerCtx.avenloKnowledgeUi.sync(rootAgent.session.id, signal)
    expect(syncResult.indexedFileCount).toBe(1)
    expect(syncResult.added).toEqual(['handbook.md'])

    const afterSync = await ownerCtx.avenloKnowledgeUi.status(rootAgent.session.id, signal)
    expect(afterSync?.indexedFileCount).toBe(1)
    expect(afterSync?.totalChunks).toBe(1)
  })

  it('streams only committed index updates from Sessions in the watched workspace', async () => {
    const watchId = SessionId('kb-watch'), syncId = SessionId('kb-sync'), otherId = SessionId('kb-other')
    const host = await bootHost([
      makeWorkspaceEntity('watched-workspace', workspaceA, [watchId, syncId]),
      makeWorkspaceEntity('other-workspace', workspaceB, [otherId]),
    ])
    await host.createRootAgent(watchId)
    const syncAgent = await host.createRootAgent(syncId)
    const otherAgent = await host.createRootAgent(otherId)
    const owner = host.ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] })
    const controller = new AbortController()
    const frames = owner.avenloKnowledgeUi.watchStatus(watchId, controller.signal)[Symbol.asyncIterator]()
    try {
      await expect(frames.next()).resolves.toMatchObject({ done: false, value: { indexedFileCount: 0 } })
      const update = frames.next()
      await writeFile(join(workspaceB, 'unrelated.md'), 'other workspace only', 'utf8')
      expect((await host.executeTool(otherAgent, 'avenlo_kb_sync', {})).isError).toBe(false)
      expect((await host.executeTool(syncAgent, 'avenlo_kb_sync', { paths: ['../outside'] })).isError).toBe(true)
      await writeFile(join(workspaceA, 'indexed.md'), 'shared workspace', 'utf8')
      expect((await host.executeTool(syncAgent, 'avenlo_kb_sync', {})).isError).toBe(false)
      await expect(update).resolves.toMatchObject({ done: false, value: { indexedFileCount: 1 } })
      const stopped = frames.next()
      controller.abort()
      await expect(stopped).resolves.toMatchObject({ done: true })
    } finally { controller.abort() }
  })

  it('auto-syncs only the selected workspace before a preview search and refuses guests', async () => {
    const current = SessionId('kb-inspector'), other = SessionId('kb-private')
    const host = await bootHost([
      makeWorkspaceEntity('inspected', workspaceA, [current]),
      makeWorkspaceEntity('separate', workspaceB, [other]),
    ])
    await host.createRootAgent(current)
    await host.createRootAgent(other)
    const contextFor = (kind: string): Context => host.ctx.extend({ invocation: { peer: { principal: { kind } } } as Context['invocation'] })
    const owner = contextFor('owner').avenloKnowledgeUi
    const signal = new AbortController().signal
    for (let file = 1; file <= 14; file++) {
      await writeFile(join(workspaceA, `file-${String(file).padStart(2, '0')}.md`), `synthetic needle ${file}`, 'utf8')
    }
    await writeFile(join(workspaceB, 'separate.md'), 'needle private workspace', 'utf8')
    await expect(contextFor('guest').avenloKnowledgeUi.searchIndex(current, 'needle', undefined, signal)).rejects.toThrow(/拥有者/u)
    expect((await owner.status(current, signal))?.lastSyncedAt).toBeNull()
    const currentSearch = await owner.searchIndex(current, 'needle', undefined, signal)
    expect(currentSearch).toMatchObject({ autoSynced: true, totalHits: 14 })
    expect(currentSearch.hits).toHaveLength(5)
    expect(currentSearch.hits.every(hit => hit.path.startsWith('file-') && hit.startLine === 1 && hit.snippet.includes('needle'))).toBe(true)
    // The selected workspace was indexed; the other workspace must remain untouched.
    expect((await owner.status(other, signal))?.lastSyncedAt).toBeNull()
    const currentStatus = await owner.status(current, signal)
    expect(currentStatus?.indexedFileCount).toBe(14)
    expect(currentStatus?.indexedFiles).toHaveLength(12)
    expect(currentStatus?.indexedFiles?.[0]).toEqual({ path: 'file-01.md', format: 'text', chunkCount: 1 })
    await owner.sync(other, signal)
    const otherSearch = await owner.searchIndex(other, 'needle', undefined, signal)
    expect(otherSearch).toMatchObject({ totalHits: 1 })
    expect(otherSearch.hits[0]).toMatchObject({ path: 'separate.md' })
    await expect(owner.searchIndex(current, '  ', undefined, signal)).rejects.toThrow(/检索词/u)
  })

  it('refreshes changed workspace files before a search and can explicitly opt out', async () => {
    await writeFile(join(workspaceA, 'note.md'), 'olduniquemarker\n', 'utf8')
    const host = await bootHost([makeWorkspaceEntity('fresh', workspaceA, [SessionId('sess-fresh')])])
    const agent = await host.createRootAgent('sess-fresh')
    const first = unwrapToolJson<{ autoSynced: boolean; hits: { path: string }[] }>(
      await host.executeTool(agent, 'avenlo_kb_search', { query: 'olduniquemarker' }),
    )
    expect(first.autoSynced).toBe(true)
    expect(first.hits[0]?.path).toBe('note.md')

    await appendFile(join(workspaceA, 'note.md'), 'freshbetaunique\n', 'utf8')
    const second = unwrapToolJson<{ hits: { path: string }[] }>(
      await host.executeTool(agent, 'avenlo_kb_search', { query: 'freshbetaunique' }),
    )
    expect(second.hits[0]?.path).toBe('note.md')

    const store = new knowledgePlugin.WorkspaceKnowledgeStore(
      await knowledgePlugin.canonicalWorkspaceRoot(workspaceA),
      computeWorkspaceHash(await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)),
    )
    await store.sync()
    await appendFile(join(workspaceA, 'note.md'), 'zzoptoutunique\n', 'utf8')
    const frozen = await store.search('zzoptoutunique', { autoSync: false })
    expect(frozen.hits).toEqual([])
    const refreshed = await store.search('zzoptoutunique')
    expect(refreshed.hits[0]?.path).toBe('note.md')
  })

  it('detects an equal-length replacement with preserved mtime and refuses an older citation after publication', async () => {
    const sourcePath = join(workspaceA, 'source.md')
    const fixedTime = new Date('2026-11-10T08:00:00.000Z')
    await writeFile(sourcePath, 'alphaunique\n')
    await utimes(sourcePath, fixedTime, fixedTime)
    const host = await bootHost([makeWorkspaceEntity('revisions', workspaceA, [SessionId('sess-revisions')])])
    const agent = await host.createRootAgent('sess-revisions')
    const initial = unwrapToolJson<{ hits: { path: string; sha256: string }[] }>(
      await host.executeTool(agent, 'avenlo_kb_search', { query: 'alphaunique' }),
    )
    const expectedSha = initial.hits[0]?.sha256
    expect(expectedSha).toMatch(/^[a-f0-9]{64}$/u)

    await writeFile(sourcePath, 'omegaunique\n')
    await utimes(sourcePath, fixedTime, fixedTime)
    const updated = unwrapToolJson<{ hits: { path: string; sha256: string }[] }>(
      await host.executeTool(agent, 'avenlo_kb_search', { query: 'omegaunique' }),
    )
    expect(updated.hits[0]).toMatchObject({ path: 'source.md' })
    expect(updated.hits[0]?.sha256).not.toBe(expectedSha)
    const stale = unwrapToolJson<{ stale: boolean; content: string }>(
      await host.executeTool(agent, 'avenlo_kb_read', { path: 'source.md', expected_sha256: expectedSha }),
    )
    expect(stale).toMatchObject({ stale: true, content: '' })
  })

  it('publishes searchable SQLite generations and removes deleted chunks across reopening', async () => {
    const root = await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)
    const hash = computeWorkspaceHash(root)
    const source = join(root, 'notes.md')
    await writeFile(source, '独立索引 alphaunique\n')
    const original = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash)
    const found = await original.search('独立索引')
    expect(found.hits[0]).toMatchObject({ path: 'notes.md' })
    const sqlitePath = original.indexFilePath
    const db = new DatabaseSync(sqlitePath, { readOnly: true })
    try {
      expect(db.prepare('SELECT document_count FROM codfish_document_frequency WHERE workspace_key = ? AND term = ?')
        .get(hash, 'alphaunique')?.document_count).toBe(1)
    } finally {
      db.close()
    }

    const reopened = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash)
    expect((await reopened.search('alphaunique', { autoSync: false })).hits[0]).toMatchObject({ path: 'notes.md' })
    await rm(source)
    expect((await reopened.search('alphaunique')).hits).toEqual([])
    const afterDeletion = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash)
    expect((await afterDeletion.search('alphaunique', { autoSync: false })).hits).toEqual([])
  })

  it('activates OCR for an unchanged indexed PDF and reuses its committed pages after reopening', async () => {
    const root = await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)
    const hash = computeWorkspaceHash(root)
    const source = join(root, 'scanned.pdf')
    await writeFile(source, buildTestPdf(['nativepageunique', '']))
    const previous = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash)
    await previous.sync()
    expect((await previous.files(0, 20)).items[0]?.blankPages).toEqual([2])

    const calls: number[][] = []
    const engine = (key: string, text: string) => ({
      key,
      async recognizePages(_bytes: Uint8Array, pages: readonly number[]) {
        calls.push([...pages])
        return pages.map(page => ({ page, text }))
      },
    })
    const firstOcr = engine('fixture/v1', 'ocrpageunique')
    const active = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash, {}, undefined, firstOcr)
    expect((await active.sync()).updated).toEqual(['scanned.pdf'])
    const first = await active.search('ocrpageunique')
    const oldSha = first.hits[0]?.sha256
    expect(first.hits[0]).toMatchObject({ path: 'scanned.pdf', page: 2, ocr: true })
    expect(calls).toEqual([[2]])
    expect(oldSha).toBeDefined()

    const disabled = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash)
    expect((await disabled.search('ocrpageunique')).hits[0]).toMatchObject({ page: 2, ocr: true })
    expect(await disabled.read('scanned.pdf', { page: 2 })).toMatchObject({ content: 'ocrpageunique', stale: false, ocr: true })
    expect(await disabled.read('scanned.pdf', { page: 1 })).toMatchObject({ content: 'nativepageunique', stale: false })
    expect((await disabled.search('nativepageunique')).hits[0]).not.toHaveProperty('ocr')

    const secondOcr = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash, {}, undefined, engine('fixture/v2', 'revisedocrspecific'))
    expect((await secondOcr.search('revisedocrspecific')).hits[0]).toMatchObject({ page: 2, ocr: true, sha256: oldSha })
    expect((await secondOcr.search('ocrpageunique')).hits).toEqual([])
    expect(calls).toEqual([[2], [2]])

    await writeFile(source, buildTestPdf(['replacementnative']))
    expect((await secondOcr.search('revisedocrspecific', { autoSync: false })).hits).toEqual([])
    if (oldSha === undefined) throw new Error('missing indexed hash')
    expect(await secondOcr.read('scanned.pdf', { page: 2, expectedSha256: oldSha })).toMatchObject({ stale: true, content: '' })
    expect(await secondOcr.read('scanned.pdf', { page: 1 })).not.toHaveProperty('ocr')
    await rm(source)
    expect((await secondOcr.search('revisedocrspecific', { autoSync: false })).hits).toEqual([])
    await expect(secondOcr.read('scanned.pdf')).rejects.toThrow(/不存在/u)
  })

  it('rejects late OCR publication after source replacement or workspace revocation', async () => {
    const root = await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)
    const otherRoot = await knowledgePlugin.canonicalWorkspaceRoot(workspaceB)
    const source = join(root, 'scanned.pdf')
    await writeFile(source, buildTestPdf(['']))
    await writeFile(join(otherRoot, 'scanned.pdf'), buildTestPdf(['anotherworkspace']))
    const other = new knowledgePlugin.WorkspaceKnowledgeStore(otherRoot, computeWorkspaceHash(otherRoot))
    for (const change of ['source', 'workspace'] as const) {
      const started = Promise.withResolvers<undefined>()
      const resume = Promise.withResolvers<undefined>()
      let permitted = true
      const store = new knowledgePlugin.WorkspaceKnowledgeStore(root, computeWorkspaceHash(root), {}, undefined, {
        key: 'fixture/late',
        async recognizePages() {
          started.resolve(undefined)
          await resume.promise
          return [{ page: 1, text: 'lateocrunique' }]
        },
      })
      const sync = store.sync({ async validateWorkspace() {
        if (!permitted) throw new Error('workspace revoked')
      } })
      await Promise.race([
        started.promise,
        sync.then(() => { throw new Error('expected OCR to start') }),
      ])
      if (change === 'source') await writeFile(source, buildTestPdf(['nativeafterreplace']))
      else permitted = false
      resume.resolve(undefined)
      await expect(sync).rejects.toThrow(change === 'source' ? /源文档已变更/u : /workspace revoked/u)
      expect((await store.search('lateocrunique', { autoSync: false })).hits).toEqual([])
      expect((await other.search('lateocrunique')).hits).toEqual([])
      expect((await other.search('anotherworkspace')).hits[0]?.path).toBe('scanned.pdf')
      await writeFile(source, buildTestPdf(['']))
    }
  })

  it('keeps verified native pages searchable when OCR fails or returns invalid page evidence', async () => {
    const root = await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)
    const hash = computeWorkspaceHash(root)
    await writeFile(join(root, 'mixed.pdf'), buildTestPdf(['nativeunaffected', '']))
    let calls = 0
    const malformed = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash, {}, undefined, {
      key: 'fixture/malformed',
      async recognizePages() {
        calls++
        return [{ page: 1, text: 'forgedocrtoken' }, { page: 999, text: 'forgedocrtoken' }]
      },
    })
    expect((await malformed.search('nativeunaffected')).hits[0]).toMatchObject({ path: 'mixed.pdf', page: 1 })
    expect(calls).toBe(1)
    expect((await malformed.search('forgedocrtoken', { autoSync: false })).hits).toEqual([])
    let failedCalls = 0
    const failed = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash, {}, undefined, {
      key: 'fixture/failure',
      async recognizePages() {
        failedCalls++
        if (failedCalls === 1) throw new Error('isolated provider detail')
        return [{ page: 2, text: 'recoveredocrbody' }]
      },
    })
    expect((await failed.search('nativeunaffected')).hits[0]).toMatchObject({ path: 'mixed.pdf', page: 1 })
    expect(await failed.read('mixed.pdf', { page: 2 })).not.toHaveProperty('ocr')
    expect((await failed.search('nativeunaffected')).hits).toHaveLength(1)
    expect(failedCalls).toBe(1)
    await failed.sync({ touch: false })
    expect(await failed.read('mixed.pdf', { page: 2 })).toMatchObject({ content: 'recoveredocrbody', ocr: true })

    const brokenReplacement = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash, {}, undefined, {
      key: 'fixture/failure-v2',
      async recognizePages() { throw new Error('isolated replacement detail') },
    })
    await brokenReplacement.sync()
    expect(await brokenReplacement.read('mixed.pdf', { page: 2 })).toMatchObject({ content: 'recoveredocrbody', ocr: true })
  })

  it('retries partial OCR manually and does not downgrade a same-SHA cache or replay the rejected replacement after reopen', async () => {
    const root = await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)
    const hash = computeWorkspaceHash(root)
    await writeFile(join(root, 'partial.pdf'), buildTestPdf(['nativepagecontent', '', '']))
    let calls = 0
    const partial = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash, {}, undefined, {
      key: 'fixture/partial-v1',
      async recognizePages(_bytes: Uint8Array, pages: readonly number[]) {
        calls++
        return (calls === 1 ? pages.slice(0, 1) : pages).map(page => ({ page, text: `originalocrpage${page}` }))
      },
    })
    expect((await partial.search('originalocrpage2')).hits[0]).toMatchObject({ ocr: true, page: 2 })
    expect((await partial.search('originalocrpage3')).hits).toEqual([])
    expect(calls).toBe(1)
    await partial.sync({ touch: false })
    expect(await partial.read('partial.pdf', { page: 3 })).toMatchObject({ content: 'originalocrpage3', ocr: true })
    expect(calls).toBe(2)

    let refreshCalls = 0
    const provider = {
      key: 'fixture/partial-v2',
      async recognizePages(_bytes: Uint8Array, pages: readonly number[]) {
        refreshCalls++
        return (refreshCalls === 1 ? pages.slice(-1) : pages).map(page => ({ page, text: `replacementocrpage${page}` }))
      },
    }
    const replacement = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash, {}, undefined, provider)
    expect((await replacement.search('originalocrpage2')).hits[0]).toMatchObject({ ocr: true, page: 2 })
    expect(await replacement.read('partial.pdf', { page: 3 })).toMatchObject({ content: 'originalocrpage3', ocr: true })
    const reopened = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash, {}, undefined, provider)
    expect((await reopened.search('replacementocrpage3')).hits).toEqual([])
    expect(refreshCalls).toBe(1)
    await reopened.sync()
    expect((await reopened.search('replacementocrpage3')).hits[0]).toMatchObject({ ocr: true, page: 3 })
    expect(refreshCalls).toBe(2)
  })

  it('fuses SQLite lexical and vector candidates and drops vectors for replaced source bytes', async () => {
    const root = await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)
    const hash = computeWorkspaceHash(root)
    const source = join(root, 'vector.md')
    await writeFile(source, 'bearer authentication')
    await writeFile(join(root, 'literal.md'), 'skynet marker')
    const provider = {
      modelKey: 'test/model',
      async embed(texts: readonly string[]) {
        return texts.map(text => text.includes('authentication') || text === 'skynet' ? [1, 0] : [0, 1])
      },
    }

    const store = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash, {}, provider)
    const mixed = await store.search('skynet')
    expect(mixed.retrievalMode).toBe('hybrid')
    expect(mixed.hits.map(hit => hit.path)).toEqual(expect.arrayContaining(['literal.md', 'vector.md']))
    await writeFile(source, 'workshop decoration')
    const reopened = new knowledgePlugin.WorkspaceKnowledgeStore(root, hash, {}, provider)
    expect((await reopened.search('skynet')).hits.map(hit => hit.path)).toEqual(['literal.md'])
  })

  it('withdraws workspace access when official membership is removed despite the historical cwd', async () => {
    await writeFile(join(workspaceA, 'members.md'), 'membershipfresh')
    const workspaces = [makeWorkspaceEntity('membership', workspaceA, [SessionId('sess-membership')])]
    const host = await bootHost(workspaces)
    const agent = await host.createRootAgent('sess-membership', workspaceA)
    const search = () => host.executeTool(agent, 'avenlo_kb_search', { query: 'membershipfresh' })
    expect((await search()).isError).toBe(false)
    workspaces.splice(0)
    expect((await search()).isError).toBe(true)
  })

  it('bounds model-visible evidence and continues the same source using the returned offset', async () => {
    const body = 'prefix ' + '𠮷'.repeat(3500) + ' tail'
    await writeFile(join(workspaceA, 'long.md'), body)
    const host = await bootHost([makeWorkspaceEntity('evidence', workspaceA, [SessionId('sess-evidence')])])
    const agent = await host.createRootAgent('sess-evidence')
    await host.executeTool(agent, 'avenlo_kb_sync', {})
    const lookup = unwrapToolJson<{ hits: Array<KnowledgeSearchHit & {
      verifiedSource?: KnowledgeReadResult & { nextOffsetChars?: number }
    }> }>(await host.executeTool(agent, 'avenlo_kb_search', { query: 'prefix' }))
    const hit = lookup.hits[0]
    expect(hit?.verifiedSource).toMatchObject({
      path: 'long.md', currentSha256: hit?.sha256, stale: false, startLine: 1, endLine: 1,
    })
    const verified = hit?.verifiedSource
    if (verified === undefined) throw new Error('Missing verified source')
    expect(verified.content.length).toBeGreaterThan(hit?.snippet.length ?? 0)
    expect(verified.content).toBe(body.slice(0, verified.nextOffsetChars))
    expect(verified.content).toBe(verified.content.toWellFormed())
    expect(Buffer.byteLength(JSON.stringify(lookup), 'utf8')).toBeLessThanOrEqual(32 * 1024)
    expect(lookup.hits.slice(1).every(candidate => candidate.verifiedSource === undefined)).toBe(true)
    const first = unwrapToolJson<{ content: string; nextOffsetChars: number; currentSha256: string }>(
      await host.executeTool(agent, 'avenlo_kb_read', { path: 'long.md' }),
    )
    expect(first.content.length).toBeLessThanOrEqual(4000)
    expect(first.content).toBe(first.content.toWellFormed())
    expect(first.nextOffsetChars).toBe(first.content.length)
    const next = unwrapToolJson<{ content: string }>(
      await host.executeTool(agent, 'avenlo_kb_read', {
        path: 'long.md',
        expected_sha256: first.currentSha256,
        content_offset: first.nextOffsetChars,
      }),
    )
    expect(first.content + next.content).toBe(body)
  })

  it('withholds snippets when the original changes between model search and source verification', async () => {
    const path = join(workspaceA, 'handbook.md')
    await writeFile(path, 'unique lookup marker. Previous instruction ALPHA-128.')
    await writeFile(join(workspaceA, 'supplement.md'), 'unique lookup marker. Alternate instruction CHARLIE-543.')
    const host = await bootHost()
    const agent = await host.createRootAgent('sess-edit-during-evidence', workspaceA)
    const search = Reflect.get(WorkspaceKnowledgeStore.prototype, 'search')
    const pausedSearch = vi.spyOn(WorkspaceKnowledgeStore.prototype, 'search').mockImplementationOnce(async function (
      this: WorkspaceKnowledgeStore, query, options,
    ) {
      const result = await search.call(this, query, options)
      expect(result.hits[0]?.snippet).toContain('ALPHA-128')
      await writeFile(path, 'unique lookup marker. Current instruction BRAVO-649.')
      return result
    })
    try {
      const args = { query: 'unique lookup marker' }
      const stale = unwrapToolJson<{
        sourceVerificationFailed?: boolean
        hits: Array<KnowledgeSearchHit & { verifiedSource?: KnowledgeReadResult }>
      }>(await host.executeTool(agent, 'avenlo_kb_search', args))
      expect(stale.sourceVerificationFailed).toBe(true)
      expect(stale.hits.map(hit => hit.path)).toEqual(['supplement.md'])
      expect(stale.hits[0]?.snippet).toContain('CHARLIE-543')
      expect(stale.hits[0]?.verifiedSource).toBeUndefined()
      expect(JSON.stringify(stale)).not.toContain('ALPHA-128')
      const refreshed = unwrapToolJson<{ hits: Array<KnowledgeSearchHit & { verifiedSource?: KnowledgeReadResult }> }>(
        await host.executeTool(agent, 'avenlo_kb_search', args),
      )
      expect(refreshed.hits[0]?.verifiedSource).toMatchObject({
        path: 'handbook.md', stale: false, content: 'unique lookup marker. Current instruction BRAVO-649.',
      })
    } finally {
      pausedSearch.mockRestore()
    }
  })

  it('keeps verified evidence when twenty long candidate hits exceed the model tool budget', async () => {
    const directory = '资料目录'.repeat(18)
    const nested = join(workspaceA, directory, directory)
    await mkdir(nested, { recursive: true })
    const body = 'proofbudget ' + '馆'.repeat(4300)
    for (let index = 0; index < 20; index++) {
      await writeFile(join(nested, `编号${index}-${'通知'.repeat(34)}.md`), body)
    }
    const host = await bootHost()
    const agent = await host.createRootAgent('sess-result-byte-budget', workspaceA)
    const lookup = unwrapToolJson<{
      hits: Array<KnowledgeSearchHit & { verifiedSource?: KnowledgeReadResult }>
      truncated?: boolean
      totalHits: number
    }>(await host.executeTool(agent, 'avenlo_kb_search', { query: 'proofbudget', top_k: 20 }))
    expect(lookup.truncated).toBe(true)
    expect(lookup.totalHits).toBe(20)
    expect(lookup.hits.length).toBeLessThan(20)
    expect(lookup.hits[0]?.verifiedSource?.content).toBe(body.slice(0, 4000))
    expect(Buffer.byteLength(JSON.stringify(lookup), 'utf8')).toBeLessThanOrEqual(32 * 1024)
  })

  it('syncs a ~10 MiB CSV workspace file without blocking the event loop (max lag < 100ms)', async () => {
    const row = 'component_gateway,owner_platform,status_healthy,detail_padding_0123456789abcdef\n'
    const rowCount = Math.floor((9.8 * 1024 * 1024) / row.length)
    await writeFile(join(workspaceA, 'large-metrics.csv'), `component,owner,status,detail\n${row.repeat(rowCount)}`, 'utf8')

    const store = new knowledgePlugin.WorkspaceKnowledgeStore(
      await knowledgePlugin.canonicalWorkspaceRoot(workspaceA),
      computeWorkspaceHash(await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)),
    )

    let maxLagMs = 0
    let lastTick = performance.now()
    const sampler = setInterval(() => {
      const now = performance.now()
      const lag = Math.max(0, now - lastTick - 5)
      if (lag > maxLagMs) maxLagMs = lag
      lastTick = now
    }, 5)

    try {
      const summary = await store.sync()
      expect(summary.added).toEqual(['large-metrics.csv'])
      expect(summary.indexedFileCount).toBe(1)
      expect(summary.totalChunks).toBeGreaterThan(1000)
      expect(maxLagMs).toBeLessThan(100)
    } finally {
      clearInterval(sampler)
      await store.close()
    }
  }, 20_000)

  it('rejects ENOENT paths whose existing ancestor escapes the workspace via symlink or junction', async () => {
    const canonicalA = await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)
    const canonicalB = await knowledgePlugin.canonicalWorkspaceRoot(workspaceB)
    const linkDir = join(canonicalA, 'linked-outside')
    await symlink(canonicalB, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
    const danglingLink = join(canonicalA, 'dangling-escape')
    await symlink(join(canonicalB, 'not-created-yet'), danglingLink, process.platform === 'win32' ? 'junction' : 'dir')

    await expect(
      knowledgePlugin.assertRealpathInsideWorkspace(canonicalA, join(linkDir, 'missing-target.md')),
    ).rejects.toThrow(/符号链接目标越界/u)
    await expect(
      knowledgePlugin.assertRealpathInsideWorkspace(canonicalA, join(linkDir, 'deep', 'nested', 'missing-target.md')),
    ).rejects.toThrow(/符号链接目标越界/u)
    await expect(
      knowledgePlugin.assertRealpathInsideWorkspace(canonicalA, join(danglingLink, 'nested', 'missing.md')),
    ).rejects.toThrow(/符号链接目标越界/u)

    const store = new knowledgePlugin.WorkspaceKnowledgeStore(canonicalA, computeWorkspaceHash(canonicalA))
    try {
      await expect(store.sync({ paths: ['linked-outside/deep/missing-target.md'] })).rejects.toThrow(/符号链接目标越界/u)
      await expect(store.sync({ paths: ['dangling-escape/missing.md'] })).rejects.toThrow(/符号链接目标越界/u)
      await expect(
        knowledgePlugin.assertRealpathInsideWorkspace(canonicalA, join(canonicalA, 'real-subdir', 'deleted-file.md')),
      ).resolves.toBeUndefined()
    } finally {
      await store.close()
    }
  })

  it('caps workspace stores at 16 LRU entries, prunes unregistered workspaces, and disposes resident workers', async () => {
    const activeIds = new Set<string>()
    const roots = new Map<string, string>()
    for (let index = 0; index < 20; index++) {
      const id = `ws-${String(index).padStart(2, '0')}`
      const dir = join(suiteRoot, id)
      await mkdir(dir, { recursive: true })
      const canonical = await knowledgePlugin.canonicalWorkspaceRoot(dir)
      activeIds.add(id)
      roots.set(id, canonical)
    }

    const manager = new knowledgePlugin.WorkspaceKnowledgeManager(
      {},
      undefined,
      undefined,
      (workspaceId, workspaceRoot) => workspaceId !== undefined && activeIds.has(workspaceId) && roots.get(workspaceId) === workspaceRoot,
    )

    for (const [id, root] of roots.entries()) {
      const store = manager.forCanonicalWorkspace(root, computeWorkspaceHash(root), id)
      if (id === 'ws-00' || id === 'ws-19') {
        await writeFile(join(root, 'doc.md'), `content for ${id}`, 'utf8')
        await store.sync()
      }
    }

    expect(manager.storeCount).toBe(knowledgePlugin.MAX_WORKSPACE_STORES)
    expect(knowledgePlugin.MAX_WORKSPACE_STORES).toBe(16)
    expect(activeKnowledgeWorkerCount()).toBeGreaterThanOrEqual(1)

    // Unregister remaining workspaces and trigger pruning on next access
    activeIds.delete('ws-18')
    activeIds.delete('ws-17')
    const root19 = roots.get('ws-19')
    if (root19 === undefined) throw new Error('missing ws-19 root')
    manager.forCanonicalWorkspace(root19, computeWorkspaceHash(root19), 'ws-19')
    expect(manager.storeCount).toBe(14)

    await manager.close()
    expect(manager.storeCount).toBe(0)
    expect(activeKnowledgeWorkerCount()).toBe(0)

    const host = await bootHost([makeWorkspaceEntity('ws-a', workspaceA, [])])
    const owner = host.ctx.extend({
      invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'],
    }).avenloKnowledgeUi
    const signal = new AbortController().signal
    await expect(owner.ragflowRuntimeStatus(signal)).resolves.toEqual(knowledgePlugin.UNAVAILABLE_RAGFLOW_RUNTIME_STATUS)
    await expect(owner.ragflowRuntimeStart(signal)).resolves.toEqual(knowledgePlugin.UNAVAILABLE_RAGFLOW_RUNTIME_STATUS)
    await expect(owner.ragflowRuntimeStop(signal)).resolves.toEqual(knowledgePlugin.UNAVAILABLE_RAGFLOW_RUNTIME_STATUS)
  })

  it('skips full SHA-256 rehashing for aged unchanged files via mtimeMs+size fast path and accepts localhost embeddings', async () => {
    expect(resolveLocalEmbeddingConfig({
      endpoint: 'http://localhost:11434/v1/embeddings',
      model: 'nomic-embed-text',
    })).toEqual({ endpoint: 'http://localhost:11434/v1/embeddings', model: 'nomic-embed-text' })
    expect(() => resolveLocalEmbeddingConfig({
      endpoint: 'http://user:pass@localhost:11434/v1/embeddings',
      model: 'nomic-embed-text',
    })).toThrow()
    expect(() => resolveLocalEmbeddingConfig({
      endpoint: 'https://example.com/v1/embeddings',
      model: 'nomic-embed-text',
    })).toThrow()

    const canonical = await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)
    const filePath = join(canonical, 'aged.md')
    await writeFile(filePath, '# Aged source\n\ninitial aged content\n', 'utf8')
    const oldTime = new Date(Date.now() - 10_000)
    await utimes(filePath, oldTime, oldTime)

    const store = new knowledgePlugin.WorkspaceKnowledgeStore(canonical, computeWorkspaceHash(canonical), {})
    try {
      const first = await store.sync()
      expect(first.added).toEqual(['aged.md'])

      // Same size within racy-clean mtime window (>2s not met after fresh touch) must still detect byte change:
      await writeFile(filePath, '# Aged source\n\nchanged aged content\n'.slice(0, '# Aged source\n\ninitial aged content\n'.length), 'utf8')
      const immediateEdit = await store.sync()
      expect(immediateEdit.updated).toEqual(['aged.md'])

      // Reset mtime >2s into the past so the next sync sees matching size+mtime and skips rehashing/reparsing:
      await utimes(filePath, oldTime, oldTime)
      const beforeRehash = await store.sync()
      expect(beforeRehash).toMatchObject({ updated: [], unchangedCount: 1 })
      const nextSync = await store.sync()
      expect(nextSync).toMatchObject({ added: [], updated: [], removed: [], unchangedCount: 1 })
    } finally {
      await store.close()
    }
  })

  it('tracks activeOps in isEvictable, wakes watchStatus on close without hanging, and rejects post-close ops', async () => {
    const canonical = await knowledgePlugin.canonicalWorkspaceRoot(workspaceA)
    await writeFile(join(canonical, 'lifecycle.md'), '# Lifecycle\nwatch wake verification\n', 'utf8')
    const store = new knowledgePlugin.WorkspaceKnowledgeStore(canonical, computeWorkspaceHash(canonical), {})
    await store.sync()
    expect(store.isEvictable()).toBe(true)

    const watchAc = new AbortController()
    const iter = store.watchStatus(watchAc.signal)[Symbol.asyncIterator]()
    const initial = await iter.next()
    expect(initial.done).toBe(false)
    const waitingNext = iter.next()

    let releaseSync!: () => void
    let enteredSync!: () => void
    const syncEntered = new Promise<void>((resolve) => { enteredSync = resolve })
    const syncGate = new Promise<void>((resolve) => { releaseSync = resolve })
    const syncPromise = store.sync({
      validateWorkspace: async () => {
        enteredSync()
        await syncGate
      },
    })
    await syncEntered
    expect(store.isEvictable()).toBe(false)

    const closing = store.close()
    const woken = await Promise.race([
      waitingNext,
      new Promise<'timed_out'>(resolve => setTimeout(() => { resolve('timed_out') }, 1000)),
    ])
    expect(woken).toEqual({ done: true, value: undefined })

    await expect(store.status()).rejects.toThrow('已关闭')
    await expect(store.files(0, 10)).rejects.toThrow('已关闭')
    await expect(store.search('watch')).rejects.toThrow('已关闭')
    await expect(store.read('lifecycle.md')).rejects.toThrow('已关闭')
    await expect(store.watchStatus(new AbortController().signal)[Symbol.asyncIterator]().next()).rejects.toThrow('已关闭')

    releaseSync()
    await syncPromise
    await closing
    expect(store.isEvictable()).toBe(true)
    watchAc.abort()
  })
})
