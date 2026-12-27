import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DesktopFileWatcher,
  parseWindowsUserShellDesktopOutput,
  type DesktopDiscoveryPayload,
} from '../src/desktop-watcher.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

it('stays silent while opt-in disabled and skips pre-existing baseline files when enabled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-watch-'))
  const existingFile = join(dir, 'old-note.txt')
  await writeFile(existingFile, 'already here', 'utf8')

  const seen: DesktopDiscoveryPayload[] = []
  const watcher = new DesktopFileWatcher({
    watchDir: dir,
    settleMs: 35,
    reconcileMs: 60,
    locateIconDip: async () => ({ x: 420, y: 180 }),
    onFileDiscovered: (payload) => { seen.push(payload) },
  })
  cleanups.push(async () => {
    watcher.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  // Still disabled by default: new files must not notify.
  await writeFile(join(dir, 'ignored-while-off.txt'), 'off', 'utf8')
  await new Promise(resolve => setTimeout(resolve, 90))
  expect(seen).toHaveLength(0)

  // Turn on watching: baseline (old-note.txt & ignored-while-off.txt) must be skipped.
  await watcher.setEnabled(true)
  await new Promise(resolve => setTimeout(resolve, 90))
  expect(seen).toHaveLength(0)

  // Sensitive and partial download files must be ignored even while enabled.
  await writeFile(join(dir, '.env'), 'KEY=1', 'utf8')
  await writeFile(join(dir, 'temp.crdownload'), 'downloading', 'utf8')
  await new Promise(resolve => setTimeout(resolve, 90))
  expect(seen).toHaveLength(0)

  // New regular file after settle emits single discovery with icon coordinate.
  const invoice = join(dir, '差旅发票.pdf')
  await writeFile(invoice, Buffer.alloc(0))
  await vi.waitFor(() => {
    expect(seen).toHaveLength(1)
  }, { timeout: 2_000 })
  expect(seen[0]?.name).toBe('差旅发票.pdf')
  expect(seen[0]?.category).toBe('财务票据')
  expect(seen[0]?.iconDip).toEqual({ x: 420, y: 180 })
})

it('handles rapid enable/disable toggles without duplicating discoveries and isolates callback errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-watch-race-'))
  const seen: string[] = []
  let throwOnce = true
  const watcher = new DesktopFileWatcher({
    watchDir: dir,
    settleMs: 30,
    reconcileMs: 60,
    locateIconDip: async () => undefined,
    onFileDiscovered: (payload) => {
      seen.push(payload.name)
      if (throwOnce) {
        throwOnce = false
        throw new Error('simulated callback failure')
      }
    },
  })
  cleanups.push(async () => {
    watcher.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  // Rapidly toggle before baseline capture settles.
  const firstEnable = watcher.setEnabled(true)
  await watcher.setEnabled(false)
  await firstEnable
  await watcher.setEnabled(true)

  await writeFile(join(dir, '会议纪要.txt'), '会议纪要内容', 'utf8')
  await vi.waitFor(() => {
    expect(seen).toHaveLength(1)
  }, { timeout: 2_000 })
  await new Promise(resolve => setTimeout(resolve, 140))
  expect(seen).toEqual(['会议纪要.txt'])
})

it('parses OneDrive-redirected Windows User Shell Folders Desktop path and serializes burst icon lookups', async () => {
  const regOut = [
    '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders',
    '    Desktop    REG_EXPAND_SZ    %USERPROFILE%\\OneDrive\\Desktop',
    '',
  ].join('\r\n')
  const parsed = parseWindowsUserShellDesktopOutput(regOut, { USERPROFILE: 'C:\\Users\\Alice' })
  expect(parsed).toMatch(/Users[\\/]Alice[\\/]OneDrive[\\/]Desktop$/u)
  expect(parseWindowsUserShellDesktopOutput('    Desktop    REG_EXPAND_SZ    %MISSING_VAR%\\Desktop', {})).toBeUndefined()

  const dir = await mkdtemp(join(tmpdir(), 'avenlo-watch-burst-'))
  let activeLocates = 0
  let maxConcurrentLocates = 0
  const seen: string[] = []
  const watcher = new DesktopFileWatcher({
    watchDir: dir,
    settleMs: 25,
    reconcileMs: 60,
    locateIconDip: async (_name) => {
      activeLocates += 1
      maxConcurrentLocates = Math.max(maxConcurrentLocates, activeLocates)
      await new Promise(resolve => setTimeout(resolve, 40))
      activeLocates -= 1
      return { x: 100, y: 200 }
    },
    onFileDiscovered: (payload) => { seen.push(payload.name) },
  })
  cleanups.push(async () => {
    watcher.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  await watcher.setEnabled(true)
  await Promise.all([
    writeFile(join(dir, 'doc-1.txt'), 'first', 'utf8'),
    writeFile(join(dir, 'doc-2.txt'), 'second', 'utf8'),
    writeFile(join(dir, 'doc-3.txt'), 'third', 'utf8'),
    writeFile(join(dir, '~$lock.docx'), 'office-lock', 'utf8'),
  ])
  await vi.waitFor(() => {
    expect(seen).toHaveLength(3)
  }, { timeout: 3_000 })
  expect(maxConcurrentLocates).toBe(1)
  expect(seen).not.toContain('~$lock.docx')
})

it('applies saved organizeRules: skips excluded patterns without icon locate and applies keyword/extension category overrides dynamically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-watch-rules-'))
  const seen: DesktopDiscoveryPayload[] = []
  const located: string[] = []
  let activeRules: {
    excludePatterns?: string[]
    extensionOverrides?: Record<string, string>
    keywordOverrides?: Array<{ keyword: string; category: string }>
  } = {
    excludePatterns: ['*.log', 'secret-*'],
    extensionOverrides: { '.txt': '随手记' },
    keywordOverrides: [{ keyword: '周报', category: '汇报材料' }],
  }

  const watcher = new DesktopFileWatcher({
    watchDir: dir,
    settleMs: 30,
    reconcileMs: 60,
    getOrganizeRules: () => activeRules,
    locateIconDip: async (name) => {
      located.push(name)
      return { x: 88, y: 99 }
    },
    onFileDiscovered: (payload) => { seen.push(payload) },
  })
  cleanups.push(async () => {
    watcher.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  await watcher.setEnabled(true)

  // Excluded files must never trigger icon locate or discovery bubble.
  await writeFile(join(dir, 'debug.log'), 'trace line', 'utf8')
  await writeFile(join(dir, 'secret-plan.txt'), 'top secret', 'utf8')
  await new Promise(resolve => setTimeout(resolve, 120))
  expect(seen).toHaveLength(0)
  expect(located).toEqual([])

  // Extension override beats built-in empty-doc rule and omits conflicting built-in quip.
  await writeFile(join(dir, 'blank-note.txt'), '', 'utf8')
  // Keyword override takes precedence over extension override.
  await writeFile(join(dir, '2026周报.txt'), '本周完成事项', 'utf8')

  await vi.waitFor(() => {
    expect(seen).toHaveLength(2)
  }, { timeout: 2_000 })

  const blankNote = seen.find(item => item.name === 'blank-note.txt')
  expect(blankNote?.category).toBe('随手记')
  expect(blankNote?.reason).toContain('自定义扩展名规则')
  expect(blankNote?.quip).toBeUndefined()

  const weeklyReport = seen.find(item => item.name === '2026周报.txt')
  expect(weeklyReport?.category).toBe('汇报材料')
  expect(weeklyReport?.reason).toContain('自定义关键词规则')
  expect(weeklyReport?.quip).toBeUndefined()

  // Updating rules dynamically takes effect for subsequent discoveries without restarting watcher.
  activeRules = {
    excludePatterns: ['*.bak'],
    extensionOverrides: { '.csv': '数据表' },
  }
  await writeFile(join(dir, 'skip-me.bak'), 'backup', 'utf8')
  await writeFile(join(dir, 'metrics.csv'), 'a,b\n1,2\n', 'utf8')

  await vi.waitFor(() => {
    expect(seen).toHaveLength(3)
  }, { timeout: 2_000 })
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(seen).toHaveLength(3)
  expect(seen[2]?.name).toBe('metrics.csv')
  expect(seen[2]?.category).toBe('数据表')
  expect(located).not.toContain('skip-me.bak')
})
