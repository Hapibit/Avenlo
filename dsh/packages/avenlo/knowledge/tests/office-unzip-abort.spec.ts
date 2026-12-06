import { describe, expect, it, vi } from 'vitest'

const terminatedEntries: string[] = []
const actualFflate = await vi.importActual<typeof import('fflate')>('fflate')

vi.mock('fflate', async () => {
  const real = await vi.importActual<typeof import('fflate')>('fflate')
  class FakeUnzip {
    private readonly onFile: (file: {
      name: string
      compression: number
      size?: number
      originalSize?: number
      ondata: (err: Error | null, data: Uint8Array, final: boolean) => void
      start: () => void
      terminate: () => void
    }) => void

    constructor(onFile: FakeUnzip['onFile']) {
      this.onFile = onFile
    }

    register(): void {}

    push(_chunk: Uint8Array, final: boolean): void {
      if (!final) return
      let docOndata!: (err: Error | null, data: Uint8Array, isFinal: boolean) => void
      const headerFile = {
        name: 'word/header1.xml',
        compression: 8,
        size: 16,
        originalSize: 16,
        ondata: () => {},
        start() {},
        terminate() {
          terminatedEntries.push('word/header1.xml')
        },
      }
      const docFile = {
        name: 'word/document.xml',
        compression: 8,
        size: 16,
        originalSize: 16,
        set ondata(fn: (err: Error | null, data: Uint8Array, isFinal: boolean) => void) {
          docOndata = fn
        },
        get ondata() {
          return docOndata
        },
        start() {
          docOndata(new Error('simulated second-entry deflate error'), new Uint8Array(0), true)
        },
        terminate() {
          terminatedEntries.push('word/document.xml')
        },
      }
      // Keep entry 1 active while entry 2 fails so fail() must terminate both entries via the Set.
      this.onFile(headerFile)
      this.onFile(docFile)
    }
  }
  return {
    ...real,
    Unzip: FakeUnzip,
  }
})

const { extractDocxLines } = await import('../src/parsers-office.ts')

describe('Office archive active terminator cleanup', () => {
  it('terminates all active Unzip entries when a concurrent entry fails', async () => {
    terminatedEntries.length = 0
    const dummyDocx = actualFflate.zipSync({
      'word/header1.xml': actualFflate.strToU8('<w:hdr/>'),
      'word/document.xml': actualFflate.strToU8('<w:document/>'),
    })
    await expect(extractDocxLines(dummyDocx)).rejects.toThrow('simulated second-entry deflate error')
    expect(terminatedEntries).toContain('word/header1.xml')
    expect(terminatedEntries).toContain('word/document.xml')
  })
})
