/** Committed install icon dimensions and the generator's SVG crop and safe-zone scale. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  APP_ICON_VARIANTS, ICON_OUTPUT_DIRECTORY, MASKABLE_ARTWORK_SCALE, TILE_SOURCE,
  maskableDocument, roundedDocument, tileDocument,
} from '../scripts/render-app-icons.ts'
import { pngSize } from './png-size.ts'

describe('web install icons', () => {
  it('ships every declared variant at its declared edge', async () => {
    for (const variant of APP_ICON_VARIANTS) {
      expect(pngSize(await readFile(join(ICON_OUTPUT_DIRECTORY, variant.file))))
        .toEqual([variant.size, variant.size])
    }
  })

  it('crops the tile canvas, makes the touch icon opaque, and scales only the maskable artwork', async () => {
    const source = await readFile(TILE_SOURCE, 'utf8')
    const tile = tileDocument(source)
    const maskable = maskableDocument(source)
    expect(tile).toContain('viewBox="32 32 960 960"')
    expect(tile).toContain('<rect x="0" y="0" width="1024" height="1024" fill="url(#tile)" />')
    expect(tile).not.toContain('<rect x="32" y="32" width="960" height="960" rx="192"')
    expect(tile).not.toContain(`scale(${MASKABLE_ARTWORK_SCALE})`)
    expect(tile).toContain('<g id="tray-glyph">')
    expect(tile).toContain(source.match(/<path\b[^>]*>/u)![0])
    expect(tile).toContain(source.match(/<defs>[\s\S]*<\/defs>/u)![0])
    expect(maskable).toContain(`transform="translate(512 512) scale(${MASKABLE_ARTWORK_SCALE}) translate(-512 -512)"`)
    expect(maskable).toContain('<rect x="0" y="0" width="1024" height="1024" fill="url(#tile)" />')
  })

  it('rounds the full tile with the desktop corner geometry and unscaled artwork', async () => {
    const source = await readFile(TILE_SOURCE, 'utf8')
    const rounded = roundedDocument(source)
    expect(rounded).toContain('viewBox="32 32 960 960"')
    expect(rounded).toContain('<g clip-path="url(#install-tile-clip)">')
    expect(rounded).toContain('<clipPath id="install-tile-clip"><rect x="32" y="32" width="960" height="960" rx="215.625"/></clipPath>')
    expect(rounded).not.toContain(`scale(${MASKABLE_ARTWORK_SCALE})`)
    expect(rounded).toContain(source.match(/<path\b[^>]*>/u)![0])
    expect(rounded).toContain('<g id="tray-glyph">')
    expect(rounded).not.toContain('<rect x="0" y="0" width="1024" height="1024" fill="url(#tile)" />')
  })

  it('preserves attributes on the source definitions', async () => {
    const source = await readFile(TILE_SOURCE, 'utf8')
    expect(roundedDocument(source.replace('<defs>', '<defs id="tile-definitions">')))
      .toContain('<defs id="tile-definitions"><clipPath id="install-tile-clip">')
  })

  it('rejects a source without the definitions needed by the rounded tile', async () => {
    const source = await readFile(TILE_SOURCE, 'utf8')
    expect(() => roundedDocument(source.replace(/<defs>[\s\S]*<\/defs>/u, '')))
      .toThrow(/no definitions element/)
  })

  it('rejects non-PNG bytes and incomplete image headers', () => {
    expect(() => pngSize(Buffer.from('<svg/>'))).toThrow(/PNG IHDR/)
    expect(() => pngSize(Buffer.alloc(33))).toThrow(/PNG IHDR/)
  })

  it('fails loudly on a source without the tile it transforms', () => {
    expect(() => tileDocument('')).toThrow(/no root element/)
    expect(() => tileDocument('<svg></svg>')).toThrow(/no artwork group/)
    expect(() => maskableDocument('<svg><g id="tray-glyph"></g></svg>'))
      .toThrow(/no definitions element/)
    const source = '<svg><defs></defs><g id="tray-glyph"></g></svg>'
    expect(() => tileDocument(source)).toThrow(/no gradient tile rect/)
  })
})
