/** Synthetic multi-format document builders for workspace knowledge base tests. */
import { strToU8, zipSync } from 'fflate'

function escapePdfLiteral(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')
}

/**
 * Build a spec-valid PDF 1.4 binary buffer with one `/Type /Page` per entry.
 * An empty string page produces a graphics-only stream with zero text operators
 * to simulate a scanned/image-only PDF without a text layer.
 * @param pages - Text per page (`\n`-delimited lines), or empty string for a zero-text page.
 * @returns Complete PDF 1.4 file bytes with exact xref byte offsets.
 */
export function buildTestPdf(pages: readonly string[]): Uint8Array {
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
    pushObject(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamId} 0 R >>`,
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

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/**
 * Build a valid `.docx` OOXML zip archive containing headings and paragraphs.
 * @param paragraphs - Ordered paragraphs with optional style name (e.g. `Heading1`).
 * @returns Zipped `.docx` bytes.
 */
export function buildTestDocx(paragraphs: readonly { readonly text: string; readonly style?: string }[]): Uint8Array {
  const bodyXml = paragraphs
    .map((p) => {
      const styleXml = p.style === undefined ? '' : `<w:pPr><w:pStyle w:val="${escapeXml(p.style)}"/></w:pPr>`
      return `<w:p>${styleXml}<w:r><w:t>${escapeXml(p.text)}</w:t></w:r></w:p>`
    })
    .join('')
  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + `<w:body>${bodyXml}</w:body></w:document>`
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

/**
 * Build a valid `.pptx` OOXML zip archive with numbered slide XML parts.
 * @param slides - Array of slide paragraphs (each slide is an array of text lines).
 * @returns Zipped `.pptx` bytes.
 */
export function buildTestPptx(slides: readonly (readonly string[])[]): Uint8Array {
  const files: Record<string, Uint8Array> = {}
  slides.forEach((lines, idx) => {
    const slideNumber = idx + 1
    const paragraphsXml = lines
      .map(line => `<a:p><a:r><a:t>${escapeXml(line)}</a:t></a:r></a:p>`)
      .join('')
    const slideXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
      + 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
      + `<p:cSld><p:spTree><p:sp><p:txBody>${paragraphsXml}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    files[`ppt/slides/slide${slideNumber}.xml`] = strToU8(slideXml)
  })
  return zipSync(files)
}

/**
 * Build a valid `.xlsx` OOXML zip archive exercising shared strings, inline strings, and numbers.
 * @param sheets - Ordered worksheets with name and 2D cell values.
 * @returns Zipped `.xlsx` bytes.
 */
export function buildTestXlsx(
  sheets: readonly { readonly name: string; readonly rows: readonly (readonly (string | number)[])[] }[],
): Uint8Array {
  const sharedStrings: string[] = []
  const sharedIndex = (value: string): number => {
    const existing = sharedStrings.indexOf(value)
    if (existing >= 0) return existing
    sharedStrings.push(value)
    return sharedStrings.length - 1
  }

  const files: Record<string, Uint8Array> = {}
  const sheetEntriesXml = sheets
    .map((sheet, idx) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`)
    .join('')
  files['xl/workbook.xml'] = strToU8(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<sheets>${sheetEntriesXml}</sheets></workbook>`,
  )

  sheets.forEach((sheet, sheetIdx) => {
    const rowsXml = sheet.rows
      .map((row, rowIdx) => {
        const rowNum = rowIdx + 1
        const cellsXml = row
          .map((cell, colIdx) => {
            const colLetter = String.fromCharCode(65 + (colIdx % 26))
            const ref = `${colLetter}${rowNum}`
            if (typeof cell === 'number') {
              return `<c r="${ref}"><v>${cell}</v></c>`
            }
            if (colIdx === row.length - 1 && rowIdx > 0) {
              return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(cell)}</t></is></c>`
            }
            return `<c r="${ref}" t="s"><v>${sharedIndex(cell)}</v></c>`
          })
          .join('')
        return `<row r="${rowNum}">${cellsXml}</row>`
      })
      .join('')
    files[`xl/worksheets/sheet${sheetIdx + 1}.xml`] = strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + `<sheetData>${rowsXml}</sheetData></worksheet>`,
    )
  })

  const sstXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">`
    + sharedStrings.map(s => `<si><t>${escapeXml(s)}</t></si>`).join('')
    + '</sst>'
  files['xl/sharedStrings.xml'] = strToU8(sstXml)

  return zipSync(files)
}
