import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { WorkspaceId, type Workspace } from '@deepseek-ai/dsh-workspace'
import { strToU8, zipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceKnowledgeAccess, WorkspaceKnowledgeAccessManager } from '../src/access.ts'
import { extractDocxLines, MAX_OFFICE_XML_DEPTH } from '../src/parsers-office.ts'
import {
  detectVisualDensePdfPage,
  extractDocumentOutline,
  extractPdfOutline,
  extractPdfPages,
  parseDocumentBytes,
} from '../src/parsers.ts'
import { verifyCitationSpans } from '../src/raglite/citations.ts'
import { createRagliteLibraryManager } from '../src/raglite/multi-access.ts'
import { closeRagliteDatabases } from '../src/raglite/sqlite-index.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'
import { disposeAllKnowledgeWorkers } from '../src/shared/sqlite-worker.ts'
import { BoundedWorkspaceStores, MAX_WORKSPACE_STORES } from '../src/store-lru.ts'
import { registerKnowledgeTools } from '../src/tools.ts'
import { computeWorkspaceHash } from '../src/workspace.ts'
import { buildTestPdf, buildTestPptx, buildTestXlsx } from './fixtures.ts'

class NoopAdapter extends LlmAdapter {
  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface OutlineSpecNode {
  readonly title: string
  readonly page?: number
  readonly children?: readonly OutlineSpecNode[]
}

function escapePdfLiteral(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')
}

function encodePdfTitle(title: string): string {
  if (/^[\x20-\x7e]*$/u.test(title)) {
    return `(${escapePdfLiteral(title)})`
  }
  const hex: string[] = ['FEFF']
  for (let i = 0; i < title.length; i += 1) {
    hex.push(title.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0'))
  }
  return `<${hex.join('')}>`
}

/**
 * Build a spec-valid PDF 1.4 binary buffer with a native `/Outlines` bookmark tree targeting 1-based pages.
 */
function buildTestPdfWithOutline(
  pages: readonly string[],
  outlineTree: readonly OutlineSpecNode[],
): Uint8Array {
  const bodies = new Map<number, string>()
  const pageObjectIds = pages.map((_, idx) => 4 + idx * 2)
  let nextId = 4 + pages.length * 2

  const outlinesRootId = outlineTree.length > 0 ? nextId++ : undefined
  bodies.set(
    1,
    outlinesRootId === undefined
      ? '<< /Type /Catalog /Pages 2 0 R >>'
      : `<< /Type /Catalog /Pages 2 0 R /Outlines ${outlinesRootId} 0 R >>`,
  )
  bodies.set(2, `<< /Type /Pages /Kids [${pageObjectIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`)
  bodies.set(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')

  pages.forEach((pageText, idx) => {
    const pageId = 4 + idx * 2
    const streamId = 5 + idx * 2
    let streamBody: string
    if (pageText.trim().length === 0) {
      streamBody = 'q 36 36 200 120 re S Q'
    } else {
      const lines = pageText.split('\n')
      const ops = ['BT', '/F1 12 Tf', '72 720 Td']
      lines.forEach((line, lineIdx) => {
        if (lineIdx > 0) ops.push('0 -18 Td')
        ops.push(`(${escapePdfLiteral(line)}) Tj`)
      })
      ops.push('ET')
      streamBody = ops.join(' ')
    }
    const streamByteLen = Buffer.byteLength(streamBody, 'utf8')
    bodies.set(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamId} 0 R >>`,
    )
    bodies.set(streamId, `<< /Length ${streamByteLen} >>\nstream\n${streamBody}\nendstream`)
  })

  if (outlinesRootId !== undefined) {
    interface AllocatedNode {
      readonly id: number
      readonly spec: OutlineSpecNode
      readonly children: readonly AllocatedNode[]
    }
    const allocate = (nodes: readonly OutlineSpecNode[]): AllocatedNode[] =>
      nodes.map(spec => ({
        id: nextId++,
        spec,
        children: spec.children !== undefined ? allocate(spec.children) : [],
      }))
    const allocatedRoots = allocate(outlineTree)
    const countAll = (nodes: readonly AllocatedNode[]): number =>
      nodes.reduce((sum, node) => sum + 1 + countAll(node.children), 0)

    const emitSiblings = (nodes: readonly AllocatedNode[], parentId: number): void => {
      nodes.forEach((node, idx) => {
        const prev = idx > 0 ? nodes[idx - 1] : undefined
        const next = idx + 1 < nodes.length ? nodes[idx + 1] : undefined
        const fields: string[] = [
          `/Title ${encodePdfTitle(node.spec.title)}`,
          `/Parent ${parentId} 0 R`,
        ]
        if (prev !== undefined) fields.push(`/Prev ${prev.id} 0 R`)
        if (next !== undefined) fields.push(`/Next ${next.id} 0 R`)
        if (node.children.length > 0) {
          const firstChild = node.children[0]
          const lastChild = node.children.at(-1)
          if (firstChild !== undefined && lastChild !== undefined) {
            fields.push(`/First ${firstChild.id} 0 R`)
            fields.push(`/Last ${lastChild.id} 0 R`)
            fields.push(`/Count ${countAll(node.children)}`)
          }
        }
        if (node.spec.page !== undefined) {
          const pageObjId = pageObjectIds[node.spec.page - 1]
          if (pageObjId !== undefined) {
            fields.push(`/Dest [${pageObjId} 0 R /Fit]`)
          }
        }
        bodies.set(node.id, `<< ${fields.join(' ')} >>`)
        if (node.children.length > 0) {
          emitSiblings(node.children, node.id)
        }
      })
    }

    const firstRoot = allocatedRoots[0]
    const lastRoot = allocatedRoots.at(-1)
    if (firstRoot !== undefined && lastRoot !== undefined) {
      bodies.set(
        outlinesRootId,
        `<< /Type /Outlines /First ${firstRoot.id} 0 R /Last ${lastRoot.id} 0 R /Count ${countAll(allocatedRoots)} >>`,
      )
      emitSiblings(allocatedRoots, outlinesRootId)
    }
  }

  const totalObjects = nextId - 1
  const parts: string[] = ['%PDF-1.4\n']
  const offsets: number[] = [0]
  let byteLength = Buffer.byteLength(parts[0] ?? '', 'utf8')
  for (let id = 1; id <= totalObjects; id += 1) {
    offsets[id] = byteLength
    const raw = `${id} 0 obj\n${bodies.get(id) ?? '<< >>'}\nendobj\n`
    parts.push(raw)
    byteLength += Buffer.byteLength(raw, 'utf8')
  }

  const xrefOffset = byteLength
  const xrefLines = ['xref\n', `0 ${totalObjects + 1}\n`, '0000000000 65535 f \n']
  for (let id = 1; id <= totalObjects; id += 1) {
    xrefLines.push(`${String(offsets[id] ?? 0).padStart(10, '0')} 00000 n \n`)
  }
  parts.push(
    xrefLines.join('')
    + `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  )
  return new Uint8Array(Buffer.from(parts.join(''), 'utf8'))
}

function parseToolJson(
  result: { readonly isError: boolean; readonly content: readonly { readonly type: string; readonly text?: string }[] },
): Record<string, unknown> {
  expect(result.isError).toBe(false)
  const block = result.content[0]
  if (block === undefined || typeof block.text !== 'string') {
    throw new Error(`Expected JSON text block, got: ${JSON.stringify(result)}`)
  }
  const parsed: unknown = JSON.parse(block.text)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object, got: ${block.text}`)
  }
  return { ...parsed }
}

describe('Phase 1B SOTA local knowledge base upgrades', () => {
  const tempDirs: string[] = []
  const disposables: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (disposables.length > 0) {
      await disposables.pop()?.()
    }
    closeRagliteDatabases()
    await disposeAllKnowledgeWorkers()
    vi.unstubAllEnvs()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  it('extracts PDF native TOC, populates chunk.section across page spans, and unlocks BM25F section boosting', async () => {
    const pdfWithToc = buildTestPdfWithOutline(
      [
        'Cover page overview text without chapter heading.',
        'Chapter one introduction detailing storage architecture and indexing.',
        'ZephyrGate routing rules apply to gateway traffic with strict latency bounds.',
        'Continued storage metrics for the same subsection on page four.',
        'Final chapter discussing operational runbooks and deployment schedules.',
      ],
      [
        {
          title: '第一章 系统架构',
          page: 2,
          children: [
            { title: '1.1 ZephyrGate 路由引擎', page: 3 },
          ],
        },
        {
          title: 'Chapter 2 Operations',
          page: 5,
        },
      ],
    )

    const extracted = await extractPdfPages(pdfWithToc)
    expect(extracted.outline).toEqual([
      { title: '第一章 系统架构', level: 1, page: 2 },
      { title: '1.1 ZephyrGate 路由引擎', level: 2, page: 3 },
      { title: 'Chapter 2 Operations', level: 1, page: 5 },
    ])

    const directOutline = await extractPdfOutline(pdfWithToc)
    expect(directOutline).toEqual(extracted.outline)

    const parsed = await parseDocumentBytes('docs/arch.pdf', pdfWithToc)
    expect(parsed.status).toBe('indexed')
    expect(parsed.chunks.find(chunk => chunk.page === 1)?.section).toBeUndefined()
    expect(parsed.chunks.find(chunk => chunk.page === 2)?.section).toBe('第一章 系统架构')
    expect(parsed.chunks.find(chunk => chunk.page === 3)?.section).toBe('第一章 系统架构 > 1.1 ZephyrGate 路由引擎')
    expect(parsed.chunks.find(chunk => chunk.page === 4)?.section).toBe('第一章 系统架构 > 1.1 ZephyrGate 路由引擎')
    expect(parsed.chunks.find(chunk => chunk.page === 5)?.section).toBe('Chapter 2 Operations')

    // Verify PDF without bookmarks and corrupt bytes silently return [].
    const plainPdf = buildTestPdf(['Simple PDF without outlines'])
    expect(await extractPdfOutline(plainPdf)).toEqual([])
    expect(await extractPdfOutline(new Uint8Array(Buffer.from('not-a-pdf')))).toEqual([])

    // Verify 6-level depth cap on nested PDF bookmarks.
    const deepTree: OutlineSpecNode = {
      title: 'L1',
      page: 1,
      children: [{
        title: 'L2',
        page: 1,
        children: [{
          title: 'L3',
          page: 1,
          children: [{
            title: 'L4',
            page: 1,
            children: [{
              title: 'L5',
              page: 1,
              children: [{
                title: 'L6',
                page: 1,
                children: [{
                  title: 'L7-should-be-omitted',
                  page: 1,
                }],
              }],
            }],
          }],
        }],
      }],
    }
    const deepPdf = buildTestPdfWithOutline(['Deep bookmark page'], [deepTree])
    const deepOutline = await extractPdfOutline(deepPdf)
    expect(deepOutline.map(entry => entry.title)).toEqual(['L1', 'L2', 'L3', 'L4', 'L5', 'L6'])
    expect(deepOutline.every(entry => entry.level <= 6)).toBe(true)

    // Verify BM25F section weight (2.0) boosts PDF whose native TOC chapter title matches the query.
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-sota-bm25f-')))
    tempDirs.push(base)
    const wsDir = join(base, 'workspace')
    const stateDir = join(base, 'state')
    await mkdir(wsDir, { recursive: true })
    await mkdir(stateDir, { recursive: true })

    const sharedBody = 'ZephyrGate controls gateway retry queues and connection pooling across all worker nodes.'
    const pdfBoosted = buildTestPdfWithOutline([sharedBody], [{ title: 'ZephyrGate Reference', page: 1 }])
    const pdfPlain = buildTestPdf([sharedBody])

    const store = new RagliteWorkspaceStore(
      wsDir,
      computeWorkspaceHash(wsDir),
      stateDir,
      createNodeRagliteEngine(stateDir),
      { workspaceId: 'ws-bm25f' },
    )
    disposables.push(() => store.close())

    const makeUpload = (name: string, bytes: Uint8Array) => ({
      name,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
      }),
      signal: AbortSignal.timeout(15_000),
      validateWorkspace: async () => {},
      reportIncomplete: () => {},
    })

    await store.importOriginal(makeUpload('alpha-plain.pdf', pdfPlain))
    await store.importOriginal(makeUpload('beta-toc.pdf', pdfBoosted))

    const search = await store.search('ZephyrGate')
    expect(search.hits.length).toBe(2)
    expect(search.hits[0]?.path).toBe('.avenlo/knowledge/beta-toc.pdf')
    expect(search.hits[0]?.section).toBe('ZephyrGate Reference')
    expect((search.hits[0]?.score ?? 0) > (search.hits[1]?.score ?? 0)).toBe(true)

    const storeOutline = await store.outline('.avenlo/knowledge/beta-toc.pdf')
    expect(storeOutline).toMatchObject({
      path: '.avenlo/knowledge/beta-toc.pdf',
      format: 'pdf',
      totalEntries: 1,
      entries: [{ title: 'ZephyrGate Reference', level: 1, page: 1 }],
    })
    await expect(store.outline('../escape.pdf')).rejects.toThrow()
  })

  it('extracts unified bounded outlines for Markdown (with code-fence skip & 200 cap), PPTX, and XLSX', async () => {
    const mdLines = [
      '# 架构总览',
      '正文第一段。',
      '```bash',
      '# 代码块中的注释不是标题',
      '```',
      '## 1.1 检索层 ##',
      'BM25F 检索说明。',
      '### 1.1.1 词法分桶',
      '分桶细节。',
      '## 1.2 安全边界',
      '路径隔离说明。',
    ]
    const mdOutline = await extractDocumentOutline('kb/design.md', new Uint8Array(Buffer.from(mdLines.join('\n'), 'utf8')))
    expect(mdOutline).toEqual({
      path: 'kb/design.md',
      format: 'text',
      totalEntries: 4,
      entries: [
        { title: '架构总览', level: 1, startLine: 1, endLine: 11 },
        { title: '1.1 检索层', level: 2, startLine: 6, endLine: 9 },
        { title: '1.1.1 词法分桶', level: 3, startLine: 8, endLine: 9 },
        { title: '1.2 安全边界', level: 2, startLine: 10, endLine: 11 },
      ],
    })

    // Verify 200-entry bound and truncated metadata.
    const bigMd = Array.from({ length: 230 }, (_, i) => `## Section ${i + 1}\nBody ${i + 1}`).join('\n')
    const cappedMd = await extractDocumentOutline('kb/big.md', new Uint8Array(Buffer.from(bigMd, 'utf8')))
    expect(cappedMd.entries).toHaveLength(200)
    expect(cappedMd.totalEntries).toBe(230)
    expect(cappedMd.truncated).toBe(true)

    const pptx = buildTestPptx([
      ['Q3 路线图', '里程碑与交付计划'],
      ['性能指标对比', '延迟降低 40%'],
    ])
    const pptxOutline = await extractDocumentOutline('slides/deck.pptx', pptx)
    expect(pptxOutline).toEqual({
      path: 'slides/deck.pptx',
      format: 'pptx',
      totalEntries: 2,
      entries: [
        { title: 'Q3 路线图', level: 1, page: 1 },
        { title: '性能指标对比', level: 1, page: 2 },
      ],
    })

    const xlsx = buildTestXlsx([
      { name: '端口规划', rows: [['服务', '端口'], ['网关', 19080]] },
      { name: '告警阈值', rows: [['指标', '阈值'], ['延迟', 200]] },
    ])
    const xlsxOutline = await extractDocumentOutline('sheets/ops.xlsx', xlsx)
    expect(xlsxOutline).toEqual({
      path: 'sheets/ops.xlsx',
      format: 'xlsx',
      totalEntries: 2,
      entries: [
        { title: '端口规划', level: 1, sheet: '端口规划' },
        { title: '告警阈值', level: 1, sheet: '告警阈值' },
      ],
    })
  })

  it('executes avenlo_kb_outline end-to-end with path boundary safety and attaches visualHint on avenlo_kb_read', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-sota-tools-')))
    tempDirs.push(base)
    const wsDir = join(base, 'workspace')
    const outsideFile = join(base, 'outside.md')
    await mkdir(join(wsDir, 'kb'), { recursive: true })
    await writeFile(outsideFile, '# Secret Outside\nDo not leak\n', 'utf8')
    await writeFile(join(wsDir, 'kb', 'guide.md'), '# 部署指南\n说明正文。\n## 回滚策略\n步骤说明。\n', 'utf8')

    const prosePage = 'This deployment guide explains the zero-downtime upgrade workflow for production services, '
      + 'covering readiness probes, canary rollouts, health checks, and automated rollback verification across every region.'
    const visualPage = 'Figure 1: Throughput Curve\nTable 2: Latency Matrix\n0 20 40 60 80 100\n12.5 24.1 38.9 55.2'
    const manualPdf = buildTestPdfWithOutline(
      [prosePage, visualPage],
      [
        { title: 'Deployment Overview', page: 1 },
        { title: 'Benchmark Charts', page: 2 },
      ],
    )
    await writeFile(join(wsDir, 'kb', 'manual.pdf'), manualPdf)

    vi.stubEnv('DSH_HOME', join(base, 'dsh-home'))
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new NoopAdapter())
    const wsEntity: Workspace = {
      id: WorkspaceId('ws-tools'),
      path: wsDir,
      title: 'Tools Test',
      createdAt: '',
      updatedAt: '',
      sessionIds: [SessionId('sess-tools')],
      async setTitle() {},
      async attachSession() {},
      async insertSessionBefore() {},
      async detachSession() {},
      async status() { return 'ok' },
    }
    const workspaces: Workspace[] = [wsEntity]
    ctx.provide('workspaceRegistry', {
      list: () => workspaces,
      get: (id: WorkspaceId) => workspaces.find(ws => ws.id === id),
    })
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('sess-tools'), { provider: 'mock', model: 'mock' }, { cwd: wsDir })
    const stores = new BoundedWorkspaceStores<RagliteWorkspaceStore>(MAX_WORKSPACE_STORES)
    const manager = createRagliteLibraryManager(
      ctx,
      stores,
      (record, directory) => new RagliteWorkspaceStore('', record.id, directory, createNodeRagliteEngine(directory), {
        workspaceId: record.id,
        libraryId: record.id,
        libraryName: record.name,
        allowCrossWorkspace: true,
      }),
    )
    const access = manager.forWorkspace(wsDir, computeWorkspaceHash(wsDir), 'ws-tools', 'Tools Test')
    const makeStream = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
    await access.importOriginal({
      name: 'manual.pdf',
      body: makeStream(manualPdf),
      signal: AbortSignal.timeout(15_000),
      validateWorkspace: async () => {},
      reportIncomplete: (error) => { throw error },
    })
    await access.importOriginal({
      name: 'guide.md',
      body: makeStream(new TextEncoder().encode('# 部署指南\n说明正文。\n## 回滚策略\n步骤说明。\n')),
      signal: AbortSignal.timeout(15_000),
      validateWorkspace: async () => {},
      reportIncomplete: (error) => { throw error },
    })
    const accessManager: WorkspaceKnowledgeAccessManager = {
      forCanonicalWorkspace: (root, hash, id, title) => manager.forWorkspace(root, hash, id, title),
      forGlobal: () => manager.forGlobal(),
      libraries: manager.libraries,
      close: () => stores.closeAll(),
    }
    const lifetime = new AbortController()
    const disposeTools = registerKnowledgeTools(agent, accessManager, lifetime.signal, 'raglite')
    disposables.push(async () => {
      disposeTools()
      lifetime.abort()
      await accessManager.close?.()
      await ctx.fiber.dispose()
    })

    const outlineDef = agent.ctx.tools.get('avenlo_kb_outline', agent)
    expect(outlineDef).toBeDefined()
    expect(outlineDef?.planAccess).toBe('read')
    expect(outlineDef?.isConcurrencySafe?.({ path: '.avenlo/knowledge/manual.pdf' })).toBe(true)

    const runTool = (name: string, args: Record<string, unknown>) => ctx.tools.execute({
      name,
      arguments: args,
      agent,
      signal: AbortSignal.timeout(15_000),
      callId: ToolCallId(`${name}-${Math.random().toString(16).slice(2, 8)}`),
    })

    const pdfOutlineRes = parseToolJson(await runTool('avenlo_kb_outline', { path: '.avenlo/knowledge/manual.pdf' }))
    expect(pdfOutlineRes).toMatchObject({
      path: '.avenlo/knowledge/manual.pdf',
      format: 'pdf',
      totalEntries: 2,
      entries: [
        { title: 'Deployment Overview', level: 1, page: 1 },
        { title: 'Benchmark Charts', level: 1, page: 2 },
      ],
    })

    const mdOutlineRes = parseToolJson(await runTool('avenlo_kb_outline', { path: '.avenlo/knowledge/guide.md' }))
    expect(mdOutlineRes).toMatchObject({
      path: '.avenlo/knowledge/guide.md',
      format: 'text',
      entries: [
        { title: '部署指南', level: 1 },
        { title: '回滚策略', level: 2 },
      ],
    })

    // Path traversal and external absolute path must fail closed.
    const traversal = await runTool('avenlo_kb_outline', { path: '../outside.md' })
    expect(traversal.isError).toBe(true)
    const absoluteOutside = await runTool('avenlo_kb_outline', { path: outsideFile })
    expect(absoluteOutside.isError).toBe(true)

    // Verify visualHint is omitted on normal prose PDF page and attached on visual-dense PDF page.
    const proseRead = parseToolJson(await runTool('avenlo_kb_read', { path: '.avenlo/knowledge/manual.pdf', page: 1 }))
    expect(proseRead['visualHint']).toBeUndefined()

    const visualRead = parseToolJson(await runTool('avenlo_kb_read', { path: '.avenlo/knowledge/manual.pdf', page: 2 }))
    expect(visualRead['visualHint']).toBe('该页可能含图表/公式或为扫描页，请结合原文坐标谨慎核对细节')

    // Verify visualHint is also attached when ocr === true even if OCR text reads like normal prose.
    const ocrAgent = await loop.create(SessionId('sess-ocr-hint'), { provider: 'mock', model: 'mock' }, { cwd: wsDir })
    const ocrWs: Workspace = { ...wsEntity, id: WorkspaceId('ws-ocr'), sessionIds: [SessionId('sess-ocr-hint')] }
    workspaces.push(ocrWs)
    const fakeSha = createHash('sha256').update('ocr-page').digest('hex')
    const mockStore: WorkspaceKnowledgeAccess = {
      status: async () => ({
        workspaceRoot: wsDir,
        workspaceHash: computeWorkspaceHash(wsDir),
        indexedFileCount: 1,
        ocrRequiredFiles: [],
        errorFiles: [],
        skippedLargeFiles: 0,
        totalChunks: 1,
        lastSyncedAt: null,
      }),
      async * watchStatus() {},
      sync: async () => ({
        workspaceRoot: wsDir,
        workspaceHash: computeWorkspaceHash(wsDir),
        added: [],
        updated: [],
        removed: [],
        unchangedCount: 1,
        ocrRequired: [],
        errors: [],
        skippedLargeFiles: 0,
        indexedFileCount: 1,
        totalChunks: 1,
        syncedAt: new Date().toISOString(),
      }),
      files: async () => ({ total: 0, offset: 0, undocumentedOversizedCount: 0, items: [] }),
      search: async () => ({ workspaceRoot: wsDir, autoSynced: false, totalHits: 0, hits: [] }),
      importOriginal: async () => ({ path: '.avenlo/knowledge/scan.pdf', size: 0, file: null }),
      read: async () => ({
        path: '.avenlo/knowledge/scan.pdf',
        format: 'pdf',
        currentSha256: fakeSha,
        indexedSha256: fakeSha,
        revisionId: '36a7488c-2062-4fce-9d2a-44e741b10014',
        stale: false,
        page: 1,
        ocr: true,
        content: prosePage,
      }),
      outline: async (path, options) => ({
        ...(options?.libraryId === undefined ? {} : { libraryId: options.libraryId }),
        path,
        format: 'pdf',
        entries: [{ title: 'Scanned Chapter 1', level: 1, page: 1 }],
        totalEntries: 1,
      }),
    }
    const mockManager: WorkspaceKnowledgeAccessManager = {
      forCanonicalWorkspace: () => mockStore,
    }
    const disposeMockTools = registerKnowledgeTools(ocrAgent, mockManager, lifetime.signal, 'raglite')
    disposables.push(disposeMockTools)

    const ocrRead = parseToolJson(await ctx.tools.execute({
      name: 'avenlo_kb_read',
      arguments: { path: '.avenlo/knowledge/scan.pdf', page: 1 },
      agent: ocrAgent,
      signal: AbortSignal.timeout(10_000),
      callId: ToolCallId('ocr-read-1'),
    }))
    expect(ocrRead['ocr']).toBe(true)
    expect(ocrRead['visualHint']).toBe('该页可能含图表/公式或为扫描页，请结合原文坐标谨慎核对细节')

    const ragliteOutline = parseToolJson(await ctx.tools.execute({
      name: 'avenlo_kb_outline',
      arguments: { path: '.avenlo/knowledge/scan.pdf', library_id: 'lib-alpha' },
      agent: ocrAgent,
      signal: AbortSignal.timeout(10_000),
      callId: ToolCallId('raglite-outline-1'),
    }))
    expect(ragliteOutline).toMatchObject({
      libraryId: 'lib-alpha',
      path: '.avenlo/knowledge/scan.pdf',
      format: 'pdf',
      totalEntries: 1,
    })
  })

  it('deterministically verifies grounded spans and rejects fabricated numbers, dates, versions, clauses, and codes', () => {
    const evidence = [
      '台风造成滞留时，每晚报销上限为 620 元，年度总额度 15,000 元，自 2026-04-15 起按版本 v2.3.1 执行，比例调整为 15.5%，详见第4.2条（Article 12）与错误码 ERR_QUOTA_EXCEEDED、CRYSTAL-808，调用 verifyCitationSpans 完成校验。',
    ]

    const groundedAnswer =
      '根据 policy.pdf 第 2 页，2026年4月15日起报销上限为 ¥620，年度额度 1.5万元，'
      + '调整比例 15.5%，对应 v2.3.1 第 4.2 条和 Article 12，触发错误码 `ERR_QUOTA_EXCEEDED` / CRYSTAL-808，由 `verifyCitationSpans()` 检查。'
    const grounded = verifyCitationSpans(groundedAnswer, evidence)
    expect(grounded.verified).toBe(true)
    expect(grounded.unsupportedTokens).toEqual([])
    expect(grounded.matchedTokens).toEqual(expect.arrayContaining([
      '2026年4月15日',
      '¥620',
      '1.5万元',
      '15.5%',
      'v2.3.1',
      '第 4.2 条',
      'Article 12',
      'ERR_QUOTA_EXCEEDED',
      'CRYSTAL-808',
      'verifyCitationSpans',
    ]))

    const fabricatedAnswer =
      '报销上限为 880 元（非 62 元），自 2026-04-16 起生效，比例 18.5%，'
      + '版本 v2.4.0，参见第 9.1 条及错误码 `FAKE_ERR_999`。'
    const fabricated = verifyCitationSpans(fabricatedAnswer, evidence)
    expect(fabricated.verified).toBe(false)
    expect(fabricated.unsupportedTokens).toEqual(expect.arrayContaining([
      '880 元',
      '62 元',
      '2026-04-16',
      '18.5%',
      'v2.4.0',
      '第 9.1 条',
      'FAKE_ERR_999',
    ]))
  })

  it('detects visual-dense PDF pages heuristically without flagging ordinary prose', () => {
    const normalProse =
      '本章节系统介绍工作区知识库的增量同步与版本修订机制。每次上传原件时都会校验字节摘要与修订标识，'
      + '并在本地 SQLite FTS5 索引中原子提交分块记录，确保多会话共享同一份最新资料且不污染个人长期记忆。'
    expect(detectVisualDensePdfPage(normalProse)).toBe(false)
    expect(detectVisualDensePdfPage(normalProse, { ocr: true })).toBe(true)

    // Sparse / scanned page
    expect(detectVisualDensePdfPage('')).toBe(true)
    expect(detectVisualDensePdfPage('图 3-1 系统架构图')).toBe(true)

    // Formula-dense page
    expect(
      detectVisualDensePdfPage(
        '优化目标定义为 L(θ) = -∑ y_i log(p_i) + λ‖θ‖^2，满足 ∂L/∂θ = 0 且误差 ε ≤ 1e-5，详见公式(2) 与公式(3)。',
      ),
    ).toBe(true)

    // Table / numeric-dense page
    expect(
      detectVisualDensePdfPage(
        '指标 | Q1 | Q2 | Q3\n收入 | 120.5 | 145.2 | 180.8\n毛利 | 48.1 | 60.4 | 76.9\n净利 | 22.0 | 29.5 | 38.2',
      ),
    ).toBe(true)
  })

  it('supports optional ctx.avenloToolDeferral (3 core eager + 2 admin deferred) and falls back cleanly when absent', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new NoopAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    disposables.push(() => ctx.fiber.dispose())

    const agentWithoutDeferral = await loop.create(SessionId('kb-no-deferral'), { provider: 'mock', model: 'mock' })
    const lifetime = new AbortController()
    const dummyManager: WorkspaceKnowledgeAccessManager = {
      forCanonicalWorkspace: () => {
        throw new Error('not invoked in registration test')
      },
    }

    // 1. Without avenloToolDeferral: all 5 tools register directly on agent.ctx.tools.
    const disposeDirect = registerKnowledgeTools(agentWithoutDeferral, dummyManager, lifetime.signal, 'raglite')
    for (const toolName of [
      'avenlo_kb_status',
      'avenlo_kb_sync',
      'avenlo_kb_search',
      'avenlo_kb_read',
      'avenlo_kb_outline',
    ]) {
      expect(agentWithoutDeferral.ctx.tools.get(toolName, agentWithoutDeferral)).toBeDefined()
    }
    disposeDirect()
    expect(agentWithoutDeferral.ctx.tools.get('avenlo_kb_outline', agentWithoutDeferral)).toBeUndefined()

    // 2. With avenloToolDeferral: 3 core tools pass eager: true; 2 admin tools pass deferred keywords.
    const recorded: Array<{
      readonly agent: Agent
      readonly name: string
      readonly options?: {
        readonly category?: string
        readonly keywords?: readonly string[]
        readonly eager?: boolean
      }
      disposed: boolean
    }> = []
    ctx.provide('avenloToolDeferral', {
      registerAgentTool(
        targetAgent: Agent,
        definition: ToolDefinition,
        options?: {
          readonly category?: string
          readonly keywords?: readonly string[]
          readonly eager?: boolean
        },
      ) {
        const entry = {
          agent: targetAgent,
          name: definition.name,
          ...(options === undefined ? {} : { options }),
          disposed: false,
        }
        recorded.push(entry)
        return () => {
          entry.disposed = true
        }
      },
    })

    const agentWithDeferral = await loop.create(SessionId('kb-with-deferral'), { provider: 'mock', model: 'mock' })
    const disposeDeferred = registerKnowledgeTools(agentWithDeferral, dummyManager, lifetime.signal, 'raglite')

    expect(recorded).toHaveLength(5)
    expect(recorded.every(item => item.agent === agentWithDeferral)).toBe(true)

    const byName = new Map(recorded.map(item => [item.name, item]))
    for (const coreName of ['avenlo_kb_search', 'avenlo_kb_read', 'avenlo_kb_outline']) {
      expect(byName.get(coreName)?.options).toEqual({ eager: true, category: 'knowledge' })
    }
    for (const adminName of ['avenlo_kb_status', 'avenlo_kb_sync']) {
      expect(byName.get(adminName)?.options).toEqual({
        category: 'knowledge',
        keywords: ['知识库', '同步', '状态', 'kb', 'sync', 'status'],
      })
    }

    disposeDeferred()
    expect(recorded.every(item => item.disposed)).toBe(true)
  })

  it('rejects deeply nested OOXML archives exceeding MAX_OFFICE_XML_DEPTH cleanly', async () => {
    const depth = MAX_OFFICE_XML_DEPTH + 10
    const openTags = '<w:sdt>'.repeat(depth)
    const closeTags = '</w:sdt>'.repeat(depth)
    const nestedDocXml = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${openTags}<w:p><w:r><w:t>deep</w:t></w:r></w:p>${closeTags}</w:body></w:document>`
    const archive = zipSync({ 'word/document.xml': strToU8(nestedDocXml) })
    await expect(extractDocxLines(archive)).rejects.toThrow(/嵌套深度超出安全上限/)
  })

  it('wires verifyCitationSpans live inside avenlo_kb_search (queryTokenGrounding) and avenlo_kb_read (verify_claim)', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-sota-live-cite-')))
    tempDirs.push(base)
    const wsDir = join(base, 'ws')
    const stateDir = join(base, 'state')
    await mkdir(wsDir, { recursive: true })
    await mkdir(stateDir, { recursive: true })

    const wsId = WorkspaceId('ws-live-cite')
    const store = new RagliteWorkspaceStore(
      wsDir,
      computeWorkspaceHash(wsDir),
      stateDir,
      createNodeRagliteEngine(stateDir),
      { workspaceId: wsId },
    )
    disposables.push(() => store.close())

    const mdBytes = Buffer.from('# Policy\n\nSection 4.2 mandates 99.5% uptime and RFC-9110 compliance by 2026-09-01.\n', 'utf8')
    await store.importOriginal({
      name: 'policy.md',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(mdBytes)
          controller.close()
        },
      }),
      signal: AbortSignal.timeout(15_000),
      validateWorkspace: async () => {},
      reportIncomplete: () => {},
    })

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new NoopAdapter())
    const sessionId = SessionId('kb-live-cite')
    const wsObj: Workspace = {
      id: wsId,
      path: wsDir,
      title: 'live-cite',
      createdAt: '',
      updatedAt: '',
      sessionIds: [sessionId],
      async setTitle() {},
      async attachSession() {},
      async insertSessionBefore() {},
      async detachSession() {},
      async status() { return 'ok' },
    }
    ctx.provide('workspaceRegistry', {
      list: () => [wsObj],
      get: (id: WorkspaceId) => (id === wsId ? wsObj : undefined),
    })
    const loop = await mountAgentLoopTestHarness(ctx)
    disposables.push(async () => { await ctx.fiber.dispose() })
    const agent = await loop.create(sessionId, {
      provider: 'mock',
      model: 'mock',
    }, { cwd: wsDir })

    const manager: WorkspaceKnowledgeAccessManager = {
      forCanonicalWorkspace: () => store,
      forGlobal: () => store,
    }
    const lifetime = new AbortController()
    const dispose = registerKnowledgeTools(agent, manager, lifetime.signal, 'raglite')
    disposables.push(() => { dispose() })

    const searchRaw = await ctx.tools.execute({
      callId: ToolCallId('live-cite-search'),
      name: 'avenlo_kb_search',
      arguments: { query: '99.5% RFC-9110 88.8%' },
      agent,
      signal: new AbortController().signal,
    })
    const searchPayload = parseToolJson(searchRaw)
    const grounding = searchPayload.queryTokenGrounding as {
      verified?: boolean
      matchedTokens?: string[]
      unsupportedTokens?: string[]
    } | undefined
    expect(grounding?.verified).toBe(false)
    expect(grounding?.matchedTokens).toContain('99.5%')
    expect(grounding?.matchedTokens).toContain('RFC-9110')
    expect(grounding?.unsupportedTokens).toContain('88.8%')

    const hits = searchPayload.hits as Array<{ path: string; sha256?: string; revisionId?: string }>
    const top = hits[0]
    expect(top).toBeDefined()

    const readOkRaw = await ctx.tools.execute({
      callId: ToolCallId('live-cite-read-ok'),
      name: 'avenlo_kb_read',
      arguments: {
        path: top?.path,
        expected_sha256: top?.sha256,
        expected_revision_id: top?.revisionId,
        verify_claim: 'Policy mandates 99.5% uptime under RFC-9110.',
      },
      agent,
      signal: new AbortController().signal,
    })
    const readOkPayload = parseToolJson(readOkRaw)
    const verifyOk = readOkPayload.citationVerification as {
      verified?: boolean
      matchedTokens?: string[]
      unsupportedTokens?: string[]
    } | undefined
    expect(verifyOk?.verified).toBe(true)
    expect(verifyOk?.matchedTokens).toContain('99.5%')
    expect(verifyOk?.matchedTokens).toContain('RFC-9110')
    expect(verifyOk?.unsupportedTokens).toEqual([])

    const readBadRaw = await ctx.tools.execute({
      callId: ToolCallId('live-cite-read-bad'),
      name: 'avenlo_kb_read',
      arguments: {
        path: top?.path,
        expected_sha256: top?.sha256,
        expected_revision_id: top?.revisionId,
        verify_claim: 'Policy mandates 50% uptime under RFC-9999.',
      },
      agent,
      signal: new AbortController().signal,
    })
    const readBadPayload = parseToolJson(readBadRaw)
    const verifyBad = readBadPayload.citationVerification as {
      verified?: boolean
      unsupportedTokens?: string[]
    } | undefined
    expect(verifyBad?.verified).toBe(false)
    expect(verifyBad?.unsupportedTokens).toContain('50%')
    expect(verifyBad?.unsupportedTokens).toContain('RFC-9999')
  })
})
