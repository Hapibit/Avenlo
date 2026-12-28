import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, normalize, win32 } from 'node:path'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopFileWatcher, type DesktopDiscoveryPayload } from '../src/desktop-watcher.ts'
import { readMemoryDigestSummary, readPetSessionMemoryLens } from '../src/ephemeral-chat.ts'
import { createMockPetAgent } from './test-llm-mock.ts'
import {
  DEFAULT_PET_WAREHOUSE_DIR_NAME,
  PetFileOrganizer,
  defaultPetWarehouseDir,
  evaluateOrganizeCandidate,
  isRestrictedOrganizerPath,
  sniffFilenameOnly,
  sniffLocalFile,
} from '../src/file-organizer.ts'
import { normalizeOrganizeUserRules } from '../src/file-organizer-rules.ts'
import { atomicSafeMoveFile, validateExplicitWarehouseDir } from '../src/file-organizer-security.ts'
import { buildFileOrganizePreview, resolvePreviewWarehouseRoot } from '../src/organizer-preview.ts'
import { ProactiveEngine, type ProactivePulseView } from '../src/proactive-engine.ts'
import { buildUnifiedProspectiveIntents, isNearDuplicateIntent } from '../src/prospective-intents.ts'
import { executePetRichInput } from '../src/remote-rich-input.ts'
import { PetUiRemote } from '../src/remote.ts'
import { PetStore } from '../src/store.ts'
import { TodoStore } from '../src/todo-store.ts'
import type { PetProfile } from '../src/types.ts'
import { WindowsCloudAttributeProber } from '../src/windows-cloud-placeholder.ts'
import {
  WIN32_FILE_ATTRIBUTE_OFFLINE,
  WIN32_FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS,
  WIN32_FILE_ATTRIBUTE_RECALL_ON_OPEN,
  WindowsDesktopEnvironment,
  buildRegQueryUtf16CmdArgs,
  decodeWindowsRegQueryStdout,
  hasWindowsCloudPlaceholderAttributes,
  isWindowsCloudPlaceholder,
  parseWindowsKnownFolderPathOutput,
  parseWindowsUserShellDesktopOutput,
  parseWindowsUserShellDocumentsOutput,
  queryWindowsFileAttributesBatch,
  resolveDefaultDesktopDir,
  resolveDefaultWarehouseDir,
  type WindowsAttrProbeProcess,
} from '../src/windows-known-folders.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

function makeFakeAttrChildProcess(attrByPath: Readonly<Record<string, number>>): WindowsAttrProbeProcess {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emitter = new EventEmitter()
  let inputText = ''
  stdin.on('data', (chunk: Buffer | string) => {
    inputText += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  })
  stdin.on('end', () => {
    for (const rawB64 of inputText.split(/\r?\n/u)) {
      const b64 = rawB64.trim()
      if (!b64) continue
      const decodedPath = Buffer.from(b64, 'base64').toString('utf8')
      const attr = attrByPath[decodedPath] ?? -1
      stdout.write(`${b64}\t${String(attr)}\n`)
    }
    stdout.end()
    queueMicrotask(() => {
      emitter.emit('close', 0)
    })
  })
  return Object.assign(emitter, {
    stdin,
    stdout,
    killed: false,
    kill: () => true,
  })
}

function makePartialThenHangingAttrChildProcess(
  immediateAttrByPath: Readonly<Record<string, number>>,
  truncatedHalfLineForPath?: string,
): WindowsAttrProbeProcess {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emitter = new EventEmitter()
  let killed = false
  let inputText = ''
  stdin.on('data', (chunk: Buffer | string) => {
    inputText += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  })
  stdin.on('end', () => {
    for (const rawB64 of inputText.split(/\r?\n/u)) {
      const b64 = rawB64.trim()
      if (!b64) continue
      const decodedPath = Buffer.from(b64, 'base64').toString('utf8')
      const known = immediateAttrByPath[decodedPath]
      if (known !== undefined) {
        stdout.write(`${b64}\t${String(known)}\n`)
      } else if (decodedPath === truncatedHalfLineForPath) {
        // Deliberately omit trailing newline to verify partial-line rejection on timeout.
        stdout.write(`${b64}\t41943`)
      }
    }
  })
  return Object.assign(emitter, {
    stdin,
    stdout,
    get killed() {
      return killed
    },
    kill: () => {
      killed = true
      stdout.end()
      return true
    },
  })
}

describe('pet organizer, cloud-placeholder, undo-ledger, and Chinese intent dedup regressions', () => {
  it('isolates WindowsDesktopEnvironment instances and decodes UTF-16LE reg.exe while rejecting \\uFFFD', async () => {
    const winHome = ['C:', 'Users', '张三'].join('\\')
    const redirectedDocs = [winHome, 'OneDrive - 某某科技', '文档'].join('\\')
    const redirectedDesktop = [winHome, 'OneDrive - 某某科技', '桌面'].join('\\')

    expect(parseWindowsKnownFolderPathOutput(`\uFEFF${redirectedDocs}\r\n`)).toBe(redirectedDocs)
    expect(buildRegQueryUtf16CmdArgs('Personal').slice(0, 3)).toEqual(['/d', '/u', '/c'])

    // Reject \uFFFD replacement characters across both PowerShell and reg.exe parsers
    const mojibakePath = ['C:', 'Users', '张\uFFFD', 'OneDrive', '文档'].join('\\')
    expect(parseWindowsKnownFolderPathOutput(`${mojibakePath}\r\n`)).toBeUndefined()
    expect(
      parseWindowsUserShellDocumentsOutput(`    Personal    REG_SZ    ${mojibakePath}\r\n`, { USERPROFILE: winHome }),
    ).toBeUndefined()

    // UTF-16LE Buffer decoding from cmd.exe /d /u /c reg.exe query (with and without BOM)
    const regText = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders',
      '    Personal    REG_EXPAND_SZ    %USERPROFILE%/OneDrive - 某某科技\\文档',
    ].join('\r\n')
    const utf16WithBom = Buffer.from(`\uFEFF${regText}`, 'utf16le')
    const utf16WithoutBom = Buffer.from(regText, 'utf16le')
    expect(decodeWindowsRegQueryStdout(utf16WithBom)).toBe(regText)
    expect(parseWindowsUserShellDocumentsOutput(utf16WithBom, { USERPROFILE: winHome })).toBe(redirectedDocs)
    expect(parseWindowsUserShellDocumentsOutput(utf16WithoutBom, { USERPROFILE: winHome })).toBe(redirectedDocs)

    const psDesktop = await resolveDefaultDesktopDir({
      platform: 'win32',
      homeDir: winHome,
      runPowerShell: async (folder) => {
        expect(folder).toBe('Desktop')
        return `${redirectedDesktop}\r\n`
      },
    })
    expect(psDesktop).toBe(redirectedDesktop)

    // PowerShell mojibake falls through to UTF-16LE reg.exe Buffer fallback cleanly
    const regFallbackWarehouse = await resolveDefaultWarehouseDir({
      platform: 'win32',
      homeDir: winHome,
      env: { USERPROFILE: winHome },
      runPowerShell: async () => `${mojibakePath}\r\n`,
      runRegQuery: async (valName) => {
        expect(valName).toBe('Personal')
        return utf16WithBom
      },
    }, isRestrictedOrganizerPath)
    expect(regFallbackWarehouse).toBe(win32.join(redirectedDocs, DEFAULT_PET_WAREHOUSE_DIR_NAME))

    // Instance-scoped WindowsDesktopEnvironment isolation & pathExists verification seam
    let envAPsCalls = 0
    const envA = new WindowsDesktopEnvironment({
      platform: 'win32',
      homeDir: winHome,
      pathExists: target => target === winHome || target.startsWith(`${winHome}\\OneDrive - 某某科技`),
      runPowerShell: async () => {
        envAPsCalls += 1
        return `${redirectedDocs}\r\n`
      },
    })
    const otherHome = ['C:', 'Users', '李四'].join('\\')
    const otherDocs = [otherHome, 'OneDrive', 'Documents'].join('\\')
    const envB = new WindowsDesktopEnvironment({
      platform: 'win32',
      homeDir: otherHome,
      pathExists: target => target === otherHome || target.startsWith(`${otherHome}\\OneDrive`),
      runPowerShell: async () => `${otherDocs}\r\n`,
    })

    const resolvedA1 = await envA.resolveDefaultWarehouseDir({ useCache: true }, isRestrictedOrganizerPath)
    const resolvedA2 = await envA.resolveDefaultWarehouseDir({ useCache: true }, isRestrictedOrganizerPath)
    expect(resolvedA1).toBe(win32.join(redirectedDocs, DEFAULT_PET_WAREHOUSE_DIR_NAME))
    expect(resolvedA2).toBe(resolvedA1)
    expect(envAPsCalls).toBe(1)
    expect(envA.getCachedKnownFolder('MyDocuments')).toBe(redirectedDocs)
    expect(envA.resolveDefaultWarehouseDirSync(undefined, isRestrictedOrganizerPath)).toBe(resolvedA1)

    // envB and standalone helpers do NOT see envA's cached folder (zero module-level cache leakage)
    expect(envB.getCachedKnownFolder('MyDocuments')).toBeUndefined()
    expect(defaultPetWarehouseDir(otherHome)).toBe(win32.join(otherHome, 'Documents', DEFAULT_PET_WAREHOUSE_DIR_NAME))
    const resolvedB = await envB.resolveDefaultWarehouseDir({ useCache: true }, isRestrictedOrganizerPath)
    expect(resolvedB).toBe(win32.join(otherDocs, DEFAULT_PET_WAREHOUSE_DIR_NAME))

    // Non-existent ghost parent fails pathExists check and is NOT cached inside WindowsDesktopEnvironment
    const ghostEnv = new WindowsDesktopEnvironment({
      platform: 'win32',
      homeDir: winHome,
      pathExists: () => false,
      runPowerShell: async () => ['C:', 'Users', '不存在目录', 'Documents'].join('\\'),
      runRegQuery: async () => '    Personal    REG_SZ    C:\\Users\\不存在目录\\Documents\r\n',
    })
    const ghostFallback = await ghostEnv.resolveDefaultWarehouseDir({ useCache: true }, isRestrictedOrganizerPath)
    expect(ghostFallback).toBe(win32.join(winHome, 'Documents', DEFAULT_PET_WAREHOUSE_DIR_NAME))
    expect(ghostEnv.getCachedKnownFolder('MyDocuments')).toBeUndefined()

    // Redirected path pointing to sensitive .dsh falls back safely to homedir()/Documents/Avenlo大肥鱼仓库
    const localRoot = await mkdtemp(join(tmpdir(), 'avenlo-known-folder-'))
    cleanups.push(() => rm(localRoot, { recursive: true, force: true }))
    const unsafeRedirectWarehouse = await resolveDefaultWarehouseDir({
      platform: 'win32',
      homeDir: localRoot,
      runPowerShell: async () => join(localRoot, '.dsh', 'Documents'),
    }, isRestrictedOrganizerPath)
    expect(unsafeRedirectWarehouse).toBe(normalize(defaultPetWarehouseDir(localRoot)))

    // End-to-end: PetFileOrganizer and buildFileOrganizePreview use resolved redirected MyDocuments when warehouseDir is omitted
    const redirectedRoot = join(localRoot, 'OneDrive-个人', '文档')
    const expectedWarehouse = join(redirectedRoot, DEFAULT_PET_WAREHOUSE_DIR_NAME)
    const sourceDir = join(localRoot, 'desktop')
    await mkdir(sourceDir, { recursive: true })
    const notePath = join(sourceDir, '读书笔记.md')
    await writeFile(notePath, '# 线性代数笔记', 'utf8')

    let resolveCalls = 0
    const customResolver = async (): Promise<string> => {
      resolveCalls += 1
      return expectedWarehouse
    }

    const previewPlan = await buildFileOrganizePreview([notePath], {
      resolveDefaultWarehouseDir: customResolver,
      isCloudPlaceholder: () => false,
    })
    expect(previewPlan.warehouseDir).toBe(normalize(expectedWarehouse))
    expect(previewPlan.items[0]?.plannedDestPath).toBe(join(expectedWarehouse, '学习资料', '读书笔记.md'))

    const organizer = new PetFileOrganizer({
      dbPath: join(localRoot, 'organizer.sqlite'),
      resolveDefaultWarehouseDir: customResolver,
      isCloudPlaceholder: () => false,
      openInExplorer: () => {},
    })
    cleanups.push(() => { organizer.close() })

    const explicitWarehouse = join(localRoot, 'explicit-warehouse')
    const overridePreview = await organizer.previewOrganizeFiles([notePath], { warehouseDir: explicitWarehouse })
    expect(overridePreview[0]).toMatchObject({
      action: 'move',
      plannedDestPath: join(explicitWarehouse, '学习资料', '读书笔记.md'),
    })

    const batch = await organizer.organizeFiles([notePath])
    expect(batch.ok).toBe(true)
    expect(batch.entries[0]?.targetPath).toBe(join(expectedWarehouse, '学习资料', '读书笔记.md'))
    expect(organizer.resolveWarehouseRoot()).toBe(normalize(expectedWarehouse))
    expect(resolveCalls).toBe(2)
  })

  it('preserves original mtime and atime across EXDEV cross-drive organize moves and cross-drive undo', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-exdev-mtime-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const sourceDir = join(root, 'drive-c')
    const warehouseDir = join(root, 'drive-d-warehouse')
    await mkdir(sourceDir, { recursive: true })

    const srcFile = join(sourceDir, '年度报销发票.txt')
    await writeFile(srcFile, '差旅报销凭证 1280 元', 'utf8')
    const historicalAtime = new Date('2022-03-15T09:20:30.000Z')
    const historicalMtime = new Date('2021-07-19T14:45:12.000Z')
    await utimes(srcFile, historicalAtime, historicalMtime)
    const beforeStat = await stat(srcFile)

    const throwExdev = async (): Promise<void> => {
      throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
    }

    const organizer = new PetFileOrganizer({
      dbPath: join(root, 'organizer.sqlite'),
      defaultWarehouseDir: warehouseDir,
      isCloudPlaceholder: () => false,
      moveOps: { link: throwExdev },
      openInExplorer: () => {},
    })
    cleanups.push(() => { organizer.close() })

    const organized = await organizer.organizeFiles([srcFile])
    expect(organized.ok).toBe(true)
    const entry = organized.entries[0]
    expect(entry).toBeDefined()
    if (entry === undefined) throw new Error('expected moved entry')

    const movedStat = await stat(entry.targetPath)
    expect(Math.abs(movedStat.mtimeMs - beforeStat.mtimeMs)).toBeLessThan(50)
    expect(Math.abs(movedStat.atimeMs - beforeStat.atimeMs)).toBeLessThan(50)

    const undone = await organizer.undoEntry(entry.entryId)
    expect(undone.status).toBe('undone')
    const restoredStat = await stat(undone.targetPath)
    expect(Math.abs(restoredStat.mtimeMs - beforeStat.mtimeMs)).toBeLessThan(50)
    expect(Math.abs(restoredStat.atimeMs - beforeStat.atimeMs)).toBeLessThan(50)

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const denySrc = join(sourceDir, 'readonly-utimes.txt')
    await writeFile(denySrc, 'still copies safely', 'utf8')
    const fallbackDest = await atomicSafeMoveFile(denySrc, join(root, 'fallback-dest'), 'readonly-utimes.txt', {
      link: throwExdev,
      setHandleTimes: async () => {
        throw Object.assign(new Error('EPERM: utimes denied'), { code: 'EPERM' })
      },
    })
    expect(await readFile(fallbackDest, 'utf8')).toBe('still copies safely')
    expect(warnSpy).toHaveBeenCalled()
  })

  it('detects Windows cloud placeholders with zero-open() metadata classification and skip in organizeFiles', async () => {
    expect(hasWindowsCloudPlaceholderAttributes(WIN32_FILE_ATTRIBUTE_OFFLINE)).toBe(true)
    expect(hasWindowsCloudPlaceholderAttributes(WIN32_FILE_ATTRIBUTE_RECALL_ON_OPEN)).toBe(true)
    expect(hasWindowsCloudPlaceholderAttributes(WIN32_FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)).toBe(true)
    expect(hasWindowsCloudPlaceholderAttributes(0x20)).toBe(false)
    expect(hasWindowsCloudPlaceholderAttributes(-1)).toBe(false)

    const virtualSniff = await sniffLocalFile(join(tmpdir(), 'never-opened-cloud-file.pdf'), 65_536, {
      metadataOnly: true,
    })
    expect(virtualSniff).toEqual(sniffFilenameOnly(join(tmpdir(), 'never-opened-cloud-file.pdf'), 65_536))
    expect(virtualSniff.isEmpty).toBe(false)
    expect(virtualSniff.excerpt).toBeUndefined()

    const trickyCloudPath = normalize(join(tmpdir(), 'OneDrive - 测试', "季度总结 [v2] 'draft'.txt"))
    const normalLocalPath = normalize(join(tmpdir(), 'OneDrive - 测试', 'local.txt'))
    const batchAttrs = await queryWindowsFileAttributesBatch([trickyCloudPath, normalLocalPath], {
      platform: 'win32',
      spawnPowerShell: () => makeFakeAttrChildProcess({
        [trickyCloudPath]: 0x20 | WIN32_FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS,
        [normalLocalPath]: 0x20,
      }),
    })
    expect(hasWindowsCloudPlaceholderAttributes(batchAttrs.get(trickyCloudPath) ?? -1)).toBe(true)
    expect(hasWindowsCloudPlaceholderAttributes(batchAttrs.get(normalLocalPath) ?? -1)).toBe(false)

    const root = await mkdtemp(join(tmpdir(), 'avenlo-cloud-zero-open-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const watchDir = join(root, 'desktop')
    const warehouseDir = join(root, 'warehouse')
    await mkdir(watchDir, { recursive: true })

    const discovered: DesktopDiscoveryPayload[] = []
    const watcher = new DesktopFileWatcher({
      watchDir,
      settleMs: 25,
      reconcileMs: 60,
      locateIconDip: async () => undefined,
      isCloudPlaceholder: filePath => filePath.endsWith('云端占位文档.txt'),
      onFileDiscovered: (payload) => { discovered.push(payload) },
    })
    cleanups.push(() => { watcher.dispose() })
    await watcher.setEnabled(true)

    const cloudFile = join(watchDir, '云端占位文档.txt')
    const localFile = join(watchDir, '本地报销说明.txt')
    await writeFile(cloudFile, '差旅发票 报销金额 999 元（若发生 open/read 会误判为财务票据）', 'utf8')
    await writeFile(localFile, '差旅发票 报销金额 999 元', 'utf8')

    await vi.waitFor(() => {
      expect(discovered).toHaveLength(2)
    }, { timeout: 2_500 })

    const cloudDiscovered = discovered.find(d => d.name === '云端占位文档.txt')
    const localDiscovered = discovered.find(d => d.name === '本地报销说明.txt')
    expect(cloudDiscovered?.sniff.excerpt).toBeUndefined()
    expect(cloudDiscovered?.category).toBe('文档')
    expect(cloudDiscovered?.reason).toContain('云端仅在线占位文件')
    expect(localDiscovered?.sniff.excerpt).toContain('差旅发票')
    expect(localDiscovered?.category).toBe('财务票据')

    const organizer = new PetFileOrganizer({
      dbPath: join(root, 'organizer.sqlite'),
      defaultWarehouseDir: warehouseDir,
      isCloudPlaceholder: filePath => filePath === cloudFile,
      openInExplorer: () => {},
    })
    cleanups.push(() => { organizer.close() })

    const r1Plan = await buildFileOrganizePreview([cloudFile, localFile], {
      warehouseDir,
      isCloudPlaceholder: filePath => filePath === cloudFile,
    })
    expect(r1Plan.items).toHaveLength(1)
    expect(r1Plan.items[0]?.sourcePath).toBe(localFile)
    expect(r1Plan.skippedItems).toHaveLength(1)
    expect(r1Plan.skippedItems[0]?.sourcePath).toBe(cloudFile)
    expect(r1Plan.skippedItems[0]?.detail).toContain('cloud-placeholder')
    expect(r1Plan.skippedItems[0]?.detail).toContain('「文档」')

    const flatPreview = await organizer.previewOrganizeFiles([cloudFile, localFile])
    expect(flatPreview.find(i => i.sourcePath === cloudFile)).toMatchObject({
      action: 'skip',
      reason: 'transient',
    })

    const batch = await organizer.organizeFiles([cloudFile, localFile])
    expect(batch.ok).toBe(true)
    expect(batch.entries).toHaveLength(1)
    expect(batch.entries[0]?.sourcePath).toBe(localFile)
    expect(batch.failed).toHaveLength(1)
    expect(batch.failed[0]?.path).toBe(cloudFile)
    expect(batch.failed[0]?.reason).toContain('cloud-placeholder')
    expect(existsSync(cloudFile)).toBe(true)
  })

  it('propagates AbortError on cloud-placeholder abort and fails closed on Windows timeout with partial lines', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-cloud-abort-failclosed-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const watchDir = join(root, 'desktop')
    const warehouseDir = join(root, 'warehouse')
    await mkdir(watchDir, { recursive: true })
    await mkdir(warehouseDir, { recursive: true })

    // Canary content: reading file content classifies as '财务票据', while zero-open filename-only classifies as '文档'.
    const verifiedLocalFile = normalize(join(watchDir, '普通说明A.txt'))
    const timedOutFile = normalize(join(watchDir, '普通说明B.txt'))
    await writeFile(verifiedLocalFile, '差旅发票 报销金额 666 元', 'utf8')
    await writeFile(timedOutFile, '差旅发票 报销金额 666 元（超时闭锁不得 open/read）', 'utf8')

    // 1. Abort during coalesced attribute probe throws AbortError immediately and kills worker without sniffing/moving
    const abortCtrl = new AbortController()
    let spawnedHangingKilled = false
    const hangingEnv = new WindowsDesktopEnvironment({
      platform: 'win32',
      cloudAttrTimeoutMs: 5_000,
      spawnAttrPowerShell: () => {
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const emitter = new EventEmitter()
        stdin.on('end', () => {
          setTimeout(() => {
            abortCtrl.abort(new DOMException('cloud probe cancelled', 'AbortError'))
          }, 15)
        })
        stdin.resume()
        return Object.assign(emitter, {
          stdin,
          stdout,
          get killed() {
            return spawnedHangingKilled
          },
          kill: () => {
            spawnedHangingKilled = true
            stdout.end()
            return true
          },
        })
      },
    })

    await expect(
      isWindowsCloudPlaceholder(timedOutFile, { size: 64, mtimeMs: 1_000 }, abortCtrl.signal, hangingEnv),
    ).rejects.toThrow(/cloud probe cancelled|aborted/iu)
    expect(spawnedHangingKilled).toBe(true)

    // Even if a custom detector returns false right after aborting signal, evaluateOrganizeCandidate throws immediately
    // before realpath or sniffLocalFile can ever touch the file.
    const detectorAbortCtrl = new AbortController()
    await expect(
      evaluateOrganizeCandidate(
        timedOutFile,
        warehouseDir,
        normalizeOrganizeUserRules(undefined),
        new Set<string>(),
        warehouseDir,
        {
          signal: detectorAbortCtrl.signal,
          isCloudPlaceholder: () => {
            detectorAbortCtrl.abort(new DOMException('aborted inside detector', 'AbortError'))
            return false
          },
        },
      ),
    ).rejects.toThrow(/aborted inside detector/iu)

    // 2. Partial batch lines received before timeout are preserved, while unverified existing Windows files fail closed
    const partialBatchMap = await queryWindowsFileAttributesBatch([verifiedLocalFile, timedOutFile], {
      platform: 'win32',
      timeoutMs: 40,
      spawnPowerShell: () => makePartialThenHangingAttrChildProcess({ [verifiedLocalFile]: 0x20 }, timedOutFile),
    })
    expect(partialBatchMap.get(verifiedLocalFile)).toBe(0x20)
    expect(partialBatchMap.has(timedOutFile)).toBe(false)

    const timeoutEnv = new WindowsDesktopEnvironment({
      platform: 'win32',
      cloudAttrTimeoutMs: 40,
      spawnAttrPowerShell: () => makePartialThenHangingAttrChildProcess({ [verifiedLocalFile]: 0x20 }, timedOutFile),
    })
    const nonWinEnv = new WindowsDesktopEnvironment({
      platform: 'linux',
      cloudAttrTimeoutMs: 40,
      spawnAttrPowerShell: () => makePartialThenHangingAttrChildProcess({}, timedOutFile),
    })

    // Non-Windows returns false immediately; non-existent file on Windows returns false without false-triggering
    expect(await nonWinEnv.isCloudPlaceholder(timedOutFile)).toBe(false)
    expect(await timeoutEnv.isCloudPlaceholder(join(watchDir, 'non-existent-ghost.txt'))).toBe(false)
    expect(await timeoutEnv.probeCloudPlaceholderStatus(timedOutFile)).toBe('unverified')
    expect(await timeoutEnv.isCloudPlaceholder(timedOutFile)).toBe(true)

    // Preview, Watcher, and Organizer all fail closed on timedOutFile (zero content read -> '文档', NOT '财务票据')
    const previewPlan = await buildFileOrganizePreview([verifiedLocalFile, timedOutFile], {
      warehouseDir,
      env: timeoutEnv,
    })
    expect(previewPlan.items).toHaveLength(1)
    expect(previewPlan.items[0]).toMatchObject({ sourcePath: verifiedLocalFile, category: '财务票据' })
    expect(previewPlan.skippedItems).toHaveLength(1)
    expect(previewPlan.skippedItems[0]?.sourcePath).toBe(timedOutFile)
    expect(previewPlan.skippedItems[0]?.detail).toContain('cloud-placeholder')
    expect(previewPlan.skippedItems[0]?.detail).toContain('「文档」')

    const watcherDiscovered: DesktopDiscoveryPayload[] = []
    const watcherEnv = new WindowsDesktopEnvironment({
      platform: 'win32',
      cloudAttrTimeoutMs: 40,
      spawnAttrPowerShell: () => makePartialThenHangingAttrChildProcess({}, join(watchDir, '新增超时占位.txt')),
    })
    const watcher = new DesktopFileWatcher({
      watchDir,
      settleMs: 25,
      reconcileMs: 60,
      env: watcherEnv,
      locateIconDip: async () => undefined,
      onFileDiscovered: (payload) => { watcherDiscovered.push(payload) },
    })
    cleanups.push(() => { watcher.dispose() })
    await watcher.setEnabled(true)
    const liveTimeoutFile = join(watchDir, '新增超时占位.txt')
    await writeFile(liveTimeoutFile, '差旅发票 报销金额 777 元', 'utf8')
    await vi.waitFor(() => {
      expect(watcherDiscovered).toHaveLength(1)
    }, { timeout: 2_500 })
    expect(watcherDiscovered[0]?.sniff.excerpt).toBeUndefined()
    expect(watcherDiscovered[0]?.category).toBe('文档')

    const organizer = new PetFileOrganizer({
      dbPath: join(root, 'organizer.sqlite'),
      defaultWarehouseDir: warehouseDir,
      env: timeoutEnv,
      openInExplorer: () => {},
    })
    cleanups.push(() => { organizer.close() })
    const batch = await organizer.organizeFiles([verifiedLocalFile, timedOutFile])
    expect(batch.ok).toBe(true)
    expect(batch.entries).toHaveLength(1)
    expect(batch.entries[0]).toMatchObject({ sourcePath: verifiedLocalFile, category: '财务票据' })
    expect(batch.failed).toHaveLength(1)
    expect(batch.failed[0]?.path).toBe(timedOutFile)
    expect(batch.failed[0]?.reason).toContain('cloud-placeholder')
    expect(existsSync(timedOutFile)).toBe(true)
  })

  it('short-circuits executePetRichInput kb ingestion on knowledge/workspace-unavailable after the first file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-rich-input-privacy-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const files = await Promise.all(
      ['a.md', 'b.md', 'c.md', 'd.md'].map(async (name) => {
        const filePath = join(root, name)
        await writeFile(filePath, `# ${name}`, 'utf8')
        return filePath
      }),
    )

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const importSpy = vi.fn(async () => ({
      ok: false,
      error: {
        code: 'knowledge/workspace-unavailable',
        message: '当前会话隐私滤镜已禁用全局知识库。',
      },
    }))
    Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloKnowledgeUi', {
      importLocalFileForSession: importSpy,
    }])

    const store = await PetStore.open(join(root, 'pet.json'))
    cleanups.push(() => store.close())
    const sid = brandString<SessionId>('privacy-filtered-root')
    const fakeAgent = { session: { id: sid } } as Agent
    const signal = new AbortController().signal

    const outcome = await executePetRichInput(
      {
        ctx,
        store,
        proactiveEngine: undefined,
        resolveRoot: async () => fakeAgent,
        getRoot: () => fakeAgent,
      },
      { sessionId: sid, paths: files, mode: 'kb' },
      signal,
    )

    expect(importSpy).toHaveBeenCalledTimes(1)
    expect(outcome).toEqual({
      ok: false,
      mode: 'kb',
      error: 'pet: 当前会话隐私滤镜已禁用全局知识库。',
    })
  })

  it('persists moved entries into SQLite immediately so mid-batch AbortSignal never orphans undo records', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-midbatch-abort-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const sourceDir = join(root, 'inbox')
    const warehouseDir = join(root, 'warehouse')
    const dbPath = join(root, 'organizer.sqlite')
    await mkdir(sourceDir, { recursive: true })

    const file1 = join(sourceDir, 'first-doc.md')
    const file2 = join(sourceDir, 'second-doc.md')
    const file3 = join(sourceDir, 'third-doc.md')
    await writeFile(file1, '# First document', 'utf8')
    await writeFile(file2, '# Second document', 'utf8')
    await writeFile(file3, '# Third document', 'utf8')

    const controller = new AbortController()
    let movedCount = 0
    const organizer = new PetFileOrganizer({
      dbPath,
      defaultWarehouseDir: warehouseDir,
      isCloudPlaceholder: (candidatePath) => {
        if (movedCount >= 1 && candidatePath === file2) {
          controller.abort(new Error('mid-batch user cancel'))
        }
        return false
      },
      moveOps: {
        link: async (existingPath, newPath) => {
          try {
            await link(existingPath, newPath)
          } finally {
            movedCount += 1
          }
        },
      },
      openInExplorer: () => {},
    })
    cleanups.push(() => { organizer.close() })

    await expect(
      organizer.organizeFiles([file1, file2, file3], { signal: controller.signal }),
    ).rejects.toThrow(/mid-batch user cancel/u)

    expect(existsSync(file1)).toBe(false)
    expect(existsSync(file2)).toBe(true)
    expect(existsSync(file3)).toBe(true)

    const committedEntries = organizer.listEntries({ status: 'moved' })
    expect(committedEntries).toHaveLength(1)
    const firstEntry = committedEntries[0]
    expect(firstEntry?.sourcePath).toBe(file1)
    if (firstEntry === undefined) throw new Error('expected durable ledger row for file1')

    const undone = await organizer.undoEntry(firstEntry.entryId)
    expect(undone.status).toBe('undone')
    expect(existsSync(file1)).toBe(true)
    expect(await readFile(file1, 'utf8')).toBe('# First document')
  })

  it('blocks .dsh and .git sensitive directories across warehouse validation, symlink/junction checks, preview, and organize', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-dsh-git-guard-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const dshDir = join(root, '.dsh', 'avenlo', 'pet')
    const gitDir = join(root, 'repo', '.git')
    await mkdir(dshDir, { recursive: true })
    await mkdir(gitDir, { recursive: true })

    const dshFile = join(dshDir, 'pet.json')
    const gitFile = join(gitDir, 'config')
    await writeFile(dshFile, '{}', 'utf8')
    await writeFile(gitFile, '[core]', 'utf8')

    expect(isRestrictedOrganizerPath(dshDir)).toBe(true)
    expect(isRestrictedOrganizerPath(dshFile)).toBe(true)
    expect(isRestrictedOrganizerPath(gitDir)).toBe(true)
    expect(isRestrictedOrganizerPath(gitFile)).toBe(true)

    expect(() => validateExplicitWarehouseDir(join(root, '.dsh'), isRestrictedOrganizerPath))
      .toThrow(/restricted|sensitive/iu)
    expect(() => validateExplicitWarehouseDir(join(root, 'repo', '.git', 'archive'), isRestrictedOrganizerPath))
      .toThrow(/restricted|sensitive/iu)
    expect(() => resolvePreviewWarehouseRoot(join(root, '.dsh', 'warehouse')))
      .toThrow(/restricted|sensitive/iu)

    const organizer = new PetFileOrganizer({
      dbPath: join(root, 'organizer.sqlite'),
      defaultWarehouseDir: join(root, 'safe-warehouse'),
      isCloudPlaceholder: () => false,
      openInExplorer: () => {},
    })
    cleanups.push(() => { organizer.close() })

    const preview = await organizer.previewOrganizeFiles([dshFile, gitFile])
    expect(preview).toEqual([
      expect.objectContaining({ action: 'skip', sourcePath: dshFile, reason: 'restricted' }),
      expect.objectContaining({ action: 'skip', sourcePath: gitFile, reason: 'restricted' }),
    ])

    const dshJunction = join(root, 'innocent-warehouse')
    let linked = false
    try {
      await symlink(join(root, '.dsh'), dshJunction, process.platform === 'win32' ? 'junction' : 'dir')
      linked = true
    } catch {
      linked = false
    }
    if (linked) {
      await expect(organizer.organizeFiles([], { warehouseDir: dshJunction }))
        .rejects.toThrow(/restricted|sensitive/iu)
    }
  })

  it('ignores non-array getPetDigest shapes and enforces the 4-gate structured Chinese intent matcher', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-intent-dedup-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.reflect.provide('avenloMemoryDigest', {
      getPetDigest: () => ({ summary: 'legacy-object', items: [{ id: 'legacy-1', kind: 'promise', text: '旧对象格式' }] }),
    })
    expect(readMemoryDigestSummary(ctx, Date.now())).toBeUndefined()

    const store = await PetStore.open(join(root, 'pet.json'))
    cleanups.push(() => store.close())
    const life = new AbortController()
    cleanups.push(() => { life.abort() })
    const todos = new TodoStore(join(root, 'todos.json'))
    new PetUiRemote(ctx, store, life.signal, todos)
    const sig = new AbortController().signal
    const principal: Principal = { kind: 'owner' }
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloPet', method: 'getDailyBriefing', args: {} },
      service: 'avenloPetUi',
      peer: { id: brandString<PeerId>('dedup-owner'), ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
      signal: sig,
      uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    }
    const briefing = await ctx.extend({ invocation }).avenloPetUi.getDailyBriefing({ maxItems: 6 }, sig)
    expect(briefing).toEqual([])

    // 6 mandatory Round-2 Chinese intent cases (directional opposition, polarity opposition, single-side time + completion)
    expect(isNearDuplicateIntent('记得把文件传上去', '记得把文件传下来')).toBe(false)
    expect(isNearDuplicateIntent('把设备搬出去', '把设备搬回来')).toBe(false)
    expect(isNearDuplicateIntent('周五客户会议', '取消周五客户会议')).toBe(false)
    expect(isNearDuplicateIntent('今天记得发周报', '发周报')).toBe(true)
    expect(isNearDuplicateIntent('今晚记得发周报', '周报发过去了')).toBe(true)
    expect(isNearDuplicateIntent('下班买牛奶', '牛奶买回来了')).toBe(true)

    // Explicit time-slot & polarity conflicts
    expect(isNearDuplicateIntent('上午九点吃降压药', '晚上九点吃降压药')).toBe(false)
    expect(isNearDuplicateIntent('明天发周报', '明天不要发周报')).toBe(false)
    expect(isNearDuplicateIntent('记得把文件传进去', '记得把文件传出来')).toBe(false)
    expect(isNearDuplicateIntent('把资料发过去', '把资料发过来')).toBe(false)
    expect(isNearDuplicateIntent('备份日志', '清理日志')).toBe(false)

    // Chinese reminder/completion near-duplicate matching
    expect(isNearDuplicateIntent('记得发周报', '周报发过去了')).toBe(true)
    expect(isNearDuplicateIntent('记得发周报', '发周报')).toBe(true)
    expect(isNearDuplicateIntent('别忘了提醒我发周报', '我已经把周报发好了')).toBe(true)
    expect(isNearDuplicateIntent('帮我发送周报', '周报已经发了')).toBe(true)
    expect(isNearDuplicateIntent('提醒我提交周报', '周报提交完成了')).toBe(true)
    expect(isNearDuplicateIntent('记得买牛奶', '牛奶买回来了')).toBe(true)

    // Genuinely distinct tasks MUST NOT be merged
    expect(isNearDuplicateIntent('发周报', '买牛奶')).toBe(false)
    expect(isNearDuplicateIntent('写周报', '看电影')).toBe(false)
    expect(isNearDuplicateIntent('写周报', '发周报')).toBe(false)
    expect(isNearDuplicateIntent('买牛奶', '喝牛奶')).toBe(false)
    expect(isNearDuplicateIntent('整理桌面', '整理相册')).toBe(false)

    const nowMs = Date.now()
    const unified = buildUnifiedProspectiveIntents({
      nowMs,
      petTodos: [
        { id: 't-report', text: '记得发周报', dueAt: nowMs + 30 * 60_000 },
        { id: 't-milk', text: '下班买牛奶', dueAt: nowMs + 90 * 60_000 },
      ],
      companionPromises: ['周报发过去了', '发周报'],
      memoryPromises: [{ id: 'm-movie', text: '周末看电影' }],
    })
    expect(unified.map(item => item.text)).toEqual(['记得发周报', '下班买牛奶', '周末看电影'])

    // Spoken clock boundaries: '三点一起开会' must not eat '一' as minute 01, '三点钟' / '三点整' strip cleanly,
    // and degree adverbs ('早一点' / '快一点') must not fabricate a 01:00 clock slot!
    expect(isNearDuplicateIntent('下午三点一起开会', '下午 3:00 一起开会')).toBe(true)
    expect(isNearDuplicateIntent('下午三点钟开会', '下午 3:00 开会')).toBe(true)
    expect(isNearDuplicateIntent('上午十点整发周报', '上午 10:00 发周报')).toBe(true)
    expect(isNearDuplicateIntent('早一点发周报', '上午九点发周报')).toBe(true)

    // Complete 8-step unified Chinese/English intent rule matrix
    expect(isNearDuplicateIntent('别取消会议', '取消会议')).toBe(false)
    expect(isNearDuplicateIntent('不要暂停发布', '暂停发布')).toBe(false)
    expect(isNearDuplicateIntent('把旧包删掉', '删除旧包')).toBe(true)
    expect(isNearDuplicateIntent('早一点睡', '今晚10点早点睡')).toBe(true)
    expect(isNearDuplicateIntent('快一点发邮件', '下午3点发邮件')).toBe(true)
    expect(isNearDuplicateIntent('买一点水果', '下午3点买一点水果')).toBe(true)
    expect(isNearDuplicateIntent('今晚早一点睡觉', '今晚早点睡觉')).toBe(true)
    expect(isNearDuplicateIntent('我答应你交周报', '交周报')).toBe(true)
    expect(isNearDuplicateIntent('remind me to submit weekly report', "don't forget to submit weekly report")).toBe(true)
    expect(isNearDuplicateIntent('明天修 stop 按钮', '明天修 cancel 按钮')).toBe(false)
    expect(isNearDuplicateIntent('cancel weekly meeting', 'weekly meeting')).toBe(false)
    expect(isNearDuplicateIntent('中午3点开会', '下午3点开会')).toBe(true)
    expect(isNearDuplicateIntent('24:00归档日志', '上午12点归档日志')).toBe(true)
    expect(isNearDuplicateIntent('5月1号交报告', '2026/05/01交报告')).toBe(true)
    expect(isNearDuplicateIntent('5月2号交报告', '2026/05/01交报告')).toBe(false)
    expect(isNearDuplicateIntent('把邮件发出去', '提醒我发邮件')).toBe(true)
  })

  it('accepts literal % in GetFolderPath and REG_SZ paths while rejecting unexpanded REG_EXPAND_SZ %VAR% placeholders', async () => {
    const winHome = ['C:', 'Users', '张三'].join('\\')
    const literalPercentDesktop = [winHome, 'OneDrive - 100% Work', 'Desktop'].join('\\')

    expect(parseWindowsKnownFolderPathOutput(`${literalPercentDesktop}\r\n`)).toBe(normalize(literalPercentDesktop))
    expect(
      parseWindowsUserShellDesktopOutput(`    Desktop    REG_SZ    ${literalPercentDesktop}\r\n`, {}),
    ).toBe(normalize(literalPercentDesktop))
    expect(
      parseWindowsUserShellDesktopOutput(
        '    Desktop    REG_EXPAND_SZ    %USERPROFILE%\\OneDrive - 100% Work\\Desktop\r\n',
        { USERPROFILE: winHome },
      ),
    ).toBe(normalize(literalPercentDesktop))
    expect(
      parseWindowsUserShellDesktopOutput(
        '    Desktop    REG_EXPAND_SZ    %MISSING_VAR%\\Desktop\r\n',
        { USERPROFILE: winHome },
      ),
    ).toBeUndefined()

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const envWithPercent = new WindowsDesktopEnvironment({
      platform: 'win32',
      homeDir: winHome,
      pathExists: target => target === literalPercentDesktop,
      runPowerShell: async () => `${literalPercentDesktop}\r\n`,
    })
    expect(await envWithPercent.resolveDefaultDesktopDir({ useCache: true })).toBe(normalize(literalPercentDesktop))

    const regFallbackPercent = await resolveDefaultDesktopDir({
      platform: 'win32',
      homeDir: winHome,
      pathExists: target => target === literalPercentDesktop,
      runPowerShell: async () => {
        throw new Error('powershell blocked')
      },
      runRegQuery: async () => `    Desktop    REG_SZ    ${literalPercentDesktop}\r\n`,
    })
    expect(regFallbackPercent).toBe(normalize(literalPercentDesktop))

    const cloudProber = new WindowsCloudAttributeProber({
      platform: 'win32',
      spawnAttrPowerShell: () => makeFakeAttrChildProcess({
        [normalize(literalPercentDesktop)]: 0x10 | WIN32_FILE_ATTRIBUTE_OFFLINE,
      }),
    })
    expect(await cloudProber.isCloudPlaceholder(literalPercentDesktop, { size: 0, mtimeMs: 100 })).toBe(true)
    warnSpy.mockRestore()
  })

  it('suppresses ProactiveEngine memory digest, persona, and ephemeral LLM leaks when primary root is incognito', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())

    let currentLens: 'full' | 'workspace' | 'incognito' = 'incognito'
    let throwOnLens = false
    expect(readPetSessionMemoryLens(ctx, 'incog-root')).toBe('full')

    Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemoryContext', {
      getSessionLens: (_sessionId: string) => {
        if (throwOnLens) throw new Error('lens service transient fault')
        return currentLens
      },
    }])

    expect(readPetSessionMemoryLens(ctx, 'incog-root')).toBe('incognito')
    throwOnLens = true
    expect(readPetSessionMemoryLens(ctx, 'incog-root')).toBe('incognito')
    throwOnLens = false
    // Unknown/unexpected lens return values also fail closed to 'incognito'
    for (const unexpected of ['strict', '', null, undefined, 123]) {
      const weirdCtx = { get: (name: string) => (name === 'avenloMemoryContext' ? { getSessionLens: () => unexpected } : undefined) } as never
      expect(readPetSessionMemoryLens(weirdCtx, 'incog-root')).toBe('incognito')
    }

    const now = new Date('2026-11-26T10:00:00+08:00').getTime()
    const profile: PetProfile = {
      name: '大肥鱼',
      sizePx: 200,
      sizePercent: 18,
      anchor: 'bottom-right',
      offsetX: 24,
      offsetY: 24,
      fixed: false,
      workEnabled: true,
      clickSound: true,
      notifications: true,
      lockScreen: false,
      tray: true,
      frequency: { idle: 30, turn: 10, move: 14, action: 46 },
      physics: {
        gravity: 1400,
        elasticity: 0.78,
        friction: 2.5,
        force: 1,
        topBounce: true,
        petCollision: true,
        collisionShake: true,
        tiltGravity: true,
        shakeThrow: true,
      },
      proactiveChat: { enabled: true, vibePreset: 'chatty-clingy', dailyMaxTurns: 10, dailyMaxTokens: 10_000 },
    }

    const digestSpy = vi.fn(() => ({
      summary: '私密个人体检记录',
      items: [{ id: 'secret-1', kind: 'promise', text: '私密个人体检记录' }],
    }))
    const personaSpy = vi.fn(() => '搭子名:大肥鱼；成长习惯:记住私密偏好')
    const highlightsSpy = vi.fn(() => [{ topic: '跨会话敏感共学主题', kind: 'confused' as const, at: now - 5_000 }])
    const ephemeralPrompts: string[] = []
    const tryGenerateEphemeral = vi.fn(async ({ prompt }: { prompt: string }) => {
      ephemeralPrompts.push(prompt)
      return { kind: 'text' as const, text: '嗨～今天继续推进吧！' }
    })
    const pushNotice = vi.fn(() => true)
    const rootSid = brandString<SessionId>('incog-root')
    const rootAgent: Agent = createMockPetAgent({
      sessionId: rootSid,
      ctx,
      handler: ({ prompt }) => tryGenerateEphemeral({ prompt }),
    })

    const pulse: ProactivePulseView = {
      enabled: true,
      category: 'coding',
      paused: false,
      idleMs: 2_000,
      continuousCategoryMs: 10 * 60_000,
      switchCount5m: 1,
      ideTerminalPingPong5m: 0,
      sampledAt: now,
    }

    const engine = new ProactiveEngine({
      ctx,
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      readProfile: () => profile,
      allRootsIdle: () => true,
      resolveRootAgent: () => rootAgent,
      isSilent: () => false,
      readDesktopPulse: () => pulse,
      readPersonaContext: personaSpy,
      readMemoryDigest: digestSpy,
      readLearningHighlights: highlightsSpy,
      readUpcomingTodos: () => [{ id: 't-sec', text: '私密个人待办', dueAt: now + 30 * 60_000 }],
      pushNotice,
      clearNotices: vi.fn(),
    })
    cleanups.push(() => { engine.dispose() })

    // 1. Explicit 'incognito' lens: 0 digest reads, 0 persona/highlight reads, 0 ephemeral calls, 0 leaked notices
    expect(engine.getUnifiedProspectiveIntents(rootSid, now)).toEqual([])
    expect(await engine.evaluateTick()).toBe(false)
    expect(engine.onDesktopPulse(pulse)).toBe(false)
    expect(digestSpy).not.toHaveBeenCalled()
    expect(personaSpy).not.toHaveBeenCalled()
    expect(highlightsSpy).not.toHaveBeenCalled()
    expect(tryGenerateEphemeral).not.toHaveBeenCalled()
    expect(pushNotice).not.toHaveBeenCalled()

    // 2. Fail-closed when getSessionLens throws: still 0 leaks
    throwOnLens = true
    expect(await engine.evaluateTick()).toBe(false)
    expect(digestSpy).not.toHaveBeenCalled()
    expect(tryGenerateEphemeral).not.toHaveBeenCalled()
    expect(pushNotice).not.toHaveBeenCalled()

    // 3. Switching session lens back to 'full' restores normal proactive digest continuation
    throwOnLens = false
    currentLens = 'full'
    expect(await engine.evaluateTick()).toBe(true)
    expect(digestSpy).toHaveBeenCalled()
    expect(personaSpy).toHaveBeenCalledWith(rootSid, now, 'full')
    expect(tryGenerateEphemeral).toHaveBeenCalledTimes(1)
    expect(ephemeralPrompts[0]).toContain('私密个人体检记录')
    expect(pushNotice).toHaveBeenCalledTimes(1)

    // 4. Workspace lens strips private relationship/growth at source and suppresses digest & prospective intents
    currentLens = 'workspace'
    const wsCtx = new Context()
    cleanups.push(() => wsCtx.fiber.dispose())
    Reflect.apply(wsCtx.reflect.provide.bind(wsCtx.reflect), undefined, ['avenloMemoryContext', {
      getSessionLens: (_sessionId: string) => currentLens,
    }])
    Reflect.apply(wsCtx.reflect.provide.bind(wsCtx.reflect), undefined, ['avenloCompanion', {
      snapshotFor: () => ({
        persona: { name: '大肥鱼', description: '代码搭子' },
        growth: [{ id: 'g-ws', text: '记住私密情感偏好' }],
        mood: { label: '专注' },
      }),
      relationshipSummary: () => ({ stageLabel: '亲密老友', toneHint: '私密撒娇' }),
    }])
    const wsPrompts: string[] = []
    const wsAgent: Agent = createMockPetAgent({
      sessionId: rootSid,
      ctx: wsCtx,
      handler: async ({ prompt }) => {
        wsPrompts.push(prompt)
        return { kind: 'text' as const, text: '工作区专注中～' }
      },
    })
    const wsDigestSpy = vi.fn((_sessionId?: string) => digestSpy())
    const wsPush = vi.fn(() => true)
    const wsEngine = new ProactiveEngine({
      ctx: wsCtx,
      now: () => now,
      rng: () => 0.5,
      pollIntervalMs: 0,
      readProfile: () => profile,
      allRootsIdle: () => true,
      resolveRootAgent: () => wsAgent,
      isSilent: () => false,
      readDesktopPulse: () => pulse,
      readMemoryDigest: wsDigestSpy,
      readUpcomingTodos: () => [{ id: 't-sec', text: '私密个人待办', dueAt: now + 30 * 60_000 }],
      pushNotice: wsPush,
      clearNotices: vi.fn(),
    })
    cleanups.push(() => { wsEngine.dispose() })
    expect(wsEngine.getUnifiedProspectiveIntents(rootSid, now)).toEqual([])
    expect(await wsEngine.evaluateTick()).toBe(true)
    expect(wsDigestSpy).not.toHaveBeenCalled()
    expect(wsPrompts[0]).toContain('搭子名:大肥鱼')
    expect(wsPrompts[0]).not.toContain('记住私密情感偏好')
    expect(wsPrompts[0]).not.toContain('亲密老友')
    expect(wsPrompts[0]).not.toContain('私密个人体检记录')
    expect(wsPrompts[0]).not.toContain('私密个人待办')
  })
})
