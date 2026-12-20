import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fileLeafName, saveFileVerbatim, storedFilePath } from '../src/file-store.ts'
import { prepareImageFile } from '../src/store.ts'

const cleanupDirs: string[] = []

afterEach(async () => {
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return true
      i += 1
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true
    }
  }
  return false
}

describe('attachment-local filename & UTF-16 display-name hardening', () => {
  it('keeps fileLeafName idempotent, <= 255 UTF-8 bytes, and safe from Windows reserved device names after truncation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-att-leaf-'))
    cleanupDirs.push(root)

    const cases = [
      `CON${' '.repeat(252)}x`,
      `NUL.${' '.repeat(251)}x`,
      `COM1.txt${' '.repeat(247)}x`,
      `LPT9.${'a'.repeat(250)}`,
      `CON.${'中'.repeat(83)}.x`,
      'CONIN$',
      'CONIN$.txt',
      'CONOUT$',
      'CONOUT$.log',
      'COM0',
      'LPT0.md',
      'COM¹.txt',
      'LPT².txt',
      'COM³.txt',
      'CON .txt',
    ]
    for (const rawName of cases) {
      const leaf = fileLeafName(rawName)
      expect(fileLeafName(leaf)).toBe(leaf)
      expect(Buffer.byteLength(leaf, 'utf8')).toBeLessThanOrEqual(255)
      expect(leaf.startsWith('_')).toBe(true)

      const ref = await saveFileVerbatim(root, {
        name: rawName,
        data: Buffer.from('payload', 'utf8'),
      })
      expect(storedFilePath(root, ref)).toContain(ref.name)
    }
  })

  it('prevents prepareImageFile displayName from splitting UTF-16 surrogate pairs at 255 code units', async () => {
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64',
    )
    const prepared = await prepareImageFile(
      {
        name: `${'a'.repeat(254)}😀`,
        mediaType: 'image/png',
        data: tinyPng,
      },
      {
        maxImageBytes: 1024 * 1024,
        maxImagesPerMessage: 4,
        maxMessageImageBytes: 4 * 1024 * 1024,
        maxImagePixels: 1_000_000,
        maxImageDimension: 2048,
        mediaTypes: ['image/png'],
      },
      {
        maxPixels: 1_000_000,
        maxDimension: 2048,
        maxBytes: 1024 * 1024,
      },
    )
    expect(prepared.ref.name).toBe('a'.repeat(254))
    expect(hasLoneSurrogate(prepared.ref.name ?? '')).toBe(false)
  })
})
