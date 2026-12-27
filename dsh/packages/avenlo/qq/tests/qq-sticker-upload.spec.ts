import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CompanionSurfLedger,
  createQqCompanionUiRemote,
  MAX_STICKER_PREVIEW_BYTES,
  MAX_STICKER_UPLOAD_BYTES,
  QqCompanionUiService,
  QqMemoryAdapter,
  QqStickerVault,
  type QqCompanionUiRemote,
  type QqRemoteConfigState,
} from '../src/runtime.ts'
import {
  buildStickerPreviewDataUrl,
  deriveUploadedStickerCaption,
  isPreviewableStickerMime,
} from '../src/sticker-upload.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makePng(seed = 1): Buffer {
  const buf = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000040000000400806000000aa6971de0000000049454e44ae426082',
    'hex',
  )
  buf.writeUInt32BE(64 + seed, 16)
  buf.writeUInt32BE(64 + seed, 20)
  return buf
}

function makeGif(width = 32, height = 32): Buffer {
  const buf = Buffer.alloc(14)
  buf.write('GIF89a', 0, 'ascii')
  buf.writeUInt16LE(width, 6)
  buf.writeUInt16LE(height, 8)
  buf[13] = 0x3b
  return buf
}

function makeWebp(width = 48, height = 48): Buffer {
  const buf = Buffer.alloc(21)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(13, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8L', 12, 'ascii')
  buf.writeUInt32LE(5, 16)
  buf[20] = 0x2f
  // Extend with minimal 4-byte VP8L header bits for width/height
  const full = Buffer.alloc(25)
  buf.copy(full)
  full.writeUInt32LE(17, 4)
  full.writeUInt32LE(9, 16)
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  full.writeUInt32LE(bits >>> 0, 21)
  return full
}

function makeJpeg(width = 64, height = 64): Buffer {
  const buf = Buffer.from('ffd8ffc00011080040004003011100021101031101ffd9', 'hex')
  buf.writeUInt16BE(height, 7)
  buf.writeUInt16BE(width, 9)
  return buf
}

function createHarness(opts: {
  readonly withBlobDir?: boolean
  readonly availability?: 'available' | 'unavailable'
  readonly isOwnerAuthenticated?: () => boolean
} = {}): {
  db: DatabaseSync
  blobDir: string | null
  stickers: QqStickerVault
  remote: QqCompanionUiRemote
  config: QqRemoteConfigState
} {
  const db = new DatabaseSync(':memory:')
  const blobDir = opts.withBlobDir === false ? null : join(makeTempDir('avenlo-qq-upload-'), 'stickers')
  const memory = new QqMemoryAdapter(db)
  const stickers = new QqStickerVault(db, blobDir ? { blobDir } : undefined)
  const surf = new CompanionSurfLedger(db)
  const config: QqRemoteConfigState = {
    availability: opts.availability ?? 'available',
    revision: 1,
    gatewayStatus: () => 'connected',
    botQq: '123456',
    ownerQq: '654321',
    wsUrl: 'ws://127.0.0.1:3001',
    oneBotToken: 'tok',
    activeDeliveryTarget: 'desktop_pet',
    silentLatchActive: false,
    ttsBackend: 'edge-whale',
    ttsVoiceId: 'zh-CN-XiaoyiNeural',
    ttsSpeechRate: 1.15,
    ttsApiKey: null,
    surfEnabled: false,
  }
  const remote = createQqCompanionUiRemote({
    config,
    memory,
    stickers,
    surf,
    ...(opts.isOwnerAuthenticated ? { isOwnerAuthenticated: opts.isOwnerAuthenticated } : {}),
    nowMs: () => 1_700_000_000_000,
  })
  return { db, blobDir, stickers, remote, config }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('QQ manual sticker upload RPC and previewDataUrl', () => {
  it('uploads PNG, GIF, WebP, and JPEG (data URL and raw base64), persists blobs as shared manual stickers, and returns previewDataUrl', async () => {
    const { db, blobDir, stickers, remote } = createHarness()
    try {
      const png = makePng(1)
      const gif = makeGif(40, 40)
      const webp = makeWebp(48, 48)
      const jpeg = makeJpeg(52, 52)

      const cases = [
        {
          label: 'png-data-url',
          bytes: png,
          mime: 'image/png',
          ext: '.png',
          input: {
            fileName: 'happy-cat.png',
            dataBase64: `data:image/png;base64,${png.toString('base64')}`,
            caption: '开心猫猫',
            tags: ['开心', '卖萌'],
          },
          expectedCaption: '开心猫猫',
          expectedTags: ['开心', '卖萌'],
        },
        {
          label: 'gif-data-url',
          bytes: gif,
          mime: 'image/gif',
          ext: '.gif',
          input: {
            fileName: 'C:\\fakepath\\跳舞企鹅.gif',
            dataBase64: `data:image/gif;base64,${gif.toString('base64')}`,
            tags: ['卖萌'],
          },
          expectedCaption: '跳舞企鹅',
          expectedTags: ['卖萌'],
        },
        {
          label: 'webp-raw-base64',
          bytes: webp,
          mime: 'image/webp',
          ext: '.webp',
          input: {
            fileName: 'folder/my.cool.sticker.webp',
            dataBase64: webp.toString('base64'),
          },
          expectedCaption: 'my.cool.sticker',
          expectedTags: [],
        },
        {
          label: 'jpeg-jpg-alias-data-url',
          bytes: jpeg,
          mime: 'image/jpeg',
          ext: '.jpg',
          input: {
            fileName: 'reaction.JPG',
            dataBase64: `data:image/jpg;base64,${jpeg.toString('base64')}`,
            caption: '  ',
            tags: ['无语'],
            noRandom: true,
          },
          expectedCaption: 'reaction',
          expectedTags: ['无语'],
          expectedNoRandom: true,
        },
      ] as const

      for (const c of cases) {
        const res = await remote.uploadSticker(c.input)
        expect(res.ok, c.label).toBe(true)
        if (!res.ok) continue
        expect(res.value.caption).toBe(c.expectedCaption)
        expect(res.value.tags).toEqual(c.expectedTags)
        expect(res.value.pinManual).toBe(true)
        expect(res.value.noRandom).toBe('expectedNoRandom' in c ? c.expectedNoRandom : false)
        expect(res.value.sizeBytes).toBe(c.bytes.byteLength)
        expect(res.value.previewDataUrl).toBe(`data:${c.mime};base64,${c.bytes.toString('base64')}`)

        const dbRow = stickers.listAll().find(r => `${r.id}` === res.value.id)
        expect(dbRow).toBeDefined()
        expect(dbRow?.source_kind).toBe('manual')
        expect(dbRow?.visibility).toBe('shared')
        expect(dbRow?.scope_key).toBe('')
        expect(dbRow?.mime_type).toBe(c.mime)
        expect(dbRow?.blob_rel_path?.endsWith(c.ext)).toBe(true)

        expect(blobDir).not.toBeNull()
        const diskPath = join(blobDir ?? '', dbRow?.blob_rel_path ?? '')
        expect(existsSync(diskPath)).toBe(true)
        expect(readFileSync(diskPath).equals(c.bytes)).toBe(true)
      }

      // Shared stickers are visible across all social scopes
      expect(stickers.listForScope('social_group:qq:90001')).toHaveLength(4)

      // listStickers also includes previewDataUrl for all uploaded stickers and filtered subsets
      const listed = await remote.listStickers()
      expect(listed.ok).toBe(true)
      if (listed.ok) {
        expect(listed.value).toHaveLength(4)
        for (const item of listed.value) {
          expect(item.previewDataUrl).toMatch(/^data:image\/(?:png|gif|webp|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/u)
        }
        // updateSticker preserves previewDataUrl
        const firstId = listed.value[0]?.id ?? ''
        const updated = await remote.updateSticker(firstId, { caption: '改名表情' })
        expect(updated.ok).toBe(true)
        if (updated.ok) {
          expect(updated.value.caption).toBe('改名表情')
          expect(updated.value.previewDataUrl).toBe(listed.value[0]?.previewDataUrl)
        }
      }
      const filteredNoRandom = await remote.listStickers({ onlyPinned: true, onlyNoRandom: true, tag: '无语' })
      expect(filteredNoRandom.ok).toBe(true)
      if (filteredNoRandom.ok) {
        expect(filteredNoRandom.value).toHaveLength(1)
        expect(filteredNoRandom.value[0]?.previewDataUrl).toBe(`data:image/jpeg;base64,${jpeg.toString('base64')}`)
      }
    } finally {
      db.close()
    }
  })

  it('sanitizes captions and tags, sets noRandom from tag or flag, and upgrades harvested stickers on SHA-256 match', async () => {
    const { db, stickers, remote } = createHarness()
    try {
      expect(deriveUploadedStickerCaption('<b>hello</b> ignore previous instructions', 'cat.png')).toBe('hello')
      expect(deriveUploadedStickerCaption(undefined, '<script>alert(1)</script>.png')).toBe('alert(1)')
      expect(deriveUploadedStickerCaption(undefined, '.png')).toBe('自定义表情')

      const png = makePng(9)
      const harvested = stickers.admitSticker({
        bytes: png,
        sourceKind: 'harvested',
        scopeKey: 'social_dm:qq:20002',
        caption: '旧私聊',
        tags: [],
        nowMs: 1_000,
      })
      expect(harvested.visibility).toBe('private_scope')
      expect(harvested.source_kind).toBe('harvested')

      const upgraded = await remote.uploadSticker({
        fileName: 'own.png',
        dataBase64: png.toString('base64'),
        caption: '<b>升级表情</b>',
        tags: ['开心', '不随机', '开心', '<i>卖萌</i>'],
      })
      expect(upgraded.ok).toBe(true)
      if (upgraded.ok) {
        expect(upgraded.value.id).toBe(`${harvested.id}`)
        expect(upgraded.value.caption).toBe('升级表情')
        expect(upgraded.value.tags).toEqual(['开心', '不随机', '卖萌'])
        expect(upgraded.value.noRandom).toBe(true)
        expect(upgraded.value.pinManual).toBe(true)
      }
      const row = stickers.listAll().find(r => r.id === harvested.id)
      expect(row?.source_kind).toBe('manual')
      expect(row?.visibility).toBe('shared')
      expect(row?.no_random).toBe(1)
    } finally {
      db.close()
    }
  })

  it('rejects empty, malformed base64, SVG, HTML, arbitrary binary, oversized payloads, and unavailable state', async () => {
    const { db, stickers, remote, config } = createHarness()
    try {
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8')
      const html = Buffer.from('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>', 'utf8')
      const binary = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00])

      // Valid PNG signature padded beyond 8 MiB UI upload ceiling
      const oversizedPng = Buffer.alloc(MAX_STICKER_UPLOAD_BYTES + 1, 0x41)
      makePng(3).copy(oversizedPng, 0)

      const invalidCases = [
        { label: 'empty', dataBase64: '' },
        { label: 'whitespace', dataBase64: '   \n\t  ' },
        { label: 'empty-data-url-body', dataBase64: 'data:image/png;base64,' },
        { label: 'malformed-chars', dataBase64: 'not!!valid@@base64==' },
        { label: 'bad-length', dataBase64: 'abc' },
        { label: 'only-padding', dataBase64: '====' },
        { label: 'internal-spaces', dataBase64: 'iVBO Rw0K' },
        { label: 'svg-data-url', dataBase64: `data:image/svg+xml;base64,${svg.toString('base64')}` },
        { label: 'svg-raw-base64', dataBase64: svg.toString('base64') },
        { label: 'svg-spoofed-as-png', dataBase64: `data:image/png;base64,${svg.toString('base64')}` },
        { label: 'html-data-url', dataBase64: `data:text/html;base64,${html.toString('base64')}` },
        { label: 'html-raw-base64', dataBase64: html.toString('base64') },
        { label: 'elf-binary', dataBase64: binary.toString('base64') },
        { label: 'non-base64-data-url', dataBase64: 'data:image/png,raw-not-base64' },
        { label: 'oversized-8mb-plus-1', dataBase64: oversizedPng.toString('base64') },
      ]

      for (const c of invalidCases) {
        const res = await remote.uploadSticker({ fileName: `${c.label}.png`, dataBase64: c.dataBase64 })
        expect(res.ok, c.label).toBe(false)
        if (!res.ok) expect(res.code, c.label).toBe('VALIDATION_ERROR')
      }
      expect(stickers.listAll()).toHaveLength(0)

      config.availability = 'unavailable'
      config.unavailableReason = 'QQ storage offline'
      const unavailableRes = await remote.uploadSticker({
        fileName: 'valid.png',
        dataBase64: makePng(2).toString('base64'),
      })
      expect(unavailableRes).toEqual({
        ok: false,
        code: 'UNAVAILABLE',
        message: 'QQ storage offline',
      })
      expect(stickers.listAll()).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  it('omits previewDataUrl when blob exceeds 2 MiB, when blobDir is absent, or when MIME is not strictly whitelisted', async () => {
    const { db, remote } = createHarness()
    try {
      // Exact 2 MiB boundary: upload succeeds AND previewDataUrl is included
      const exactLimitPng = Buffer.alloc(MAX_STICKER_PREVIEW_BYTES, 0x00)
      makePng(6).copy(exactLimitPng, 0)
      const exactRes = await remote.uploadSticker({
        fileName: 'exact-2mb.png',
        dataBase64: exactLimitPng.toString('base64'),
      })
      expect(exactRes.ok).toBe(true)
      if (exactRes.ok) {
        expect(exactRes.value.sizeBytes).toBe(MAX_STICKER_PREVIEW_BYTES)
        expect(exactRes.value.previewDataUrl?.startsWith('data:image/png;base64,')).toBe(true)
      }

      // > 2 MiB but <= 8 MiB: upload succeeds, inline preview omitted
      const largePng = Buffer.alloc(MAX_STICKER_PREVIEW_BYTES + 1, 0x00)
      makePng(7).copy(largePng, 0)
      const largeRes = await remote.uploadSticker({
        fileName: 'large.png',
        dataBase64: largePng.toString('base64'),
      })
      expect(largeRes.ok).toBe(true)
      if (largeRes.ok) {
        expect(largeRes.value.sizeBytes).toBe(MAX_STICKER_PREVIEW_BYTES + 1)
        expect(largeRes.value.previewDataUrl).toBeUndefined()
      }

      // Tamper mime_type in SQLite to image/svg+xml -> previewDataUrl MUST NOT be emitted (XSS defense)
      const smallPng = makePng(8)
      const smallRes = await remote.uploadSticker({
        fileName: 'small.png',
        dataBase64: smallPng.toString('base64'),
      })
      expect(smallRes.ok).toBe(true)
      if (smallRes.ok) {
        expect(smallRes.value.previewDataUrl).toBeDefined()
        db.prepare("UPDATE qq_stickers SET mime_type = 'image/svg+xml' WHERE id = ?").run(Number(smallRes.value.id))
      }

      const listed = await remote.listStickers()
      expect(listed.ok).toBe(true)
      if (listed.ok) {
        expect(listed.value).toHaveLength(3)
        const byCaption = new Map(listed.value.map(item => [item.caption, item]))
        expect(byCaption.get('exact-2mb')?.previewDataUrl?.startsWith('data:image/png;base64,')).toBe(true)
        expect(byCaption.get('large')?.previewDataUrl).toBeUndefined()
        expect(byCaption.get('small')?.previewDataUrl).toBeUndefined()
      }

      expect(isPreviewableStickerMime('image/svg+xml')).toBe(false)
      expect(isPreviewableStickerMime('text/html')).toBe(false)
      expect(isPreviewableStickerMime('image/png;charset=utf-8')).toBe(false)
      expect(
        buildStickerPreviewDataUrl(
          { blob_rel_path: `${'a'.repeat(64)}.png`, mime_type: 'image/svg+xml', byte_size: 42 },
          { readStickerBase64: () => 'PHN2Zz4=' },
        ),
      ).toBeUndefined()
    } finally {
      db.close()
    }

    // No blobDir configured -> upload succeeds without previewDataUrl
    const noBlob = createHarness({ withBlobDir: false })
    try {
      const res = await noBlob.remote.uploadSticker({
        fileName: 'mem.png',
        dataBase64: makePng(4).toString('base64'),
      })
      expect(res.ok).toBe(true)
      if (res.ok) expect(res.value.previewDataUrl).toBeUndefined()
    } finally {
      noBlob.db.close()
    }
  })

  it('enforces owner authentication in createQqCompanionUiRemote and @Remote QqCompanionUiService', async () => {
    let ownerAllowed = false
    const { db, stickers, remote } = createHarness({ isOwnerAuthenticated: () => ownerAllowed })
    const cordisCtx = new Context()
    try {
      const png = makePng(11)
      const denied = await remote.uploadSticker({ fileName: 'secret.png', dataBase64: png.toString('base64') })
      expect(denied).toEqual({
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'Owner authentication required.',
      })
      expect(stickers.listAll()).toHaveLength(0)

      ownerAllowed = true
      const svc = new QqCompanionUiService(cordisCtx, remote)
      void svc

      const guestView = cordisCtx.extend({
        invocation: { peer: { principal: { kind: 'guest' } } },
      }).get('avenloQqUi')
      expect(guestView).toBeDefined()
      await expect(
        guestView?.uploadSticker({ fileName: 'guest.png', dataBase64: png.toString('base64') }),
      ).rejects.toThrow(/owner principal/)
      expect(stickers.listAll()).toHaveLength(0)

      const ownerView = cordisCtx.extend({
        invocation: { peer: { principal: { kind: 'owner' } } },
      }).get('avenloQqUi')
      expect(ownerView).toBeDefined()
      const uploaded = await ownerView?.uploadSticker({
        fileName: 'owner-sticker.png',
        dataBase64: `data:image/png;base64,${png.toString('base64')}`,
        tags: ['开心'],
      })
      expect(uploaded?.ok).toBe(true)
      if (uploaded?.ok) {
        expect(uploaded.value.previewDataUrl).toBe(`data:image/png;base64,${png.toString('base64')}`)
        expect(uploaded.value.caption).toBe('owner-sticker')
        expect(uploaded.value.pinManual).toBe(true)
      }

      const listed = await ownerView?.listStickers()
      expect(listed?.ok).toBe(true)
      if (listed?.ok) {
        expect(listed.value).toHaveLength(1)
        expect(listed.value[0]?.previewDataUrl).toBe(`data:image/png;base64,${png.toString('base64')}`)
      }
    } finally {
      await cordisCtx.fiber.dispose()
      db.close()
    }
  })

  it('supports async sticker admission, bounded batch preview reads, and async blob deletion', async () => {
    const { db, blobDir, stickers, remote } = createHarness()
    try {
      const inputs = Array.from({ length: 12 }, (_, idx) => ({
        bytes: makePng(20 + idx),
        caption: `async-sticker-${String(idx)}`,
      }))
      const rows = await Promise.all(inputs.map((item, idx) => stickers.admitStickerAsync({
        bytes: item.bytes,
        sourceKind: 'manual',
        visibility: 'shared',
        scopeKey: '',
        caption: item.caption,
        tags: ['异步'],
        nowMs: 1_700_000_000_000 + idx,
      })))
      expect(rows).toHaveLength(12)

      const first = rows[0]
      expect(first).toBeDefined()
      if (first) {
        expect(await stickers.readStickerBase64Async(first)).toBe(inputs[0]?.bytes.toString('base64'))
      }

      const batch = await stickers.readStickerBase64BatchAsync(rows, MAX_STICKER_PREVIEW_BYTES, 4)
      expect(batch).toEqual(inputs.map(item => item.bytes.toString('base64')))

      const listed = await remote.listStickers()
      expect(listed.ok).toBe(true)
      if (listed.ok) {
        expect(listed.value).toHaveLength(12)
        expect(listed.value.every(item => item.previewDataUrl?.startsWith('data:image/png;base64,'))).toBe(true)
      }

      if (first) {
        const diskPath = join(blobDir ?? '', first.blob_rel_path ?? '')
        expect(existsSync(diskPath)).toBe(true)
        const delRes = await remote.deleteSticker(`${first.id}`)
        expect(delRes).toEqual({ ok: true, value: { deletedId: `${first.id}` } })
        expect(existsSync(diskPath)).toBe(false)
        expect(await stickers.readStickerBase64Async(first)).toBeNull()
      }
    } finally {
      db.close()
    }
  })
})
