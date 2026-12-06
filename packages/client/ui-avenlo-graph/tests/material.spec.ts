import { describe, expect, it } from 'vitest'
import {
  classifyFile,
  formatBytes,
  isProbablyUrl,
  makeFile,
  makeLink,
  makeNote,
  noteLabel,
} from '../src/client/material.ts'

describe('classifyFile', () => {
  it('treats text mime types as notes', () => {
    expect(classifyFile({ name: 'a.bin', type: 'text/plain', size: 1 })).toBe('note')
    expect(classifyFile({ name: 'a.bin', type: 'text/markdown', size: 1 })).toBe('note')
    expect(classifyFile({ name: 'a.bin', type: 'application/json', size: 1 })).toBe('note')
  })

  it('treats known text extensions as notes regardless of case', () => {
    for (const name of ['notes.md', 'README.MARKDOWN', 'log.txt', 'data.csv', 'package.json', 'config.yaml', 'conf.YML']) {
      expect(classifyFile({ name, type: '', size: 1 })).toBe('note')
    }
  })

  it('keeps everything else as a file attachment', () => {
    expect(classifyFile({ name: 'photo.png', type: 'image/png', size: 1 })).toBe('file')
    expect(classifyFile({ name: 'paper.pdf', type: 'application/pdf', size: 1 })).toBe('file')
    expect(classifyFile({ name: 'README', type: '', size: 1 })).toBe('file')
    expect(classifyFile({ name: 'archive.tar.gz', type: 'application/gzip', size: 1 })).toBe('file')
    expect(classifyFile({ name: '.env', type: '', size: 1 })).toBe('file')
  })
})

describe('noteLabel', () => {
  it('uses the first non-empty line, trimmed', () => {
    expect(noteLabel('\n  \n  Meeting notes  \nbody')).toBe('Meeting notes')
    expect(noteLabel('Title\r\nSecond')).toBe('Title')
  })

  it('skips whitespace-only lines', () => {
    expect(noteLabel('   \n\t\n  Real title')).toBe('Real title')
  })

  it('caps the label at 40 characters without an ellipsis', () => {
    const label = noteLabel(`${'字'.repeat(50)}\nnext`)
    expect(label).toBe('字'.repeat(40))
    expect(label).toHaveLength(40)
  })

  it('returns an empty string when there is no non-empty line', () => {
    expect(noteLabel('')).toBe('')
    expect(noteLabel(' \n\t\r\n ')).toBe('')
  })
})

describe('makeNote', () => {
  it('returns null for empty or whitespace-only text', () => {
    expect(makeNote('')).toBeNull()
    expect(makeNote('  \n\t ')).toBeNull()
  })

  it('trims content and derives the label from the first line', () => {
    expect(makeNote('  First line \n second  ')).toEqual({
      label: 'First line',
      material: 'note',
      content: 'First line \n second',
    })
  })

  it('caps content at 4000 characters without an ellipsis', () => {
    const note = makeNote('x'.repeat(5000))
    expect(note?.content).toBe('x'.repeat(4000))
    expect(note?.content).toHaveLength(4000)
    expect(note?.label).toBe('x'.repeat(40))
  })

  it('trims before capping at the exact boundary', () => {
    expect(makeNote(`  ${'a'.repeat(4000)}  `)?.content).toHaveLength(4000)
    expect(makeNote('a'.repeat(4000))?.content).toHaveLength(4000)
  })
})

describe('makeLink', () => {
  it('builds a link material with host and path as label', () => {
    expect(makeLink('https://example.com/docs/page?x=1#top')).toEqual({
      label: 'example.com/docs/page',
      material: 'link',
      href: 'https://example.com/docs/page?x=1#top',
    })
  })

  it('omits the root path and keeps a port', () => {
    expect(makeLink('http://example.com/')?.label).toBe('example.com')
    expect(makeLink('https://example.com:8443/x')?.label).toBe('example.com:8443/x')
  })

  it('trims surrounding whitespace and stores the cleaned URL', () => {
    expect(makeLink('  https://example.com/a  ')).toEqual({
      label: 'example.com/a',
      material: 'link',
      href: 'https://example.com/a',
    })
  })

  it('caps the label at 60 characters', () => {
    const link = makeLink(`https://example.com/${'p'.repeat(100)}`)
    expect(link?.label).toHaveLength(60)
    expect(link?.label).toBe(`example.com/${'p'.repeat(48)}`)
  })

  it('rejects non-http(s) protocols and unparseable values', () => {
    for (const url of ['ftp://example.com', 'mailto:me@example.com', 'javascript:alert(1)', 'example.com/x', 'https://']) {
      expect(makeLink(url)).toBeNull()
    }
  })
})

describe('makeFile', () => {
  it('builds a file material with the extension stripped from the label', () => {
    expect(makeFile({ name: 'report.pdf', type: 'application/pdf', size: 2048 })).toEqual({
      label: 'report',
      material: 'file',
      fileName: 'report.pdf',
      mime: 'application/pdf',
    })
  })

  it('keeps only the last extension and supports names without one', () => {
    expect(makeFile({ name: 'archive.tar.gz', type: '', size: 0 }).label).toBe('archive.tar')
    expect(makeFile({ name: 'README', type: '', size: 0 }).label).toBe('README')
    expect(makeFile({ name: '.env', type: '', size: 0 }).label).toBe('.env')
  })

  it('attaches content to text-ish files and caps it at 4000 characters', () => {
    expect(makeFile({ name: 'notes.md', type: 'text/markdown', size: 5000 }, 'x'.repeat(5000))).toEqual({
      label: 'notes',
      material: 'file',
      content: 'x'.repeat(4000),
      fileName: 'notes.md',
      mime: 'text/markdown',
    })
  })

  it('omits content for binary files and for text files without content', () => {
    expect(makeFile({ name: 'photo.png', type: 'image/png', size: 10 }, 'ignored')).toEqual({
      label: 'photo',
      material: 'file',
      fileName: 'photo.png',
      mime: 'image/png',
    })
    expect(makeFile({ name: 'notes.txt', type: 'text/plain', size: 10 })).not.toHaveProperty('content')
  })

  it('detects text-ish files by extension as well as mime type', () => {
    expect(makeFile({ name: 'DATA.JSON', type: '', size: 1 }, '{}')).toHaveProperty('content', '{}')
  })
})

describe('formatBytes', () => {
  it('formats below 1 KB as plain bytes', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(500)).toBe('500 B')
    expect(formatBytes(1023)).toBe('1023 B')
  })

  it('formats KB with one decimal at the 1024 boundary', () => {
    expect(formatBytes(1024)).toBe('1.0 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(1048575)).toBe('1024.0 KB')
  })

  it('formats MB with one decimal at the 1 MiB boundary', () => {
    expect(formatBytes(1048576)).toBe('1.0 MB')
    expect(formatBytes(1572864)).toBe('1.5 MB')
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB')
  })

  it('treats negative and non-finite input as zero', () => {
    expect(formatBytes(-1)).toBe('0 B')
    expect(formatBytes(Number.NaN)).toBe('0 B')
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 B')
  })
})

describe('isProbablyUrl', () => {
  it('accepts http(s) URLs with optional surrounding whitespace', () => {
    expect(isProbablyUrl('https://example.com')).toBe(true)
    expect(isProbablyUrl('http://localhost:3000/x')).toBe(true)
    expect(isProbablyUrl('  https://example.com/a  ')).toBe(true)
    expect(isProbablyUrl('HTTPS://EXAMPLE.COM')).toBe(true)
  })

  it('rejects other protocols, bare hosts, and values with inner whitespace', () => {
    expect(isProbablyUrl('ftp://example.com')).toBe(false)
    expect(isProbablyUrl('javascript:alert(1)')).toBe(false)
    expect(isProbablyUrl('example.com')).toBe(false)
    expect(isProbablyUrl('https://example.com/a b')).toBe(false)
    expect(isProbablyUrl('https://')).toBe(false)
  })

  it('rejects empty text and text beyond the 1024-character boundary', () => {
    expect(isProbablyUrl('')).toBe(false)
    expect(isProbablyUrl('   ')).toBe(false)
    const exact = `https://example.com/${'a'.repeat(1004)}`
    expect(exact).toHaveLength(1024)
    expect(isProbablyUrl(exact)).toBe(true)
    expect(isProbablyUrl(`${exact}a`)).toBe(false)
  })
})
