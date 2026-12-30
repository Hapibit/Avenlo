import { describe, expect, it, vi } from 'vitest'
import { readRecognizedPages } from '../src/local-pdf-ocr-helpers.ts'
import {
  extractPdfPages,
  MAX_OCR_BATCH_PAGES,
  MAX_PDF_PAGE_CHARS,
  MAX_PDF_TEXT_BYTES,
  readPdfSlice,
  recognizeBlankPdfPages,
  resolvePdfOutcomeStatusAndDiagnostic,
} from '../src/parsers-pdf.ts'
import { parseDocumentBytes } from '../src/parsers.ts'
import type { KnowledgePdfOcr } from '../src/types.ts'

function buildDenseTestPdf(
  pages: readonly { readonly marker: string; readonly charsPerLine: number; readonly lines: number }[],
): Uint8Array {
  const parts: string[] = ['%PDF-1.4\n']
  const offsets: number[] = [0]
  let byteLength = Buffer.byteLength(parts[0] ?? '', 'utf8')

  const pushObject = (id: number, body: string): void => {
    offsets[id] = byteLength
    const raw = `${id} 0 obj\n${body}\nendobj\n`
    parts.push(raw)
    byteLength += Buffer.byteLength(raw, 'utf8')
  }

  const pageObjectIds = pages.map((_, idx) => 4 + idx * 2)
  pushObject(1, '<< /Type /Catalog /Pages 2 0 R >>')
  pushObject(2, `<< /Type /Pages /Kids [${pageObjectIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`)
  pushObject(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')

  pages.forEach(({ marker, charsPerLine, lines }, idx) => {
    const pageId = 4 + idx * 2
    const streamId = 5 + idx * 2
    const bodyLine = 'x'.repeat(charsPerLine)
    // Keep all glyphs within MediaBox [0 0 14400 792] so pdfjs-dist does not clip dense text lines.
    const ops = ['BT', '/F1 1 Tf', '72 720 Td', `(${marker}) Tj`]
    for (let i = 0; i < lines; i += 1) {
      ops.push('0 -2 Td', `(${bodyLine}) Tj`)
    }
    ops.push('ET')
    const streamBody = ops.join(' ')
    const streamByteLen = Buffer.byteLength(streamBody, 'utf8')
    pushObject(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 14400 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamId} 0 R >>`,
    )
    pushObject(streamId, `<< /Length ${streamByteLen} >>\nstream\n${streamBody}\nendstream`)
  })

  const totalObjects = 3 + pages.length * 2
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

describe('PDF OCR 10-page checkpoint batching and 4 MiB graceful truncation', () => {
  it('processes blank pages in 10-page batches and checkpoints healthy batches when a later batch fails and retries per page', async () => {
    expect(MAX_OCR_BATCH_PAGES).toBe(10)
    const blankPages = Array.from({ length: 25 }, (_, i) => i + 1)
    const calls: number[][] = []
    const recognizePages = vi.fn<KnowledgePdfOcr['recognizePages']>(async (_bytes, pages) => {
      calls.push([...pages])
      if (pages.length === 10 && pages[0] === 11) {
        throw new Error('batch-2 timeout')
      }
      if (pages.length === 1 && pages[0] === 15) {
        throw new Error('page-15 unreadable')
      }
      return pages.map(page => ({ page, text: `OCR text page ${String(page)}` }))
    })

    const result = await recognizeBlankPdfPages(
      { key: 'test-ocr', recognizePages },
      new Uint8Array([37, 80, 68, 70]),
      blankPages,
      [],
    )

    // Batch 1 (1..10) -> Batch 2 (11..20, fails) -> 10 single-page retries (11..20) -> Batch 3 (21..25)
    expect(calls).toEqual([
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      [11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
      ...Array.from({ length: 10 }, (_, idx) => [11 + idx]),
      [21, 22, 23, 24, 25],
    ])
    expect(result.ocrPages).toHaveLength(24)
    expect(result.ocrPages.some(item => item.page === 15)).toBe(false)
    expect(result.ocrPages.some(item => item.page === 14)).toBe(true)
    expect(result.ocrPages.some(item => item.page === 16)).toBe(true)
    expect(result.ocrPages.some(item => item.page === 25)).toBe(true)
    expect(result.diagnostic).toContain('24/25')
    expect(result.diagnostic).toContain('降级逐页重试')
  })

  it('falls back to per-page retry once on invalid batch count and never double-retries a single-page failure', async () => {
    const calls: number[][] = []
    const badBatchOcr = vi.fn<KnowledgePdfOcr['recognizePages']>(async (_bytes, pages) => {
      calls.push([...pages])
      if (pages.length > 1) {
        return [...pages, 999].map(page => ({ page, text: `extra-${String(page)}` }))
      }
      return [{ page: pages[0] ?? 1, text: `recovered-${String(pages[0] ?? 1)}` }]
    })

    const recovered = await recognizeBlankPdfPages(
      { key: 'test-ocr', recognizePages: badBatchOcr },
      new Uint8Array([37, 80, 68, 70]),
      [1, 2, 3],
      [],
    )
    expect(calls).toEqual([[1, 2, 3], [1], [2], [3]])
    expect(recovered.ocrPages.map(p => p.page)).toEqual([1, 2, 3])
    expect(recovered.diagnostic).toContain('降级逐页重试')

    const singleCalls: number[][] = []
    const failingSingle = vi.fn<KnowledgePdfOcr['recognizePages']>(async (_bytes, pages) => {
      singleCalls.push([...pages])
      throw new Error('boom')
    })
    const singleResult = await recognizeBlankPdfPages(
      { key: 'test-ocr', recognizePages: failingSingle },
      new Uint8Array([37, 80, 68, 70]),
      [4],
      ['native'],
    )
    expect(singleCalls).toEqual([[4]])
    expect(singleResult.ocrPages).toEqual([])
    expect(singleResult.diagnostic).toContain('PDF OCR 执行失败')
  })

  it('retries only missing pages once when a valid-length OCR batch contains duplicate or malformed entries', async () => {
    const calls: number[][] = []
    const dupBatchOcr = vi.fn<KnowledgePdfOcr['recognizePages']>(async (_bytes, pages) => {
      calls.push([...pages])
      if (pages.length > 1) {
        return [
          { page: 1, text: 'page-1-ok' },
          { page: 2, text: 'page-2-dup-a' },
          { page: 2, text: 'page-2-dup-b' },
        ]
      }
      return [{ page: pages[0] ?? 1, text: `page-${String(pages[0] ?? 1)}-recovered` }]
    })

    const recovered = await recognizeBlankPdfPages(
      { key: 'test-ocr', recognizePages: dupBatchOcr },
      new Uint8Array([37, 80, 68, 70]),
      [1, 2, 3],
      [],
    )
    expect(calls).toEqual([[1, 2, 3], [2], [3]])
    expect(recovered.ocrPages).toEqual([
      { page: 1, text: 'page-1-ok' },
      { page: 2, text: 'page-2-recovered' },
      { page: 3, text: 'page-3-recovered' },
    ])
    expect(recovered.diagnostic).toContain('降级逐页重试')
  })

  it('truncates readRecognizedPages gracefully at the 4 MiB page boundary while still rejecting malformed payloads', () => {
    const chunkA = 'A'.repeat(900_000)
    const oversizedBatch = [1, 2, 3, 4, 5].map(page => ({ page, text: chunkA }))
    const accepted = readRecognizedPages(oversizedBatch, [1, 2, 3, 4, 5])
    expect(accepted.map(item => item.page)).toEqual([1, 2, 3, 4])
    expect(accepted.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0)).toBeLessThanOrEqual(MAX_PDF_TEXT_BYTES)

    expect(() => readRecognizedPages([
      { page: 1, text: 'ok' },
      { page: 1, text: 'duplicate' },
    ], [1, 2])).toThrow('invalid page results')
    expect(() => readRecognizedPages([
      { page: 1, text: 'x'.repeat(MAX_PDF_PAGE_CHARS + 1) },
    ], [1])).toThrow('invalid page results')
  })

  it('truncates extractPdfPages and parseDocumentBytes gracefully at a page boundary past 4 MiB without throwing', async () => {
    const densePage = (marker: string) => ({ marker, charsPerLine: 9_500, lines: 100 })
    const pdf = buildDenseTestPdf([
      densePage('PAGE_ONE'),
      densePage('PAGE_TWO'),
      densePage('PAGE_THREE'),
      densePage('PAGE_FOUR'),
      densePage('PAGE_FIVE'),
    ])

    const extracted = await extractPdfPages(pdf)
    expect(extracted.numPages).toBe(5)
    expect(extracted.pages).toHaveLength(4)
    expect(extracted.truncatedAtPage).toBe(4)

    const outcome = resolvePdfOutcomeStatusAndDiagnostic([], 5, true, false, undefined, extracted.truncatedAtPage)
    expect(outcome.status).toBe('indexed')
    expect(outcome.diagnostic).toContain('4 MiB')
    expect(outcome.diagnostic).toContain('第 4 页边界截断索引')

    const firstPageOverflow = resolvePdfOutcomeStatusAndDiagnostic([], 3, false, false, undefined, 0)
    expect(firstPageOverflow.status).toBe('error')
    expect(firstPageOverflow.diagnostic).toContain('第 1 页正文即超过')

    const parsed = await parseDocumentBytes('docs/large-text.pdf', pdf)
    expect(parsed.status).toBe('indexed')
    expect(parsed.diagnostic).toContain('第 4 页边界截断索引')

    const page5 = await readPdfSlice('docs/large-text.pdf', pdf, 5)
    expect(page5.page).toBe(5)
    expect(page5.content).toContain('PAGE_FIVE')
  })
})
