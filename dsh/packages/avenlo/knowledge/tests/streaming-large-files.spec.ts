import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BytesPdfRangeTransport,
  extractPdfOutline,
  extractPdfPages,
  MAX_PDF_INDEX_PAGES,
  MAX_PDF_RANGE_REQUEST_BYTES,
  readPdfSlice,
} from '../src/parsers-pdf.ts'
import {
  ByteBudgetSemaphore,
  mapWithByteBudget,
  MAX_STREAMING_LINE_CHARS,
  slicePlainTextHandle,
  STREAMING_CHUNK_BYTES,
  truncateUtf16Safe,
} from '../src/parsers-streaming.ts'
import {
  createBoundedCsvState,
  feedBoundedCsvPiece,
  SIMPLE_TABULAR_CHUNK_BYTES,
} from '../src/parsers-tabular-stream.ts'
import {
  extractCsvLines,
  MAX_TABULAR_CELLS_PER_ROW,
  sliceSimpleTabularBytes,
} from '../src/parsers-tabular.ts'
import { parseDocumentBytes, readDocumentSlice } from '../src/parsers.ts'
import {
  checkStoredOriginal,
  openVerifiedOriginalHandle,
  UnavailableOriginalError,
  verifyStoredOriginalSha256Streaming,
} from '../src/raglite/originals.ts'
import {
  closeRagliteDatabases,
  executeRagliteReplace,
  inspectRagliteSqlitePragmas,
  resolveRagliteSqliteMmapSize,
} from '../src/raglite/sqlite-index.ts'
import { type RagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'
import type { WorkspaceKnowledgeUpload } from '../src/upload.ts'
import { computeWorkspaceHash, resolveInsideWorkspace } from '../src/workspace.ts'
import { buildTestPdf } from './fixtures.ts'

function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1
        continue
      }
      return true
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function makeUpload(name: string, bytes: Uint8Array): WorkspaceKnowledgeUpload {
  return {
    name,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    signal: AbortSignal.timeout(30_000),
    validateWorkspace: () => Promise.resolve(),
    reportIncomplete: () => undefined,
  }
}

function createNoopEngine(): RagliteEngine {
  return {
    replace: () => Promise.resolve(),
    search: () => Promise.resolve([]),
  }
}

async function findSlotFile(storageDir: string, filename: string): Promise<string> {
  const entries = await readdir(storageDir)
  const slot = entries.find(entry => entry.startsWith('.original-'))
  if (slot === undefined) {
    throw new Error('expected staged .original- slot directory')
  }
  return join(storageDir, slot, '.avenlo', 'knowledge', filename)
}

describe('Opt Round 4 streaming large-file originals, parsers, budget semaphore, and SQLite pragmas', () => {
  let tempDir: string
  let workspaceRoot: string
  let storageDir: string
  const openStores: RagliteWorkspaceStore[] = []

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'avenlo-opt-r4-stream-'))
    workspaceRoot = join(tempDir, 'workspace')
    storageDir = join(tempDir, 'storage')
    await mkdir(workspaceRoot, { recursive: true })
    await mkdir(storageDir, { recursive: true })
  })

  afterEach(async () => {
    await Promise.allSettled(openStores.splice(0).map(store => store.close()))
    closeRagliteDatabases()
    await rm(tempDir, { recursive: true, force: true })
  })

  it('streams lines 1..50 of a 16 MiB UTF-8 text file byte-for-byte identically without reading the full file', async () => {
    const sampleLine = '2026-12-26T00:00:00Z [INFO] Avenlo streaming knowledge benchmark line with 中文内容 and ASCII payload.\n'
    const lineBytes = Buffer.byteLength(sampleLine, 'utf8')
    const repeatCount = Math.ceil((16 * 1024 * 1024) / lineBytes)
    const payload = Buffer.from(sampleLine.repeat(repeatCount), 'utf8')
    const logicalPath = '.avenlo/knowledge/huge-16mb.txt'

    const store = new RagliteWorkspaceStore(
      workspaceRoot,
      computeWorkspaceHash(workspaceRoot),
      storageDir,
      createNoopEngine(),
      { workspaceId: 'ws-r4-16mb', maxFileBytes: 32 * 1024 * 1024 },
    )
    openStores.push(store)

    const receipt = await store.importOriginal(makeUpload('huge-16mb.txt', payload))
    expect(receipt.file?.status).toBe('indexed')

    const streamed = await store.read(logicalPath, { startLine: 1, endLine: 50 })
    const baseline = await readDocumentSlice(logicalPath, payload, { startLine: 1, endLine: 50 })

    expect(streamed.stale).toBe(false)
    expect(streamed.startLine).toBe(baseline.startLine)
    expect(streamed.endLine).toBe(baseline.endLine)
    expect(streamed.content).toBe(baseline.content)

    // Verify slicePlainTextHandle stops after at most 2 chunks instead of reading all 16 MiB.
    const slotFile = await findSlotFile(storageDir, 'huge-16mb.txt')
    const rawHandle = await open(slotFile, 'r')
    const readSpy = vi.spyOn(rawHandle, 'read')
    try {
      const direct = await slicePlainTextHandle(rawHandle, payload.byteLength, 1, 50)
      expect(direct).toEqual({
        startLine: baseline.startLine,
        endLine: baseline.endLine,
        content: baseline.content,
      })
      expect(readSpy.mock.calls.length).toBeLessThanOrEqual(2)
    } finally {
      readSpy.mockRestore()
      await rawHandle.close()
    }
  })

  it('preserves exact boundaries for CRLF and multi-byte CJK/emoji split across 64 KiB chunk boundaries and UTF-8 BOM', async () => {
    // Place '\r' at byte 65535 and '\n' at byte 65536 (exact 64 KiB boundary), plus a 3-byte CJK char split across 128 KiB.
    const bom = Buffer.from([0xef, 0xbb, 0xbf])
    const line1Body = 'A'.repeat(STREAMING_CHUNK_BYTES - bom.byteLength - 1)
    const line2Prefix = 'B'.repeat(STREAMING_CHUNK_BYTES - 2)
    const splitCjk = '中' // 3 UTF-8 bytes: 1 byte in chunk 2, 2 bytes in chunk 3
    const splitEmoji = '🚀' // 4 UTF-8 bytes
    const textBytes = Buffer.concat([
      bom,
      Buffer.from(`${line1Body}\r\n${line2Prefix}${splitCjk}${splitEmoji}-tail\r\n第三行结尾`, 'utf8'),
    ])

    const fixturePath = join(tempDir, 'boundary.txt')
    await writeFile(fixturePath, textBytes)
    const handle = await open(fixturePath, 'r')
    try {
      const sliced = await slicePlainTextHandle(handle, textBytes.byteLength, 1, 3)
      const baseline = await readDocumentSlice('.avenlo/knowledge/boundary.txt', textBytes, { startLine: 1, endLine: 3 })
      expect(sliced).toEqual({
        startLine: baseline.startLine,
        endLine: baseline.endLine,
        content: baseline.content,
      })
      expect(sliced?.content).toContain(`${splitCjk}${splitEmoji}-tail`)

      const capped = await slicePlainTextHandle(handle, textBytes.byteLength, 2, 100)
      const cappedBase = await readDocumentSlice('.avenlo/knowledge/boundary.txt', textBytes, { startLine: 2, endLine: 100 })
      expect(capped).toEqual({
        startLine: cappedBase.startLine,
        endLine: cappedBase.endLine,
        content: cappedBase.content,
      })
    } finally {
      await handle.close()
    }
  })

  it('returns null from slicePlainTextHandle on UTF-16 BOM and falls back cleanly on inode mismatch or tampering', async () => {
    const utf16LePath = join(tempDir, 'utf16le.txt')
    const utf16LeBytes = Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x0a, 0x00, 0x62, 0x00])
    await writeFile(utf16LePath, utf16LeBytes)
    const utf16Handle = await open(utf16LePath, 'r')
    try {
      expect(await slicePlainTextHandle(utf16Handle, utf16LeBytes.byteLength, 1, 5)).toBeNull()
    } finally {
      await utf16Handle.close()
    }

    const utf16BePath = join(tempDir, 'utf16be.txt')
    const utf16BeBytes = Buffer.from([0xfe, 0xff, 0x00, 0x61, 0x00, 0x0a])
    await writeFile(utf16BePath, utf16BeBytes)
    const utf16BeHandle = await open(utf16BePath, 'r')
    try {
      expect(await slicePlainTextHandle(utf16BeHandle, utf16BeBytes.byteLength, 1, 5)).toBeNull()
    } finally {
      await utf16BeHandle.close()
    }

    // Store a UTF-8 file, alter its mtime (inode identity mismatch) with intact bytes -> succeeds via SHA-256 re-verification.
    const originalContent = Buffer.from('line-1-alpha\nline-2-beta\nline-3-gamma\n', 'utf8')
    const store = new RagliteWorkspaceStore(
      workspaceRoot,
      computeWorkspaceHash(workspaceRoot),
      storageDir,
      createNoopEngine(),
      { workspaceId: 'ws-r4-inode' },
    )
    openStores.push(store)
    const logicalPath = '.avenlo/knowledge/inode-check.txt'
    await store.importOriginal(makeUpload('inode-check.txt', originalContent))

    const slotFile = await findSlotFile(storageDir, 'inode-check.txt')
    const shifted = new Date(Date.now() + 60_000)
    await utimes(slotFile, shifted, shifted)

    const entries = await readdir(storageDir)
    const slot = entries.find(entry => entry.startsWith('.original-'))
    expect(slot).toBeDefined()
    const fakeOriginal = {
      slot: slot ?? '',
      sha256: sha256Hex(originalContent),
      size: originalContent.byteLength,
      fileIdentity: 'stale-identity',
    }
    const opened = await openVerifiedOriginalHandle(storageDir, logicalPath, fakeOriginal, 1024 * 1024)
    try {
      expect(opened.identityMatched).toBe(false)
      await expect(verifyStoredOriginalSha256Streaming(opened.handle, fakeOriginal)).resolves.toBeUndefined()
    } finally {
      await opened.handle.close()
    }
    await expect(checkStoredOriginal(storageDir, logicalPath, fakeOriginal)).resolves.toBeUndefined()

    const afterMtimeShift = await store.read(logicalPath, { startLine: 1, endLine: 2 })
    expect(afterMtimeShift.stale).toBe(false)
    expect(afterMtimeShift.content).toBe('line-1-alpha\nline-2-beta')

    // Now overwrite with same-length tampered content -> must fail closed with UnavailableOriginalError!
    const tampered = Buffer.from('LINE-1-TAMPR\nline-2-beta\nline-3-gamma\n', 'utf8')
    expect(tampered.byteLength).toBe(originalContent.byteLength)
    await writeFile(slotFile, tampered)

    await expect(store.read(logicalPath, { startLine: 1, endLine: 2 })).rejects.toBeInstanceOf(UnavailableOriginalError)
    await expect(checkStoredOriginal(storageDir, logicalPath, fakeOriginal)).rejects.toBeInstanceOf(UnavailableOriginalError)
  })

  it('serializes two 80 MiB acquisitions under 128 MiB ByteBudgetSemaphore while never deadlocking a single 150 MiB file', async () => {
    const mib = 1024 * 1024
    const semaphore = new ByteBudgetSemaphore(128 * mib, 4)

    let active = 0
    let peakActive = 0
    let peakBytes = 0
    const order: string[] = []

    const task = async (label: string, bytes: number, holdMs: number): Promise<string> => {
      return semaphore.run(bytes, async () => {
        active += 1
        peakActive = Math.max(peakActive, active)
        peakBytes = Math.max(peakBytes, semaphore.allocatedBytes)
        order.push(`start:${label}`)
        await new Promise<void>((resolve) => { setTimeout(resolve, holdMs) })
        order.push(`end:${label}`)
        active -= 1
        return label
      })
    }

    await Promise.all([task('A', 80 * mib, 25), task('B', 80 * mib, 10)])
    expect(peakActive).toBe(1)
    expect(peakBytes).toBe(80 * mib)
    expect(order).toEqual(['start:A', 'end:A', 'start:B', 'end:B'])
    expect(semaphore.inFlightCount).toBe(0)
    expect(semaphore.allocatedBytes).toBe(0)

    // Single 150 MiB file must acquire immediately when idle without deadlocking, while blocking trailing work until released.
    const events: string[] = []
    const releaseHuge = await semaphore.acquire(150 * mib)
    events.push('huge-acquired')
    expect(semaphore.inFlightCount).toBe(1)
    expect(semaphore.allocatedBytes).toBe(150 * mib)

    const trailingPromise = semaphore.run(1 * mib, async () => {
      events.push('small-ran')
      return 'ok'
    })
    await new Promise<void>((resolve) => { setTimeout(resolve, 15) })
    expect(events).toEqual(['huge-acquired'])

    releaseHuge()
    expect(await trailingPromise).toBe('ok')
    expect(events).toEqual(['huge-acquired', 'small-ran'])

    // Verify mapWithByteBudget preserves exact deterministic order.
    const weights = [20 * mib, 90 * mib, 50 * mib, 10 * mib]
    const mapped = await mapWithByteBudget(weights, semaphore, w => w, undefined, async w => w / mib)
    expect(mapped).toEqual([20, 90, 50, 10])
  })

  it('never detaches a shared PDF Uint8Array buffer and partially indexes PDFs exceeding 500 pages', async () => {
    const rawPdf = buildTestPdf(['Page 1 overview', 'Page 2 metrics', 'Page 3 appendix'])
    const sharedBuffer = new Uint8Array(rawPdf.byteLength)
    sharedBuffer.set(rawPdf)
    const originalLen = sharedBuffer.byteLength

    const extracted = await extractPdfPages(sharedBuffer)
    expect(extracted.pages).toEqual(['Page 1 overview', 'Page 2 metrics', 'Page 3 appendix'])
    expect(sharedBuffer.byteLength).toBe(originalLen)
    expect(sharedBuffer.buffer.detached).toBe(false)

    const slice1 = await readPdfSlice('report.pdf', sharedBuffer, 2)
    expect(slice1.content).toBe('Page 2 metrics')
    expect(sharedBuffer.byteLength).toBe(originalLen)
    expect(sharedBuffer.buffer.detached).toBe(false)

    const outline = await extractPdfOutline(sharedBuffer)
    expect(outline).toEqual([])
    expect(sharedBuffer.byteLength).toBe(originalLen)
    expect(sharedBuffer.buffer.detached).toBe(false)

    // Build a 505-page PDF (> MAX_PDF_INDEX_PAGES = 500): parseDocumentBytes indexes the first 500 pages with a warning.
    const totalPages = MAX_PDF_INDEX_PAGES + 5
    const largePdf = buildTestPdf(Array.from({ length: totalPages }, (_, idx) => `Section page ${String(idx + 1)}`))
    const parsed = await parseDocumentBytes('docs/large-manual.pdf', largePdf)
    expect(parsed.status).toBe('indexed')
    expect(parsed.chunks.length).toBeGreaterThan(0)
    expect(parsed.chunks.every(chunk => (chunk.page ?? 0) <= MAX_PDF_INDEX_PAGES)).toBe(true)
    expect(parsed.diagnostic).toMatch(/505/u)
    expect(parsed.diagnostic).toMatch(/500/u)
    expect(largePdf.buffer).toBeInstanceOf(ArrayBuffer)
    if (largePdf.buffer instanceof ArrayBuffer) {
      expect(largePdf.buffer.detached).toBe(false)
    }

    // Direct page citation beyond page 500 remains readable on demand.
    const page505 = await readPdfSlice('docs/large-manual.pdf', largePdf, totalPages)
    expect(page505).toEqual({
      format: 'pdf',
      page: totalPages,
      content: `Section page ${String(totalPages)}`,
    })
  })

  it('streams bounded UTF-8 CSV/TSV slices without splitting full 16 MiB files and preserves quoted CSV fallback', async () => {
    const csvHeader = 'id,service,latency_ms,region\n'
    const csvRow = '42,raglite-gateway,12.5,cn-hangzhou-中文区域\n'
    const rowsNeeded = Math.ceil((16 * 1024 * 1024) / Buffer.byteLength(csvRow, 'utf8'))
    const bigCsv = Buffer.from(csvHeader + csvRow.repeat(rowsNeeded), 'utf8')

    const fastRows = sliceSimpleTabularBytes(bigCsv, 'csv', 25)
    expect(fastRows).not.toBeNull()
    expect(fastRows).toHaveLength(25)
    expect(fastRows?.[0]).toEqual({
      lineNumber: 1,
      isTableHeaderRow: true,
      text: 'id | service | latency_ms | region',
    })
    expect(fastRows?.[24]).toEqual({
      lineNumber: 25,
      tableHeader: 'id | service | latency_ms | region',
      text: '42 | raglite-gateway | 12.5 | cn-hangzhou-中文区域',
    })

    const slicedCsv = await readDocumentSlice('metrics.csv', bigCsv, { startLine: 1, endLine: 25 })
    expect(slicedCsv.format).toBe('csv')
    expect(slicedCsv.startLine).toBe(1)
    expect(slicedCsv.endLine).toBe(25)
    expect(slicedCsv.content.split('\n')).toHaveLength(25)

    // Quoted multi-line CSV must fall back cleanly to Papa.parse and preserve embedded comma/newline.
    const quotedCsv = Buffer.from('col1,col2\n"hello, world","line1\nline2"\n', 'utf8')
    expect(sliceSimpleTabularBytes(quotedCsv, 'csv', 10)).toBeNull()
    const parsedQuoted = await extractCsvLines(quotedCsv, 'csv', undefined, undefined, 10)
    expect(parsedQuoted).toHaveLength(2)
    expect(parsedQuoted[1]?.text).toBe('hello, world | line1\nline2')
  })

  it('configures safe RAGLite SQLite pragmas and forces PRAGMA mmap_size = 0 on win32 and temp/in-memory DBs', () => {
    const dbPath = join(storageDir, 'raglite-pragmas.sqlite')
    executeRagliteReplace({
      dbPath,
      source: {
        path: '.avenlo/knowledge/sample.txt',
        format: 'text',
        sha256: 'a'.repeat(64),
        chunks: [{ text: 'SQLite pragma verification content', startLine: 1, endLine: 1 }],
      },
    })

    const pragmas = inspectRagliteSqlitePragmas(dbPath)
    expect(pragmas.cacheSize).toBe(-32000)
    expect(pragmas.tempStore).toBe(2)
    expect(pragmas.walAutocheckpoint).toBe(1000)
    expect(pragmas.mmapSize).toBe(0)

    // Explicit platform/path matrix verification.
    expect(resolveRagliteSqliteMmapSize('C:\\avenlo-data\\raglite.sqlite', 'win32')).toBe(0)
    expect(resolveRagliteSqliteMmapSize('/var/lib/avenlo/raglite.sqlite', 'win32')).toBe(0)
    expect(resolveRagliteSqliteMmapSize(':memory:', 'linux')).toBe(0)
    expect(resolveRagliteSqliteMmapSize(join(tmpdir(), 'ephemeral.sqlite'), 'linux')).toBe(0)
    expect(resolveRagliteSqliteMmapSize('/var/lib/avenlo/raglite.sqlite', 'linux')).toBe(64 * 1024 * 1024)
  })

  it('bounds 16+ MiB single-line (zero-newline) plain text and CSV files without OOM and skips non-requested lines in O(1) RAM', async () => {
    const hugeLineBytes = 16 * 1024 * 1024 + 1024
    const hugeSingleLineText = Buffer.alloc(hugeLineBytes, 0x61) // 'a' repeated > 16 MiB, zero '\n'
    const textPath = join(tempDir, 'single-line-16mb.txt')
    await writeFile(textPath, hugeSingleLineText)

    const textHandle = await open(textPath, 'r')
    try {
      const sliced = await slicePlainTextHandle(textHandle, hugeSingleLineText.byteLength, 1, 5)
      expect(sliced).not.toBeNull()
      expect(sliced?.startLine).toBe(1)
      expect(sliced?.endLine).toBe(1)
      expect(sliced?.content.endsWith('[...truncated]')).toBe(true)
      expect(sliced?.content.length).toBeLessThan(512 * 1024)
      expect(sliced?.content.length).toBe(MAX_STREAMING_LINE_CHARS + '[...truncated]'.length)
    } finally {
      await textHandle.close()
    }

    // Skipping a 16 MiB line 1 when requesting line 2 must yield exact line 2 cleanly.
    const line2Payload = Buffer.concat([hugeSingleLineText, Buffer.from('\nsecond-line-exact\n', 'utf8')])
    const skipPath = join(tempDir, 'skip-line1-16mb.txt')
    await writeFile(skipPath, line2Payload)
    const skipHandle = await open(skipPath, 'r')
    try {
      const line2 = await slicePlainTextHandle(skipHandle, line2Payload.byteLength, 2, 2)
      expect(line2).toEqual({ startLine: 2, endLine: 2, content: 'second-line-exact' })
    } finally {
      await skipHandle.close()
    }

    // 16+ MiB comma-flooded single-line CSV (unquoted fast path).
    const commaUnit = 'v1,v2,v3,v4,'
    const unquotedCsv = Buffer.from(commaUnit.repeat(Math.ceil(hugeLineBytes / commaUnit.length)), 'utf8')
    const fastCsv = sliceSimpleTabularBytes(unquotedCsv, 'csv', 5)
    expect(fastCsv).not.toBeNull()
    expect(fastCsv).toHaveLength(1)
    expect(fastCsv?.[0]?.text.endsWith('[...truncated]')).toBe(true)
    expect(fastCsv?.[0]?.text.length).toBeLessThan(512 * 1024)
    expect((fastCsv?.[0]?.text.split(' | ').length ?? 0)).toBeLessThanOrEqual(MAX_TABULAR_CELLS_PER_ROW)

    // 16+ MiB single-line quoted CSV (Papa.parse streaming fallback path).
    const quotedCsv = Buffer.concat([
      Buffer.from('"', 'utf8'),
      Buffer.alloc(hugeLineBytes, 0x78), // 'x' repeated > 16 MiB inside quotes, zero '\n'
      Buffer.from('"', 'utf8'),
    ])
    expect(sliceSimpleTabularBytes(quotedCsv, 'csv', 5)).toBeNull()
    const fallbackCsv = await extractCsvLines(quotedCsv, 'csv', undefined, undefined, 5)
    expect(fallbackCsv).toHaveLength(1)
    expect(fallbackCsv[0]?.text.endsWith('[...truncated]')).toBe(true)
    expect(fallbackCsv[0]?.text.length).toBeLessThan(512 * 1024)
  })

  it('returns cached OCR text for page 1 of a >500-page PDF before failing on MAX_PDF_INDEX_PAGES', async () => {
    const totalPages = MAX_PDF_INDEX_PAGES + 5
    const pages = Array.from({ length: totalPages }, (_, idx) => (idx === 0 ? '' : `Page ${String(idx + 1)} body`))
    const largeScannedFrontPdf = buildTestPdf(pages)

    const cachedSlice = await readPdfSlice(
      'docs/scanned-505.pdf',
      largeScannedFrontPdf,
      1,
      undefined,
      [{ page: 1, text: 'Cached OCR cover text for page 1' }],
    )
    expect(cachedSlice).toEqual({
      format: 'pdf',
      page: 1,
      content: 'Cached OCR cover text for page 1',
      ocr: true,
    })

    // Without cached OCR for blank page 1 on a >500-page PDF, still fails fast with OCR guidance.
    await expect(readPdfSlice('docs/scanned-505.pdf', largeScannedFrontPdf, 1)).rejects.toThrow(/OCR/u)
  })

  it('clamps negative, NaN, out-of-bounds, and oversized offsets safely in BytesPdfRangeTransport.requestDataRange', () => {
    const source = new Uint8Array(MAX_PDF_RANGE_REQUEST_BYTES + 1024)
    source.fill(0x42)
    const transport = new BytesPdfRangeTransport(source)
    const received: Array<{ readonly begin: number; readonly length: number }> = []
    transport.onDataRange = (begin: number, chunk: Uint8Array) => {
      received.push({ begin, length: chunk?.byteLength ?? 0 })
    }

    transport.requestDataRange(-50, 12)
    transport.requestDataRange(Number.NaN, 12)
    transport.requestDataRange(10, Number.NaN)
    transport.requestDataRange(50, 10)
    transport.requestDataRange(source.byteLength + 100, source.byteLength + 500)
    transport.requestDataRange(0, source.byteLength)

    expect(received).toEqual([
      { begin: 0, length: 12 },
      { begin: 0, length: 0 },
      { begin: 10, length: 0 },
      { begin: 50, length: 0 },
      { begin: source.byteLength, length: 0 },
      { begin: 0, length: MAX_PDF_RANGE_REQUEST_BYTES },
    ])
  })

  it('rejects non-finite and negative byte requests in ByteBudgetSemaphore.acquire without poisoning usedBytes', async () => {
    const semaphore = new ByteBudgetSemaphore(1024, 2)

    await expect(semaphore.acquire(Number.NaN)).rejects.toThrow(RangeError)
    await expect(semaphore.acquire(-1)).rejects.toThrow(RangeError)
    await expect(semaphore.acquire(Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError)
    expect(semaphore.allocatedBytes).toBe(0)
    expect(semaphore.inFlightCount).toBe(0)

    const release = await semaphore.acquire(256)
    expect(semaphore.allocatedBytes).toBe(256)
    expect(semaphore.inFlightCount).toBe(1)
    release()
    expect(semaphore.allocatedBytes).toBe(0)
    expect(semaphore.inFlightCount).toBe(0)
  })

  it('rejects Windows NT device prefixes, Win32 device prefixes, and UNC paths in resolveInsideWorkspace', () => {
    const blockedCandidates = [
      '/??/C:/Windows/System32',
      '\\??\\C:\\Windows\\System32',
      '\\\\?\\C:\\Windows',
      '//?/C:/Windows',
      '\\\\.\\PhysicalDrive0',
      '//./PhysicalDrive0',
      '\\\\server\\share\\secret.txt',
      '//server/share/secret.txt',
    ]
    for (const candidate of blockedCandidates) {
      expect(() => resolveInsideWorkspace('C:\\', candidate)).toThrow(/设备路径|UNC/u)
    }

    const valid = resolveInsideWorkspace(workspaceRoot, 'notes/report.md')
    expect(valid.relativePath).toBe('notes/report.md')
  })

  it('streams 16+ MiB single-line UTF-8 CSV through parseDocumentBytes without monolithic decode and caps cells and line length', async () => {
    const hugeLineBytes = 16 * 1024 * 1024 + 1024
    const commaUnit = 'v1,v2,v3,v4,'
    const unquotedCsv = Buffer.from(commaUnit.repeat(Math.ceil(hugeLineBytes / commaUnit.length)), 'utf8')
    const quotedCsv = Buffer.concat([
      Buffer.from('"', 'utf8'),
      Buffer.alloc(hugeLineBytes, 0x78),
      Buffer.from('"', 'utf8'),
    ])

    const decodeSpy = vi.spyOn(TextDecoder.prototype, 'decode')

    try {
      const parsedUnquoted = await parseDocumentBytes('reports/single-line-16mb.csv', unquotedCsv, {
        chunkTargetChars: 512 * 1024,
      })
      expect(parsedUnquoted.status).toBe('indexed')
      expect(parsedUnquoted.format).toBe('csv')
      expect(parsedUnquoted.chunks).toHaveLength(1)
      const unquotedText = parsedUnquoted.chunks[0]?.text ?? ''
      expect(unquotedText.endsWith('[...truncated]')).toBe(true)
      expect(unquotedText.length).toBeLessThan(512 * 1024)
      expect(unquotedText.split(' | ').length).toBeLessThanOrEqual(MAX_TABULAR_CELLS_PER_ROW)

      const parsedQuoted = await parseDocumentBytes('reports/single-line-quoted-16mb.csv', quotedCsv, {
        chunkTargetChars: 512 * 1024,
      })
      expect(parsedQuoted.status).toBe('indexed')
      expect(parsedQuoted.format).toBe('csv')
      expect(parsedQuoted.chunks).toHaveLength(1)
      const quotedText = parsedQuoted.chunks[0]?.text ?? ''
      expect(quotedText.endsWith('[...truncated]')).toBe(true)
      expect(quotedText.length).toBeLessThanOrEqual(MAX_STREAMING_LINE_CHARS + '[...truncated]'.length)

      // Streaming UTF-8 CSV decodes in 64 KiB slices rather than falling back to 256 KiB monolithic decodeSourceTextAsync.
      let maxDecodedChunkBytes = 0
      for (const [input] of decodeSpy.mock.calls) {
        if (input !== undefined) {
          maxDecodedChunkBytes = Math.max(maxDecodedChunkBytes, input.byteLength)
        }
      }
      expect(maxDecodedChunkBytes).toBeGreaterThan(0)
      expect(maxDecodedChunkBytes).toBeLessThanOrEqual(SIMPLE_TABULAR_CHUNK_BYTES)
    } finally {
      decodeSpy.mockRestore()
    }
  })

  it('never leaves an unpaired UTF-16 surrogate when a surrogate pair straddles the truncation boundary', async () => {
    expect(truncateUtf16Safe('abc🚀def', 4)).toBe('abc')
    expect(truncateUtf16Safe('abc\uD83D', 4)).toBe('abc')
    expect(truncateUtf16Safe('abc🚀', 5)).toBe('abc🚀')
    expect(truncateUtf16Safe('🚀', 1)).toBe('')

    const prefix = 'a'.repeat(MAX_STREAMING_LINE_CHARS - 1)
    const boundaryLine = `${prefix}🚀tail`

    // Direct bounded CSV framing (exact slice length === remaining with trailing high surrogate).
    const state = createBoundedCsvState(',')
    const truncatedRows = new Set<number>()
    const framed = feedBoundedCsvPiece(state, `${boundaryLine}\n`, truncatedRows)
    expect(truncatedRows.has(1)).toBe(true)
    expect(hasUnpairedSurrogate(framed)).toBe(false)
    expect(framed).toBe(`${prefix}\n`)

    // Quoted CSV with surrogate pair straddling MAX_STREAMING_LINE_CHARS.
    const quotedBoundary = Buffer.from(`"${'b'.repeat(MAX_STREAMING_LINE_CHARS - 2)}🚀tail"\n`, 'utf8')
    const parsedQuotedLines = await extractCsvLines(quotedBoundary, 'csv')
    expect(parsedQuotedLines).toHaveLength(1)
    expect(parsedQuotedLines[0]?.text.endsWith('[...truncated]')).toBe(true)
    expect(hasUnpairedSurrogate(parsedQuotedLines[0]?.text ?? '')).toBe(false)

    // Unquoted CSV fast path and full parseDocumentBytes path.
    const unquotedBoundary = Buffer.from(`${boundaryLine}\n`, 'utf8')
    const fastBoundary = sliceSimpleTabularBytes(unquotedBoundary, 'csv', 5)
    expect(fastBoundary).toHaveLength(1)
    expect(fastBoundary?.[0]?.text).toBe(`${prefix}[...truncated]`)
    expect(hasUnpairedSurrogate(fastBoundary?.[0]?.text ?? '')).toBe(false)

    const parsedDoc = await parseDocumentBytes('reports/surrogate-boundary.csv', unquotedBoundary)
    expect(parsedDoc.status).toBe('indexed')
    expect(parsedDoc.chunks.every(chunk => !hasUnpairedSurrogate(chunk.text))).toBe(true)

    // Plain-text streaming line slicer path.
    const boundaryPath = join(tempDir, 'surrogate-boundary.txt')
    await writeFile(boundaryPath, unquotedBoundary)
    const handle = await open(boundaryPath, 'r')
    try {
      const sliced = await slicePlainTextHandle(handle, unquotedBoundary.byteLength, 1, 1)
      expect(sliced).toEqual({ startLine: 1, endLine: 1, content: `${prefix}[...truncated]` })
      expect(hasUnpairedSurrogate(sliced?.content ?? '')).toBe(false)
    } finally {
      await handle.close()
    }
  })
})
