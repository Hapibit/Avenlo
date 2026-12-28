/**
 * Bounded OOXML archive inflation and DOCX, PPTX, and XLSX extraction.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/parsers-office
 */

import { posix } from 'node:path'
import { XMLParser } from 'fast-xml-parser'
import { strFromU8, Unzip, UnzipInflate, UnzipPassThrough } from 'fflate'
import type { FlateError, Unzipped } from 'fflate'
import { reportKnowledgeUnexpectedFallback } from './events.ts'
import { YIELD_ROW_BATCH, yieldToEventLoop, type NumberedLine } from './parsers-tabular.ts'

/** Maximum cumulative uncompressed XML byte budget allowed when inflating an Office (`.docx`/`.pptx`/`.xlsx`) archive. */
export const MAX_OFFICE_UNCOMPRESSED_BYTES = 32 * 1024 * 1024

/** Maximum XML element nesting depth allowed when walking OOXML parts. */
export const MAX_OFFICE_XML_DEPTH = 64

const MAX_ARCHIVE_INFLATED_BYTES = MAX_OFFICE_UNCOMPRESSED_BYTES

const XML_REFERENCES = new Map([
  ['&amp;', '&'], ['&apos;', "'"], ['&gt;', '>'], ['&lt;', '<'], ['&quot;', '"'],
])

function decodeOfficeXmlReferences(value: string): string {
  return value.replace(/&(?:amp|apos|gt|lt|quot|#(?:[0-9]+|x[0-9a-fA-F]+));/g, (reference) => {
    const named = XML_REFERENCES.get(reference)
    if (named !== undefined) return named
    const hexadecimal = reference[2] === 'x'
    const code = Number.parseInt(reference.slice(hexadecimal ? 3 : 2, -1), hexadecimal ? 16 : 10)
    const valid = code === 0x9 || code === 0xa || code === 0xd
      || (code >= 0x20 && code <= 0xd7ff)
      || (code >= 0xe000 && code <= 0xfffd)
      || (code >= 0x10000 && code <= 0x10ffff)
    return valid ? String.fromCodePoint(code) : reference
  })
}

function refuseOfficeEntities(): never {
  throw new Error('Office XML 不允许自定义实体声明。')
}

const orderedXmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
  entityDecoder: {
    decode: decodeOfficeXmlReferences,
    addInputEntities: refuseOfficeEntities,
    setExternalEntities: refuseOfficeEntities,
    reset() { /* Stateless. */ },
    setXmlVersion() { /* OOXML uses XML 1.0. */ },
  },
})

interface OrderedXmlNode {
  readonly [key: string]: OrderedXmlNode[] | Readonly<Record<string, string>> | string | undefined
}

function localTagName(rawTag: string): string {
  const colon = rawTag.indexOf(':')
  return colon >= 0 ? rawTag.slice(colon + 1) : rawTag
}

function isOrderedNodeArray(value: unknown): value is readonly OrderedXmlNode[] {
  return Array.isArray(value)
}

function assertOfficeXmlDepth(roots: readonly OrderedXmlNode[], maxDepth: number): void {
  const stack: Array<{ readonly nodes: readonly OrderedXmlNode[]; readonly depth: number }> = [
    { nodes: roots, depth: 0 },
  ]
  while (stack.length > 0) {
    const frame = stack.pop()
    if (frame === undefined) continue
    if (frame.depth > maxDepth) {
      throw new Error(`Office XML 嵌套深度超出安全上限（上限 ${String(maxDepth)} 层）`)
    }
    for (const node of frame.nodes) {
      for (const [key, value] of Object.entries(node)) {
        if (key === ':@' || key === '#text') continue
        if (isOrderedNodeArray(value)) {
          stack.push({ nodes: value, depth: frame.depth + 1 })
        }
      }
    }
  }
}

function parseOrderedXml(xmlText: string): readonly OrderedXmlNode[] {
  const parsed: unknown = orderedXmlParser.parse(xmlText)
  if (!isOrderedNodeArray(parsed)) return []
  assertOfficeXmlDepth(parsed, MAX_OFFICE_XML_DEPTH)
  return parsed
}

function nodeAttributes(node: OrderedXmlNode): Readonly<Record<string, string>> | undefined {
  const attrs = node[':@']
  if (attrs !== undefined && typeof attrs === 'object' && !Array.isArray(attrs)) {
    return attrs
  }
  return undefined
}

function collectDocxParagraphText(children: readonly OrderedXmlNode[]): { readonly text: string; readonly style?: string } {
  let style: string | undefined
  const pieces: string[] = []

  const walk = (nodes: readonly OrderedXmlNode[]): void => {
    for (const node of nodes) {
      const attrs = nodeAttributes(node)
      for (const [key, value] of Object.entries(node)) {
        if (key === ':@') continue
        if (key === '#text') {
          if (typeof value === 'string') pieces.push(value)
          continue
        }
        const local = localTagName(key)
        if (local === 'pStyle') {
          const styleVal = attrs?.['@_w:val'] ?? attrs?.['@_val']
          if (styleVal !== undefined && styleVal.length > 0) style = styleVal
        } else if (local === 'tab') {
          pieces.push('\t')
        } else if (local === 'br' || local === 'cr') {
          pieces.push('\n')
        } else if (isOrderedNodeArray(value)) {
          walk(value)
        }
      }
    }
  }

  walk(children)
  return {
    text: pieces.join(''),
    ...(style === undefined ? {} : { style }),
  }
}

const UNZIP_STREAM_CHUNK_BYTES = 4096
const ZIP_EOCD_SIG = 0x06054b50
const ZIP64_LOCATOR_SIG = 0x07064b50
const ZIP64_EOCD_SIG = 0x06064b50
const ZIP_CD_HEADER_SIG = 0x02014b50
const ZIP_UINT32_MAX = 0xffffffff
const ZIP_UINT64_STRIDE = 4_294_967_296

function readUint64AsNumber(view: DataView, offset: number): number {
  const low = view.getUint32(offset, true)
  const high = view.getUint32(offset + 4, true)
  return low + high * ZIP_UINT64_STRIDE
}

function assertArchiveEntryMetadata(
  name: string,
  compression: number,
  compressedSize: number,
  originalSize: number,
  maxUncompressedBytes: number,
  totals: { compressedBytes: number; declaredBytes: number },
): void {
  if (compression !== 0 && compression !== 8) {
    throw new Error(`unknown compression type ${String(compression)}`)
  }
  if (
    !Number.isFinite(originalSize)
    || originalSize < 0
    || !Number.isFinite(compressedSize)
    || compressedSize < 0
    || (originalSize === 0 && compressedSize > 16)
    || (compression === 0 && compressedSize !== originalSize)
    || (originalSize > 0 && originalSize < 64 && compressedSize > originalSize * 16 + 256)
  ) {
    throw new Error(`Office 压缩包条目大小元数据异常：${name}`)
  }
  if (compressedSize > maxUncompressedBytes) {
    throw new Error(`Office 压缩包条目压缩体积超出安全上限（上限 ${String(maxUncompressedBytes)} 字节）：${name}`)
  }
  totals.compressedBytes += compressedSize
  if (totals.compressedBytes > maxUncompressedBytes) {
    throw new Error(`Office 压缩包累计压缩体积超出安全上限（上限 ${String(maxUncompressedBytes)} 字节）`)
  }
  totals.declaredBytes += originalSize
  if (totals.declaredBytes > maxUncompressedBytes) {
    throw new Error(`Office 压缩包 XML 解压体积超出安全上限（上限 ${String(maxUncompressedBytes)} 字节）`)
  }
}

function validateCentralDirectoryMetadata(
  bytes: Uint8Array,
  acceptEntry: (entryName: string) => boolean,
  maxUncompressedBytes: number,
): void {
  if (bytes.byteLength < 22) {
    throw new Error('invalid zip data')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocdOffset = -1
  const minOffset = Math.max(0, bytes.byteLength - 65558)
  for (let pos = bytes.byteLength - 22; pos >= minOffset; pos -= 1) {
    if (view.getUint32(pos, true) === ZIP_EOCD_SIG) {
      eocdOffset = pos
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error('invalid zip data')
  }

  let entryCount = view.getUint16(eocdOffset + 8, true)
  let cdOffset = view.getUint32(eocdOffset + 16, true)
  let isZip64 = false
  if (eocdOffset >= 20 && view.getUint32(eocdOffset - 20, true) === ZIP64_LOCATOR_SIG) {
    const zip64Offset = view.getUint32(eocdOffset - 12, true)
    if (zip64Offset + 56 <= bytes.byteLength && view.getUint32(zip64Offset, true) === ZIP64_EOCD_SIG) {
      isZip64 = true
      entryCount = readUint64AsNumber(view, zip64Offset + 32)
      cdOffset = readUint64AsNumber(view, zip64Offset + 48)
    }
  }

  const totals = { compressedBytes: 0, declaredBytes: 0 }
  let cursor = cdOffset
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor < 0 || cursor + 46 > bytes.byteLength || view.getUint32(cursor, true) !== ZIP_CD_HEADER_SIG) {
      throw new Error('invalid zip data')
    }
    const flags = view.getUint16(cursor + 8, true)
    const compression = view.getUint16(cursor + 10, true)
    let compressedSize = view.getUint32(cursor + 20, true)
    let originalSize = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const localHeaderOffset = view.getUint32(cursor + 42, true)
    const nameStart = cursor + 46
    const extraStart = nameStart + nameLen
    const nextCursor = extraStart + extraLen + commentLen
    if (nextCursor > bytes.byteLength) {
      throw new Error('invalid zip data')
    }

    if (
      compressedSize === ZIP_UINT32_MAX
      || originalSize === ZIP_UINT32_MAX
      || localHeaderOffset === ZIP_UINT32_MAX
    ) {
      if (!isZip64) {
        throw new Error('invalid zip data')
      }
      let extraPos = extraStart
      const extraEnd = extraStart + extraLen
      let foundZip64Extra = false
      while (extraPos + 4 <= extraEnd) {
        const tag = view.getUint16(extraPos, true)
        const fieldSize = view.getUint16(extraPos + 2, true)
        if (tag === 1) {
          let fieldPos = extraPos + 4
          if (originalSize === ZIP_UINT32_MAX) {
            if (fieldPos + 8 > extraEnd) throw new Error('invalid zip data')
            originalSize = readUint64AsNumber(view, fieldPos)
            fieldPos += 8
          }
          if (compressedSize === ZIP_UINT32_MAX) {
            if (fieldPos + 8 > extraEnd) throw new Error('invalid zip data')
            compressedSize = readUint64AsNumber(view, fieldPos)
          }
          foundZip64Extra = true
          break
        }
        extraPos += 4 + fieldSize
      }
      if (!foundZip64Extra) {
        throw new Error('invalid zip data')
      }
    }

    const name = strFromU8(bytes.subarray(nameStart, extraStart), (flags & 2048) === 0)
    cursor = nextCursor
    if (!acceptEntry(name)) {
      continue
    }
    assertArchiveEntryMetadata(name, compression, compressedSize, originalSize, maxUncompressedBytes, totals)
  }
}

function joinEntryChunks(chunks: readonly Uint8Array<ArrayBuffer>[], totalBytes: number): Uint8Array<ArrayBuffer> {
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0] ?? new Uint8Array(0)
  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

function unzipOfficeXmlArchive(
  bytes: Uint8Array,
  acceptEntry: (entryName: string) => boolean,
  maxUncompressedBytes: number = MAX_ARCHIVE_INFLATED_BYTES,
  signal?: AbortSignal,
): Unzipped {
  signal?.throwIfAborted()
  validateCentralDirectoryMetadata(bytes, acceptEntry, maxUncompressedBytes)
  signal?.throwIfAborted()

  const archive: Unzipped = {}
  const localTotals = { compressedBytes: 0, declaredBytes: 0 }
  let inflatedBytes = 0
  let activeEntries = 0
  const state: { hasError: boolean; failureReason: unknown } = { hasError: false, failureReason: undefined }
  const activeTerminators = new Set<() => void>()

  const terminateAllActive = (): void => {
    const terminators = [...activeTerminators]
    activeTerminators.clear()
    for (const terminate of terminators) {
      try {
        terminate()
      } catch (error: unknown) {
        // Ignore stream termination errors while tearing down an aborted/failed archive.
        if (signal?.aborted !== true) {
          reportKnowledgeUnexpectedFallback('ooxml-stream-terminate', error)
        }
      }
    }
  }

  const fail = (error: unknown, preserveRawReason = false): void => {
    if (state.hasError) return
    state.hasError = true
    state.failureReason = preserveRawReason
      ? error
      : error instanceof Error ? error : new Error(String(error))
    terminateAllActive()
  }

  const unzipStream = new Unzip((file) => {
    if (state.hasError) return
    if (signal?.aborted) {
      fail(signal.reason, true)
      return
    }
    let terminate: (() => void) | undefined
    try {
      if (!acceptEntry(file.name)) {
        return
      }
      if (file.compression !== 0 && file.compression !== 8) {
        throw new Error(`unknown compression type ${String(file.compression)}`)
      }
      if (file.size !== undefined && file.originalSize !== undefined) {
        assertArchiveEntryMetadata(
          file.name,
          file.compression,
          file.size,
          file.originalSize,
          maxUncompressedBytes,
          localTotals,
        )
      }

      const entryChunks: Uint8Array<ArrayBuffer>[] = []
      let entryInflatedBytes = 0
      let entryFinished = false
      activeEntries += 1
      const entryTerminate = (): void => {
        file.terminate()
      }
      terminate = entryTerminate
      activeTerminators.add(entryTerminate)

      file.ondata = (err: FlateError | null, data: Uint8Array<ArrayBuffer>, final: boolean) => {
        if (state.hasError || entryFinished) return
        if (signal?.aborted) {
          entryFinished = true
          activeTerminators.delete(entryTerminate)
          file.terminate()
          fail(signal.reason, true)
          return
        }
        if (err !== null) {
          entryFinished = true
          activeTerminators.delete(entryTerminate)
          file.terminate()
          fail(err)
          return
        }
        if (data.byteLength > 0) {
          inflatedBytes += data.byteLength
          if (inflatedBytes > maxUncompressedBytes) {
            entryFinished = true
            activeTerminators.delete(entryTerminate)
            file.terminate()
            fail(new Error(`Office 压缩包 XML 实际解压体积超出安全上限（上限 ${String(maxUncompressedBytes)} 字节）`))
            return
          }
          entryChunks.push(data)
          entryInflatedBytes += data.byteLength
        }
        if (final) {
          entryFinished = true
          archive[file.name] = joinEntryChunks(entryChunks, entryInflatedBytes)
          entryChunks.length = 0
          activeEntries -= 1
          activeTerminators.delete(entryTerminate)
        }
      }

      file.start()
    } catch (error) {
      if (terminate !== undefined) {
        activeTerminators.delete(terminate)
      }
      fail(error)
    }
  })
  unzipStream.register(UnzipPassThrough)
  unzipStream.register(UnzipInflate)

  try {
    for (let offset = 0; offset < bytes.byteLength; offset += UNZIP_STREAM_CHUNK_BYTES) {
      if (signal?.aborted) {
        fail(signal.reason, true)
        break
      }
      if (state.hasError) break
      const end = Math.min(bytes.byteLength, offset + UNZIP_STREAM_CHUNK_BYTES)
      unzipStream.push(bytes.subarray(offset, end), end === bytes.byteLength)
    }
  } catch (error) {
    fail(error)
  }

  if (state.hasError) {
    throw state.failureReason
  }
  signal?.throwIfAborted()
  if (activeEntries !== 0) {
    throw new Error('invalid zip data')
  }
  return archive
}

function docxHeadingLevel(style: string | undefined): number | undefined {
  if (style === undefined) return undefined
  const trimmed = style.trim()
  const numbered = /^(?:heading|标题)[ \t_-]*([1-6])\b/iu.exec(trimmed)
  if (numbered?.[1] !== undefined) return Number(numbered[1])
  if (/^(?:subtitle|副标题)/iu.test(trimmed)) return 2
  if (/^(?:heading|title|标题)/iu.test(trimmed)) return 1
  return undefined
}

function resolveDynamicMaxLine(
  lines: readonly NumberedLine[],
  maxLine?: number | ((firstLine: number) => number),
): number | undefined {
  if (maxLine === undefined) return undefined
  if (typeof maxLine === 'number') return maxLine
  const first = lines[0]?.lineNumber
  return first === undefined ? undefined : maxLine(first)
}

function reachedMaxLine(
  lines: readonly NumberedLine[],
  maxLine?: number | ((firstLine: number) => number),
): boolean {
  const limit = resolveDynamicMaxLine(lines, maxLine)
  if (limit === undefined || lines.length === 0) return false
  return (lines[lines.length - 1]?.lineNumber ?? 0) >= limit
}

/**
 * Extract numbered paragraphs and table rows from a `.docx` archive with `Heading 1..6` path stacks and `<w:tbl>` first-row `tableHeader`.
 * @param bytes - Complete `.docx` archive bytes.
 * @param signal - Optional cancellation signal interrupting archive unzip and XML traversal.
 * @param maxLine - Optional 1-based inclusive line cap (or callback derived from the first line) for fast early-exit slice reads.
 * @returns Ordered 1-based lines preserving exact document coordinates.
 */
export async function extractDocxLines(
  bytes: Uint8Array,
  signal?: AbortSignal,
  maxLine?: number | ((firstLine: number) => number),
): Promise<NumberedLine[]> {
  signal?.throwIfAborted()
  const archive = unzipOfficeXmlArchive(
    bytes,
    name => name === 'word/document.xml' || /^word\/(?:header|footer)\d+\.xml$/u.test(name),
    MAX_ARCHIVE_INFLATED_BYTES,
    signal,
  )
  const docXmlBytes = archive['word/document.xml']
  if (docXmlBytes === undefined) {
    throw new Error('DOCX 压缩包缺少 word/document.xml')
  }
  const extraPartNames = Object.keys(archive)
    .filter(name => name !== 'word/document.xml')
    .sort()
  const orderedParts = ['word/document.xml', ...extraPartNames]

  const lines: NumberedLine[] = []
  const headingStack: Array<{ readonly level: number; readonly title: string }> = []
  let currentSection: string | undefined
  let paragraphIndex = 0
  let processedParagraphs = 0

  const walkNodes = async (
    nodes: readonly OrderedXmlNode[],
    tableContext?: { header?: string },
    depth: number = 0,
  ): Promise<void> => {
    if (depth > MAX_OFFICE_XML_DEPTH) {
      throw new Error(`Office XML 嵌套深度超出安全上限（上限 ${String(MAX_OFFICE_XML_DEPTH)} 层）`)
    }
    for (const node of nodes) {
      if (reachedMaxLine(lines, maxLine)) return
      signal?.throwIfAborted()
      for (const [key, value] of Object.entries(node)) {
        if (reachedMaxLine(lines, maxLine)) return
        if (key === ':@' || key === '#text') continue
        const local = localTagName(key)
        if (local === 'tbl' && isOrderedNodeArray(value)) {
          await walkNodes(value, {}, depth + 1)
        } else if (local === 'tr' && isOrderedNodeArray(value)) {
          const text = extractOfficeTableRow(value)
          if (text !== '') {
            paragraphIndex += 1
            const isFirstTableRow = tableContext !== undefined && tableContext.header === undefined
            if (isFirstTableRow) {
              tableContext.header = text.slice(0, 300)
            }
            const inheritedHeader = !isFirstTableRow ? tableContext?.header : undefined
            lines.push({
              lineNumber: paragraphIndex,
              text,
              ...(currentSection === undefined ? {} : { section: currentSection }),
              ...(isFirstTableRow ? { isTableHeaderRow: true } : {}),
              ...(inheritedHeader === undefined ? {} : { tableHeader: inheritedHeader }),
            })
            if (reachedMaxLine(lines, maxLine)) return
          }
          processedParagraphs += 1
          if (processedParagraphs % YIELD_ROW_BATCH === 0) {
            await yieldToEventLoop()
            signal?.throwIfAborted()
          }
        } else if (local === 'p' && isOrderedNodeArray(value)) {
          const { text, style } = collectDocxParagraphText(value)
          const trimmed = text.trim()
          if (trimmed.length > 0) {
            paragraphIndex += 1
            const level = docxHeadingLevel(style)
            if (level !== undefined) {
              const maxTitleChars = /^(?:heading|标题)[ \t_-]*[1-6]\b/iu.test(style ?? '') ? 80 : 100
              const title = trimmed.slice(0, maxTitleChars)
              while ((headingStack.at(-1)?.level ?? 0) >= level) headingStack.pop()
              headingStack.push({ level, title })
              currentSection = headingStack.map(item => item.title).filter(Boolean).join(' > ') || undefined
            }
            lines.push({
              lineNumber: paragraphIndex,
              ...(currentSection === undefined ? {} : { section: currentSection }),
              text: trimmed,
            })
            if (reachedMaxLine(lines, maxLine)) return
          }
          processedParagraphs += 1
          if (processedParagraphs % YIELD_ROW_BATCH === 0) {
            await yieldToEventLoop()
            signal?.throwIfAborted()
          }
        } else if (isOrderedNodeArray(value)) {
          await walkNodes(value, tableContext, depth + 1)
        }
      }
    }
  }

  for (const partName of orderedParts) {
    if (reachedMaxLine(lines, maxLine)) break
    signal?.throwIfAborted()
    const partBytes = archive[partName]
    if (partBytes === undefined) continue
    const ast = parseOrderedXml(strFromU8(partBytes))
    await walkNodes(ast)
    await yieldToEventLoop()
    signal?.throwIfAborted()
  }

  return lines
}

function collectPlainXmlText(nodes: readonly OrderedXmlNode[], targetLocalTag: string): string {
  const pieces: string[] = []
  const visit = (list: readonly OrderedXmlNode[], insideTarget: boolean): void => {
    for (const node of list) {
      for (const [key, value] of Object.entries(node)) {
        if (key === ':@') continue
        if (key === '#text') {
          if (insideTarget && typeof value === 'string') pieces.push(value)
          continue
        }
        const local = localTagName(key)
        if (local === 'br') {
          pieces.push('\n')
        } else if (isOrderedNodeArray(value)) {
          visit(value, insideTarget || local === targetLocalTag)
        }
      }
    }
  }
  visit(nodes, false)
  return pieces.join('')
}

function extractOfficeTableRow(nodes: readonly OrderedXmlNode[]): string {
  const columns: string[] = []
  for (const node of nodes) {
    for (const [key, value] of Object.entries(node)) {
      if (localTagName(key) === 'tc' && isOrderedNodeArray(value)) {
        columns.push(collectPlainXmlText(value, 't').replace(/\s+/gu, ' ').trim())
      }
    }
  }
  return columns.some(text => text !== '') ? columns.join(' | ') : ''
}

function slideNotesPath(xml: string): string | undefined {
  for (const node of parseOrderedXml(xml)) {
    for (const [key, value] of Object.entries(node)) {
      if (localTagName(key) !== 'Relationships' || !isOrderedNodeArray(value)) continue
      for (const child of value) {
        const fields = nodeAttributes(child)
        if (fields?.['@_Type']?.endsWith('/notesSlide') !== true || fields['@_TargetMode'] === 'External') continue
        const match = /^(?:\.\.\/|\/ppt\/)notesSlides\/(notesSlide\d+\.xml)$/u.exec(fields['@_Target'] ?? '')
        if (match?.[1] !== undefined) return `ppt/notesSlides/${match[1]}`
      }
    }
  }
  return undefined
}

/**
 * Extract ordered slide text and speaker notes from a `.pptx` OOXML archive.
 * @param bytes - Raw `.pptx` ZIP archive bytes.
 * @param signal - Optional cancellation signal interrupting archive unzip and slide extraction.
 * @returns Ordered 1-based slide numbers and extracted plain text.
 */
function collectPptxSlideParagraphs(nodes: readonly OrderedXmlNode[], paragraphs: string[]): void {
  for (const node of nodes) {
    for (const [key, value] of Object.entries(node)) {
      if (key === ':@' || key === '#text') continue
      const local = localTagName(key)
      if ((local === 'p' || local === 'tr') && isOrderedNodeArray(value)) {
        const paraText = local === 'tr' ? extractOfficeTableRow(value) : collectPlainXmlText(value, 't').trim()
        if (paraText.length > 0) paragraphs.push(paraText)
      } else if (isOrderedNodeArray(value)) {
        collectPptxSlideParagraphs(value, paragraphs)
      }
    }
  }
}

/**
 * Extract ordered slide text (paragraphs, tables, and speaker notes) from a `.pptx` archive.
 * @param bytes - Raw `.pptx` ZIP archive bytes.
 * @param signal - Optional cancellation signal interrupting archive unzip and slide XML traversal.
 * @returns Slides ordered by ascending 1-based `slideNumber` with extracted plain text.
 */
export async function extractPptxSlides(
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<{ readonly slideNumber: number; readonly text: string }[]> {
  signal?.throwIfAborted()
  const parts = /^ppt\/(?:slides\/slide\d+\.xml|slides\/_rels\/slide\d+\.xml\.rels|notesSlides\/notesSlide\d+\.xml)$/u
  const archive = unzipOfficeXmlArchive(bytes, name => parts.test(name), MAX_ARCHIVE_INFLATED_BYTES, signal)
  const slideEntries: { readonly slideNumber: number; readonly xml: string }[] = []

  for (const [entryName, entryBytes] of Object.entries(archive)) {
    const match = /^ppt\/slides\/slide(\d+)\.xml$/u.exec(entryName)
    if (match?.[1] !== undefined) {
      slideEntries.push({
        slideNumber: Number(match[1]),
        xml: strFromU8(entryBytes),
      })
    }
  }

  slideEntries.sort((a, b) => a.slideNumber - b.slideNumber)

  const slides: { readonly slideNumber: number; readonly text: string }[] = []
  for (const { slideNumber, xml } of slideEntries) {
    signal?.throwIfAborted()
    const ast = parseOrderedXml(xml)
    const paragraphs: string[] = []
    collectPptxSlideParagraphs(ast, paragraphs)
    const rels = archive[`ppt/slides/_rels/slide${slideNumber}.xml.rels`]
    const notesPath = rels === undefined ? undefined : slideNotesPath(strFromU8(rels))
    const notes = notesPath === undefined ? undefined : archive[notesPath]
    if (notes !== undefined) {
      const text = collectPlainXmlText(parseOrderedXml(strFromU8(notes)), 't').trim()
      if (text !== '') paragraphs.push(`备注：${text}`)
    }
    slides.push({ slideNumber, text: paragraphs.join('\n') })
    await yieldToEventLoop()
    signal?.throwIfAborted()
  }

  return slides
}

function getSheetRelationshipId(attrs: Readonly<Record<string, string>> | undefined): string | undefined {
  if (attrs === undefined) return undefined
  const direct = attrs['@_r:id']
  if (typeof direct === 'string' && direct.length > 0) return direct
  for (const [key, value] of Object.entries(attrs)) {
    if ((key.endsWith(':id') || key === '@_id') && value.length > 0) {
      return value
    }
  }
  return undefined
}

function normalizeWorkbookRelTarget(rawTarget: string, archive: Unzipped): string | undefined {
  const withoutFragment = rawTarget.split('#')[0] ?? ''
  const cleaned = withoutFragment.trim().replace(/\\/g, '/')
  if (cleaned.length === 0 || cleaned.includes('\0')) return undefined

  const candidates: string[] = []
  if (cleaned.startsWith('/')) {
    const normalized = posix.normalize(cleaned.slice(1))
    if (!normalized.startsWith('..') && normalized !== '..') {
      candidates.push(normalized)
    }
  } else {
    const relativeToXl = posix.normalize(posix.join('xl', cleaned))
    if (!relativeToXl.startsWith('..') && relativeToXl !== '..') {
      candidates.push(relativeToXl)
    }
    const asRootRelative = posix.normalize(cleaned)
    if (asRootRelative.startsWith('xl/') && !candidates.includes(asRootRelative)) {
      candidates.push(asRootRelative)
    }
  }

  for (const candidate of candidates) {
    if (Object.prototype.hasOwnProperty.call(archive, candidate)) {
      return candidate
    }
  }

  const archiveKeys = Object.keys(archive)
  for (const candidate of candidates) {
    const lowerCandidate = candidate.toLowerCase()
    const matchedKey = archiveKeys.find(key => key.toLowerCase() === lowerCandidate)
    if (matchedKey !== undefined) return matchedKey
  }
  return undefined
}

function parseWorkbookRelationships(relsXml: string, archive: Unzipped): ReadonlyMap<string, string> {
  const relMap = new Map<string, string>()
  const ast = parseOrderedXml(relsXml)
  const walk = (nodes: readonly OrderedXmlNode[]): void => {
    for (const node of nodes) {
      const attrs = nodeAttributes(node)
      for (const [key, value] of Object.entries(node)) {
        if (key === ':@' || key === '#text') continue
        if (localTagName(key) === 'Relationship') {
          const id = attrs?.['@_Id']
          const target = attrs?.['@_Target']
          if (id !== undefined && id.length > 0 && target !== undefined && target.length > 0) {
            const resolved = normalizeWorkbookRelTarget(target, archive)
            if (resolved !== undefined) {
              relMap.set(id, resolved)
            }
          }
        } else if (isOrderedNodeArray(value)) {
          walk(value)
        }
      }
    }
  }
  walk(ast)
  return relMap
}

interface WorkbookSheetDecl {
  readonly name?: string
  readonly rId?: string
}

function parseWorkbookSheets(workbookXml: string): readonly WorkbookSheetDecl[] {
  const sheets: WorkbookSheetDecl[] = []
  const ast = parseOrderedXml(workbookXml)
  const walk = (nodes: readonly OrderedXmlNode[]): void => {
    for (const node of nodes) {
      const attrs = nodeAttributes(node)
      for (const [key, value] of Object.entries(node)) {
        if (key === ':@' || key === '#text') continue
        if (localTagName(key) === 'sheet') {
          const rawName = attrs?.['@_name']
          const rId = getSheetRelationshipId(attrs)
          sheets.push({
            ...(rawName !== undefined && rawName.length > 0 ? { name: rawName } : {}),
            ...(rId === undefined ? {} : { rId }),
          })
        } else if (isOrderedNodeArray(value)) {
          walk(value)
        }
      }
    }
  }
  walk(ast)
  return sheets
}

function spreadsheetColumn(reference: string | undefined): number | undefined {
  const letters = /^([a-z]{1,3})[1-9]\d*$/iu.exec(reference ?? '')?.[1]?.toUpperCase()
  if (letters === undefined) return undefined
  let column = 0
  for (const letter of letters) column = column * 26 + letter.charCodeAt(0) - 64
  return column <= 16_384 ? column - 1 : undefined
}

function spreadsheetRowText(cells: ReadonlyMap<number, string>): string {
  const columns = [...cells.keys()].sort((a, b) => a - b)
  const last = columns.at(-1)
  if (last === undefined) return ''
  if (last > 255) return columns.map(column => `列 ${column + 1}: ${cells.get(column) ?? ''}`).join(' | ')
  return Array.from({ length: last + 1 }, (_, column) => cells.get(column) ?? '').join(' | ')
}

/**
 * Extract worksheet rows with worksheet section names and per-sheet `tableHeader` metadata from an `.xlsx` archive.
 * @param bytes - Raw `.xlsx` ZIP archive bytes.
 * @param signal - Optional cancellation signal interrupting archive unzip, shared-strings parsing, and worksheet row traversal.
 * @param options - Optional target worksheet name filter or early-stop line budget.
 * @returns Ordered numbered lines across all worksheets.
 */
export async function extractXlsxLines(
  bytes: Uint8Array,
  signal?: AbortSignal,
  options?: { readonly targetSheet?: string; readonly maxLine?: number | ((firstLine: number) => number) },
): Promise<NumberedLine[]> {
  signal?.throwIfAborted()
  const archive = unzipOfficeXmlArchive(
    bytes,
    name =>
      name === 'xl/sharedStrings.xml'
      || name === 'xl/workbook.xml'
      || name === 'xl/_rels/workbook.xml.rels'
      || /^xl\/worksheets\/.+\.xml$/iu.test(name)
      || /^xl\/sheet\d+\.xml$/iu.test(name),
    MAX_ARCHIVE_INFLATED_BYTES,
    signal,
  )
  const sharedStrings: string[] = []
  const sstBytes = archive['xl/sharedStrings.xml']
  if (sstBytes !== undefined) {
    const sstAst = parseOrderedXml(strFromU8(sstBytes))
    let processedSstItems = 0
    const walkSst = async (nodes: readonly OrderedXmlNode[]): Promise<void> => {
      for (const node of nodes) {
        signal?.throwIfAborted()
        for (const [key, value] of Object.entries(node)) {
          if (key === ':@' || key === '#text') continue
          if (localTagName(key) === 'si' && isOrderedNodeArray(value)) {
            sharedStrings.push(collectPlainXmlText(value, 't'))
            processedSstItems += 1
            if (processedSstItems % YIELD_ROW_BATCH === 0) {
              await yieldToEventLoop()
              signal?.throwIfAborted()
            }
          } else if (isOrderedNodeArray(value)) {
            await walkSst(value)
          }
        }
      }
    }
    await walkSst(sstAst)
    await yieldToEventLoop()
    signal?.throwIfAborted()
  }

  const relsBytes = archive['xl/_rels/workbook.xml.rels']
  const relsMap = relsBytes !== undefined
    ? parseWorkbookRelationships(strFromU8(relsBytes), archive)
    : new Map<string, string>()

  const workbookBytes = archive['xl/workbook.xml']
  const workbookSheets = workbookBytes !== undefined
    ? parseWorkbookSheets(strFromU8(workbookBytes))
    : []

  interface WorksheetFile {
    readonly entryName: string
    readonly sheetIndex: number
    readonly bytes: Uint8Array
  }

  const worksheetFiles: WorksheetFile[] = []
  const byEntryName = new Map<string, WorksheetFile>()
  for (const [entryName, entryBytes] of Object.entries(archive)) {
    if (!/^xl\/(?:worksheets\/.+|sheet\d+)\.xml$/iu.test(entryName)) continue
    const numMatch = /sheet(\d+)\.xml$/iu.exec(entryName)
    const entry: WorksheetFile = {
      entryName,
      sheetIndex: numMatch?.[1] !== undefined ? Number(numMatch[1]) : Number.MAX_SAFE_INTEGER,
      bytes: entryBytes,
    }
    worksheetFiles.push(entry)
    byEntryName.set(entryName, entry)
  }
  worksheetFiles.sort((a, b) => (a.sheetIndex !== b.sheetIndex ? a.sheetIndex - b.sheetIndex : a.entryName.localeCompare(b.entryName)))

  const claimedPaths = new Set<string>()
  const directTargetByIndex = new Map<number, WorksheetFile>()
  workbookSheets.forEach((sheet, idx) => {
    if (sheet.rId === undefined) return
    const targetPath = relsMap.get(sheet.rId)
    if (targetPath === undefined || claimedPaths.has(targetPath)) return
    const file = byEntryName.get(targetPath)
    if (file === undefined) return
    claimedPaths.add(targetPath)
    directTargetByIndex.set(idx, file)
  })

  const unclaimedFiles = worksheetFiles.filter(file => !claimedPaths.has(file.entryName))
  let unclaimedCursor = 0

  const orderedSheets: { readonly sheetName: string; readonly file: WorksheetFile }[] = []
  workbookSheets.forEach((sheet, idx) => {
    const directFile = directTargetByIndex.get(idx)
    const chosen = directFile ?? unclaimedFiles[unclaimedCursor++]
    if (chosen === undefined) return
    const fallbackName = chosen.sheetIndex !== Number.MAX_SAFE_INTEGER
      ? `Sheet${chosen.sheetIndex}`
      : posix.basename(chosen.entryName, '.xml')
    orderedSheets.push({
      sheetName: sheet.name ?? fallbackName,
      file: chosen,
    })
  })

  while (unclaimedCursor < unclaimedFiles.length) {
    const leftover = unclaimedFiles[unclaimedCursor++]
    if (leftover === undefined) break
    const fallbackName = leftover.sheetIndex !== Number.MAX_SAFE_INTEGER
      ? `Sheet${leftover.sheetIndex}`
      : posix.basename(leftover.entryName, '.xml')
    orderedSheets.push({
      sheetName: fallbackName,
      file: leftover,
    })
  }

  const lines: NumberedLine[] = []
  for (const { sheetName, file } of orderedSheets) {
    if (options?.targetSheet !== undefined && sheetName !== options.targetSheet) {
      continue
    }
    signal?.throwIfAborted()
    const sheetAst = parseOrderedXml(strFromU8(file.bytes))
    let fallbackRowNumber = 0
    let processedRows = 0
    let sheetTableHeader: string | undefined

    const extractCellText = (cellChildren: readonly OrderedXmlNode[], cellType: string | undefined): string => {
      if (cellType === 'inlineStr') {
        return collectPlainXmlText(cellChildren, 't').trim()
      }
      const rawValue = collectPlainXmlText(cellChildren, 'v').trim()
      if (cellType === 's') {
        const sstIndex = Number(rawValue)
        return Number.isInteger(sstIndex) && sstIndex >= 0 ? (sharedStrings[sstIndex] ?? '').trim() : ''
      }
      if (rawValue.length > 0) return rawValue
      return collectPlainXmlText(cellChildren, 't').trim()
    }

    const walkSheet = async (nodes: readonly OrderedXmlNode[]): Promise<void> => {
      for (const node of nodes) {
        if (reachedMaxLine(lines, options?.maxLine)) return
        signal?.throwIfAborted()
        const attrs = nodeAttributes(node)
        for (const [key, value] of Object.entries(node)) {
          if (reachedMaxLine(lines, options?.maxLine)) return
          if (key === ':@' || key === '#text') continue
          const local = localTagName(key)
          if (local === 'row' && isOrderedNodeArray(value)) {
            fallbackRowNumber += 1
            const parsedRowAttr = Number(attrs?.['@_r'])
            const rowNumber = Number.isInteger(parsedRowAttr) && parsedRowAttr > 0 ? parsedRowAttr : fallbackRowNumber
            const cellValues = new Map<number, string>()
            let nextColumn = 0
            for (const child of value) {
              const childAttrs = nodeAttributes(child)
              for (const [cKey, cVal] of Object.entries(child)) {
                if (cKey === ':@' || cKey === '#text') continue
                if (localTagName(cKey) === 'c' && isOrderedNodeArray(cVal)) {
                  const text = extractCellText(cVal, childAttrs?.['@_t'])
                  const column = spreadsheetColumn(childAttrs?.['@_r']) ?? nextColumn
                  nextColumn = Math.max(nextColumn, column + 1)
                  if (text.length > 0) cellValues.set(column, text)
                }
              }
            }
            if (cellValues.size > 0) {
              const rowText = spreadsheetRowText(cellValues)
              if (sheetTableHeader === undefined) {
                sheetTableHeader = rowText.length > 300 ? rowText.slice(0, 300).replace(/[\uD800-\uDBFF]$/u, '') : rowText
                lines.push({
                  lineNumber: rowNumber,
                  section: sheetName,
                  isTableHeaderRow: true,
                  text: rowText,
                })
              } else {
                lines.push({
                  lineNumber: rowNumber,
                  section: sheetName,
                  tableHeader: sheetTableHeader,
                  text: rowText,
                })
              }
              if (reachedMaxLine(lines, options?.maxLine)) return
            }
            processedRows += 1
            if (processedRows % YIELD_ROW_BATCH === 0) {
              await yieldToEventLoop()
              signal?.throwIfAborted()
            }
          } else if (isOrderedNodeArray(value)) {
            await walkSheet(value)
          }
        }
      }
    }

    await walkSheet(sheetAst)
    if (options?.targetSheet !== undefined || reachedMaxLine(lines, options?.maxLine)) break
    await yieldToEventLoop()
    signal?.throwIfAborted()
  }

  return lines
}

function parsePptxSlideXml(slideXml: string, notesXml?: string): string {
  const ast = parseOrderedXml(slideXml)
  const paragraphs: string[] = []
  collectPptxSlideParagraphs(ast, paragraphs)
  if (notesXml !== undefined) {
    const text = collectPlainXmlText(parseOrderedXml(notesXml), 't').trim()
    if (text !== '') paragraphs.push(`备注：${text}`)
  }
  return paragraphs.join('\n')
}

/**
 * Read a single cited slide from PPTX bytes without XML-parsing unrelated slides.
 * @param relativePath - Workspace-relative PPTX path used in diagnostics.
 * @param bytes - Raw PPTX archive bytes.
 * @param requestedPage - Optional 1-based slide number (defaults to the first slide).
 * @param signal - Optional cancellation signal.
 * @returns Resolved slide slice payload (`format: 'pptx'`).
 */
export async function readPptxSlice(
  relativePath: string,
  bytes: Uint8Array,
  requestedPage?: number,
  signal?: AbortSignal,
): Promise<{ readonly format: 'pptx'; readonly page?: number; readonly content: string }> {
  signal?.throwIfAborted()
  if (requestedPage !== undefined) {
    const slideName = `ppt/slides/slide${requestedPage}.xml`
    const relsName = `ppt/slides/_rels/slide${requestedPage}.xml.rels`
    const slideArchive = unzipOfficeXmlArchive(
      bytes,
      name => name === slideName || name === relsName,
      MAX_ARCHIVE_INFLATED_BYTES,
      signal,
    )
    const slideBytes = slideArchive[slideName]
    if (slideBytes === undefined) {
      throw new Error(`knowledge: PPTX 幻灯片页码不存在（请求第 ${requestedPage} 页）：${relativePath}`)
    }
    const relsBytes = slideArchive[relsName]
    const notesPath = relsBytes === undefined ? undefined : slideNotesPath(strFromU8(relsBytes))
    let notesXml: string | undefined
    if (notesPath !== undefined) {
      const notesArchive = unzipOfficeXmlArchive(
        bytes,
        name => name === notesPath,
        MAX_ARCHIVE_INFLATED_BYTES,
        signal,
      )
      const notesBytes = notesArchive[notesPath]
      if (notesBytes !== undefined) {
        notesXml = strFromU8(notesBytes)
      }
    }
    return {
      format: 'pptx',
      page: requestedPage,
      content: parsePptxSlideXml(strFromU8(slideBytes), notesXml),
    }
  }
  const slides = await extractPptxSlides(bytes, signal)
  if (slides.length === 0) {
    return { format: 'pptx', content: '' }
  }
  const first = slides[0]
  if (first === undefined) {
    return { format: 'pptx', content: '' }
  }
  return {
    format: 'pptx',
    page: first.slideNumber,
    content: first.text,
  }
}

/**
 * Extract XLSX worksheet lines optionally scoped to one named worksheet and early-stop line bound.
 * @param relativePath - Workspace-relative XLSX path used in diagnostics.
 * @param bytes - Raw XLSX archive bytes.
 * @param rawSheet - Optional worksheet name filter.
 * @param signal - Optional cancellation signal.
 * @param maxLine - Optional 1-based line cap for fast slice reads.
 * @returns Resolved lines and trimmed worksheet name (when filtered).
 */
export async function extractScopedXlsxLines(
  relativePath: string,
  bytes: Uint8Array,
  rawSheet?: string,
  signal?: AbortSignal,
  maxLine?: number | ((firstLine: number) => number),
): Promise<{ readonly lines: readonly NumberedLine[]; readonly sheet?: string }> {
  const requestedSheet = rawSheet?.trim()
  if (requestedSheet === undefined) {
    return { lines: await extractXlsxLines(bytes, signal, maxLine === undefined ? undefined : { maxLine }) }
  }
  if (requestedSheet.length === 0) {
    throw new Error(`knowledge: XLSX 工作表名不能为空：${relativePath}`)
  }
  const lines = await extractXlsxLines(bytes, signal, {
    targetSheet: requestedSheet,
    ...(maxLine === undefined ? {} : { maxLine }),
  })
  if (lines.length === 0) {
    const available = await extractXlsxSheetNames(bytes, signal)
    if (!available.includes(requestedSheet)) {
      throw new Error(`knowledge: XLSX 工作表不存在（请求 "${requestedSheet}"）：${relativePath}${available.length === 0 ? '' : `；可用工作表：${available.join('、')}`}`)
    }
  }
  return { lines, sheet: requestedSheet }
}

/**
 * Extract ordered worksheet names from an `.xlsx` archive without inflating large worksheet cell XML bodies.
 * @param bytes - Raw `.xlsx` ZIP archive bytes.
 * @param signal - Optional cancellation signal interrupting archive inspection.
 * @returns Ordered worksheet names matching workbook declaration order.
 */
export async function extractXlsxSheetNames(
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  signal?.throwIfAborted()
  const archive = unzipOfficeXmlArchive(
    bytes,
    name => name === 'xl/workbook.xml',
    MAX_ARCHIVE_INFLATED_BYTES,
    signal,
  )
  const workbookBytes = archive['xl/workbook.xml']
  if (workbookBytes !== undefined) {
    const declared = parseWorkbookSheets(strFromU8(workbookBytes))
    if (declared.length > 0) {
      return declared.map((sheet, idx) => sheet.name ?? `Sheet${idx + 1}`)
    }
  }
  const lines = await extractXlsxLines(bytes, signal)
  const seen = new Set<string>()
  const sheets: string[] = []
  for (const line of lines) {
    if (line.section !== undefined && !seen.has(line.section)) {
      seen.add(line.section)
      sheets.push(line.section)
    }
  }
  return sheets
}
