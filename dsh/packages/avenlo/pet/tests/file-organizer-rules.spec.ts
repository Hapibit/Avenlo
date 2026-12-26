import { afterEach, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_ORGANIZE_USER_RULES,
  applyOrganizeUserRules,
  matchesOrganizeExclusion,
  normalizeOrganizeUserRules,
  sanitizeCategoryName,
  type PetOrganizeUserRules,
} from '../src/file-organizer-rules.ts'
import { PetFileOrganizer, sniffLocalFile } from '../src/file-organizer.ts'
import { defaults } from '../src/config.ts'
import { desktopInteractionSettings, initialState, parseState, sanitizePersistedOrganizeRules } from '../src/state.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

describe('file-organizer-rules domain module', () => {
  it('normalizes user rules with bounded 64-entry caps, strict category sanitization, and prototype safety', () => {
    const manyPatterns = Array.from({ length: 80 }, (_, idx) => `pattern-${idx}*`)
    const manyExtensions: Record<string, string> = {}
    for (let idx = 0; idx < 80; idx += 1) {
      manyExtensions[`ext${idx}`] = `分类${idx}`
    }
    const manyKeywords = Array.from({ length: 80 }, (_, idx) => ({
      keyword: `kw-${idx}`,
      category: `目录${idx}`,
    }))

    const bounded = normalizeOrganizeUserRules({
      excludePatterns: manyPatterns,
      extensionOverrides: manyExtensions,
      keywordOverrides: manyKeywords,
    })
    expect(bounded.excludePatterns).toHaveLength(MAX_ORGANIZE_USER_RULES)
    expect(Object.keys(bounded.extensionOverrides)).toHaveLength(MAX_ORGANIZE_USER_RULES)
    expect(bounded.keywordOverrides).toHaveLength(MAX_ORGANIZE_USER_RULES)

    const sanitized = normalizeOrganizeUserRules({
      excludePatterns: ['  *.lnk ', '*.LNK', '', 'bad\u0000pat', '重要合同*'],
      extensionOverrides: {
        FIG: ' 设计稿 ',
        '.sketch': '../escape',
        '.con': 'CON',
        '.colon': 'bad:name',
        '.dot': 'trailing.',
        '../bad': '设计稿',
        constructor: '设计稿',
      },
      keywordOverrides: [
        { keyword: ' 客户A ', category: ' 客户资料 ' },
        { keyword: '客户a', category: '重复忽略' },
        { keyword: 'evil', category: 'AUX' },
        { keyword: 'bad\nkey', category: '正常目录' },
      ],
    })

    expect(sanitized.excludePatterns).toEqual(['*.lnk', '重要合同*'])
    expect(sanitized.extensionOverrides).toEqual({ '.fig': '设计稿' })
    expect(sanitized.keywordOverrides).toEqual([{ keyword: '客户A', category: '客户资料' }])
    expect(() => sanitizeCategoryName('CON')).toThrow('invalid organize category')
    expect(() => sanitizeCategoryName('CONIN$')).toThrow('invalid organize category')
    expect(() => sanitizeCategoryName('CONOUT$')).toThrow('invalid organize category')
    expect(() => sanitizeCategoryName('COM0')).toThrow('invalid organize category')
    expect(() => sanitizeCategoryName('LPT0')).toThrow('invalid organize category')
    expect(() => sanitizeCategoryName('COM1.txt')).toThrow('invalid organize category')
    expect(() => sanitizeCategoryName('..')).toThrow('invalid organize category')
    expect(sanitizeCategoryName('  设计稿  ')).toBe('设计稿')
  })

  it('matches simple glob and substring exclusion patterns safely without ReDoS', () => {
    expect(matchesOrganizeExclusion('C:\\Users\\Alice\\Desktop\\Chrome.lnk', ['*.lnk'])).toBe(true)
    expect(matchesOrganizeExclusion('C:\\Users\\Alice\\Desktop\\Chrome.LNK', ['*.lnk'])).toBe(true)
    expect(matchesOrganizeExclusion('C:\\Users\\Alice\\Desktop\\Chrome.lnk.txt', ['*.lnk'])).toBe(false)

    expect(matchesOrganizeExclusion('C:\\Users\\Alice\\Desktop\\重要合同-2026.pdf', ['重要合同*'])).toBe(true)
    expect(matchesOrganizeExclusion('C:\\Users\\Alice\\Desktop\\旧版-重要合同.pdf', ['重要合同*'])).toBe(false)

    expect(matchesOrganizeExclusion('/tmp/draft_07.txt', ['draft_??.txt'])).toBe(true)
    expect(matchesOrganizeExclusion('/tmp/draft_007.txt', ['draft_??.txt'])).toBe(false)

    expect(matchesOrganizeExclusion('D:\\Desktop\\2026不要整理草稿.md', ['不要整理'])).toBe(true)
    expect(matchesOrganizeExclusion('D:\\Desktop\\keep-zone\\notes.txt', ['keep-zone/*.txt'])).toBe(true)

    // Pathological wildcard input must evaluate in bounded polynomial time without ReDoS.
    const pathologicalPattern = `${'*a'.repeat(25)}b`
    const longTarget = `D:\\Desktop\\${'a'.repeat(500)}`
    const startMs = Date.now()
    expect(matchesOrganizeExclusion(longTarget, [pathologicalPattern])).toBe(false)
    expect(Date.now() - startMs).toBeLessThan(200)
  })

  it('applies custom extension and keyword overrides with keyword-before-extension precedence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-org-rules-sniff-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const figFile = join(dir, 'homepage-v3.fig')
    await writeFile(figFile, 'figma-stub', 'utf8')
    const figSniff = await sniffLocalFile(figFile)

    const rules: PetOrganizeUserRules = {
      extensionOverrides: { '.fig': '设计稿' },
      keywordOverrides: [{ keyword: '客户Alpha', category: '客户归档' }],
    }

    const figMatch = applyOrganizeUserRules(figSniff, rules)
    expect(figMatch).toBeDefined()
    expect(figMatch?.category).toBe('设计稿')
    expect(figMatch?.matchedBy).toBe('extension')

    const clientFig = join(dir, '客户Alpha-官网.fig')
    await writeFile(clientFig, 'figma-client-stub', 'utf8')
    const clientMatch = applyOrganizeUserRules(await sniffLocalFile(clientFig), rules)
    expect(clientMatch?.category).toBe('客户归档')
    expect(clientMatch?.matchedBy).toBe('keyword')

    const contentMatchFile = join(dir, 'note-01.txt')
    await writeFile(contentMatchFile, '本次会议跟进 客户Alpha 交付排期', 'utf8')
    const excerptMatch = applyOrganizeUserRules(await sniffLocalFile(contentMatchFile), rules)
    expect(excerptMatch?.category).toBe('客户归档')
    expect(excerptMatch?.matchedBy).toBe('keyword')
  })
})

describe('PetFileOrganizer dry-run preview, custom rules, whitelist & security invariants', () => {
  it('enforces restricted path fail-closed even when custom rules match and guarantees zero mutation on preview', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-org-preview-'))
    const sourceA = join(dir, 'desktop-a')
    const sourceB = join(dir, 'desktop-b')
    const subFolder = join(sourceA, 'nested-folder')
    const warehouseDir = join(dir, 'uncreated-warehouse')
    const dbPath = join(dir, 'uncreated-db', 'organizer.sqlite')
    await mkdir(subFolder, { recursive: true })
    await mkdir(sourceB, { recursive: true })

    const organizer = new PetFileOrganizer({
      dbPath,
      defaultWarehouseDir: warehouseDir,
      openInExplorer: () => {},
    })
    cleanups.push(async () => {
      organizer.close()
      await rm(dir, { recursive: true, force: true })
    })

    const figA = join(sourceA, 'brand.fig')
    const figB = join(sourceB, 'brand.fig')
    const builtInInvoice = join(sourceA, '差旅发票.txt')
    const shortcutLnk = join(sourceA, 'App.lnk')
    const contractFile = join(sourceA, '重要合同-终版.pdf')
    const envFile = join(sourceA, '.env')
    const pemFile = join(sourceA, 'prod.pem')
    const tempDownload = join(sourceA, 'installer.crdownload')
    const missingFile = join(sourceA, 'does-not-exist.txt')

    await writeFile(figA, 'fig-a', 'utf8')
    await writeFile(figB, 'fig-b', 'utf8')
    await writeFile(builtInInvoice, '差旅发票 500 元', 'utf8')
    await writeFile(shortcutLnk, 'lnk-data', 'utf8')
    await writeFile(contractFile, '%PDF-1.4\nBT (contract) Tj ET', 'utf8')
    await writeFile(envFile, 'SECRET_KEY=top-secret', 'utf8')
    await writeFile(pemFile, '-----BEGIN PRIVATE KEY-----', 'utf8')
    await writeFile(tempDownload, 'partial-bytes', 'utf8')

    const rules: PetOrganizeUserRules = {
      excludePatterns: ['*.lnk', '重要合同*'],
      extensionOverrides: {
        '.fig': '设计稿',
        // Attempting to override restricted or transient files MUST NEVER bypass security guards.
        '.env': '配置归档',
        '.pem': '证书归档',
        '.crdownload': '下载归档',
      },
      keywordOverrides: [
        { keyword: 'secret', category: '配置归档' },
        { keyword: 'env', category: '配置归档' },
      ],
    }

    const preview = await organizer.previewOrganizeFiles(
      [
        figA,
        figB,
        builtInInvoice,
        shortcutLnk,
        contractFile,
        envFile,
        pemFile,
        tempDownload,
        subFolder,
        missingFile,
        'relative/path.txt',
      ],
      { rules },
    )

    // Zero-mutation guarantee: neither warehouse nor DB directory was created, and all source files remain untouched.
    expect(existsSync(warehouseDir)).toBe(false)
    expect(existsSync(dbPath)).toBe(false)
    expect(existsSync(figA)).toBe(true)
    expect(existsSync(figB)).toBe(true)
    expect(existsSync(builtInInvoice)).toBe(true)
    expect(await readFile(figA, 'utf8')).toBe('fig-a')

    const bySource = new Map(preview.map(item => [item.sourcePath, item]))

    const figAPlan = bySource.get(figA)
    expect(figAPlan).toEqual({
      action: 'move',
      sourcePath: figA,
      targetCategory: '设计稿',
      plannedDestPath: join(warehouseDir, '设计稿', 'brand.fig'),
      reason: '匹配自定义扩展名规则（.fig），归入「设计稿」',
      matchedCustomRule: true,
    })

    // Same-basename collision within the same preview batch predicts "(2)" suffix without writing to disk.
    const figBPlan = bySource.get(figB)
    expect(figBPlan?.action).toBe('move')
    if (figBPlan?.action === 'move') {
      expect(figBPlan.targetCategory).toBe('设计稿')
      expect(figBPlan.plannedDestPath).toBe(join(warehouseDir, '设计稿', 'brand (2).fig'))
      expect(figBPlan.matchedCustomRule).toBe(true)
    }

    const invoicePlan = bySource.get(builtInInvoice)
    expect(invoicePlan?.action).toBe('move')
    if (invoicePlan?.action === 'move') {
      expect(invoicePlan.targetCategory).toBe('财务票据')
      expect(invoicePlan.matchedCustomRule).toBe(false)
    }

    expect(bySource.get(shortcutLnk)).toMatchObject({ action: 'skip', reason: 'excluded-by-rule' })
    expect(bySource.get(contractFile)).toMatchObject({ action: 'skip', reason: 'excluded-by-rule' })
    expect(bySource.get(envFile)).toMatchObject({ action: 'skip', reason: 'restricted' })
    expect(bySource.get(pemFile)).toMatchObject({ action: 'skip', reason: 'restricted' })
    expect(bySource.get(tempDownload)).toMatchObject({ action: 'skip', reason: 'transient' })
    expect(bySource.get(subFolder)).toMatchObject({ action: 'skip', reason: 'not-a-file' })
    expect(bySource.get(missingFile)).toMatchObject({ action: 'skip', reason: 'missing' })
    expect(bySource.get('relative/path.txt')).toMatchObject({ action: 'skip', reason: 'invalid-path' })
  })

  it('honors custom rules, exclusions, restricted fail-closed, already-in-warehouse skip, and full undo in organizeFiles', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-org-apply-'))
    const sourceDir = join(dir, 'desktop')
    const warehouseDir = join(dir, 'warehouse')
    const dbPath = join(dir, 'organizer.sqlite')
    await mkdir(sourceDir, { recursive: true })

    const organizer = new PetFileOrganizer({
      dbPath,
      defaultWarehouseDir: warehouseDir,
      openInExplorer: () => {},
    })
    cleanups.push(async () => {
      organizer.close()
      await rm(dir, { recursive: true, force: true })
    })

    const figFile = join(sourceDir, 'hero.fig')
    const clientNote = join(sourceDir, '客户Beta周报.txt')
    const lnkFile = join(sourceDir, 'IDE.lnk')
    const contractFile = join(sourceDir, '重要合同-保密.docx')
    const envFile = join(sourceDir, '.env')

    await writeFile(figFile, 'hero-design-payload', 'utf8')
    await writeFile(clientNote, '客户Beta 本周进度同步', 'utf8')
    await writeFile(lnkFile, 'shortcut-bytes', 'utf8')
    await writeFile(contractFile, 'contract-bytes', 'utf8')
    await writeFile(envFile, 'API_TOKEN=123', 'utf8')

    const rules: PetOrganizeUserRules = {
      excludePatterns: ['*.lnk', '重要合同*'],
      extensionOverrides: { '.fig': '设计稿', '.env': '绝不允许' },
      keywordOverrides: [{ keyword: '客户Beta', category: '客户归档' }],
    }

    const result = await organizer.organizeFiles(
      [figFile, clientNote, lnkFile, contractFile, envFile],
      { rules },
    )

    expect(result.ok).toBe(true)
    expect(result.entries).toHaveLength(2)
    expect(result.failed).toHaveLength(3)

    const figEntry = result.entries.find(e => e.sourcePath === figFile)
    const clientEntry = result.entries.find(e => e.sourcePath === clientNote)
    expect(figEntry?.category).toBe('设计稿')
    expect(figEntry?.targetPath).toBe(join(warehouseDir, '设计稿', 'hero.fig'))
    expect(clientEntry?.category).toBe('客户归档')
    expect(clientEntry?.targetPath).toBe(join(warehouseDir, '客户归档', '客户Beta周报.txt'))

    // Excluded and restricted files were never moved.
    expect(existsSync(lnkFile)).toBe(true)
    expect(existsSync(contractFile)).toBe(true)
    expect(existsSync(envFile)).toBe(true)
    expect(existsSync(figFile)).toBe(false)
    expect(existsSync(clientNote)).toBe(false)

    // Previewing the already-moved file with the same rules detects already-in-warehouse.
    const repeatPreview = await organizer.previewOrganizeFiles([figEntry!.targetPath], { rules })
    expect(repeatPreview).toHaveLength(1)
    expect(repeatPreview[0]).toMatchObject({ action: 'skip', reason: 'already-in-warehouse' })

    // Undo cleanly restores custom-rule organized files back to their original source folder.
    const undoneFig = await organizer.undoEntry(figEntry!.entryId)
    const undoneClient = await organizer.undoEntry(clientEntry!.entryId)
    expect(undoneFig.status).toBe('undone')
    expect(undoneClient.status).toBe('undone')
    expect(existsSync(figFile)).toBe(true)
    expect(existsSync(clientNote)).toBe(true)
    expect(await readFile(figFile, 'utf8')).toBe('hero-design-payload')
    expect(await readFile(clientNote, 'utf8')).toBe('客户Beta 本周进度同步')
  })

  it('sanitizes persisted organizeRules inside parseState while staying backwards-compatible when omitted', () => {
    const legacy = initialState()
    const parsedLegacy = parseState(legacy, defaults)
    expect(parsedLegacy.profile.desktopInteraction).toBeUndefined()
    expect(desktopInteractionSettings(parsedLegacy.profile).organizeRules).toEqual({
      excludePatterns: [],
      extensionOverrides: {},
      keywordOverrides: [],
    })

    expect(sanitizePersistedOrganizeRules(null)).toBeUndefined()
    expect(sanitizePersistedOrganizeRules({ excludePatterns: [], extensionOverrides: {}, keywordOverrides: [] })).toBeUndefined()

    const withDirtyRules = {
      ...legacy,
      profile: {
        ...legacy.profile,
        desktopInteraction: {
          desktopWatchEnabled: false,
          organizeRules: {
            excludePatterns: ['*.ini', 'bad\u0000entry'],
            extensionOverrides: { '.psd': '设计素材', '.evil': '../escape' },
            keywordOverrides: [{ keyword: '发票', category: '财务票据' }, { keyword: 'x', category: 'CON' }],
          },
        },
      },
    }
    const parsed = parseState(withDirtyRules, defaults)
    expect(parsed.profile.desktopInteraction?.organizeRules).toEqual({
      excludePatterns: ['*.ini'],
      extensionOverrides: { '.psd': '设计素材' },
      keywordOverrides: [{ keyword: '发票', category: '财务票据' }],
    })
  })
})
