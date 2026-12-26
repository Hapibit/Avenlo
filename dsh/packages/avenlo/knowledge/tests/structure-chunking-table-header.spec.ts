import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { disposeAllKnowledgeWorkers } from '../src/shared/sqlite-worker.ts'
import { parseDocumentBytes, readDocumentSlice } from '../src/parsers.ts'
import { verifyRagliteSearch } from '../src/raglite/citations.ts'
import { closeRagliteDatabases } from '../src/raglite/sqlite-index.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'
import type { WorkspaceKnowledgeUpload } from '../src/upload.ts'
import { computeWorkspaceHash } from '../src/workspace.ts'
import { buildTestPdf, buildTestXlsx } from './fixtures.ts'

function uploadBytes(bytes: Uint8Array, name: string): WorkspaceKnowledgeUpload {
  return {
    name,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    signal: new AbortController().signal,
    validateWorkspace: async () => {},
    reportIncomplete: (error) => { throw error },
  }
}

function buildDocxWithHeadingsAndTable(rows: readonly (readonly string[])[]): Uint8Array {
  const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const tableRowsXml = rows
    .map(cells => `<w:tr>${cells.map(c => `<w:tc><w:p><w:r><w:t>${esc(c)}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`)
    .join('')
  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>差旅管理制度</w:t></w:r></w:p>'
    + '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>国内城市住宿标准</w:t></w:r></w:p>'
    + `<w:tbl>${tableRowsXml}</w:tbl>`
    + '</w:body></w:document>'
  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '</Types>'
  return zipSync({
    '[Content_Types].xml': strToU8(contentTypesXml),
    'word/document.xml': strToU8(documentXml),
  })
}

describe('structure-aware chunking, tableHeader separation, and citation slice verification', () => {
  let tempDir: string
  let workspaceRoot: string
  let stateDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'avenlo-structure-chunk-'))
    workspaceRoot = join(tempDir, 'workspace')
    stateDir = join(tempDir, 'state')
    await mkdir(workspaceRoot, { recursive: true })
    await mkdir(stateDir, { recursive: true })
  })

  afterEach(async () => {
    closeRagliteDatabases()
    await disposeAllKnowledgeWorkers()
    await rm(tempDir, { recursive: true, force: true })
  })

  it('preserves XLSX sheet name in section, attaches tableHeader to row 165 of a 200-row sheet, and passes verifyRagliteSearch with 0 dropped hits', async () => {
    const header = ['员工工号', '姓名', '月度津贴', '所属部门']
    const dataRows = Array.from({ length: 200 }, (_, idx) => {
      const rowNo = idx + 2
      if (rowNo === 165) return ['EMP-9165', '林知夏', 8840, '量子计算部']
      return [`EMP-${String(1000 + idx)}`, `成员${idx}`, 3200 + (idx % 10) * 50, '基础架构组']
    })
    const xlsxBytes = buildTestXlsx([{ name: '薪资明细', rows: [header, ...dataRows] }])

    const extracted = await parseDocumentBytes('payroll.xlsx', xlsxBytes, { chunkTargetChars: 600 })
    expect(extracted.status).toBe('indexed')
    expect(extracted.chunks.length).toBeGreaterThan(3)
    for (const chunk of extracted.chunks) {
      // Red line #2: XLSX chunk.section MUST stay the pure worksheet name, never polluted with tableHeader
      expect(chunk.section).toBe('薪资明细')
    }
    const targetChunk = extracted.chunks.find(chunk => chunk.text.includes('EMP-9165'))
    expect(targetChunk).toBeDefined()
    expect(targetChunk?.tableHeader).toContain('员工工号')
    expect(targetChunk?.tableHeader).toContain('所属部门')
    expect(targetChunk?.text).not.toContain('员工工号')

    const embeddedInputs: string[] = []
    const engine = createNodeRagliteEngine(stateDir, () => ({
      modelKey: 'mock-embed',
      embed: async (texts) => {
        embeddedInputs.push(...texts)
        return texts.map(text =>
          text.includes('量子计算部') || (text.includes('EMP-9165') && text.includes('员工工号')) ? [1, 0] : [0, 1],
        )
      },
    }))
    const store = new RagliteWorkspaceStore(workspaceRoot, computeWorkspaceHash(workspaceRoot), stateDir, engine, {
      workspaceId: 'ws-xlsx',
    })
    await store.importOriginal(uploadBytes(xlsxBytes, 'payroll.xlsx'))

    // Embedding input for row 165 chunk includes [section, tableHeader, segmentText]
    expect(embeddedInputs.some(input =>
      input.includes('薪资明细') && input.includes('员工工号') && input.includes('EMP-9165'),
    )).toBe(true)

    // Query combining header term ('员工工号') + row 165 cell ('量子计算部') matches row 165 via BM25F section_tokens + body!
    const rawSearch = await store.search('员工工号 量子计算部')
    const verified = await verifyRagliteSearch(
      store,
      'ws-xlsx',
      rawSearch,
      new AbortController().signal,
      async () => {},
      true,
    )
    expect(verified.sourceVerificationFailed).toBeUndefined()
    expect(verified.hits.length).toBeGreaterThan(0)
    const topHit = verified.hits[0]!
    expect(topHit.section).toBe('薪资明细')
    expect(topHit.tableHeader).toContain('员工工号')
    expect(topHit.snippet).toContain('EMP-9165')
    expect(topHit.startLine).toBeLessThanOrEqual(165)
    expect(topHit.endLine).toBeGreaterThanOrEqual(165)

    // Direct readDocumentSlice verification on the exact cited sheet + line range
    const slice = await readDocumentSlice(topHit.path, xlsxBytes, {
      ...(topHit.section === undefined ? {} : { sheet: topHit.section }),
      ...(topHit.startLine === undefined ? {} : { startLine: topHit.startLine }),
      ...(topHit.endLine === undefined ? {} : { endLine: topHit.endLine }),
    })
    expect(slice.content.indexOf(topHit.snippet)).toBeGreaterThanOrEqual(0)
  })

  it('propagates tableHeader across 200-row CSV and 200-row Markdown GFM tables while keeping H1 > H2 section paths, code fences, and exact line numbers', async () => {
    const csvLines = [
      'SKU,ProductName,WarehouseZone,SafetyStock',
      ...Array.from({ length: 200 }, (_, idx) => {
        const lineNo = idx + 2
        if (lineNo === 172) return 'SKU-7720,CryoValvePro,Zone-North-9,420'
        return `SKU-${1000 + idx},StandardPart${idx},Zone-East-1,50`
      }),
    ]
    const csvBytes = new TextEncoder().encode(csvLines.join('\n') + '\n')

    const mdTableRows = Array.from({ length: 200 }, (_, idx) => {
      const rowIdx = idx + 1
      if (rowIdx === 158) return '| /v2/rerank-Burst | 240rps | 3500ms | P0核心链路 |'
      return `| /v1/item-${idx} | 60rps | 1000ms | 常规路由说明文本补充 |`
    })
    const mdContent = [
      '# 网关架构手册',
      '',
      '## 限流与超时规范',
      '',
      '```ts',
      'export const GATEWAY_TIMEOUT_MS = 3_500',
      'export function checkQuota(limit: number): boolean { return limit > 0 }',
      '```',
      '',
      '| 接口路径 | 限流阈值 | 超时毫秒 | 等级备注 |',
      '| --- | --- | --- | --- |',
      ...mdTableRows,
      '',
    ].join('\n')
    const mdBytes = new TextEncoder().encode(mdContent)

    const engine = createNodeRagliteEngine(join(stateDir, 'raglite-csv-md.sqlite'))
    const store = new RagliteWorkspaceStore(workspaceRoot, computeWorkspaceHash(workspaceRoot), stateDir, engine, {
      workspaceId: 'ws-csv-md',
    })
    await store.importOriginal(uploadBytes(csvBytes, 'inventory.csv'))
    await store.importOriginal(uploadBytes(mdBytes, 'gateway.md'))

    // Verify short TypeScript fence stayed intact inside one chunk with H1 > H2 section path
    const fenceRaw = await store.search('GATEWAY_TIMEOUT_MS checkQuota')
    const fenceVerified = await verifyRagliteSearch(
      store,
      'ws-csv-md',
      fenceRaw,
      new AbortController().signal,
      async () => {},
      true,
    )
    expect(fenceVerified.sourceVerificationFailed).toBeUndefined()
    expect(fenceVerified.hits[0]?.section).toBe('网关架构手册 > 限流与超时规范')
    expect(fenceVerified.hits[0]?.snippet).toContain('```ts')
    expect(fenceVerified.hits[0]?.snippet).toContain('checkQuota')

    // Verify 200-row Markdown GFM table continuation chunk carries tableHeader + H1 > H2 section and passes citation check
    const mdRaw = await store.search('接口路径 rerank-Burst')
    const mdVerified = await verifyRagliteSearch(
      store,
      'ws-csv-md',
      mdRaw,
      new AbortController().signal,
      async () => {},
      true,
    )
    expect(mdVerified.sourceVerificationFailed).toBeUndefined()
    expect(mdVerified.hits[0]?.section).toBe('网关架构手册 > 限流与超时规范')
    expect(mdVerified.hits[0]?.tableHeader).toBe('接口路径 | 限流阈值 | 超时毫秒 | 等级备注')
    expect(mdVerified.hits[0]?.snippet).toContain('/v2/rerank-Burst')

    // Verify 200-row CSV continuation chunk carries tableHeader and passes citation check
    const csvRaw = await store.search('WarehouseZone CryoValvePro')
    const csvVerified = await verifyRagliteSearch(
      store,
      'ws-csv-md',
      csvRaw,
      new AbortController().signal,
      async () => {},
      true,
    )
    expect(csvVerified.sourceVerificationFailed).toBeUndefined()
    expect(csvVerified.hits[0]?.tableHeader).toContain('SKU')
    expect(csvVerified.hits[0]?.tableHeader).toContain('WarehouseZone')
    expect(csvVerified.hits[0]?.snippet).toContain('SKU-7720')
    expect(csvVerified.hits[0]?.snippet).toContain('CryoValvePro')
  })

  it('maintains DOCX Heading 1..6 path stack and <w:tbl> tableHeader and splits long PDF pages at sentence boundaries', async () => {
    const docxRows: string[][] = [
      ['城市等级', '淡季住宿限额', '旺季住宿限额'],
      ...Array.from({ length: 80 }, (_, idx) =>
        idx === 65
          ? ['特级示范区', '880元/晚', '1080元/晚']
          : [`常规分区${idx}`, '450元/晚', '550元/晚']),
    ]
    const docxBytes = buildDocxWithHeadingsAndTable(docxRows)

    const engine = createNodeRagliteEngine(join(stateDir, 'raglite-docx.sqlite'))
    const store = new RagliteWorkspaceStore(workspaceRoot, computeWorkspaceHash(workspaceRoot), stateDir, engine, {
      workspaceId: 'ws-docx',
    })
    await store.importOriginal(uploadBytes(docxBytes, 'lodging.docx'))

    const docxRaw = await store.search('旺季住宿限额 特级示范区')
    const docxVerified = await verifyRagliteSearch(
      store,
      'ws-docx',
      docxRaw,
      new AbortController().signal,
      async () => {},
      true,
    )
    expect(docxVerified.sourceVerificationFailed).toBeUndefined()
    expect(docxVerified.hits[0]?.section).toBe('差旅管理制度 > 国内城市住宿标准')
    expect(docxVerified.hits[0]?.tableHeader).toBe('城市等级 | 淡季住宿限额 | 旺季住宿限额')
    expect(docxVerified.hits[0]?.snippet).toContain('特级示范区')

    // Sentence-aware PDF page splitting: must cut cleanly after '.' rather than mid-word
    const sentences = Array.from(
      { length: 24 },
      (_, idx) => `Sentence number ${idx + 1} explains deterministic chunk boundary preservation clearly.`,
    ).join('\n')
    const pdfBytes = buildTestPdf([sentences])
    const pdfExtracted = await parseDocumentBytes('sentences.pdf', pdfBytes, { chunkTargetChars: 400 })
    expect(pdfExtracted.status).toBe('indexed')
    expect(pdfExtracted.chunks.length).toBeGreaterThan(2)
    expect(pdfExtracted.chunks[0]?.text.endsWith('.')).toBe(true)
  })
})
