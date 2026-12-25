import { strToU8, zipSync } from 'fflate'
import { describe, expect, it, vi } from 'vitest'
import { isStructuralTocChunk, rankKnowledgeChunks, tokenizeKnowledgeText } from '../src/bm25.ts'
import { detectHeuristicHeadingLine } from '../src/parsers-tabular.ts'
import {
  detectKnowledgeFormat,
  extractCsvLines,
  extractDocxLines,
  extractPdfPages,
  extractPptxSlides,
  extractXlsxLines,
  MAX_OFFICE_UNCOMPRESSED_BYTES,
  parseDocumentBytes,
  readDocumentSlice,
} from '../src/parsers.ts'
import { buildTestDocx, buildTestPdf, buildTestPptx, buildTestXlsx } from './fixtures.ts'

function buildChineseCidPdf(text: string): Uint8Array {
  const hexCodes = Array.from(text, ch => (ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')).join('')
  const contentStream = `BT /F1 12 Tf 72 720 Td <${hexCodes}> Tj ET`
  const parts: string[] = ['%PDF-1.4\n']
  const offsets: number[] = [0]
  let byteLength = Buffer.byteLength(parts[0] ?? '', 'utf8')

  const pushObject = (id: number, body: string): void => {
    offsets[id] = byteLength
    const raw = `${id} 0 obj\n${body}\nendobj\n`
    parts.push(raw)
    byteLength += Buffer.byteLength(raw, 'utf8')
  }

  pushObject(1, '<< /Type /Catalog /Pages 2 0 R >>')
  pushObject(2, '<< /Type /Pages /Kids [5 0 R] /Count 1 >>')
  pushObject(
    3,
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [4 0 R] >>',
  )
  pushObject(
    4,
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /DW 1000 >>',
  )
  pushObject(
    5,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 6 0 R >>',
  )
  pushObject(6, `<< /Length ${Buffer.byteLength(contentStream, 'utf8')} >>\nstream\n${contentStream}\nendstream`)

  const totalObjects = 6
  const xrefOffset = byteLength
  const xrefLines = ['xref\n', `0 ${totalObjects + 1}\n`, '0000000000 65535 f \n']
  for (let id = 1; id <= totalObjects; id += 1) {
    const offset = offsets[id] ?? 0
    xrefLines.push(`${String(offset).padStart(10, '0')} 00000 n \n`)
  }
  const trailer =
    xrefLines.join('')
    + `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  parts.push(trailer)
  return new Uint8Array(Buffer.from(parts.join(''), 'utf8'))
}

describe('knowledge multi-format parsers and lexical ranking', () => {
  it.each(['😀', '𠀀'])('preserves %s at both overlapping chunk boundaries in text and slides', async (character) => {
    const body = `${'x'.repeat(849)}${character}${'y'.repeat(148)}${character}${'z'.repeat(600)}`
    const text = await parseDocumentBytes('guide.txt', strToU8(body))
    const slides = await parseDocumentBytes('guide.pptx', buildTestPptx([['Overview'], [body]]))

    expect(text.status).toBe('indexed')
    expect(slides.status).toBe('indexed')
    for (const chunks of [text.chunks, slides.chunks.filter(chunk => chunk.page === 2)]) {
      expect(chunks).toHaveLength(2)
      expect(chunks[0]?.text.endsWith(character)).toBe(true)
      expect(chunks[1]?.text.startsWith(character)).toBe(true)
      for (const chunk of chunks) expect(body).toContain(chunk.text)
    }
  })

  it('extracts multi-page PDF text with exact 1-based page numbers via pdfjs-dist', async () => {
    const pdfBytes = buildTestPdf([
      'Workspace knowledge base architecture overview',
      'Docker container network architecture\nBridge veth pair routing',
    ])
    const parsed = await parseDocumentBytes('docs/docker-guide.pdf', pdfBytes)
    expect(parsed.format).toBe('pdf')
    expect(parsed.status).toBe('indexed')
    expect(parsed.chunks).toHaveLength(2)
    expect(parsed.chunks[0]).toMatchObject({ page: 1 })
    expect(parsed.chunks[0]?.text).toContain('Workspace knowledge base architecture overview')
    expect(parsed.chunks[1]).toMatchObject({ page: 2 })
    expect(parsed.chunks[1]?.text).toContain('Docker container network architecture')

    const pageSlice = await readDocumentSlice('docs/docker-guide.pdf', pdfBytes, { page: 2 })
    expect(pageSlice.page).toBe(2)
    expect(pageSlice.content).toContain('Docker container network architecture')
    expect(pageSlice.content).not.toContain('Workspace knowledge base architecture overview')
  })

  it('marks a valid zero-text PDF as ocr_required with 0 chunks and never indexes placeholder text', async () => {
    const scannedPdfBytes = buildTestPdf(['', '   '])
    const parsed = await parseDocumentBytes('scans/handwritten.pdf', scannedPdfBytes)
    expect(parsed.format).toBe('pdf')
    expect(parsed.status).toBe('ocr_required')
    expect(parsed.diagnostic).toBe('PDF 无可提取文本层（可能为扫描件），当前未启用 OCR，未入正文索引')
    expect(parsed.chunks).toEqual([])
  })

  it('indexes a scan by page and reads cached OCR without invoking the recognizer again', async () => {
    const pdf = buildTestPdf(['', '   '])
    const recognizePages = vi.fn().mockResolvedValue([{ page: 2, text: '第二页扫描正文' }, { page: 1, text: ' First page scan ' }])
    const parsed = await parseDocumentBytes('scans/report.pdf', pdf, { pdfOcr: { key: 'fixture-ocr-v1', recognizePages } })
    expect(recognizePages).toHaveBeenCalledExactlyOnceWith(pdf, [1, 2], undefined)
    expect(parsed).toMatchObject({
      status: 'indexed', ocrKey: 'fixture-ocr-v1',
      ocrPages: [{ page: 1, text: 'First page scan' }, { page: 2, text: '第二页扫描正文' }],
    })
    expect(parsed.blankPages).toBeUndefined()
    expect(parsed.chunks.map(({ page, text }) => ({ page, text }))).toEqual([
      { page: 1, text: 'First page scan' }, { page: 2, text: '第二页扫描正文' },
    ])
    await expect(readDocumentSlice('scans/report.pdf', pdf, { page: 2 }, undefined, parsed.ocrPages))
      .resolves.toEqual({ format: 'pdf', page: 2, content: '第二页扫描正文', ocr: true })
    expect(recognizePages).toHaveBeenCalledTimes(1)
  })

  it('preserves native text and uses only valid OCR responses for the missing pages of a hybrid PDF', async () => {
    const pdf = buildTestPdf(['Native document text', '', ''])
    const recognizePages = vi.fn().mockResolvedValue([{ page: 1, text: 'Not the native page' }, { page: 2, text: 'Recognized scan' }])
    const parsed = await parseDocumentBytes('docs/hybrid.pdf', pdf, { pdfOcr: { key: 'fixture-ocr-v1', recognizePages } })
    expect(recognizePages).toHaveBeenCalledExactlyOnceWith(pdf, [2, 3], undefined)
    expect(parsed).toMatchObject({ status: 'indexed', blankPages: [3], ocrPages: [{ page: 2, text: 'Recognized scan' }] })
    expect(parsed.diagnostic).toContain('OCR')
    expect(parsed.chunks.map(({ page, text }) => ({ page, text }))).toEqual([
      { page: 1, text: 'Native document text' }, { page: 2, text: 'Recognized scan' },
    ])
    await expect(readDocumentSlice('docs/hybrid.pdf', pdf, { page: 1 }, undefined, [{ page: 1, text: 'Not the native page' }]))
      .resolves.toEqual({ format: 'pdf', page: 1, content: 'Native document text' })
    recognizePages.mockClear()
    const nativeOnly = await parseDocumentBytes('docs/native.pdf', buildTestPdf(['Text only']), {
      pdfOcr: { key: 'fixture-ocr-v1', recognizePages },
    })
    expect(recognizePages).not.toHaveBeenCalled()
    expect(nativeOnly.ocrKey).toBeUndefined()
  })

  it('keeps native PDF text when OCR fails or returns duplicate and oversized results', async () => {
    const pdf = buildTestPdf(['Original document text', '', '', ''])
    const recognizePages = vi.fn().mockRejectedValueOnce(new Error('provider unavailable')).mockResolvedValueOnce([
      { page: 2, text: 'First duplicate' }, { page: 2, text: 'Second duplicate' }, { page: 3, text: 'X'.repeat(1_000_001) },
    ])
    const options = { pdfOcr: { key: 'fixture-ocr-v1', recognizePages } }
    for (const output of [await parseDocumentBytes('docs/hybrid.pdf', pdf, options), await parseDocumentBytes('docs/hybrid.pdf', pdf, options)]) {
      expect(output).toMatchObject({ status: 'indexed', blankPages: [2, 3, 4], ocrKey: 'fixture-ocr-v1', ocrPages: [] })
      expect(output.diagnostic).toContain('OCR')
      expect(output.chunks.map(chunk => chunk.text)).toEqual(['Original document text'])
    }
  })

  it('distinguishes an invalid OCR response from a malformed PDF', async () => {
    const recognizePages = vi.fn().mockResolvedValue([{ page: 1, text: 'Expected page' }, { page: 2, text: 'Unexpected page' }])
    const options = { pdfOcr: { key: 'fixture-ocr-v1', recognizePages } }
    const oversizedResponse = await parseDocumentBytes('scans/one.pdf', buildTestPdf(['']), options)
    expect(oversizedResponse).toMatchObject({ status: 'ocr_required', ocrPages: [], blankPages: [1], chunks: [] })
    expect(oversizedResponse.diagnostic).toContain('返回的页数无效')

    recognizePages.mockClear()
    const brokenPdf = await parseDocumentBytes('scans/malformed.pdf', new Uint8Array(), options)
    expect(brokenPdf.status).toBe('error')
    expect(brokenPdf.diagnostic).toContain('解析 PDF 失败')
    expect(recognizePages).not.toHaveBeenCalled()
  })

  it('does not grant OCR a separate text budget or turn cancellation into a partial PDF', async () => {
    const pdf = buildTestPdf(['Native text consumes part of the budget', '', '', ''])
    const recognized = '界'.repeat(700_000)
    const parse = await parseDocumentBytes('docs/dense.pdf', pdf, {
      chunkTargetChars: 2_100_000,
      pdfOcr: { key: 'dense', recognizePages: () => Promise.resolve([2, 3, 4].map(page => ({ page, text: recognized }))) },
    })
    expect(parse).toMatchObject({ status: 'indexed', blankPages: [3, 4] })
    expect(parse.ocrPages?.map(page => page.page)).toEqual([2])

    const controller = new AbortController()
    const cancellation = new Error('OCR cancelled')
    await expect(parseDocumentBytes('docs/dense.pdf', pdf, {
      signal: controller.signal,
      pdfOcr: { key: 'cancel', recognizePages: () => {
        controller.abort(cancellation)
        return Promise.resolve([{ page: 2, text: 'Discard me' }])
      } },
    })).rejects.toBe(cancellation)
  })

  it('honors PDF cancellation and keeps a cited page accessible beyond the full-index budget', async () => {
    const pdf = buildTestPdf(['First page', 'Second page'])
    const cancelled = new Error('Cancelled fixture')
    await expect(extractPdfPages(pdf, { signal: AbortSignal.abort(cancelled) })).rejects.toBe(cancelled)
    await expect(extractPdfPages(pdf, { maxPages: 1 })).rejects.toThrow(/页数上限/u)
    const selected = await extractPdfPages(pdf, { targetPage: 2, maxPages: 1 })
    expect(selected.pages).toEqual(['Second page'])
  })

  it('retains Office table columns and binds presentation notes to their related slide', async () => {
    const docx = zipSync({ 'word/document.xml': strToU8(`<w:document><w:body><w:tbl><w:tr>
      <w:tc><w:p><w:r><w:t>左列</w:t></w:r></w:p></w:tc><w:tc/><w:tc><w:p><w:r><w:t>右列</w:t></w:r></w:p></w:tc>
      </w:tr></w:tbl></w:body></w:document>`) })
    expect((await readDocumentSlice('table.docx', docx)).content).toContain('左列 |  | 右列')

    const pptx = zipSync({
      'ppt/slides/slide1.xml': strToU8(`<p:sld><p:cSld><a:tbl><a:tr>
        <a:tc><a:p><a:r><a:t>左列</a:t></a:r></a:p></a:tc><a:tc/><a:tc><a:p><a:r><a:t>右列</a:t></a:r></a:p></a:tc>
        </a:tr></a:tbl></p:cSld></p:sld>`),
      'ppt/slides/_rels/slide1.xml.rels': strToU8('<Relationships><Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide7.xml"/></Relationships>'),
      'ppt/notesSlides/notesSlide7.xml': strToU8('<p:notes><p:cSld><a:p><a:r><a:t>演讲示例说明</a:t></a:r></a:p></p:cSld></p:notes>'),
    })
    const slide = await readDocumentSlice('slides.pptx', pptx, { page: 1 })
    expect(slide.content).toContain('左列 |  | 右列')
    expect(slide.content).toContain('演讲示例说明')

    const xlsx = zipSync({ 'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="C1"><v>3</v></c></row></sheetData></worksheet>') })
    expect((await readDocumentSlice('columns.xlsx', xlsx)).content).toContain('1 |  | 3')
  })

  it('extracts Chinese text from a CID PDF using UniGB-UCS2-H + CIDSystemInfo without a ToUnicode table', async () => {
    const expectedText = '中文知识库测试'
    const cidPdfBytes = buildChineseCidPdf(expectedText)

    const extracted = await extractPdfPages(cidPdfBytes)
    expect(extracted.numPages).toBe(1)
    expect(extracted.blankPages).toEqual([])
    expect(extracted.pages).toEqual([expectedText])

    const parsed = await parseDocumentBytes('docs/chinese-cid.pdf', cidPdfBytes)
    expect(parsed.format).toBe('pdf')
    expect(parsed.status).toBe('indexed')
    expect(parsed.chunks).toEqual([{ page: 1, text: expectedText }])

    const pageSlice = await readDocumentSlice('docs/chinese-cid.pdf', cidPdfBytes, { page: 1 })
    expect(pageSlice).toEqual({
      format: 'pdf',
      page: 1,
      content: expectedText,
    })
  })

  it('extracts DOCX paragraphs with heading section and paragraph range metadata', async () => {
    const docxBytes = buildTestDocx([
      { text: '分布式缓存方案', style: 'Heading1' },
      { text: '使用一致性哈希降低节点扩缩容的数据迁移比例。' },
      { text: '热点键采用本地二级缓存保护后端实例。' },
    ])
    const parsed = await parseDocumentBytes('specs/cache.docx', docxBytes)
    expect(parsed.format).toBe('docx')
    expect(parsed.status).toBe('indexed')
    expect(parsed.chunks.length).toBeGreaterThanOrEqual(1)
    expect(parsed.chunks[0]?.section).toContain('分布式缓存方案')
    expect(parsed.chunks[0]?.text).toContain('一致性哈希')
    expect(parsed.chunks[0]?.startLine).toBe(1)
    expect(parsed.chunks[0]?.endLine).toBe(3)
  })

  it('extracts PPTX slides sorted numerically with exact slide page citations', async () => {
    const slides = Array.from({ length: 10 }, (_, idx) => [
      `Slide ${idx + 1} header`,
      idx === 9 ? 'Tenth slide Kubernetes ingress topology' : `Content for slide ${idx + 1}`,
    ])
    const pptxBytes = buildTestPptx(slides)
    const parsed = await parseDocumentBytes('decks/k8s.pptx', pptxBytes)
    expect(parsed.format).toBe('pptx')
    expect(parsed.status).toBe('indexed')
    expect(parsed.chunks.map(chunk => chunk.page)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(parsed.chunks[9]?.text).toContain('Tenth slide Kubernetes ingress topology')

    const slide10 = await readDocumentSlice('decks/k8s.pptx', pptxBytes, { page: 10 })
    expect(slide10.page).toBe(10)
    expect(slide10.content).toContain('Tenth slide Kubernetes ingress topology')
  })

  it('extracts XLSX worksheets resolving both sharedStrings and inlineStr cells per sheet', async () => {
    const xlsxBytes = buildTestXlsx([
      {
        name: '核心服务矩阵',
        rows: [
          ['服务名称', '端口号', '职责说明'],
          ['鉴权网关', 8443, '负责双向 TLS 与令牌校验'],
          ['检索节点', 9200, '工作区全文词法倒排索引'],
        ],
      },
    ])
    const parsed = await parseDocumentBytes('tables/services.xlsx', xlsxBytes)
    expect(parsed.format).toBe('xlsx')
    expect(parsed.status).toBe('indexed')
    expect(parsed.chunks[0]?.section).toBe('核心服务矩阵')
    expect(parsed.chunks[0]?.startLine).toBe(1)
    expect(parsed.chunks[0]?.endLine).toBe(3)
    expect(parsed.chunks[0]?.text).toContain('鉴权网关')
    expect(parsed.chunks[0]?.text).toContain('8443')
    expect(parsed.chunks[0]?.text).toContain('负责双向 TLS 与令牌校验')
  })

  it('reads an exact XLSX worksheet so same-numbered rows from different sheets cannot mix', async () => {
    const xlsxBytes = buildTestXlsx([
      { name: 'Alpha', rows: Array.from({ length: 10 }, (_, index) => [`A-${index + 1}`]) },
      { name: 'Beta', rows: Array.from({ length: 10 }, (_, index) => [`B-${index + 1}`]) },
    ])
    const alpha = await readDocumentSlice('tables/two-sheets.xlsx', xlsxBytes, { sheet: 'Alpha', startLine: 10, endLine: 10 })
    expect(alpha).toMatchObject({ format: 'xlsx', sheet: 'Alpha', startLine: 10, endLine: 10, content: 'A-10' })
    const beta = await readDocumentSlice('tables/two-sheets.xlsx', xlsxBytes, { sheet: 'Beta', startLine: 10, endLine: 10 })
    expect(beta).toMatchObject({ sheet: 'Beta', content: 'B-10' })
    await expect(readDocumentSlice('tables/two-sheets.xlsx', xlsxBytes, { sheet: 'Missing' })).rejects.toThrow(/工作表不存在.*Missing/u)
    await expect(readDocumentSlice('tables/two-sheets.xlsx', xlsxBytes, { sheet: 'Alpha', startLine: 1, endLine: 2 }))
      .resolves.toMatchObject({ content: 'A-1\nA-2' })
  })

  it('parses CSV and TSV files into bounded row chunks with exact startLine and endLine', async () => {
    const csvLines = ['component,owner,latency_ms']
    for (let i = 1; i <= 45; i += 1) {
      csvLines.push(`service_${i},team_alpha_${i},${i * 10}ms_budget_description_for_row_${i}`)
    }
    const bytes = new TextEncoder().encode(csvLines.join('\n'))
    const parsed = await parseDocumentBytes('metrics/latency.csv', bytes, { chunkTargetChars: 500 })
    expect(parsed.format).toBe('csv')
    expect(parsed.status).toBe('indexed')
    expect(parsed.chunks.length).toBeGreaterThan(2)
    expect(parsed.chunks[0]?.startLine).toBe(1)
    const last = parsed.chunks[parsed.chunks.length - 1]
    expect(last?.endLine).toBe(46)
  })

  it('chunks UTF-8 Markdown and code files with overlap while preserving exact startLine and endLine', async () => {
    expect(detectKnowledgeFormat('src/engine.ts')).toBe('text')
    expect(detectKnowledgeFormat('archive/binary.bin')).toBeUndefined()

    const lines = Array.from({ length: 60 }, (_, idx) => `Line ${idx + 1}: Detailed design specification for module ${idx + 1} with deterministic line numbers.`)
    const bytes = new TextEncoder().encode(lines.join('\n'))
    const parsed = await parseDocumentBytes('notes/spec.md', bytes, { chunkTargetChars: 900 })
    expect(parsed.format).toBe('text')
    expect(parsed.status).toBe('indexed')
    expect(parsed.chunks.length).toBeGreaterThan(2)
    expect(parsed.chunks[0]?.startLine).toBe(1)
    const firstEnd = parsed.chunks[0]?.endLine ?? 0
    const secondStart = parsed.chunks[1]?.startLine ?? 0
    expect(secondStart).toBeLessThanOrEqual(firstEnd)
    expect(secondStart).toBeGreaterThan(1)

    const slice = await readDocumentSlice('notes/spec.md', bytes, { startLine: 10, endLine: 12 })
    expect(slice).toMatchObject({ startLine: 10, endLine: 12 })
    expect(slice.content.split('\n')).toHaveLength(3)
    expect(slice.content).toContain('Line 10:')
    expect(slice.content).toContain('Line 12:')
  })

  it('ranks both English tokens and Chinese CJK terms accurately via hybrid BM25 + substring scoring', () => {
    const tokens = tokenizeKnowledgeText('Docker 容器网络架构 v2')
    expect(tokens).toEqual(expect.arrayContaining(['docker', 'v2', '容器', '器网', '网络', '络架', '架构']))

    const docs = [
      { id: '1', path: 'notes/irrelevant.md', text: 'Frontend button padding and color palette tokens.' },
      { id: '2', path: 'docs/network.pdf', text: 'Docker 容器网络架构采用虚拟网桥与 veth 设备对实现隔离通信。' },
      { id: '3', path: 'notes/storage.md', text: '容器镜像分层存储采用 OverlayFS 文件系统。' },
    ]
    const cnHits = rankKnowledgeChunks(docs, '容器网络架构')
    expect(cnHits[0]?.item.id).toBe('2')
    expect(cnHits.map(hit => hit.item.id)).not.toContain('1')

    const enHits = rankKnowledgeChunks(docs, 'veth docker')
    expect(enHits[0]?.item.id).toBe('2')
  })

  it('skips non-required media entries in Office ZIPs while rejecting oversized or zip-bomb XML payloads', async () => {
    // 1. A 36 MiB media/binary payload inside a DOCX must be ignored by the unzip filter and never break extraction.
    const validDocXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + '<w:body><w:p><w:r><w:t>Safe paragraph beside huge embedded media</w:t></w:r></w:p></w:body></w:document>'
    const docxWithHugeMedia = zipSync({
      'word/document.xml': strToU8(validDocXml),
      'word/media/video.mp4': [new Uint8Array(36 * 1024 * 1024), { level: 1 }],
    })
    const parsedWithMedia = await parseDocumentBytes('docs/with-media.docx', docxWithHugeMedia)
    expect(parsedWithMedia.status).toBe('indexed')
    expect(parsedWithMedia.chunks[0]?.text).toContain('Safe paragraph beside huge embedded media')

    // 2. A single oversized word/document.xml (> 32 MiB uncompressed, ~105 KB compressed) must fail cleanly as status: 'error'.
    const bombDocXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + `<w:body><w:p><w:r><w:t>${'A'.repeat(33 * 1024 * 1024)}</w:t></w:r></w:p></w:body></w:document>`
    const bombDocx = zipSync({
      'word/document.xml': [strToU8(bombDocXml), { level: 1 }],
    })
    expect(bombDocx.byteLength).toBeLessThan(1024 * 1024)
    const parsedDocxBomb = await parseDocumentBytes('docs/bomb.docx', bombDocx)
    expect(parsedDocxBomb.status).toBe('error')
    expect(parsedDocxBomb.chunks).toEqual([])
    await expect(readDocumentSlice('docs/bomb.docx', bombDocx)).rejects.toThrow(/上限|oversized|超出/i)

    // 3. Cumulative uncompressed XML limit across multiple PPTX slides (4 * 9 MiB = 36 MiB > 32 MiB) must fail cleanly.
    const nineMbSlide =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
      + 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
      + `<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${'B'.repeat(9 * 1024 * 1024)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    const slideBytes = strToU8(nineMbSlide)
    const bombPptx = zipSync({
      'ppt/slides/slide1.xml': [slideBytes, { level: 1 }],
      'ppt/slides/slide2.xml': [slideBytes, { level: 1 }],
      'ppt/slides/slide3.xml': [slideBytes, { level: 1 }],
      'ppt/slides/slide4.xml': [slideBytes, { level: 1 }],
    })
    const parsedPptxBomb = await parseDocumentBytes('decks/bomb.pptx', bombPptx)
    expect(parsedPptxBomb.status).toBe('error')
    expect(parsedPptxBomb.chunks).toEqual([])

    // 4. Cumulative uncompressed XML limit across XLSX parts (sharedStrings + sheet1 = 36 MiB > 32 MiB) must fail cleanly.
    const largeSst =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>${'C'.repeat(18 * 1024 * 1024)}</t></si></sst>`
    const largeSheet =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${'D'.repeat(18 * 1024 * 1024)}</t></is></c></row></sheetData></worksheet>`
    const bombXlsx = zipSync({
      'xl/sharedStrings.xml': [strToU8(largeSst), { level: 1 }],
      'xl/worksheets/sheet1.xml': [strToU8(largeSheet), { level: 1 }],
    })
    const parsedXlsxBomb = await parseDocumentBytes('tables/bomb.xlsx', bombXlsx)
    expect(parsedXlsxBomb.status).toBe('error')
    expect(parsedXlsxBomb.chunks).toEqual([])

    // 5. Spoofed zero `originalSize` in ZIP central directory header on a 33 MiB deflate stream is also rejected cleanly.
    const spoofedBombDocx = new Uint8Array(bombDocx)
    const view = new DataView(spoofedBombDocx.buffer, spoofedBombDocx.byteOffset, spoofedBombDocx.byteLength)
    let patchedCdHeader = false
    for (let offset = spoofedBombDocx.byteLength - 22; offset >= 0; offset -= 1) {
      if (view.getUint32(offset, true) === 0x02014b50) {
        view.setUint32(offset + 24, 0, true)
        patchedCdHeader = true
        break
      }
    }
    expect(patchedCdHeader).toBe(true)
    const parsedSpoofedBomb = await parseDocumentBytes('docs/spoofed-bomb.docx', spoofedBombDocx)
    expect(parsedSpoofedBomb.status).toBe('error')
    expect(parsedSpoofedBomb.diagnostic).toMatch(/超出安全上限|大小元数据异常/)
    expect(parsedSpoofedBomb.chunks).toEqual([])
  }, 15_000)

  it('supports targetPage fast single-page PDF extraction and records blankPages on hybrid scanned PDFs', async () => {
    const hybridPdf = buildTestPdf([
      'Page 1 extractable text layer',
      '   ',
      'Page 3 conclusion appendix',
      '',
    ])

    const full = await extractPdfPages(hybridPdf)
    expect(full.numPages).toBe(4)
    expect(full.blankPages).toEqual([2, 4])

    const parsed = await parseDocumentBytes('docs/hybrid-scan.pdf', hybridPdf)
    expect(parsed.status).toBe('indexed')
    expect(parsed.blankPages).toEqual([2, 4])
    expect(parsed.chunks.map(c => c.page)).toEqual([1, 3])

    const singlePage3 = await extractPdfPages(hybridPdf, { targetPage: 3 })
    expect(singlePage3.numPages).toBe(4)
    expect(singlePage3.pages).toEqual(['Page 3 conclusion appendix'])
    expect(singlePage3.blankPages).toEqual([])

    const singleBlankPage2 = await extractPdfPages(hybridPdf, { targetPage: 2 })
    expect(singleBlankPage2.pages).toEqual([''])
    expect(singleBlankPage2.blankPages).toEqual([2])

    const slicePage3 = await readDocumentSlice('docs/hybrid-scan.pdf', hybridPdf, { page: 3 })
    expect(slicePage3).toEqual({
      format: 'pdf',
      page: 3,
      content: 'Page 3 conclusion appendix',
    })
  })

  it('splits camelCase identifiers and separates file-path vs body phrase boosts so searching "ts" never inflates unrelated .ts files', () => {
    const camelTokens = tokenizeKnowledgeText('resolveAgentWorkspaceRoot XMLHttpRequest2')
    expect(camelTokens).toEqual(
      expect.arrayContaining([
        'resolveagentworkspaceroot',
        'resolve',
        'agent',
        'workspace',
        'root',
        'xmlhttprequest2',
        'xml',
        'http',
        'request',
        '2',
      ]),
    )

    const docs = [
      { id: 'unrelated-ts-1', path: 'src/buttonLayout.ts', text: 'Renders primary flexbox padding and hover ring.' },
      { id: 'unrelated-ts-2', path: 'src/colorTheme.ts', text: 'Computes dark mode contrast variables.' },
      { id: 'relevant-md', path: 'notes/compiler.md', text: 'How the ts compiler checks project references.' },
    ]

    const tsHits = rankKnowledgeChunks(docs, 'ts')
    expect(tsHits.map(hit => hit.item.id)).toEqual(['relevant-md'])

    const camelHits = rankKnowledgeChunks(docs, 'button layout')
    expect(camelHits[0]?.item.id).toBe('unrelated-ts-1')

    const explicitFileHits = rankKnowledgeChunks(docs, 'colorTheme.ts')
    expect(explicitFileHits[0]?.item.id).toBe('unrelated-ts-2')
  })

  it('maps XLSX sheet names strictly by workbook.xml r:id -> workbook.xml.rels Target even after sheet deletion/reordering', async () => {
    // sheet1.xml was deleted; remaining sheet2.xml & sheet3.xml are reordered and use non-sequential rIds
    // plus both relative (`worksheets/...`) and root-prefixed (`/xl/worksheets/...`) targets.
    const workbookXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
      + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + '<sheets>'
      + '<sheet name="新版概览" sheetId="3" r:id="rId9"/>'
      + '<sheet name="旧表二重命名" sheetId="2" r:id="rId4"/>'
      + '<sheet name="自定义报告" sheetId="7" r:id="rId12"/>'
      + '</sheets></workbook>'
    const relsXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet2.xml"/>'
      + '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>'
      + '<Relationship Id="rId12" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="./worksheets/custom_report.xml"/>'
      + '</Relationships>'
    const sheet2Xml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>来自sheet2的明细</t></is></c></row></sheetData></worksheet>'
    const sheet3Xml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>来自sheet3的总览</t></is></c></row></sheetData></worksheet>'
    const customXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>来自自定义路径</t></is></c></row></sheetData></worksheet>'

    const reorderedXlsx = zipSync({
      'xl/workbook.xml': strToU8(workbookXml),
      'xl/_rels/workbook.xml.rels': strToU8(relsXml),
      'xl/worksheets/sheet2.xml': strToU8(sheet2Xml),
      'xl/worksheets/sheet3.xml': strToU8(sheet3Xml),
      'xl/worksheets/custom_report.xml': strToU8(customXml),
    })

    const parsed = await parseDocumentBytes('tables/reordered.xlsx', reorderedXlsx)
    expect(parsed.status).toBe('indexed')
    expect(parsed.chunks).toEqual([
      { startLine: 1, endLine: 1, section: '新版概览', text: '来自sheet3的总览' },
      { startLine: 1, endLine: 1, section: '旧表二重命名', text: '来自sheet2的明细' },
      { startLine: 1, endLine: 1, section: '自定义报告', text: '来自自定义路径' },
    ])
  })

  it('parses a ~10 MiB CSV asynchronously without blocking the event loop (max lag < 100ms)', async () => {
    const row = 'service_alpha,region_cn_east,latency_ok,payload_padding_0123456789abcdef\n'
    const rowCount = Math.floor((9.8 * 1024 * 1024) / row.length)
    const csvBytes = new TextEncoder().encode(`name,region,status,detail\n${row.repeat(rowCount)}`)

    let maxLagMs = 0
    let lastTick = performance.now()
    const sampler = setInterval(() => {
      const now = performance.now()
      const lag = Math.max(0, now - lastTick - 5)
      if (lag > maxLagMs) maxLagMs = lag
      lastTick = now
    }, 5)

    try {
      const parsed = await parseDocumentBytes('metrics/large.csv', csvBytes)
      expect(parsed.status).toBe('indexed')
      expect(parsed.chunks.length).toBeGreaterThan(1000)
      expect(maxLagMs).toBeLessThan(100)
    } finally {
      clearInterval(sampler)
    }
  })

  it('rejects spoofed originalSize: 1 deflate bombs and oversized single/cumulative compressed ZIP entries in filter', async () => {
    const patchCentralDirectorySizes = (
      zipBytes: Uint8Array,
      patch: { readonly compressedSize?: number; readonly originalSize: number },
    ): Uint8Array => {
      const copy = new Uint8Array(zipBytes)
      const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength)
      let patchedCount = 0
      for (let offset = 0; offset <= copy.byteLength - 46; offset += 1) {
        if (view.getUint32(offset, true) === 0x02014b50) {
          const nameLen = view.getUint16(offset + 28, true)
          const extraLen = view.getUint16(offset + 30, true)
          const commentLen = view.getUint16(offset + 32, true)
          if (offset + 46 + nameLen + extraLen + commentLen <= copy.byteLength) {
            if (patch.compressedSize !== undefined) {
              view.setUint32(offset + 20, patch.compressedSize, true)
            }
            view.setUint32(offset + 24, patch.originalSize, true)
            patchedCount += 1
            offset += 45 + nameLen + extraLen + commentLen
          }
        }
      }
      expect(patchedCount).toBeGreaterThan(0)
      return copy
    }

    // 1. High-ratio deflate bomb (~35 KB compressed -> 33 MiB inflated) with spoofed `originalSize: 1`.
    const deflateBombXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + `<w:body><w:p><w:r><w:t>${'Z'.repeat(33 * 1024 * 1024)}</w:t></w:r></w:p></w:body></w:document>`
    const deflateBombDocx = patchCentralDirectorySizes(
      zipSync({ 'word/document.xml': [strToU8(deflateBombXml), { level: 1 }] }),
      { originalSize: 1 },
    )
    const parsedSpoofedOneBomb = await parseDocumentBytes('docs/spoofed-one-bomb.docx', deflateBombDocx)
    expect(parsedSpoofedOneBomb.status).toBe('error')
    expect(parsedSpoofedOneBomb.diagnostic).toMatch(/超出安全上限|大小元数据异常/)
    expect(parsedSpoofedOneBomb.chunks).toEqual([])
    await expect(readDocumentSlice('docs/spoofed-one-bomb.docx', deflateBombDocx)).rejects.toThrow(/超出安全上限|大小元数据异常/)

    // 2. Single deflate entry (`compression = 8`) with `file.size > MAX_OFFICE_UNCOMPRESSED_BYTES` and spoofed small `originalSize`.
    const sampleXml = strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${'<w:p><w:r><w:t>x</w:t></w:r></w:p>'.repeat(200)}</w:body></w:document>`,
    )
    const singleOversizedCompressed = patchCentralDirectorySizes(
      zipSync({ 'word/document.xml': [sampleXml, { level: 6 }] }),
      { compressedSize: 32 * 1024 * 1024 + 4096, originalSize: 32 * 1024 * 1024 - 4096 },
    )
    const parsedSingleOversized = await parseDocumentBytes('docs/oversized-compressed.docx', singleOversizedCompressed)
    expect(parsedSingleOversized.status).toBe('error')
    expect(parsedSingleOversized.diagnostic).toContain('条目压缩体积超出安全上限')
    expect(parsedSingleOversized.chunks).toEqual([])

    // 3. Multiple entries exceed the inflated byte limit even though the declared total stays below it.
    const slideSample = strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">${'<a:p><a:t>s</a:t></a:p>'.repeat(200)}</p:sld>`,
    )
    const cumulativeOversizedCompressed = patchCentralDirectorySizes(
      zipSync({
        'ppt/slides/slide1.xml': [slideSample, { level: 6 }],
        'ppt/slides/slide2.xml': [slideSample, { level: 6 }],
      }),
      { compressedSize: 17 * 1024 * 1024, originalSize: 15 * 1024 * 1024 },
    )
    const parsedCumulativeOversized = await parseDocumentBytes('decks/cumulative-compressed.pptx', cumulativeOversizedCompressed)
    expect(parsedCumulativeOversized.status).toBe('error')
    expect(parsedCumulativeOversized.diagnostic).toContain('累计压缩体积超出安全上限')
    expect(parsedCumulativeOversized.chunks).toEqual([])
  })

  it('yields to the event loop across batches while walking large XLSX sharedStrings.xml', async () => {
    const itemCount = 1_250
    const sstXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${String(itemCount)}" uniqueCount="${String(itemCount)}">`
      + Array.from({ length: itemCount }, (_, idx) => `<si><t>共享词条_${String(idx)}</t></si>`).join('')
      + '</sst>'
    const sheetXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
      + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>600</v></c><c r="C1" t="s"><v>1249</v></c></row>'
      + '</sheetData></worksheet>'
    const xlsxBytes = zipSync({
      'xl/sharedStrings.xml': strToU8(sstXml),
      'xl/worksheets/sheet1.xml': strToU8(sheetXml),
    })

    let immediateTicks = 0
    let parsingDone = false
    const pumpTick = (): void => {
      if (parsingDone) return
      immediateTicks += 1
      setImmediate(pumpTick)
    }
    setImmediate(pumpTick)

    const parsed = await parseDocumentBytes('tables/large-sst.xlsx', xlsxBytes)
    parsingDone = true

    expect(parsed.status).toBe('indexed')
    expect(parsed.chunks[0]?.text).toBe('共享词条_0 | 共享词条_600 | 共享词条_1249')
    // 1,250 `<si>` items yield at 500 and 1,000 inside `walkSst` plus post-stage yields (>= 3 turns).
    expect(immediateTicks).toBeGreaterThanOrEqual(3)
  })
})

function patchZipEntryUncompressedSize(zipBytes: Uint8Array, filename: string, spoofedSize: number): Uint8Array {
  const patched = Uint8Array.from(zipBytes)
  const view = new DataView(patched.buffer, patched.byteOffset, patched.byteLength)
  const nameBytes = strToU8(filename)
  const matchesAt = (offset: number): boolean => {
    for (let i = 0; i < nameBytes.length; i += 1) {
      if (patched[offset + i] !== nameBytes[i]) return false
    }
    return true
  }
  let patchedLocal = 0
  let patchedCentral = 0
  for (let i = 0; i + 46 <= patched.length; i += 1) {
    const sig = view.getUint32(i, true)
    if (sig === 0x04034b50 && i + 30 + nameBytes.length <= patched.length) {
      const nameLen = view.getUint16(i + 26, true)
      if (nameLen === nameBytes.length && matchesAt(i + 30)) {
        view.setUint32(i + 22, spoofedSize >>> 0, true)
        patchedLocal += 1
      }
    } else if (sig === 0x02014b50 && i + 46 + nameBytes.length <= patched.length) {
      const nameLen = view.getUint16(i + 28, true)
      if (nameLen === nameBytes.length && matchesAt(i + 46)) {
        view.setUint32(i + 24, spoofedSize >>> 0, true)
        patchedCentral += 1
      }
    }
  }
  expect(patchedLocal).toBe(1)
  expect(patchedCentral).toBe(1)
  return patched
}

describe('Office streaming unzip limits', () => {
  it('aborts deflate zip bombs in streaming unzip when both local and central headers spoof small sizes', async () => {
    const oversizedPayload = 'A'.repeat(MAX_OFFICE_UNCOMPRESSED_BYTES + 256 * 1024)
    const xml = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${oversizedPayload}</w:t></w:r></w:p></w:body></w:document>`
    const rawZip = zipSync({
      '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
      'word/document.xml': strToU8(xml),
    }, { level: 9 })
    const spoofed = patchZipEntryUncompressedSize(rawZip, 'word/document.xml', 524_288)
    await expect(extractDocxLines(spoofed)).rejects.toThrow('实际解压体积超出安全上限')
    const parsed = await parseDocumentBytes('bomb.docx', spoofed)
    expect(parsed.status).toBe('error')
  })

  it('extracts stored (compression method 0) Office XML entries via UnzipPassThrough', async () => {
    const rawZip = zipSync({
      '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
      'word/document.xml': strToU8('<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Stored OOXML text</w:t></w:r></w:p></w:body></w:document>'),
    }, { level: 0 })
    const lines = await extractDocxLines(rawZip)
    expect(lines).toEqual([{ lineNumber: 1, text: 'Stored OOXML text' }])
  })

  it('interrupts DOCX, PPTX, XLSX, and streaming CSV extraction promptly when AbortSignal aborts', async () => {
    const abortReason = new Error('upload aborted by user')
    const preAborted = new AbortController()
    preAborted.abort(abortReason)

    const docxBytes = buildTestDocx([{ text: 'first paragraph' }])
    const pptxBytes = buildTestPptx([['Slide 1'], ['Slide 2'], ['Slide 3']])
    const xlsxBytes = buildTestXlsx([{ name: 'Sheet1', rows: [['ColA', 'ColB'], ['1', '2']] }])
    const csvSmall = strToU8('a,b\n1,2\n')

    await expect(extractDocxLines(docxBytes, preAborted.signal)).rejects.toBe(abortReason)
    await expect(extractPptxSlides(pptxBytes, preAborted.signal)).rejects.toBe(abortReason)
    await expect(extractXlsxLines(xlsxBytes, preAborted.signal)).rejects.toBe(abortReason)
    await expect(extractCsvLines(csvSmall, 'csv', undefined, preAborted.signal)).rejects.toBe(abortReason)
    await expect(parseDocumentBytes('doc.docx', docxBytes, { signal: preAborted.signal })).rejects.toBe(abortReason)
    await expect(readDocumentSlice('doc.docx', docxBytes, {}, preAborted.signal)).rejects.toBe(abortReason)

    // Mid-stream abort across yield boundaries:
    const largeDocx = buildTestDocx(Array.from({ length: 650 }, (_, idx) => ({ text: `Paragraph ${String(idx)}` })))
    const docxController = new AbortController()
    setImmediate(() => { docxController.abort(abortReason) })
    await expect(extractDocxLines(largeDocx, docxController.signal)).rejects.toBe(abortReason)

    const pptxController = new AbortController()
    setImmediate(() => { pptxController.abort(abortReason) })
    await expect(extractPptxSlides(pptxBytes, pptxController.signal)).rejects.toBe(abortReason)

    const largeXlsx = buildTestXlsx([{
      name: 'LargeSheet',
      rows: Array.from({ length: 650 }, (_, idx) => [`Row_${String(idx)}`, String(idx)]),
    }])
    const xlsxController = new AbortController()
    setImmediate(() => { xlsxController.abort(abortReason) })
    await expect(extractXlsxLines(largeXlsx, xlsxController.signal)).rejects.toBe(abortReason)

    const largeCsvText = Array.from({ length: 3000 }, (_, idx) => `colA_${String(idx)},colB_${String(idx)},payload_padding_text\n`).join('')
    const largeCsvBytes = strToU8(largeCsvText)
    const csvController = new AbortController()
    setImmediate(() => { csvController.abort(abortReason) })
    await expect(extractCsvLines(largeCsvBytes, 'csv', undefined, csvController.signal)).rejects.toBe(abortReason)

    const nonErrorCsvAbort = new AbortController()
    await expect(extractCsvLines(
      csvSmall,
      'csv',
      undefined,
      nonErrorCsvAbort.signal,
      (firstLine) => {
        nonErrorCsvAbort.abort('csv string abort')
        return firstLine + 100
      },
    )).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && err.name === 'AbortError' && err.message === 'csv string abort',
    )
  })
})

describe('compact TOC detection and trailing-dot heuristic headings', () => {
  it('detects compact Overview/Index and 3-4 line non-dotted TOC blocks without false positives on prose, IPs, or tables', () => {
    expect(isStructuralTocChunk(undefined, [
      'Overview',
      'Chapter 1 Architecture 12',
      'Chapter 2 Storage Engine 24',
      'Chapter 3 Security Model 36',
    ].join('\n'))).toBe(true)

    expect(isStructuralTocChunk(undefined, [
      'Index',
      '1.1 System Overview 4',
      '1.2 Deployment Guide 10',
    ].join('\n'))).toBe(true)

    expect(isStructuralTocChunk(undefined, [
      'Chapter 1 Architecture 12',
      'Chapter 2 Storage Engine 24',
      'Chapter 3 Security Model 36',
    ].join('\n'))).toBe(true)

    // Zero false positives on prose, IPs, non-TOC numbered metrics, and GFM tables
    expect(isStructuralTocChunk('Overview', 'This service uses port 8080 and internal IP 10.0.0.1 for routing.')).toBe(false)
    expect(isStructuralTocChunk(undefined, [
      '10.0.0.1 primary gateway node',
      '192.168.1.10 secondary standby node',
      '172.16.0.5 metrics collector node',
    ].join('\n'))).toBe(false)
    expect(isStructuralTocChunk(undefined, [
      '1 Latency threshold 100',
      '2 Port binding 8080',
      '3 Pool size 64',
    ].join('\n'))).toBe(false)
    expect(isStructuralTocChunk(undefined, [
      '| Chapter 1 | Architecture | 12 |',
      '| Chapter 2 | Storage | 24 |',
      '| Chapter 3 | Security | 36 |',
    ].join('\n'))).toBe(false)
  })

  it('supports trailing dot on numbered headings like 3.2.1. 标题 in detectHeuristicHeadingLine and chunking', async () => {
    expect(detectHeuristicHeadingLine('3.2.1. 标题')).toEqual({ level: 3, title: '3.2.1. 标题' })
    expect(detectHeuristicHeadingLine('3.2. 日志压缩')).toEqual({ level: 2, title: '3.2. 日志压缩' })
    expect(detectHeuristicHeadingLine('3.2.1. 这是一句以句号结尾的正文。')).toBeUndefined()

    const parsed = await parseDocumentBytes('manual.txt', strToU8([
      '3.2. 日志压缩',
      '本节介绍日志压缩的背景与参数。',
      '3.2.1. 快照校验机制',
      '每次生成快照后校验 CRC64 摘要。',
    ].join('\n')))
    expect(parsed.status).toBe('indexed')
    expect(parsed.chunks[0]?.section).toBe('3.2. 日志压缩')
    const subChunk = parsed.chunks.find(c => c.section === '3.2. 日志压缩 > 3.2.1. 快照校验机制')
    expect(subChunk).toBeDefined()
    expect(subChunk?.text).toContain('CRC64')
  })

  it('truncates XLSX sheetTableHeader at 300 UTF-16 code units without splitting surrogate pairs', async () => {
    const boundaryHeader = `${'h'.repeat(299)}🚀tail`
    const xlsxBytes = buildTestXlsx([
      {
        name: 'EmojiSheet',
        rows: [
          [boundaryHeader],
          ['row-2-value'],
        ],
      },
    ])
    const lines = await extractXlsxLines(xlsxBytes)
    expect(lines).toHaveLength(2)
    expect(lines[1]?.tableHeader).toBe('h'.repeat(299))
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(lines[1]?.tableHeader ?? '')).toBe(false)
  })
})
