/** Import and original-source citations for the built-in Codfish knowledge engine. */
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { detectKnowledgeFormat, parseDocumentBytes, readDocumentSlice } from '../src/codfish/import.ts'
import { buildTestDocx, buildTestPdf, buildTestPptx, buildTestXlsx } from './fixtures.ts'

describe('Codfish workspace document import', () => {
  it('packs adjacent paragraphs within each section and retains short sibling sections', async () => {
    const path = 'notes/runbook.markdown'
    const bytes = strToU8('# 项目手册\r\n\r\n## 启动\r\n\r\n蓝鲸口令：ALPHA42。\r\n\r\n先备份。\r\n\r\n## 回滚\r\n\r\n恢复暗号：BETA77。')
    expect(detectKnowledgeFormat(path)).toBe('text')
    const parsed = await parseDocumentBytes(path, bytes)
    expect(parsed.chunks).toEqual([
      { text: '# 项目手册', section: '项目手册', startLine: 1, endLine: 1 },
      { text: '## 启动\n\n蓝鲸口令：ALPHA42。\n\n先备份。', section: '项目手册 > 启动', startLine: 3, endLine: 7 },
      { text: '## 回滚\n\n恢复暗号：BETA77。', section: '项目手册 > 回滚', startLine: 9, endLine: 11 },
    ])
    await expect(readDocumentSlice(path, bytes, { startLine: 9, endLine: 11 }))
      .resolves.toMatchObject({ content: '## 回滚\n\n恢复暗号：BETA77。', startLine: 9, endLine: 11 })
  })

  it('keeps long overlapping spans within the configured maximum and Unicode boundaries', async () => {
    const line = `${'😀'.repeat(142)}中${'😀'.repeat(150)}末尾 QWERTY91。`
    const bytes = strToU8(`# 长段\n\n${line}\n\n最后确认。\n\n# 下一节\n\n禁入内容。`)
    const parsed = await parseDocumentBytes('notes/emoji.md', bytes, { chunkTargetChars: 201 })
    const combined = parsed.chunks.map(chunk => chunk.text).join('\n')
    expect(parsed.chunks.length).toBeGreaterThan(3)
    expect(parsed.chunks.every(chunk => chunk.text.length <= 201 && chunk.text.isWellFormed())).toBe(true)
    expect(parsed.chunks.filter(chunk => chunk.section === '长段').every(chunk => !chunk.text.includes('禁入内容'))).toBe(true)
    expect(combined).toContain('末尾 QWERTY91。')
    expect(combined).toContain('最后确认。')
    expect(parsed.chunks.filter(chunk => chunk.text.startsWith('😀')).every(chunk => chunk.startLine === 3)).toBe(true)
  })

  it('keeps heading-looking lines inside a Markdown code fence in their original section', async () => {
    const bytes = strToU8('# 命令\n\n```sh\n# 这是注释\necho ready\n```\n\n## 结果\n\n已就绪。')
    const parsed = await parseDocumentBytes('notes/command.md', bytes)
    expect(parsed.chunks).toMatchObject([
      { section: '命令', startLine: 1, endLine: 6 },
      { section: '命令 > 结果', startLine: 8, endLine: 10 },
    ])
  })

  it('keeps oversized heading labels bounded while preserving their complete source lines', async () => {
    const heading = `# 标题${'😀'.repeat(1800)}尾部XY405`
    const bytes = strToU8(`${heading}\n\n末尾正文`)
    const parsed = await parseDocumentBytes('notes/wide-heading.md', bytes, { chunkTargetChars: 301 })
    expect(parsed.chunks.length).toBeGreaterThan(10)
    expect(parsed.chunks.every(chunk => chunk.section !== undefined
      && chunk.section.length < 256 && chunk.section.isWellFormed())).toBe(true)
    expect(parsed.chunks.some(chunk => chunk.text.includes('尾部XY405'))).toBe(true)
    await expect(readDocumentSlice('notes/wide-heading.md', bytes, { startLine: 1, endLine: 1 }))
      .resolves.toMatchObject({ content: heading })
  })

  it('decodes short GB18030 exports with the same decoder for import and citation reads', async () => {
    const bytes = Buffer.from('c8ddb6f7', 'hex')
    const path = 'notes/export.log'
    expect((await parseDocumentBytes(path, bytes)).chunks)
      .toEqual([{ text: '容恩', startLine: 1, endLine: 1 }])
    await expect(readDocumentSlice(path, bytes, { startLine: 1, endLine: 1 }))
      .resolves.toMatchObject({ content: '容恩', startLine: 1, endLine: 1 })
  })

  it('rejects PDF bytes and control byte garbage renamed to plain text', async () => {
    const controlBytes = Uint8Array.of(65, 9, 66, 0, 67)
    const disguised = buildTestPdf(['This must not be indexed as raw text'])
    for (const bytes of [controlBytes, disguised]) {
      const parsed = await parseDocumentBytes('fake.txt', bytes)
      expect(parsed).toMatchObject({ status: 'error', chunks: [] })
      await expect(readDocumentSlice('fake.txt', bytes)).rejects.toThrow()
    }
  })

  it('keeps PDF source page numbers and only indexes accepted OCR for blank pages', async () => {
    const path = 'notes/hybrid.pdf'
    const bytes = buildTestPdf(['Native architecture', '', 'Native appendix'])
    const parsed = await parseDocumentBytes(path, bytes, {
      pdfOcr: {
        key: 'local-test-ocr',
        async recognizePages(_bytes, pages) { return pages.map(page => ({ page, text: 'Recognized page' })) },
      },
    })
    expect(parsed).toMatchObject({ format: 'pdf', status: 'indexed', ocrKey: 'local-test-ocr' })
    expect(parsed.chunks).toEqual([
      { page: 1, text: 'Native architecture' },
      { page: 2, text: 'Recognized page' },
      { page: 3, text: 'Native appendix' },
    ])
    await expect(readDocumentSlice(path, bytes, { page: 2 }, undefined, parsed.ocrPages))
      .resolves.toEqual({ format: 'pdf', page: 2, ocr: true, content: 'Recognized page' })
    await expect(parseDocumentBytes(path, buildTestPdf(['']))).resolves.toMatchObject({
      status: 'ocr_required', chunks: [], blankPages: [1],
    })
  })

  it('keeps Word paragraphs, slide numbers, and same-numbered Excel rows attached to the original source', async () => {
    const word = buildTestDocx([
      { style: 'Heading1', text: '变更通知' }, { text: '审批号 DOCKILO51' },
      { style: 'Heading1', text: '附录' }, { text: '清理完成' },
    ])
    const slides = buildTestPptx([['故障说明', '追踪码 SLIDEZULU77'], ['验收记录', '追踪码 SLIDEDELTA62']])
    const book = buildTestXlsx([{ name: '登记', rows: [['用例'], ['审批码']] }, { name: '回滚', rows: [['失败'], ['SHEETYANKEE38']] }])
    expect((await parseDocumentBytes('memo.docx', word)).chunks).toMatchObject([
      { section: '变更通知', startLine: 1, endLine: 2, text: '变更通知\n审批号 DOCKILO51' },
      { section: '附录', startLine: 3, endLine: 4, text: '附录\n清理完成' },
    ])
    expect((await parseDocumentBytes('slides.pptx', slides)).chunks).toMatchObject([
      { page: 1, section: '故障说明' },
      { page: 2, section: '验收记录' },
    ])
    expect((await parseDocumentBytes('routes.xlsx', book)).chunks).toMatchObject([
      { section: '登记', startLine: 1, endLine: 2, text: '用例\n审批码' },
      { section: '回滚', startLine: 1, endLine: 2, text: '失败\nSHEETYANKEE38' },
    ])
    await expect(readDocumentSlice('routes.xlsx', book, { sheet: '回滚', startLine: 2, endLine: 2 }))
      .resolves.toEqual({ format: 'xlsx', sheet: '回滚', startLine: 2, endLine: 2, content: 'SHEETYANKEE38' })
  })

  it('decodes Chinese XML character references in workbook cells without reinterpreting escaped literal references', async () => {
    const path = 'routes.xlsx'
    const book = zipSync({
      'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="回滚" sheetId="1"/></sheets></workbook>'),
      'xl/worksheets/sheet1.xml': strToU8(
        '<worksheet><sheetData><row r="9"><c r="A9" t="inlineStr"><is><t>&#22833;&#x8D25; &amp;#22833; &lt;内&gt;</t></is></c></row></sheetData></worksheet>',
      ),
    })
    expect((await parseDocumentBytes(path, book)).chunks)
      .toEqual([{ section: '回滚', startLine: 9, endLine: 9, text: '失败 &#22833; <内>' }])
    await expect(readDocumentSlice(path, book, { sheet: '回滚', startLine: 9, endLine: 9 }))
      .resolves.toEqual({ format: 'xlsx', sheet: '回滚', startLine: 9, endLine: 9, content: '失败 &#22833; <内>' })
  })

  it('does not expand custom Office XML entities', async () => {
    const book = zipSync({
      'xl/worksheets/sheet1.xml': strToU8(
        '<!DOCTYPE worksheet [<!ENTITY injection "UNTRUSTED_TEXT">]><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>&injection;</t></is></c></row></sheetData></worksheet>',
      ),
    })
    await expect(parseDocumentBytes('routes.xlsx', book)).resolves.toMatchObject({ status: 'error', chunks: [] })
  })

  it('allows other Node work to run during a 10 MiB CSV import and keeps the final row', async () => {
    const row = 'service_alpha,region_cn_east,latency_ok,payload_padding_0123456789abcdef\n'
    const rowCount = Math.ceil((10 * 1024 * 1024) / row.length)
    const bytes = strToU8(`name,region,status,detail\n${row.repeat(rowCount - 1)}last_node,终检,passed,END4059\n`)
    let ticks = 0
    const sampler = setInterval(() => { ticks += 1 }, 5)
    try {
      const parsed = await parseDocumentBytes('metrics.csv', bytes)
      expect(parsed.status).toBe('indexed')
      expect(parsed.chunks.at(-1)).toMatchObject({ endLine: rowCount + 1 })
      expect(parsed.chunks.at(-1)?.text).toContain('last_node | 终检 | passed | END4059')
      expect(ticks).toBeGreaterThan(4)
    } finally {
      clearInterval(sampler)
    }
  })
})
