import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ObservationConsentManager } from '../src/consent.ts'
import { clampInt } from '../src/internal-utils.ts'
import { createWinComL1Connector } from '../src/l1-connectors.ts'
import { createDualLayerOcrService } from '../src/ocr-pipeline.ts'
import { ObservationUiRemote } from '../src/remote.ts'
import { createDesktopSkillStore } from '../src/skill-store.ts'
import { ObservationStateRegistry } from '../src/state.ts'
import type { DesktopSkillRecipe } from '../src/types.ts'
import { bgraToGrayscaleLuma, clampRoiBounds } from '../src/win32-fast-roi-diff.ts'

function sampleRecipe(id: string, name: string): DesktopSkillRecipe {
  return {
    id,
    name,
    description: 'Regression test recipe',
    parameters: ['target'],
    steps: [{
      stepIndex: 0,
      action: 'click',
      riskTier: 'R1',
      targetSelector: '{{target}}',
      coords: { x: 10, y: 20 },
    }],
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  }
}

function makeOwnerInvocation(ctx: Context): RemoteInvocation {
  const peerSig = new AbortController().signal
  const principal: Principal = { kind: 'owner' }
  return {
    request: { namespace: 'avenloObservation', method: 'watchCoDrive', args: {} },
    service: 'avenloObservationUi',
    peer: { id: 'p3-watch-peer' as PeerId, ctx, principal, interactions: 'none', signal: peerSig, dispose: async () => {} },
    signal: peerSig,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
}

function makeHangingWinRtProc(): {
  proc: ChildProcess
  shutdownSent: () => boolean
  requestSent: Promise<void>
} {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const emitter = new EventEmitter()
  let sawShutdown = false
  let resolveReq!: () => void
  const requestSent = new Promise<void>((resolve) => { resolveReq = resolve })
  const killSpy = vi.fn(() => {
    queueMicrotask(() => { emitter.emit('exit', 0, null) })
    return true
  })
  const proc: ChildProcess = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr, null, null] as [PassThrough, PassThrough, PassThrough, null, null],
    pid: 61_001,
    exitCode: null,
    signalCode: null,
    killed: false,
    connected: false,
    channel: null,
    spawnfile: 'powershell.exe',
    spawnargs: [],
    kill: killSpy,
    send: () => false,
    disconnect: () => {},
    unref: () => proc,
    ref: () => proc,
    [Symbol.dispose]: () => {},
  })
  stdin.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (text.includes('"recognize"')) resolveReq()
    if (text.includes('"shutdown"')) sawShutdown = true
  })
  queueMicrotask(() => { stdout.write('{"ready":true}\n') })
  return { proc, shutdownSent: () => sawShutdown, requestSent }
}

describe('Pass 3 observation root-cause fixes', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  it('keeps legacy R2 preview APIs returning null without dead backing maps', () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const consent = new ObservationConsentManager(ctx)
    cleanups.push(() => { consent.dispose() })
    const sid = SessionId('sess-p3-consent')

    expect(consent.getR2Preview(sid, 'any-token')).toBeNull()
    expect(consent.currentR2Preview(sid)).toBeNull()
    expect('r2Previews' in consent).toBe(false)
    expect('activeR2BySession' in consent).toBe(false)
    expect('r2SweepTimer' in consent).toBe(false)
  })

  it('does not orphan an in-flight OCR worker when hibernate/recycleIdle runs before dispose', async () => {
    const fake = makeHangingWinRtProc()
    const ocr = createDualLayerOcrService({
      platform: 'win32',
      layer1TimeoutMs: 10_000,
      idleTimeoutMs: 0,
      spawnWinRtWorker: () => fake.proc,
      layer2Recognize: async () => ({
        ok: true,
        fullText: 'fallback',
        lines: [],
      }),
    })

    const ac = new AbortController()
    const validPng = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const recognizePromise = ocr.recognizePng(validPng, ac.signal)
    await fake.requestSent

    // hibernate() calls recycleIdle(); must NOT clear active or shut down while pending > 0.
    ocr.hibernate()
    expect(fake.shutdownSent()).toBe(false)

    // dispose() must still see the active worker, send shutdown, and settle the in-flight request.
    ocr.dispose()
    expect(fake.shutdownSent()).toBe(true)
    const settled = await recognizePromise
    expect(settled.ok).toBe(true)
    expect(settled.fullText).toBe('fallback')
  })

  it('blocks multiline formula injection payloads and unsafe Windows output paths in WinCOM L1', async () => {
    const executed: string[] = []
    const connector = createWinComL1Connector({
      platform: 'win32',
      probeProgId: async () => 'Excel.Application',
      executeCom: async (input) => {
        executed.push(input.payload.operation)
        return { ok: true }
      },
    })
    const signal = new AbortController().signal

    for (const payload of [
      '+1\n|CMD',
      '-2\r\nHYPERLINK("http://x")',
      '@x\nWEBSERVICE("http://x")',
      '\u00a0+cmd|\'/C calc\'!A0',
      '\u000b+cmd|\'/C calc\'!A0',
      '\f@hyperlink("http://evil")',
      '\u2003+WEBSERVICE("http://evil")',
      '+EXEC("calc")',
      '-2+3+EVAL("x")',
      '\u200B=1+1',
      '\u200B=CMD|\'/C calc\'!A0',
      '＝1+1',
      '+1+1',
      '-1+1',
      '+A1+B1',
    ]) {
      await expect(connector.execute({
        connector: 'wincom',
        operation: 'set_cell_value',
        params: { app: 'excel', cell: 'A1', value: payload, r1Consented: true },
      }, signal)).rejects.toMatchObject({ code: 'INVALID_ACTION' })
    }

    const unsafePaths = [
      'C:relative.pdf',
      'report.pdf:ads',
      'C:\\Reports\\Q3.pdf:stream',
      '//server/share/evil.pdf',
      '\\/server/share/evil.pdf',
      '/\\server/share/evil.pdf',
      '\\??\\UNC\\attacker\\share\\out.pdf',
      '\\??\\GLOBALROOT\\Device\\LanmanRedirector\\attacker\\share\\x.pdf',
      'C:\\Reports\\report*.pdf',
      'C:\\Reports\\report?.pdf',
      'C:\\Reports\\report"x.pdf',
      'C:\\Reports\\report\t.pdf',
      'C:\\Reports\\',
      'relative\\out.pdf',
      '\\a.pdf',
      'C:\\Reports\\report.pdf.',
      'CON.pdf',
      'C:\\Reports\\NUL.pdf',
      'C:\\Reports\\COM1.pdf',
      'C:\\Reports\\LPT².pdf',
      'C:\\Reports\\conin$.pdf',
      'C:\\Reports\\conout$.pdf',
      'C:\\Reports\\aux .pdf',
    ]
    for (const outputPath of unsafePaths) {
      await expect(connector.execute({
        connector: 'wincom',
        operation: 'export_pdf',
        params: { app: 'excel', outputPath, r2Confirmed: true },
      }, signal)).rejects.toMatchObject({ code: 'INVALID_ACTION' })
    }

    expect(executed).toHaveLength(0)

    // Benign plain text starting with +, -, or @ (phones, bullet notes, handles) must NOT be falsely rejected.
    for (const benign of ['-42', '+12.5', '- item (note)', '+86 (010) 1234', '- Warning!', '@alice (eng)', '-100 (USD)']) {
      const ok = await connector.execute({
        connector: 'wincom',
        operation: 'set_cell_value',
        params: { app: 'excel', cell: 'B2', value: benign, r1Consented: true },
      }, signal)
      expect(ok.ok, benign).toBe(true)
    }

    const allowed = await connector.execute({
      connector: 'wincom',
      operation: 'export_pdf',
      params: { app: 'excel', outputPath: 'C:\\Reports\\Q3.pdf', r2Confirmed: true },
    }, signal)
    expect(allowed.ok).toBe(true)
    expect(executed.at(-1)).toBe('export_pdf')
  })

  it('keeps desktopTakeoverRequired latched fail-closed after the last watchCoDrive listener disconnects', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    const consent = new ObservationConsentManager(ctx, { canSkydiveAutoAuthorize: () => true })
    cleanups.push(() => { consent.dispose() })
    const states = new ObservationStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const remote = new ObservationUiRemote(ctx, consent, states, new AbortController().signal)
    const sid = SessionId('sess-p3-codrive-baseline')

    expect(remote.getActiveTakeoverLease(sid).required).toBe(false)

    const ownerRemote = ctx.extend({ invocation: makeOwnerInvocation(ctx) }).get('avenloObservationUi') ?? remote
    const streamCtrl = new AbortController()
    const iter = ownerRemote.watchCoDrive(streamCtrl.signal)[Symbol.asyncIterator]()
    const first = await iter.next()
    expect(first.done).toBe(false)
    expect(remote.getActiveTakeoverLease(sid)).toMatchObject({ required: true, listenersConnected: true })

    streamCtrl.abort()
    await iter.next().catch(() => ({ done: true, value: undefined }))
    expect(remote.getActiveTakeoverLease(sid)).toMatchObject({ required: true, listenersConnected: false })
    await expect(remote.waitCoDriveReady(sid, new AbortController().signal)).rejects.toThrow(/桌面接管/)
  })

  it('guards clampInt, clampRoiBounds, and bgraToGrayscaleLuma against NaN and Infinity', () => {
    expect(clampInt(Number.NaN, 10, 20)).toBe(10)
    expect(clampInt(Number.POSITIVE_INFINITY, 10, 20)).toBe(10)
    expect(clampInt(Number.NEGATIVE_INFINITY, -5, 5)).toBe(-5)

    const vBounds = { left: -1280, top: 0, width: 3200, height: 1080 }
    const clamped = clampRoiBounds(Number.NaN, Number.POSITIVE_INFINITY, Number.NaN, vBounds)
    expect(Number.isFinite(clamped.left)).toBe(true)
    expect(Number.isFinite(clamped.top)).toBe(true)
    expect(clamped.left).toBe(-1280)
    expect(clamped.top).toBe(0)
    expect(clamped.width).toBe(128)
    expect(clamped.height).toBe(128)

    const badVirtual = clampRoiBounds(100, 100, 64, {
      left: Number.NaN,
      top: Number.POSITIVE_INFINITY,
      width: Number.NaN,
      height: Number.NEGATIVE_INFINITY,
    })
    expect(badVirtual).toEqual({ left: 0, top: 0, width: 1, height: 1 })

    const buf = new Uint8Array(16)
    expect(bgraToGrayscaleLuma(buf, Number.NaN, 4).byteLength).toBe(0)
    expect(bgraToGrayscaleLuma(buf, 4, Number.POSITIVE_INFINITY).byteLength).toBe(0)
  })

  it('detects externally added and deleted skill files even when directory mtimeMs is unchanged', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'avenlo-skill-p3-'))
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }))
    const skillsDir = join(tempRoot, 'skills')
    const store = createDesktopSkillStore({ skillsDir })

    await store.saveSkill(sampleRecipe('alpha', 'Alpha'), true)
    expect((await store.listSkills()).map(item => item.id)).toEqual(['alpha'])

    const dirBefore = await stat(skillsDir)
    const externalPath = join(skillsDir, 'beta.json')
    await writeFile(externalPath, JSON.stringify(sampleRecipe('beta', 'Beta')), 'utf8')
    await utimes(skillsDir, dirBefore.atime, dirBefore.mtime)

    expect((await store.listSkills()).map(item => item.id)).toEqual(['alpha', 'beta'])

    await rm(externalPath)
    await utimes(skillsDir, dirBefore.atime, dirBefore.mtime)

    expect((await store.listSkills()).map(item => item.id)).toEqual(['alpha'])
  })
})
