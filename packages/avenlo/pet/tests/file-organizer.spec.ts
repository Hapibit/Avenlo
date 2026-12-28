import { afterEach, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PET_ORGANIZE_CATEGORIES,
  PetFileOrganizer,
  buildOpenInExplorerCommand,
  classifySniffedFile,
  isRestrictedOrganizerPath,
  sniffLocalFile,
} from '../src/file-organizer.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

it('classifies across built-in semantic folders and quips on empty resume PDF or plain image', async () => {
  expect(PET_ORGANIZE_CATEGORIES.length).toBeGreaterThanOrEqual(15)

  const dir = await mkdtemp(join(tmpdir(), 'avenlo-org-sniff-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))

  const emptyResume = join(dir, '个人简历.pdf')
  await writeFile(emptyResume, Buffer.alloc(0))
  const resumeSniff = await sniffLocalFile(emptyResume, 0)
  const resumeClass = classifySniffedFile(resumeSniff)
  expect(resumeClass.category).toBe('工作项目')
  expect(resumeClass.quip).toContain('帮')

  const invoicePath = join(dir, '报销单-2026.txt')
  await writeFile(invoicePath, '差旅发票抬头：Avenlo\n金额 320 元', 'utf8')
  const invoiceSniff = await sniffLocalFile(invoicePath, 40)
  expect(classifySniffedFile(invoiceSniff).category).toBe('财务票据')

  const shotPath = join(dir, 'PixPin_2026-12-01.png')
  await writeFile(shotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  expect(classifySniffedFile(await sniffLocalFile(shotPath, 4)).category).toBe('截图录屏')

  const photoPath = join(dir, 'DSC_0042.png')
  await writeFile(photoPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  const photoClass = classifySniffedFile(await sniffLocalFile(photoPath, 4))
  expect(photoClass.category).toBe('照片图片')
  expect(photoClass.reason.length).toBeGreaterThan(0)

  const miscPath = join(dir, 'mystery.dat')
  await writeFile(miscPath, 'opaque', 'utf8')
  expect(classifySniffedFile(await sniffLocalFile(miscPath, 6)).category).toBe('待分类')
})

it('organizes with non-overwriting collision suffix, supports refile, undo, explorer reveal, and blocks sensitive files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-org-run-'))
  const sourceDir = join(dir, 'desktop')
  const warehouseDir = join(dir, 'warehouse')
  const dbPath = join(dir, 'organizer.sqlite')
  await mkdir(sourceDir, { recursive: true })
  const opened: string[] = []
  const organizer = new PetFileOrganizer({
    dbPath,
    defaultWarehouseDir: warehouseDir,
    openInExplorer: (filePath) => { opened.push(filePath) },
  })
  cleanups.push(async () => {
    organizer.close()
    await rm(dir, { recursive: true, force: true })
  })

  const docA = join(sourceDir, '项目需求PRD.md')
  await writeFile(docA, '# 产品需求\n详情', 'utf8')
  const envFile = join(sourceDir, '.env')
  await writeFile(envFile, 'SECRET=1', 'utf8')
  const crFile = join(sourceDir, 'big.crdownload')
  await writeFile(crFile, 'partial', 'utf8')

  const first = await organizer.organizeFiles([docA, envFile, crFile])
  expect(first.ok).toBe(true)
  expect(first.entries).toHaveLength(1)
  expect(first.failed).toHaveLength(2)
  expect(existsSync(docA)).toBe(false)
  expect(existsSync(envFile)).toBe(true)
  expect(existsSync(crFile)).toBe(true)

  const entry = first.entries[0]
  if (entry === undefined) throw new Error('expected organized entry')
  expect(entry.category).toBe('工作项目')
  expect(await readFile(entry.targetPath, 'utf8')).toContain('产品需求')

  await organizer.openEntryInExplorer(entry.entryId)
  expect(opened).toEqual([entry.targetPath])

  const refiled = await organizer.refileEntry(entry.entryId, '文档')
  expect(refiled.category).toBe('文档')
  expect(refiled.status).toBe('refiled')
  expect(existsSync(refiled.targetPath)).toBe(true)

  // Place a new occupant at source location before undo so restore never overwrites.
  await writeFile(docA, 'new occupant', 'utf8')
  const undone = await organizer.undoEntry(entry.entryId)
  expect(undone.status).toBe('undone')
  expect(undone.targetPath).not.toBe(docA)
  expect(await readFile(docA, 'utf8')).toBe('new occupant')
  expect(await readFile(undone.targetPath, 'utf8')).toContain('产品需求')

  // Collision naming when organizing another file of same name.
  const collisionRes = await organizer.organizeFiles([docA])
  const second = await organizer.organizeFiles([undone.targetPath])
  expect(collisionRes.entries).toHaveLength(1)
  expect(second.entries).toHaveLength(1)
  expect(second.entries[0]?.targetPath).not.toBe(collisionRes.entries[0]?.targetPath)
})

it('rejects system restricted organizer directories, blocks Office lock files, and allows user folders named windows', () => {
  expect(isRestrictedOrganizerPath('C:\\Windows\\System32')).toBe(true)
  expect(isRestrictedOrganizerPath('C:\\Program Files\\Test')).toBe(true)
  expect(isRestrictedOrganizerPath('C:\\Users\\demo\\Desktop\\~$report.docx')).toBe(true)
  expect(isRestrictedOrganizerPath('C:\\Users\\demo\\Desktop\\windows\\notes.txt')).toBe(false)
})

it('prevents same-category self-renaming, serializes concurrent same-basename moves, and creates missing db dir on read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-org-edge-'))
  const sourceA = join(dir, 'src-a')
  const sourceB = join(dir, 'src-b')
  const warehouseDir = join(dir, 'warehouse')
  const nestedDbPath = join(dir, 'nested', 'ledger', 'organizer.sqlite')
  await mkdir(sourceA, { recursive: true })
  await mkdir(sourceB, { recursive: true })
  const organizer = new PetFileOrganizer({
    dbPath: nestedDbPath,
    defaultWarehouseDir: warehouseDir,
    openInExplorer: () => {},
  })
  cleanups.push(async () => {
    organizer.close()
    await rm(dir, { recursive: true, force: true })
  })

  // Opening ledger before any organizeFiles call must create parent directories safely.
  expect(organizer.listRecentEntries()).toEqual([])

  // Concurrent moves with identical basename must never overwrite each other.
  const fileA = join(sourceA, '差旅发票.txt')
  const fileB = join(sourceB, '差旅发票.txt')
  await writeFile(fileA, '发票内容-A', 'utf8')
  await writeFile(fileB, '发票内容-B', 'utf8')
  const [resA, resB] = await Promise.all([
    organizer.organizeFiles([fileA]),
    organizer.organizeFiles([fileB]),
  ])
  expect(resA.ok).toBe(true)
  expect(resB.ok).toBe(true)
  const targetA = resA.entries[0]?.targetPath
  const targetB = resB.entries[0]?.targetPath
  expect(targetA).toBeDefined()
  expect(targetB).toBeDefined()
  expect(targetA).not.toBe(targetB)
  expect(await readFile(targetA!, 'utf8')).toBe('发票内容-A')
  expect(await readFile(targetB!, 'utf8')).toBe('发票内容-B')

  // Re-organizing a file already in its target category folder must not rename it to "(2)".
  const repeat = await organizer.organizeFiles([targetA!])
  expect(repeat.ok).toBe(false)
  expect(repeat.failed).toHaveLength(1)
  expect(existsSync(targetA!)).toBe(true)

  // Duplicate paths in one batch are deduplicated instead of emitting false failure entries.
  const dupFile = join(sourceA, '报销单-重复.txt')
  await writeFile(dupFile, '报销发票', 'utf8')
  const dupRes = await organizer.organizeFiles([dupFile, dupFile])
  expect(dupRes.ok).toBe(true)
  expect(dupRes.entries).toHaveLength(1)
  expect(dupRes.failed).toHaveLength(0)

  // Invalid Windows category names (reserved device names, illegal chars, trailing dots) are rejected.
  const dupEntryId = dupRes.entries[0]!.entryId
  await expect(organizer.refileEntry(dupEntryId, 'CON')).rejects.toThrow('invalid organize category')
  await expect(organizer.refileEntry(dupEntryId, 'bad:name')).rejects.toThrow('invalid organize category')
  await expect(organizer.refileEntry(dupEntryId, 'trailing.')).rejects.toThrow('invalid organize category')
})

it('quotes Windows explorer /select paths verbatim for spaces and commas without shell invocation', () => {
  const winCmd = buildOpenInExplorerCommand('C:\\Users\\Alice\\Documents\\Avenlo大肥鱼仓库\\文档\\my report, v2.pdf', 'win32')
  expect(winCmd).toEqual({
    cmd: 'explorer.exe',
    args: ['/select,"C:\\Users\\Alice\\Documents\\Avenlo大肥鱼仓库\\文档\\my report, v2.pdf"'],
    windowsVerbatimArguments: true,
  })
  const macCmd = buildOpenInExplorerCommand('/Users/alice/my file.pdf', 'darwin')
  expect(macCmd).toEqual({ cmd: 'open', args: ['-R', '/Users/alice/my file.pdf'] })
})

it('[P2-2] prevents subsequent and queued concurrent calls from reopening SQLite after close()', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-org-close-'))
  const sourceDir = join(dir, 'desktop')
  const warehouseDir = join(dir, 'warehouse')
  const neverOpenedDbPath = join(dir, 'never-opened', 'organizer.sqlite')
  const activeDbPath = join(dir, 'active', 'organizer.sqlite')
  await mkdir(sourceDir, { recursive: true })
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }))

  // 1. Closing before any DB open must permanently block subsequent calls without creating SQLite on disk.
  const closedOrganizer = new PetFileOrganizer({
    dbPath: neverOpenedDbPath,
    defaultWarehouseDir: warehouseDir,
    openInExplorer: () => {},
  })
  closedOrganizer.close()
  closedOrganizer.close() // idempotent

  const blockedFile = join(sourceDir, '已关闭测试.txt')
  await writeFile(blockedFile, 'do not organize after close', 'utf8')
  await expect(closedOrganizer.organizeFiles([blockedFile])).rejects.toThrow(/closed/iu)
  await expect(closedOrganizer.previewOrganizeFiles([blockedFile])).rejects.toThrow(/closed/iu)
  await expect(closedOrganizer.refileEntry('org-missing', '文档')).rejects.toThrow(/closed/iu)
  await expect(closedOrganizer.undoEntry('org-missing')).rejects.toThrow(/closed/iu)
  await expect(closedOrganizer.openEntryInExplorer('org-missing')).rejects.toThrow(/closed/iu)
  expect(() => closedOrganizer.listRecentEntries()).toThrow(/closed/iu)
  expect(() => closedOrganizer.listEntries()).toThrow(/closed/iu)
  expect(existsSync(neverOpenedDbPath)).toBe(false)
  expect(existsSync(blockedFile)).toBe(true)

  // 2. Queued concurrent withLock call behind an in-flight call must reject and never reopen SQLite after close().
  const racingOrganizer = new PetFileOrganizer({
    dbPath: activeDbPath,
    defaultWarehouseDir: warehouseDir,
    openInExplorer: () => {},
  })
  const fileA = join(sourceDir, '竞态-A.txt')
  const fileB = join(sourceDir, '竞态-B.txt')
  await writeFile(fileA, 'race content A', 'utf8')
  await writeFile(fileB, 'race content B', 'utf8')

  const firstTask = racingOrganizer.organizeFiles([fileA])
  const queuedTask = racingOrganizer.organizeFiles([fileB])
  racingOrganizer.close()

  await Promise.allSettled([firstTask])
  await expect(queuedTask).rejects.toThrow(/closed/iu)
  expect(existsSync(fileB)).toBe(true)
  expect(() => racingOrganizer.listRecentEntries()).toThrow(/closed/iu)
  expect(() => racingOrganizer.listEntries()).toThrow(/closed/iu)
})
