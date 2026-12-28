import { beforeEach, describe, expect, it, vi } from 'vitest'

const getPageTrace = vi.hoisted(() => ({
  pages: [] as number[],
}))

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', async () => {
  const actual = await vi.importActual<typeof import('pdfjs-dist/legacy/build/pdf.mjs')>(
    'pdfjs-dist/legacy/build/pdf.mjs',
  )
  return {
    ...actual,
    getDocument(params: Parameters<typeof actual.getDocument>[0]) {
      const task = actual.getDocument(params)
      const wrappedPromise = task.promise.then((doc) => {
        const originalGetPage = doc.getPage.bind(doc)
        doc.getPage = async (pageNumber: number) => {
          getPageTrace.pages.push(pageNumber)
          return originalGetPage(pageNumber)
        }
        return doc
      })
      Object.defineProperty(task, 'promise', {
        value: wrappedPromise,
        configurable: true,
      })
      return task
    },
  }
})

import { PDF_OCR_REQUIRED_DIAGNOSTIC, readPdfSlice } from '../src/parsers-pdf.ts'
import { readSourceSlice } from '../src/parsers.ts'
import { buildTestPdf } from './fixtures.ts'

describe('readPdfSlice incremental blank-page inspection', () => {
  beforeEach(() => {
    getPageTrace.pages.length = 0
  })

  it('exits immediately on the first non-empty page without parsing remaining multi-page PDF pages', async () => {
    const pages = [
      '',
      'Page 2 carries authoritative specification content.',
      ...Array.from({ length: 18 }, (_, index) => `Trailing page ${index + 3}`),
    ]
    const pdfBytes = buildTestPdf(pages)

    const slice = await readPdfSlice('multi-page.pdf', pdfBytes, 1)
    expect(slice).toEqual({
      format: 'pdf',
      page: 1,
      content: '',
    })
    // Reads requested page 1, probes page 2, and exits immediately instead of parsing pages 3..20.
    expect(getPageTrace.pages).toEqual([1, 2])
  })

  it('skips knownBlankPages cached in manifest metadata before throwing PDF_OCR_REQUIRED_DIAGNOSTIC', async () => {
    const allBlankPdf = buildTestPdf(['', '', '', '', '', ''])

    await expect(
      readSourceSlice('pdf', 'scan.pdf', allBlankPdf, { page: 2 }, undefined, undefined, undefined, [1, 2, 3, 4]),
    ).rejects.toThrow(PDF_OCR_REQUIRED_DIAGNOSTIC)

    expect(getPageTrace.pages).toEqual([2, 5, 6])
  })
})
