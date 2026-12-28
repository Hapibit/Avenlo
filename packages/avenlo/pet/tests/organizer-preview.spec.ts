import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { PetUiRemote } from '../src/index.ts'
import { PetFileOrganizer } from '../src/file-organizer.ts'
import { buildFileOrganizePreview } from '../src/organizer-preview.ts'
import { PetStore } from '../src/store.ts'
import { TodoStore } from '../src/todo-store.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'pet-test-guest': { readonly kind: 'pet-test-guest' }
  }
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

describe('buildFileOrganizePreview (R1 reversible preview engine)', () => {
  it('evaluates non-destructive dry-run moves, skips, and R1 metadata without mutating disk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-pet-r1-preview-'))
    cleanups.push(async () => {
      await rm(root, { recursive: true, force: true })
    })

    const sourceDir = join(root, 'desktop')
    const warehouseDir = join(root, 'uncreated-warehouse')
    await mkdir(sourceDir, { recursive: true })

    const noteFile = join(sourceDir, 'meeting-notes.md')
    const invoiceFile = join(sourceDir, '报销单.txt')
    const secretFile = join(sourceDir, '.env')
    const missingFile = join(sourceDir, 'not-there.pdf')
    await writeFile(noteFile, '# Meeting notes', 'utf8')
    await writeFile(invoiceFile, '差旅报销发票金额 500 元', 'utf8')
    await writeFile(secretFile, 'API_KEY=secret', 'utf8')

    const plan = await buildFileOrganizePreview(
      [noteFile, invoiceFile, secretFile, missingFile, noteFile],
      { warehouseDir },
    )

    expect(existsSync(warehouseDir)).toBe(false)
    expect(existsSync(noteFile)).toBe(true)
    expect(existsSync(invoiceFile)).toBe(true)
    expect(existsSync(secretFile)).toBe(true)

    expect(plan.reversibility).toBe('R1_EXACT_UNDO')
    expect(plan.warehouseDir).toBe(warehouseDir)
    expect(plan.conflictCount).toBe(0)
    expect(plan.skippedCount).toBe(2)
    expect(plan.totalCount).toBe(4)
    expect(plan.items).toHaveLength(2)
    expect(plan.summaryByCategory).toEqual({
      '文档': 1,
      '财务票据': 1,
    })

    expect(plan.items[0]).toMatchObject({
      sourcePath: noteFile,
      fileName: 'meeting-notes.md',
      category: '文档',
      targetRelativePath: '文档/meeting-notes.md',
      plannedDestPath: join(warehouseDir, '文档', 'meeting-notes.md'),
      conflict: false,
    })
    expect(plan.skippedItems.map(item => item.reason)).toEqual(['restricted', 'missing'])
  })

  it('detects both same-batch and pre-existing target collisions purely via R1 collision flags', async () => {
    const warehouseDir = join(tmpdir(), 'avenlo-virtual-warehouse')
    const fileA = join(tmpdir(), 'batch-a', 'report.md')
    const fileB = join(tmpdir(), 'batch-b', 'report.md')
    const fileC = join(tmpdir(), 'batch-c', 'receipt.pdf')
    const existingTarget = join(warehouseDir, '财务票据', 'receipt.pdf')

    const plan = await buildFileOrganizePreview([fileA, fileB, fileC], {
      warehouseDir,
      pure: true,
      existingTargetPaths: [existingTarget],
      rules: {
        extensionOverrides: { '.pdf': '财务票据' },
      },
      sniffOverride: filePath => ({
        name: filePath.endsWith('.pdf') ? 'receipt.pdf' : 'report.md',
        ext: filePath.endsWith('.pdf') ? '.pdf' : '.md',
        size: 512,
        isEmpty: false,
        isImageNoText: false,
      }),
    })

    expect(plan.reversibility).toBe('R1_EXACT_UNDO')
    expect(plan.conflictCount).toBe(2)
    expect(plan.items).toEqual([
      expect.objectContaining({
        sourcePath: fileA,
        category: '工作项目',
        targetRelativePath: '工作项目/report.md',
        conflict: false,
      }),
      expect.objectContaining({
        sourcePath: fileB,
        category: '工作项目',
        targetRelativePath: '工作项目/report (2).md',
        plannedDestPath: join(warehouseDir, '工作项目', 'report (2).md'),
        conflict: true,
      }),
      expect.objectContaining({
        sourcePath: fileC,
        category: '财务票据',
        targetRelativePath: '财务票据/receipt (2).pdf',
        plannedDestPath: join(warehouseDir, '财务票据', 'receipt (2).pdf'),
        conflict: true,
      }),
    ])
  })

  it('enforces owner auth guard and batch size limits on @Remote previewOrganizePlan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-pet-r1-remote-'))
    cleanups.push(async () => {
      await rm(root, { recursive: true, force: true })
    })

    const sourceDir = join(root, 'src')
    const warehouseDir = join(root, 'warehouse')
    const dbPath = join(root, 'db', 'organizer.sqlite')
    await mkdir(sourceDir, { recursive: true })
    const docPath = join(sourceDir, 'spec.md')
    await writeFile(docPath, '# Architecture spec', 'utf8')

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const life = new AbortController()
    const store = await PetStore.open(join(root, 'pet.json'))
    const organizer = new PetFileOrganizer({ dbPath, defaultWarehouseDir: warehouseDir, openInExplorer: () => {} })
    cleanups.push(async () => {
      organizer.close()
      life.abort(new Error('disposed'))
      await store.close()
    })
    const todos = new TodoStore(join(root, 'todos.json'))
    const bare = new PetUiRemote(ctx, store, life.signal, todos, undefined, undefined, organizer)
    const signal = new AbortController().signal

    const makeInvocation = (isOwner: boolean): RemoteInvocation => ({
      request: { namespace: 'avenloPet', method: 'previewOrganizePlan', args: {} },
      service: 'avenloPetUi',
      peer: {
        id: brandString<PeerId>(isOwner ? 'r1-owner' : 'r1-guest'),
        ctx,
        principal: isOwner ? { kind: 'owner' } : { kind: 'pet-test-guest' },
        interactions: 'none',
        signal,
        dispose: async () => {},
      },
      signal,
      uplink: <In>(): AsyncIterable<In> => ({
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
      }),
    })

    const owner = ctx.extend({ invocation: makeInvocation(true) }).avenloPetUi
    const guest = ctx.extend({ invocation: makeInvocation(false) }).avenloPetUi

    await expect(guest.previewOrganizePlan({ paths: [docPath] }, signal)).rejects.toThrow(/owner|拥有者/)
    await expect(bare.previewOrganizePlan({ paths: [docPath] }, signal)).rejects.toThrow(/owner|拥有者/)

    const oversized = Array.from({ length: 201 }, (_, idx) => join(sourceDir, `doc-${String(idx)}.md`))
    await expect(owner.previewOrganizePlan({ paths: oversized }, signal)).rejects.toThrow(/200/)

    const plan = await owner.previewOrganizePlan({ paths: [docPath] }, signal)
    expect(plan.reversibility).toBe('R1_EXACT_UNDO')
    expect(plan.items).toHaveLength(1)
    expect(plan.items[0]?.targetRelativePath).toBe('文档/spec.md')
    expect(existsSync(warehouseDir)).toBe(false)
    expect(existsSync(dbPath)).toBe(false)
  })
})
