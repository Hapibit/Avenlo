import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TODO_TEXT_MAX } from '@deepseek-ai/dsh-avenlo-pet/todo-constraints'
import { assertDesktopSender } from '../src/ipc.ts'
import {
  catalogPayload,
  todoText,
  validateDropFilesEvent,
} from '../src/pet-ipc-validators.ts'
import { createWin32ForegroundProbe } from '../src/pet-window-win32.ts'

describe('desktop IPC validators, sender guards, and Win32 handle coercion', () => {
  it('enforces TODO_TEXT_MAX and rejects control characters in todoText', () => {
    expect(todoText('a'.repeat(TODO_TEXT_MAX))).toHaveLength(TODO_TEXT_MAX)
    expect(() => todoText('a'.repeat(TODO_TEXT_MAX + 1))).toThrow('invalid pet todo text')
    expect(() => todoText('buy\x00milk')).toThrow('invalid pet todo text')
    expect(() => todoText('buy\x1b[31mmilk')).toThrow('invalid pet todo text')
    expect(() => todoText('line1\nline2')).toThrow('invalid pet todo text')
  })

  it('allows an exact 600KB inline image budget and rejects non-canonical base64 padding bits', () => {
    const exact600kB = Buffer.alloc(600 * 1024, 0x41).toString('base64')
    const ok = validateDropFilesEvent({
      paths: [],
      inlineImages: [{ name: 'exact.png', mime: 'image/png', dataBase64: exact600kB }],
    }, 1)
    expect(ok.inlineImages).toHaveLength(1)

    const overBudget = Buffer.alloc(600 * 1024 + 1, 0x41).toString('base64')
    expect(() => validateDropFilesEvent({
      paths: [],
      inlineImages: [{ name: 'over.png', mime: 'image/png', dataBase64: overBudget }],
    }, 1)).toThrow(TypeError)

    expect(() => validateDropFilesEvent({
      paths: [],
      inlineImages: [{ name: 'bad.png', mime: 'image/png', dataBase64: 'AR==' }],
    }, 1)).toThrow(TypeError)
  })

  it('requires scheduler.categories to be a plain record without getters', () => {
    const assets = [{ name: 'idle', role: 'idle' as const, mime: 'video/webm' as const, dataBase64: '', digest: '0'.repeat(64) }]
    expect(() => catalogPayload({
      actions: [{ name: 'idle', role: 'idle', pool: 'idle' }],
      scheduler: { top: { idle: 1, turn: 0, move: 0 }, categories: new Date() },
    }, assets)).toThrow('invalid pet scheduler categories')

    const withGetter = {}
    Object.defineProperty(withGetter, 'work', { get: () => 1, enumerable: true })
    expect(() => catalogPayload({
      actions: [{ name: 'idle', role: 'idle', pool: 'idle' }],
      scheduler: { top: { idle: 1, turn: 0, move: 0 }, categories: withGetter },
    }, assets)).toThrow('invalid pet scheduler categories')
  })

  it('rejects empty or malformed senderFrame URLs cleanly instead of throwing TypeError', () => {
    expect(() => { assertDesktopSender({ senderFrame: { url: '' } } as never, ['app']) }).toThrow('invalid sender frame URL')
    expect(() => { assertDesktopSender({ senderFrame: { url: 'not-a-url' } } as never, ['app']) }).toThrow('invalid sender frame URL')
  })

  it('recognizes matching Win32 self handles whether koffi.address returns bigint or number', () => {
    const makeProbe = (addr: bigint | number) => createWin32ForegroundProbe(
      {
        getForegroundWindow: () => ({ fake: true }),
        getWindowRect: (_h, buf) => { buf.set([0, 0, 100, 100]); return true },
        isZoomed: () => false,
        getWindowTextW: (_h, buf) => { buf.set([65]); return 1 },
        addressOf: () => addr,
      },
      p => ({ x: p.left, y: p.top, width: p.right - p.left, height: p.bottom - p.top }),
      () => 0x1234n,
    )
    expect(makeProbe(0x1234n)({} as never)?.isSelf).toBe(true)
    expect(makeProbe(0x1234)({} as never)?.isSelf).toBe(true)
    expect(makeProbe(0x5678)({} as never)?.isSelf).toBeUndefined()
  })

  it('hardens drop-files paths against device prefixes, UNC, reserved names, non-drive roots, symlinks, and type oracles', () => {
    const dir = mkdtempSync(join(tmpdir(), 'avenlo-drop-files-'))
    const realFile = join(dir, 'note.txt')
    writeFileSync(realFile, 'hello')
    const linkDir = join(dir, 'linked-parent')
    const fileLink = join(dir, 'note-link.txt')
    try {
      const accepted = validateDropFilesEvent({ paths: [realFile] }, 1)
      expect(accepted.paths).toHaveLength(1)
      expect(accepted.paths[0]?.toLowerCase()).toBe(resolve(realFile).toLowerCase())

      const rejectedPaths: string[] = [
        dir,
        join(dir, 'does-not-exist.txt'),
        '\\\\?\\C:\\Windows\\System32\\drivers\\etc\\hosts',
        `\\\\?\\${realFile}`,
        '\\\\.\\pipe\\test-pipe',
        '\\??\\C:\\Windows\\win.ini',
        '/??/C:/Windows/win.ini',
        '//?/C:/Windows/win.ini',
        '//./pipe/test-pipe',
        '\\\\server\\share\\file.txt',
        '//server/share/file.txt',
        join(dir, 'CON'),
        join(dir, 'PRN'),
        join(dir, 'AUX'),
        join(dir, 'NUL'),
        join(dir, 'COM1'),
        join(dir, 'COM9.txt'),
        join(dir, 'LPT1.log'),
        join(dir, 'lpt9'),
      ]
      if (process.platform === 'win32') {
        rejectedPaths.push('\\Windows\\System32\\cmd.exe', 'C:relative.txt')
      }

      let createdDirLink = true
      try {
        symlinkSync(dir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        createdDirLink = false
      }
      if (createdDirLink) rejectedPaths.push(join(linkDir, 'note.txt'))
      let createdFileLink = true
      try {
        symlinkSync(realFile, fileLink, 'file')
      } catch {
        createdFileLink = false
      }
      if (createdFileLink) rejectedPaths.push(fileLink)
      expect(createdDirLink || createdFileLink || process.platform !== 'win32').toBe(true)

      for (const badPath of rejectedPaths) {
        expect(() => validateDropFilesEvent({ paths: [badPath] }, 1), badPath)
          .toThrow(new TypeError('invalid pet drop-files path'))
      }

      // Real non-symlink local directories are allowed in 'ask' mode (matching main composer @folder drop),
      // while 'kb'/'organize' and symlinked/junctioned directories remain strictly rejected.
      const askDir = validateDropFilesEvent({ paths: [dir], mode: 'ask' }, 1)
      expect(askDir.paths).toHaveLength(1)
      expect(askDir.paths[0]?.toLowerCase()).toBe(resolve(dir).toLowerCase())
      expect(() => validateDropFilesEvent({ paths: [dir], mode: 'kb' }, 1))
        .toThrow(new TypeError('invalid pet drop-files path'))
      expect(() => validateDropFilesEvent({ paths: [dir], mode: 'organize' }, 1))
        .toThrow(new TypeError('invalid pet drop-files path'))
      if (createdDirLink) {
        expect(() => validateDropFilesEvent({ paths: [linkDir], mode: 'ask' }, 1))
          .toThrow(new TypeError('invalid pet drop-files path'))
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
