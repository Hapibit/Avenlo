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
