import { constants, existsSync } from 'node:fs'
import { mkdir, mkdtemp, open, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertSafeRestoreDirRealPath,
  atomicSafeMoveFile,
  isUncOrDevicePath,
  validateExplicitWarehouseDir,
} from '../src/file-organizer-security.ts'
import { isRestrictedOrganizerPath, PetFileOrganizer } from '../src/file-organizer.ts'
import {
  buildFileOrganizePreview,
  resolveOrganizeRequestArgs,
  resolvePreviewWarehouseRoot,
} from '../src/organizer-preview.ts'
import { executePetRichInput, sliceCleanUtf8Prefix } from '../src/remote-rich-input.ts'
import { PetUiRemote } from '../src/remote.ts'
import { PetStore } from '../src/store.ts'
import { TodoStore } from '../src/todo-store.ts'

async function makeLinkOrJunction(targetDir: string, linkPath: string): Promise<boolean> {
  try {
    await symlink(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
}

describe('file-organizer security hardening, atomic non-overwriting moves, and @Remote error redaction', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
    vi.restoreAllMocks()
  })

  it('rejects UNC and Windows device paths across preview, execution, and warehouse overrides', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-org-unc-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const organizer = new PetFileOrganizer({
      dbPath: join(root, 'organizer.sqlite'),
      defaultWarehouseDir: join(root, 'warehouse'),
      openInExplorer: () => {},
    })
    cleanups.push(() => { organizer.close() })

    expect(isUncOrDevicePath('\\\\server\\share\\file.txt')).toBe(true)
    expect(isUncOrDevicePath('//server/share/file.txt')).toBe(true)
    expect(isUncOrDevicePath('\\\\?\\C:\\Windows\\System32\\drivers\\etc\\hosts')).toBe(true)
    expect(isUncOrDevicePath('\\\\.\\pipe\\secret')).toBe(true)
    expect(isUncOrDevicePath(join(root, 'safe.txt'))).toBe(false)

    const uncPaths = [
      '\\\\server\\share\\secret.txt',
      '//server/share/secret.txt',
      '\\\\?\\C:\\Users\\demo\\secret.txt',
      '\\\\.\\C:\\Users\\demo\\secret.txt',
    ]

    const preview = await organizer.previewOrganizeFiles(uncPaths)
    expect(preview).toHaveLength(uncPaths.length)
    for (const item of preview) {
      expect(item.action).toBe('skip')
      if (item.action === 'skip') expect(item.reason).toBe('invalid-path')
    }

    const r1 = await buildFileOrganizePreview(uncPaths, {
      warehouseDir: join(root, 'warehouse'),
      pure: true,
    })
    expect(r1.items).toEqual([])
    expect(r1.skippedItems).toHaveLength(uncPaths.length)

    expect(() => organizer.resolveWarehouseRoot('\\\\server\\share\\warehouse')).toThrow(/warehouseDir|UNC/iu)
    expect(() => organizer.resolveWarehouseRoot('\\\\?\\C:\\temp\\warehouse')).toThrow(/warehouseDir|UNC/iu)
    expect(() => resolvePreviewWarehouseRoot('\\\\server\\share\\warehouse')).toThrow(/warehouseDir|UNC/iu)
    await expect(
      organizer.organizeFiles([], { warehouseDir: '\\\\server\\share\\warehouse' }),
    ).rejects.toThrow(/warehouseDir|UNC/iu)
  })

  it('blocks directory-level symlinks and Windows junctions pointing to sensitive credential directories in preview and organize', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-org-junction-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const fakeSensitiveDir = join(root, '.ssh')
    const warehouseDir = join(root, 'warehouse')
    const linkedSourceParent = join(root, 'linked-docs')
    const linkedWarehouse = join(root, 'linked-warehouse')
    const nestedUncreatedWarehouse = join(linkedWarehouse, 'uncreated-sub')
    await mkdir(fakeSensitiveDir, { recursive: true })
    const secretFile = join(fakeSensitiveDir, 'id_rsa_backup.txt')
    await writeFile(secretFile, 'PRIVATE KEY MATERIAL', 'utf8')

    const createdLink = await makeLinkOrJunction(fakeSensitiveDir, linkedSourceParent)
    const createdWarehouseLink = await makeLinkOrJunction(fakeSensitiveDir, linkedWarehouse)
    expect(createdLink).toBe(true)
    expect(createdWarehouseLink).toBe(true)

    const aliasedSecret = join(linkedSourceParent, 'id_rsa_backup.txt')
    const organizer = new PetFileOrganizer({
      dbPath: join(root, 'organizer.sqlite'),
      defaultWarehouseDir: warehouseDir,
      openInExplorer: () => {},
    })
    cleanups.push(() => { organizer.close() })

    const preview = await organizer.previewOrganizeFiles([aliasedSecret])
    expect(preview).toHaveLength(1)
    expect(preview[0]).toMatchObject({ action: 'skip', reason: 'restricted' })

    const organized = await organizer.organizeFiles([aliasedSecret])
    expect(organized.ok).toBe(false)
    expect(organized.entries).toEqual([])
    expect(organized.failed).toHaveLength(1)
    expect(existsSync(secretFile)).toBe(true)

    // Custom warehouseDir pointing through a junction/symlink into `.ssh` (even with uncreated subdirs) MUST reject
    await expect(
      buildFileOrganizePreview([join(root, 'normal.txt')], { warehouseDir: nestedUncreatedWarehouse }),
    ).rejects.toThrow(/restricted|sensitive/iu)
    await expect(
      organizer.organizeFiles([], { warehouseDir: nestedUncreatedWarehouse }),
    ).rejects.toThrow(/restricted|sensitive/iu)
  })

  it('prevents overwrite under concurrent atomicSafeMoveFile calls to the same destination filename', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-org-race-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const destDir = join(root, 'dest')
    const count = 6
    const sources: string[] = []
    for (let i = 0; i < count; i += 1) {
      const srcDir = join(root, `src-${String(i)}`)
      await mkdir(srcDir, { recursive: true })
      const srcFile = join(srcDir, 'report.txt')
      await writeFile(srcFile, `payload-${String(i)}`, 'utf8')
      sources.push(srcFile)
    }

    const movedPaths = await Promise.all(
      sources.map(srcPath => atomicSafeMoveFile(srcPath, destDir, 'report.txt')),
    )

    expect(new Set(movedPaths).size).toBe(count)
    const contents = await Promise.all(movedPaths.map(path => readFile(path, 'utf8')))
    expect(new Set(contents)).toEqual(new Set(Array.from({ length: count }, (_, i) => `payload-${String(i)}`)))
    for (const srcPath of sources) {
      expect(existsSync(srcPath)).toBe(false)
    }
  })

  it('validates explicit invalid warehouseDir without silent fallback and redacts secret errors across @Remote organizer endpoints', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-org-remote-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const sourceDir = join(root, 'source')
    const warehouseDir = join(root, 'warehouse')
    await mkdir(sourceDir, { recursive: true })
    const docPath = join(sourceDir, 'note.txt')
    await writeFile(docPath, 'hello organizer', 'utf8')

    const invalidRequest = JSON.parse('null') as Parameters<typeof resolveOrganizeRequestArgs>[0]
    expect(() => resolveOrganizeRequestArgs(
      invalidRequest,
      () => brandString('avenlo-pet'),
      () => ({ warehouseDir: '', organizeRules: { excludePatterns: [], extensionOverrides: {}, keywordOverrides: [] } }),
    )).toThrow(/object/iu)

    const numericWarehouseReq = JSON.parse(
      JSON.stringify({ paths: [docPath], warehouseDir: 42 }),
    ) as Parameters<typeof resolveOrganizeRequestArgs>[0]
    expect(() => resolveOrganizeRequestArgs(
      numericWarehouseReq,
      () => brandString('avenlo-pet'),
      () => ({ warehouseDir: '', organizeRules: { excludePatterns: [], extensionOverrides: {}, keywordOverrides: [] } }),
    )).toThrow(/string/iu)

    expect(() => resolveOrganizeRequestArgs(
      { paths: [docPath], warehouseDir: 'relative/warehouse' },
      () => brandString('avenlo-pet'),
      () => ({ warehouseDir: '', organizeRules: { excludePatterns: [], extensionOverrides: {}, keywordOverrides: [] } }),
    )).toThrow(/warehouseDir|UNC/iu)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const life = new AbortController()
    const store = await PetStore.open(join(root, 'pet.json'))
    const organizer = new PetFileOrganizer({
      dbPath: join(root, 'organizer.sqlite'),
      defaultWarehouseDir: warehouseDir,
      openInExplorer: () => {},
    })
    cleanups.push(async () => {
      organizer.close()
      life.abort(new Error('disposed'))
      await store.close()
    })
    new PetUiRemote(ctx, store, life.signal, new TodoStore(join(root, 'todos.json')), undefined, undefined, organizer)
    const signal = new AbortController().signal
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloPet', method: 'organizeFiles', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>('pet-sec-owner'),
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal,
        dispose: async () => {},
      },
      signal,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    }
    const owner = ctx.extend({ invocation }).avenloPetUi

    // Explicit restricted/UNC warehouseDir rejects instead of falling back to defaultWarehouseDir
    await expect(
      owner.previewOrganizePlan({ paths: [docPath], warehouseDir: '\\\\evil\\share\\dump' }, signal),
    ).rejects.toThrow(/warehouseDir|UNC/iu)
    await expect(
      owner.organizeFiles({ paths: [docPath], warehouseDir: 'relative-dir' }, signal),
    ).rejects.toThrow(/warehouseDir|UNC/iu)

    // Unexpected errors containing credentials/tokens are scrubbed via sanitizeModelFailureReason
    vi.spyOn(organizer, 'organizeFiles').mockRejectedValueOnce(new Error('Authorization: Bearer sk-secret1234567890'))
    await expect(owner.organizeFiles({ paths: [docPath] }, signal)).rejects.toThrow(/凭据|鉴权/)
    try {
      vi.spyOn(organizer, 'organizeFiles').mockRejectedValueOnce(new Error('api_key=sk-leakvalue999'))
      await owner.organizeFiles({ paths: [docPath] }, signal)
    } catch (err) {
      expect(err instanceof Error ? err.message : '').not.toContain('sk-leakvalue999')
    }
  })

  it('rejects category destination subdirectories escaping warehouseDir via symlink or junction across preview, organize, and refile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-org-cat-escape-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const inboxDir = join(root, 'inbox')
    const warehouseDir = join(root, 'warehouse')
    const outsideDir = join(root, 'outside-escape')
    await mkdir(inboxDir, { recursive: true })
    await mkdir(warehouseDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    const escapeLink = join(warehouseDir, '文档')
    const linked = await makeLinkOrJunction(outsideDir, escapeLink)
    expect(linked).toBe(true)

    const sourceFile = join(inboxDir, 'draft-spec.txt')
    await writeFile(sourceFile, 'keep-inside-inbox', 'utf8')

    const organizer = new PetFileOrganizer({
      dbPath: join(root, 'organizer.sqlite'),
      defaultWarehouseDir: warehouseDir,
      openInExplorer: () => {},
    })
    cleanups.push(() => { organizer.close() })

    const preview = await organizer.previewOrganizeFiles([sourceFile], { warehouseDir })
    expect(preview).toHaveLength(1)
    expect(preview[0]).toMatchObject({ action: 'skip', reason: 'restricted' })

    const r1Plan = await buildFileOrganizePreview([sourceFile], { warehouseDir })
    expect(r1Plan.items).toEqual([])
    expect(r1Plan.skippedItems).toHaveLength(1)

    const batch = await organizer.organizeFiles([sourceFile], { warehouseDir })
    expect(batch.ok).toBe(false)
    expect(batch.entries).toEqual([])
    expect(batch.failed).toHaveLength(1)
    expect(batch.failed[0]?.reason).toMatch(/outside warehouseDir|越界/iu)
    expect(existsSync(sourceFile)).toBe(true)
    expect(await readdir(outsideDir)).toEqual([])

    // Also verify refileEntry rejects moving an already archived item into an escaped symlink category folder
    const safeDoc = join(inboxDir, 'photo-ref.png')
    await writeFile(safeDoc, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    const safeMove = await organizer.organizeFiles([safeDoc], { warehouseDir })
    expect(safeMove.ok).toBe(true)
    expect(safeMove.entries).toHaveLength(1)
    const entryId = safeMove.entries[0]!.entryId
    await expect(organizer.refileEntry(entryId, '文档', { warehouseDir })).rejects.toThrow(/outside warehouseDir/iu)
    expect(await readdir(outsideDir)).toEqual([])
  })

  it('uses same-directory temp staging during EXDEV cross-volume fallback in atomicSafeMoveFile without leftover .tmp files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-org-exdev-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const srcDir = join(root, 'src')
    const destDir = join(root, 'dest')
    await mkdir(srcDir, { recursive: true })
    const srcPath = join(srcDir, 'archive.txt')
    await writeFile(srcPath, 'atomic-cross-volume-payload', 'utf8')

    // Force the cross-volume copy and exclusive publication paths by failing both hard links.
    const exdev = (): never => {
      throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
    }
    const moved = await atomicSafeMoveFile(srcPath, destDir, 'archive.txt', {
      link: async () => exdev(),
    })

    expect(existsSync(srcPath)).toBe(false)
    expect(await readFile(moved, 'utf8')).toBe('atomic-cross-volume-payload')
    expect(await readdir(destDir)).toEqual(['archive.txt'])
  })

  it('throws on zero-progress writes and exclusively opens the destination when hard links fail', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-org-c6-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const srcDir = join(root, 'src')
    const destDir = join(root, 'dest')
    await mkdir(srcDir, { recursive: true })
    await mkdir(destDir, { recursive: true })
    const srcPath = join(srcDir, 'report.txt')
    await writeFile(srcPath, 'moved-report-payload', 'utf8')

    const enotsup = (): never => {
      throw Object.assign(new Error('ENOTSUP: hardlink not supported'), { code: 'ENOTSUP' })
    }

    // 1. Zero-progress write inside copyIntoExclusiveHandle throws immediately, preserves srcPath, and cleans up .tmp.
    await expect(
      atomicSafeMoveFile(srcPath, destDir, 'report.txt', {
        link: async () => enotsup(),
        open: async (path, flags, mode) => {
          const handle = await open(path, flags, mode)
          handle.write = (async (buf: Uint8Array) => ({ bytesWritten: 0, buffer: buf })) as typeof handle.write
          return handle
        },
      }),
    ).rejects.toThrow(/File write made zero progress/u)
    expect(existsSync(srcPath)).toBe(true)
    expect(await readdir(destDir)).toEqual([])

    // A file created just before the exclusive open keeps its contents and name.
    let racedOnce = false
    const seenFlags: Array<number | string | undefined> = []
    const moved = await atomicSafeMoveFile(srcPath, destDir, 'report.txt', {
      link: async () => enotsup(),
      open: async (path, flags, mode) => {
        if (!String(path).endsWith('.tmp')) {
          seenFlags.push(flags)
          if (!racedOnce) {
            racedOnce = true
            await writeFile(path, 'other-process-payload', 'utf8')
          }
        }
        return open(path, flags, mode)
      },
    })

    expect(seenFlags).toHaveLength(2)
    const exclusive = constants.O_CREAT | constants.O_EXCL
    expect(seenFlags.every(flags => typeof flags === 'number' && (flags & exclusive) === exclusive)).toBe(true)
    expect(existsSync(srcPath)).toBe(false)
    expect(moved).toBe(join(destDir, 'report (2).txt'))
    expect(await readFile(join(destDir, 'report.txt'), 'utf8')).toBe('other-process-payload')
    expect(await readFile(moved, 'utf8')).toBe('moved-report-payload')
    expect((await readdir(destDir)).sort()).toEqual(['report (2).txt', 'report.txt'])
  })

  it.skipIf(process.platform !== 'win32')('rejects bare Windows drive roots and classifies NTFS ADS paths as restricted', () => {
    expect(() => validateExplicitWarehouseDir('C:\\', isRestrictedOrganizerPath)).toThrow(/bare drive root/iu)
    expect(() => validateExplicitWarehouseDir('D:\\', isRestrictedOrganizerPath)).toThrow(/bare drive root/iu)
    expect(() => validateExplicitWarehouseDir('C:/', isRestrictedOrganizerPath)).toThrow(/bare drive root/iu)
    expect(isRestrictedOrganizerPath('C:\\Users\\alice\\Desktop\\secret.txt:ads_stream')).toBe(true)
    expect(isRestrictedOrganizerPath('C:\\Users\\alice\\Desktop\\note.txt')).toBe(false)
  })

  it('allows restore targets at filesystem root while blocking restore symlinks to restricted dirs', async () => {
    const rootTarget = process.platform === 'win32' ? 'C:\\' : '/'
    await expect(assertSafeRestoreDirRealPath(rootTarget, isRestrictedOrganizerPath)).resolves.toBeTruthy()

    const tempRoot = await mkdtemp(join(tmpdir(), 'avenlo-restore-guard-'))
    cleanups.push(async () => rm(tempRoot, { recursive: true, force: true }))
    const sshDir = join(tempRoot, '.ssh')
    await mkdir(sshDir, { recursive: true })
    const swappedLink = join(tempRoot, 'restored-origin')
    if (await makeLinkOrJunction(sshDir, swappedLink)) {
      await expect(assertSafeRestoreDirRealPath(swappedLink, isRestrictedOrganizerPath)).rejects.toThrow(/restricted/iu)
    }
  })

  it('blocks UNC/device paths in executePetRichInput and slices multi-byte UTF-8 prefixes without replacement chars', async () => {
    const emojiPayload = Buffer.from('abc🚀中文测试', 'utf8')
    for (const limit of [3, 4, 5, 6, 7, 8, 9, 10]) {
      const decoded = Buffer.from(sliceCleanUtf8Prefix(emojiPayload, limit)).toString('utf8')
      expect(decoded.includes('\uFFFD')).toBe(false)
    }
    expect(Buffer.from(sliceCleanUtf8Prefix(new Uint8Array([0x61, 0x62, 0x63, 0x80, 0x64]), 3)).toString('utf8')).toBe('abc')
    expect([...sliceCleanUtf8Prefix(new Uint8Array([0x61, 0xe4, 0xb8, 0x62]), 3)]).toEqual([0x61])
    for (const invalidSeq of [
      [0x61, 0xed, 0xa0, 0x80],
      [0x61, 0xe0, 0x80, 0x80],
      [0x61, 0xf0, 0x80, 0x80, 0x80],
      [0x61, 0xf4, 0x90, 0x80, 0x80],
    ]) {
      const sliced = sliceCleanUtf8Prefix(new Uint8Array(invalidSeq), invalidSeq.length)
      expect([...sliced]).toEqual([0x61])
      expect(Buffer.from(sliced).toString('utf8')).toBe('a')
      expect(Buffer.from(sliced).toString('utf8').includes('\uFFFD')).toBe(false)
    }

    const fakeAgent = { followup: vi.fn() }
    const res = await executePetRichInput(
      {
        ctx: new Context(),
        store: { trackChatInput: vi.fn(), recordVerifiedPetMessage: vi.fn() } as never,
        proactiveEngine: undefined,
        resolveRoot: async () => fakeAgent as never,
        getRoot: () => fakeAgent as never,
      },
      {
        sessionId: 'sess-unc-check',
        paths: ['\\\\evil.example\\share\\leak.txt'],
      },
      new AbortController().signal,
    )
    expect(res.ok).toBe(false)
    expect(res.error).toContain('仅允许本地可读绝对路径文件')
  })

  it('allows real non-sensitive local directories in executePetRichInput ask mode while blocking kb and sensitive dirs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-rich-dir-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const projectDir = join(root, 'my-project')
    const sshDir = join(root, '.ssh')
    await mkdir(projectDir, { recursive: true })
    await mkdir(sshDir, { recursive: true })

    const fakeAgent = { followup: vi.fn() }
    const deps = {
      ctx: new Context(),
      store: { trackChatInput: vi.fn(), recordVerifiedPetMessage: vi.fn() } as never,
      proactiveEngine: undefined,
      resolveRoot: async () => fakeAgent as never,
      getRoot: () => fakeAgent as never,
    }

    const okAsk = await executePetRichInput(
      deps,
      { sessionId: 'sess-dir-ask', paths: [projectDir], mode: 'ask' },
      new AbortController().signal,
    )
    expect(okAsk).toEqual({ ok: true, mode: 'ask' })
    expect(fakeAgent.followup).toHaveBeenCalledTimes(1)
    const sentMsg = fakeAgent.followup.mock.calls[0]?.[0] as { content: Array<{ type: string; text?: string }> }
    expect(sentMsg.content[0]?.text).toContain('@')
    expect(sentMsg.content[0]?.text).toContain('my-project')

    const blockedSensitive = await executePetRichInput(
      deps,
      { sessionId: 'sess-dir-ssh', paths: [sshDir], mode: 'ask' },
      new AbortController().signal,
    )
    expect(blockedSensitive.ok).toBe(false)
    expect(blockedSensitive.error).toContain('安全策略拦截敏感凭据或密钥文件')

    const blockedKb = await executePetRichInput(
      deps,
      { sessionId: 'sess-dir-kb', paths: [projectDir], mode: 'kb' },
      new AbortController().signal,
    )
    expect(blockedKb.ok).toBe(false)
    expect(blockedKb.error).toContain('存入知识库仅支持具体文件')
  })
})
