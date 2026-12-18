import { describe, expect, it } from 'vitest'
import { TODO_TEXT_MAX } from '@deepseek-ai/dsh-avenlo-pet/todo-constraints'
import { assertDesktopSender } from '../src/ipc.ts'
import {
  catalogPayload,
  parseR2ConfirmPayload,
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

  it('strips oversized or non-canonical R2 previewDataUrl payloads while preserving valid PNG URLs', () => {
    const validPng = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')}`
    expect(parseR2ConfirmPayload({
      token: 'tok-1',
      sessionId: 's-1',
      actionSummary: 'click',
      targetLabel: 'btn',
      previewDataUrl: validPng,
    })?.previewDataUrl).toBe(validPng)

    const hugePng = `data:image/png;base64,${'A'.repeat(2 * 1024 * 1024)}`
    expect(parseR2ConfirmPayload({
      token: 'tok-1',
      sessionId: 's-1',
      actionSummary: 'click',
      targetLabel: 'btn',
      previewDataUrl: hugePng,
    })?.previewDataUrl).toBeUndefined()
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
})
