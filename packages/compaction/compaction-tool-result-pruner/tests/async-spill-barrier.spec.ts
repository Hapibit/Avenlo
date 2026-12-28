/**
 * Verification suite for cached `autoSpillRoot` / owned session directory checks,
 * flush-barriered bounded-concurrency async spills, external symlink safety,
 * clean mid-flight cancellation/disposal, and Contract 5 / NO_SPILL guarantees.
 */

import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import ToolResultPruner, { codePointLength, PRUNE_MARKER } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import {
  isNoSpillToolName,
  isUnsafeSpillPath,
  NO_SPILL_TOOL_PREFIXES,
  normalizeSpillDir,
} from '@deepseek-ai/dsh-compaction-tool-result-pruner/src/config.ts'
import {
  AutoSpillManager,
  cleanMatchedSpillLocator,
  compactSpillLocator,
  extractSpillLocators,
  spillToolOutputToDisk,
  type SpillDiagnostic,
} from '@deepseek-ai/dsh-compaction-tool-result-pruner/src/spill.ts'
import { createMessage, createToolResultMessage, createUserMessage, type ContentBlock, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

function listAutoSpillDirsIn(baseDir: string): string[] {
  return readdirSync(baseDir).filter(name => name.startsWith('dsh-tool-spill-'))
}

function appendToolTurn(
  session: Session,
  turn: number,
  toolName: string,
  callIdStr: string,
  text: string,
): void {
  const callId = brandString<ToolCallId>(callIdStr)
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `Turn ${turn}` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn,
    step: 1,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: toolName, arguments: '{}' }],
      source: { kind: 'model', provider: 'mock', model: 'mock' },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn, step: 1, callId, name: toolName, arguments: '{}' })
  session.append('tool/result', {
    turn,
    step: 1,
    message: createToolResultMessage({
      callId,
      content: [{ type: 'text', text }],
      isError: false,
    }),
  }, { surfaceOp: 'append' })
}

const activeContexts: Context[] = []
const activeManagers: AutoSpillManager[] = []
const activeTempDirs: string[] = []

function createIsolatedBaseDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-async-barrier-suite-'))
  activeTempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeManagers.length > 0) {
    const manager = activeManagers.pop()
    if (manager !== undefined) {
      manager.dispose()
      await manager.flush()
    }
  }
  while (activeContexts.length > 0) {
    await activeContexts.pop()?.fiber.dispose()
  }
  while (activeTempDirs.length > 0) {
    const dir = activeTempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  }
})

describe('AutoSpillManager cached autoSpillRoot & flush-barriered async spill', () => {
  it('completes 40 concurrent async spills with immediate lossless readFileSync after flush()', async () => {
    const baseDir = createIsolatedBaseDir()
    const diagnostics: SpillDiagnostic[] = []
    const manager = new AutoSpillManager({
      autoSpillBaseDir: baseDir,
      onError: d => diagnostics.push(d),
    })
    activeManagers.push(manager)

    const sessionId = 'async-batch-40-session'
    const records: Array<{ readonly path: string; readonly payload: string }> = []
    for (let i = 0; i < 40; i += 1) {
      const payload = `entry-${i}\n${'Mixed ASCII & 中文输出日志内容 '.repeat(260)}END-${i}`
      const info = manager.maybeSpillOriginalContent({
        sessionId,
        seq: SessionSeq(i + 1),
        blocks: [{ type: 'text', text: payload }],
        totalChars: payload.length,
        spillDir: 'auto',
        spillMinChars: 1024,
        toolName: 'bash',
      })
      expect(info?.path).toBeDefined()
      if (info?.path !== undefined) {
        records.push({ path: info.path, payload })
      }
    }

    expect(records).toHaveLength(40)
    // All 40 spills reuse a single cached session folder under one owned autoSpillRoot.
    const uniqueDirs = new Set(records.map(r => dirname(r.path)))
    expect(uniqueDirs.size).toBe(1)
    expect(listAutoSpillDirsIn(baseDir)).toHaveLength(1)

    await manager.flush(sessionId)

    for (const record of records) {
      expect(readFileSync(record.path, 'utf8')).toBe(record.payload)
    }
    expect(diagnostics).toEqual([])

    manager.cleanupSessionSpill(sessionId)
    await manager.flush(sessionId)
    expect(listAutoSpillDirsIn(baseDir)).toEqual([])
  })

  it('serializes concurrent overwrites to the same seq deterministically and enforces session byte cap', async () => {
    const baseDir = createIsolatedBaseDir()
    const diagnostics: SpillDiagnostic[] = []
    const manager = new AutoSpillManager({
      autoSpillBaseDir: baseDir,
      onError: d => diagnostics.push(d),
      maxSessionSpillBytes: 12_000,
    })
    activeManagers.push(manager)

    const sid = 'overwrite-and-cap-session'
    const v1 = `v1-${'A'.repeat(4500)}`
    const v2 = `v2-${'B'.repeat(4500)}`
    const v3 = `v3-${'C'.repeat(4500)}`

    const info1 = manager.maybeSpillOriginalContent({
      sessionId: sid,
      seq: SessionSeq(1),
      blocks: [{ type: 'text', text: v1 }],
      totalChars: v1.length,
      spillDir: 'auto',
      spillMinChars: 512,
      toolName: 'bash',
    })
    const info2 = manager.maybeSpillOriginalContent({
      sessionId: sid,
      seq: SessionSeq(1),
      blocks: [{ type: 'text', text: v2 }],
      totalChars: v2.length,
      spillDir: 'auto',
      spillMinChars: 512,
      toolName: 'bash',
    })
    const info3 = manager.maybeSpillOriginalContent({
      sessionId: sid,
      seq: SessionSeq(1),
      blocks: [{ type: 'text', text: v3 }],
      totalChars: v3.length,
      spillDir: 'auto',
      spillMinChars: 512,
      toolName: 'bash',
    })

    // Overwriting seq 1 keeps total session bytes ~4.5 KiB (not 13.5 KiB), so seq 2 fits under 12 KiB cap.
    const seq2Payload = `seq2-${'D'.repeat(4500)}`
    const seq2Info = manager.maybeSpillOriginalContent({
      sessionId: sid,
      seq: SessionSeq(2),
      blocks: [{ type: 'text', text: seq2Payload }],
      totalChars: seq2Payload.length,
      spillDir: 'auto',
      spillMinChars: 512,
      toolName: 'bash',
    })

    // seq 3 pushes total over 12_000 bytes and must return a cap-exceeded notice without writing to disk.
    const seq3Payload = `seq3-${'E'.repeat(4500)}`
    const seq3Info = manager.maybeSpillOriginalContent({
      sessionId: sid,
      seq: SessionSeq(3),
      blocks: [{ type: 'text', text: seq3Payload }],
      totalChars: seq3Payload.length,
      spillDir: 'auto',
      spillMinChars: 512,
      toolName: 'bash',
    })

    expect(info1?.path).toBeDefined()
    expect(info2?.path).toBe(info1?.path)
    expect(info3?.path).toBe(info1?.path)
    expect(seq2Info?.path).toBeDefined()
    expect(seq3Info?.path).toBeUndefined()
    expect(seq3Info?.locatorLine).toContain('spill cap and was NOT saved to disk')

    await manager.flush(sid)

    expect(info3?.path !== undefined ? readFileSync(info3.path, 'utf8') : '').toBe(v3)
    expect(seq2Info?.path !== undefined ? readFileSync(seq2Info.path, 'utf8') : '').toBe(seq2Payload)
    expect(diagnostics).toEqual([])
  })

  it('never caches external user-configured spillDir against symlink swaps', async () => {
    const tempBase = createIsolatedBaseDir()
    const externalDir = join(tempBase, 'ext-spill')
    const diagnostics: SpillDiagnostic[] = []
    const manager = new AutoSpillManager({
      autoSpillBaseDir: tempBase,
      onError: d => diagnostics.push(d),
    })
    activeManagers.push(manager)

    const payload1 = `first-${'X'.repeat(3000)}`
    const first = manager.maybeSpillOriginalContent({
      sessionId: 'ext-session',
      seq: SessionSeq(1),
      blocks: [{ type: 'text', text: payload1 }],
      totalChars: payload1.length,
      spillDir: externalDir,
      spillMinChars: 512,
      toolName: 'bash',
    })
    expect(first?.path).toBeDefined()
    await manager.flush('ext-session')
    expect(first?.path !== undefined ? readFileSync(first.path, 'utf8') : '').toBe(payload1)

    // Swap the previously-valid external spillDir with a symlink/junction pointing elsewhere.
    rmSync(externalDir, { recursive: true, force: true })
    const seedDir = mkdtempSync(join(tempBase, 'target-'))
    symlinkSync(seedDir, externalDir, process.platform === 'win32' ? 'junction' : 'dir')

    const payload2 = `second-${'Y'.repeat(3000)}`
    const second = manager.maybeSpillOriginalContent({
      sessionId: 'ext-session',
      seq: SessionSeq(2),
      blocks: [{ type: 'text', text: payload2 }],
      totalChars: payload2.length,
      spillDir: externalDir,
      spillMinChars: 512,
      toolName: 'bash',
    })
    expect(second).toBeUndefined()
    expect(diagnostics.some(d => d.operation === 'spill-write' && d.message.includes('symbolic link'))).toBe(true)
    expect(readdirSync(seedDir)).toEqual([])
  })

  it('drains and removes directories cleanly when cleanupSessionSpill or dispose interrupts in-flight async spills', async () => {
    const baseDir = createIsolatedBaseDir()
    const diagnostics: SpillDiagnostic[] = []
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      // 1. Mid-flight cleanupSessionSpill(sid) without pre-flushing.
      const managerA = new AutoSpillManager({
        autoSpillBaseDir: baseDir,
        onError: d => diagnostics.push(d),
      })
      activeManagers.push(managerA)
      const sidA = 'interrupt-cleanup-session'
      let capturedDirA: string | undefined
      for (let i = 0; i < 40; i += 1) {
        const payload = `cancel-a-${i}-${'K'.repeat(8000)}`
        const info = managerA.maybeSpillOriginalContent({
          sessionId: sidA,
          seq: SessionSeq(i + 1),
          blocks: [{ type: 'text', text: payload }],
          totalChars: payload.length,
          spillDir: 'auto',
          spillMinChars: 512,
          toolName: 'bash',
        })
        if (info?.path !== undefined && capturedDirA === undefined) {
          capturedDirA = dirname(info.path)
        }
      }
      managerA.cleanupSessionSpill(sidA)
      await managerA.flush(sidA)
      expect(capturedDirA).toBeDefined()
      expect(capturedDirA !== undefined ? existsSync(capturedDirA) : true).toBe(false)
      expect(listAutoSpillDirsIn(baseDir)).toEqual([])

      // 2. Mid-flight dispose() across 2 active sessions without pre-flushing.
      const managerB = new AutoSpillManager({
        autoSpillBaseDir: baseDir,
        onError: d => diagnostics.push(d),
      })
      activeManagers.push(managerB)
      for (const sid of ['interrupt-dispose-1', 'interrupt-dispose-2']) {
        for (let i = 0; i < 20; i += 1) {
          const payload = `cancel-b-${sid}-${i}-${'M'.repeat(8000)}`
          managerB.maybeSpillOriginalContent({
            sessionId: sid,
            seq: SessionSeq(i + 1),
            blocks: [{ type: 'text', text: payload }],
            totalChars: payload.length,
            spillDir: 'auto',
            spillMinChars: 512,
            toolName: 'bash',
          })
        }
      }
      managerB.dispose()
      await managerB.flush()

      expect(diagnostics).toEqual([])
      expect(unhandled).toEqual([])
      expect(listAutoSpillDirsIn(baseDir)).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('keeps NO_SPILL_TOOL_PREFIXES strictly RAM-only, pruneContent zero-spill, and pruneSession immediately readable', async () => {
    const baseDir = createIsolatedBaseDir()
    const manager = new AutoSpillManager({ autoSpillBaseDir: baseDir })
    activeManagers.push(manager)

    const secretPayload = 'SECRET_SENSITIVE_SCREEN_CAPTURE_'.repeat(200)
    for (const prefix of NO_SPILL_TOOL_PREFIXES) {
      const blocked = manager.maybeSpillOriginalContent({
        sessionId: 'privacy-session',
        seq: SessionSeq(1),
        blocks: [{ type: 'text', text: secretPayload }],
        totalChars: secretPayload.length,
        spillDir: 'auto',
        spillMinChars: 512,
        toolName: `${prefix}capture`,
      })
      expect(blocked).toBeUndefined()
    }
    expect(manager.maybeSpillOriginalContent({
      sessionId: 'privacy-session',
      seq: SessionSeq(2),
      blocks: [{ type: 'text', text: secretPayload }],
      totalChars: secretPayload.length,
      spillDir: 'auto',
      spillMinChars: 512,
      toolName: undefined,
    })).toBeUndefined()
    await manager.flush()
    expect(listAutoSpillDirsIn(baseDir)).toEqual([])

    const prunerSpillDir = join(baseDir, 'pruner-sync-spill')
    const ctx = new Context()
    activeContexts.push(ctx)
    new MemorySessionDataService(ctx)
    new SessionProjectionRegistry(ctx)
    new TokenMeter(ctx)
    const pruner = new ToolResultPruner(ctx, {
      thresholdChars: 2048,
      headChars: 512,
      tailChars: 512,
      spillDir: prunerSpillDir,
      spillMinChars: 1024,
    })

    // Contract 5: pruneContent() is synchronous, zero-spill, and preserves exact 39-char PRUNE_MARKER.
    expect(codePointLength(PRUNE_MARKER)).toBe(39)
    const rawBlocks: ContentBlock[] = [{ type: 'text', text: 'Z'.repeat(4000) }]
    const shortened = pruner.pruneContent(rawBlocks, { thresholdChars: 120, headChars: 20, tailChars: 20 })
    expect(shortened).toEqual([{ type: 'text', text: `${'Z'.repeat(20)}${PRUNE_MARKER}${'Z'.repeat(20)}` }])
    expect(existsSync(prunerSpillDir)).toBe(false)

    // Synchronous pruneSession() immediately yields readable spill files on disk (zero ENOENT).
    const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>('sync-prune-readable') })
    const payloads: Array<{ readonly callId: string; readonly text: string }> = []
    for (let i = 0; i < 6; i += 1) {
      const text = `turn-${i}-payload\n${'output-line-'.repeat(400)}tail-${i}`
      const callId = `sync-call-${i}`
      payloads.push({ callId, text })
      appendToolTurn(session, i + 1, 'bash', callId, text)
    }

    const outcome = pruner.pruneSession(session)
    expect(outcome.pruned).toHaveLength(6)
    for (const item of payloads) {
      const entry = outcome.pruned.find(p => p.callId === brandString<ToolCallId>(item.callId))
      expect(entry?.spillPath).toBeDefined()
      expect(entry?.spillPath !== undefined ? readFileSync(entry.spillPath, 'utf8') : '').toBe(item.text)
    }

    ctx.emit('session/disposed', session)
    await ctx.fiber.dispose()
    activeContexts.pop()
  })

  it('handles adversarial ReDoS and quadratic spill-locator inputs in < 50 ms', () => {
    const adversarialParens = `Full tool output saved at: a${')'.repeat(30_000)}`
    const startParens = performance.now()
    const cleanedParens = cleanMatchedSpillLocator(adversarialParens)
    const extractedParens = extractSpillLocators([{ type: 'text', text: adversarialParens }])
    const elapsedParens = performance.now() - startParens
    expect(cleanedParens).toBe('Full tool output saved at: a')
    expect(extractedParens).toEqual(['Full tool output saved at: a'])
    expect(elapsedParens).toBeLessThan(50)

    const adversarialSpaces = `Full tool output saved at: ${' '.repeat(50_000)}x`
    const startSpaces = performance.now()
    const compactedSpaces = compactSpillLocator(adversarialSpaces)
    const extractedSpaces = extractSpillLocators([{ type: 'text', text: adversarialSpaces }])
    const elapsedSpaces = performance.now() - startSpaces
    expect(compactedSpaces).toBe(adversarialSpaces)
    expect(extractedSpaces.length).toBe(1)
    expect(elapsedSpaces).toBeLessThan(50)

    const adversarialCap = `[Original output (${' '.repeat(50_000)}x`
    const startCap = performance.now()
    expect(compactSpillLocator(adversarialCap)).toBe(adversarialCap)
    expect(performance.now() - startCap).toBeLessThan(50)

    // Functional parity on normal spill locator formats.
    expect(compactSpillLocator(
      'Full tool output saved at: /tmp/seq-1.txt (42 lines, 1234 bytes; use `read` with offset/limit).',
    )).toBe('Full tool output saved at: /tmp/seq-1.txt')
    expect(compactSpillLocator(
      'Full grep result stored at: /tmp/grep.txt. Use read tool to inspect.',
    )).toBe('Full grep result stored at: /tmp/grep.txt')
    expect(compactSpillLocator(
      '[Original output (3.00 MiB) exceeded 2.00 MiB spill cap and was NOT saved to disk; head/tail excerpts retained below]',
    )).toBe('[Original output (3.00 MiB) exceeded 2.00 MiB spill cap; NOT saved to disk]')
  })

  it('rejects Windows NT/Win32 device prefixes, UNC/SMB shares, and NUL bytes across all spill entrypoints', () => {
    const baseDir = createIsolatedBaseDir()
    const diagnostics: SpillDiagnostic[] = []
    const manager = new AutoSpillManager({
      autoSpillBaseDir: baseDir,
      onError: d => diagnostics.push(d),
    })
    activeManagers.push(manager)

    const unsafePaths = [
      '\\\\?\\C:\\temp',
      '\\\\.\\C:\\temp',
      '\\??\\C:\\temp',
      '/??/C:/temp',
      '\\\\server\\share\\spill',
      'C:\\temp\\a\0b',
    ] as const

    for (const badPath of unsafePaths) {
      expect(isUnsafeSpillPath(badPath)).toBe(true)
      expect(() => normalizeSpillDir(badPath, 'TestConfig')).toThrow(/unsafe spill path/i)
      expect(() => spillToolOutputToDisk(
        badPath,
        'unsafe-session',
        SessionSeq(1),
        [{ type: 'text', text: 'payload' }],
      )).toThrow(/unsafe spill path/i)
      expect(() => new AutoSpillManager({ autoSpillBaseDir: badPath })).toThrow(/unsafe spill path/i)

      const beforeCount = diagnostics.length
      const managed = manager.maybeSpillOriginalContent({
        sessionId: 'unsafe-session',
        seq: SessionSeq(1),
        blocks: [{ type: 'text', text: 'X'.repeat(2048) }],
        totalChars: 2048,
        spillDir: badPath,
        spillMinChars: 512,
        toolName: 'bash',
      })
      expect(managed).toBeUndefined()
      expect(diagnostics.length).toBe(beforeCount + 1)
      expect(diagnostics.at(-1)?.message).toContain('unsafe spill path')
    }
  })

  it('blocks NO_SPILL_TOOL_PREFIXES case-insensitively including AVENLO_OBSERVE_SCREENSHOT', async () => {
    const baseDir = createIsolatedBaseDir()
    const manager = new AutoSpillManager({ autoSpillBaseDir: baseDir })
    activeManagers.push(manager)

    expect(isNoSpillToolName('AVENLO_OBSERVE_SCREENSHOT')).toBe(true)
    expect(isNoSpillToolName('Avenlo_Browser_Navigate')).toBe(true)
    expect(isNoSpillToolName('  AVENLO_CUA_CLICK  ')).toBe(true)
    expect(isNoSpillToolName('AVENLO_READONLY_PTC')).toBe(true)

    const payload = 'SENSITIVE_SCREENSHOT_DATA_'.repeat(200)
    const blocked = manager.maybeSpillOriginalContent({
      sessionId: 'case-insensitive-privacy',
      seq: SessionSeq(1),
      blocks: [{ type: 'text', text: payload }],
      totalChars: payload.length,
      spillDir: 'auto',
      spillMinChars: 512,
      toolName: 'AVENLO_OBSERVE_SCREENSHOT',
    })
    expect(blocked).toBeUndefined()
    await manager.flush()
    expect(listAutoSpillDirsIn(baseDir)).toEqual([])
  })

  it('preserves byte-cap integrity without cap bypass or phantom quota when superseded overwrites fail', async () => {
    const baseDir = createIsolatedBaseDir()
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'

    // Scenario A: Cap-bypass prevention — committed 6 KiB file must NOT roll back to superseded 1 KiB queued write.
    const capDir = join(baseDir, 'cap-bypass-ext')
    const capBackup = join(baseDir, 'cap-bypass-ext-bak')
    const capDecoy = mkdtempSync(join(baseDir, 'cap-decoy-'))
    const capDiagnostics: SpillDiagnostic[] = []
    const capManager = new AutoSpillManager({
      autoSpillBaseDir: baseDir,
      maxSessionSpillBytes: 10_100,
      maxConcurrency: 1,
      onError: d => capDiagnostics.push(d),
    })
    activeManagers.push(capManager)

    const capSid = 'cap-bypass-session'
    const v1 = 'A'.repeat(6000)
    const v1Info = capManager.maybeSpillOriginalContent({
      sessionId: capSid,
      seq: SessionSeq(1),
      blocks: [{ type: 'text', text: v1 }],
      totalChars: v1.length,
      spillDir: capDir,
      spillMinChars: 100,
      toolName: 'bash',
    })
    expect(v1Info?.path).toBeDefined()
    await capManager.flush(capSid)
    expect(v1Info?.path !== undefined ? readFileSync(v1Info.path, 'utf8') : '').toBe(v1)

    // Occupy the single worker slot, enqueue v2 (1000B) then supersede it with v3 (8000B), and force v3 to fail.
    capManager.maybeSpillOriginalContent({
      sessionId: capSid,
      seq: SessionSeq(99),
      blocks: [{ type: 'text', text: 'B'.repeat(100) }],
      totalChars: 100,
      spillDir: capDir,
      spillMinChars: 50,
      toolName: 'bash',
    })
    capManager.maybeSpillOriginalContent({
      sessionId: capSid,
      seq: SessionSeq(1),
      blocks: [{ type: 'text', text: 'C'.repeat(1000) }],
      totalChars: 1000,
      spillDir: capDir,
      spillMinChars: 100,
      toolName: 'bash',
    })
    capManager.maybeSpillOriginalContent({
      sessionId: capSid,
      seq: SessionSeq(1),
      blocks: [{ type: 'text', text: 'D'.repeat(8000) }],
      totalChars: 8000,
      spillDir: capDir,
      spillMinChars: 100,
      toolName: 'bash',
    })
    renameSync(capDir, capBackup)
    symlinkSync(capDecoy, capDir, linkType)
    await capManager.flush(capSid)

    // Restore original directory with v1 still committed on disk.
    rmSync(capDir, { recursive: true, force: true })
    renameSync(capBackup, capDir)
    expect(capDiagnostics.some(d => d.operation === 'spill-write')).toBe(true)

    // Committed 6000B + 8000B > 10_100B cap -> MUST be rejected (no cap bypass).
    const rejectedOverCap = capManager.maybeSpillOriginalContent({
      sessionId: capSid,
      seq: SessionSeq(2),
      blocks: [{ type: 'text', text: 'E'.repeat(8000) }],
      totalChars: 8000,
      spillDir: capDir,
      spillMinChars: 100,
      toolName: 'bash',
    })
    expect(rejectedOverCap?.path).toBeUndefined()
    expect(rejectedOverCap?.locatorLine).toContain('spill cap and was NOT saved to disk')

    // Committed 6000B + 3500B <= 10_100B cap -> MUST succeed.
    const fitsUnderCapPayload = 'F'.repeat(3500)
    const fitsUnderCap = capManager.maybeSpillOriginalContent({
      sessionId: capSid,
      seq: SessionSeq(2),
      blocks: [{ type: 'text', text: fitsUnderCapPayload }],
      totalChars: fitsUnderCapPayload.length,
      spillDir: capDir,
      spillMinChars: 100,
      toolName: 'bash',
    })
    expect(fitsUnderCap?.path).toBeDefined()
    await capManager.flush(capSid)
    expect(fitsUnderCap?.path !== undefined ? readFileSync(fitsUnderCap.path, 'utf8') : '').toBe(fitsUnderCapPayload)

    // Scenario B: Phantom-quota prevention — failed overwrite of never-committed seq must roll back to 0 bytes.
    const phantomDir = join(baseDir, 'phantom-quota-ext')
    const phantomDecoy = mkdtempSync(join(baseDir, 'phantom-decoy-'))
    const phantomDiagnostics: SpillDiagnostic[] = []
    const phantomManager = new AutoSpillManager({
      autoSpillBaseDir: baseDir,
      maxSessionSpillBytes: 10_000,
      maxConcurrency: 1,
      onError: d => phantomDiagnostics.push(d),
    })
    activeManagers.push(phantomManager)

    const phantomSid = 'phantom-quota-session'
    phantomManager.maybeSpillOriginalContent({
      sessionId: phantomSid,
      seq: SessionSeq(1),
      blocks: [{ type: 'text', text: 'G'.repeat(6000) }],
      totalChars: 6000,
      spillDir: phantomDir,
      spillMinChars: 100,
      toolName: 'bash',
    })
    phantomManager.maybeSpillOriginalContent({
      sessionId: phantomSid,
      seq: SessionSeq(1),
      blocks: [{ type: 'text', text: 'H'.repeat(7000) }],
      totalChars: 7000,
      spillDir: phantomDir,
      spillMinChars: 100,
      toolName: 'bash',
    })
    rmSync(phantomDir, { recursive: true, force: true })
    symlinkSync(phantomDecoy, phantomDir, linkType)
    await phantomManager.flush(phantomSid)

    // Restore clean directory; 0 bytes were committed on disk, so 9000B must fit cleanly under 10_000B cap.
    rmSync(phantomDir, { recursive: true, force: true })
    expect(phantomDiagnostics.some(d => d.operation === 'spill-write')).toBe(true)

    const freshPayload = 'J'.repeat(9000)
    const freshInfo = phantomManager.maybeSpillOriginalContent({
      sessionId: phantomSid,
      seq: SessionSeq(2),
      blocks: [{ type: 'text', text: freshPayload }],
      totalChars: freshPayload.length,
      spillDir: phantomDir,
      spillMinChars: 100,
      toolName: 'bash',
    })
    expect(freshInfo?.path).toBeDefined()
    await phantomManager.flush(phantomSid)
    expect(freshInfo?.path !== undefined ? readFileSync(freshInfo.path, 'utf8') : '').toBe(freshPayload)
  })

  it('produces zero ENOENT when reusing a session immediately after cleanupSessionSpill', async () => {
    const baseDir = createIsolatedBaseDir()
    const diagnostics: SpillDiagnostic[] = []
    const manager = new AutoSpillManager({
      autoSpillBaseDir: baseDir,
      onError: d => diagnostics.push(d),
    })
    activeManagers.push(manager)

    const sid = 'immediate-reuse-session'
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < 20; i += 1) {
        const oldPayload = `old-r${round}-${i}-${'O'.repeat(4000)}`
        manager.maybeSpillOriginalContent({
          sessionId: sid,
          seq: SessionSeq(i + 1),
          blocks: [{ type: 'text', text: oldPayload }],
          totalChars: oldPayload.length,
          spillDir: 'auto',
          spillMinChars: 512,
          toolName: 'bash',
        })
      }

      // Cleanup in-flight writes and immediately enqueue fresh writes for the SAME session without pre-flushing.
      manager.cleanupSessionSpill(sid)

      const reused: Array<{ readonly path: string; readonly payload: string }> = []
      for (let i = 0; i < 20; i += 1) {
        const newPayload = `reused-r${round}-${i}-${'R'.repeat(4000)}`
        const info = manager.maybeSpillOriginalContent({
          sessionId: sid,
          seq: SessionSeq(i + 1),
          blocks: [{ type: 'text', text: newPayload }],
          totalChars: newPayload.length,
          spillDir: 'auto',
          spillMinChars: 512,
          toolName: 'bash',
        })
        expect(info?.path).toBeDefined()
        if (info?.path !== undefined) {
          reused.push({ path: info.path, payload: newPayload })
        }
      }

      await manager.flush(sid)
      expect(reused).toHaveLength(20)
      for (const item of reused) {
        expect(readFileSync(item.path, 'utf8')).toBe(item.payload)
      }
      expect(diagnostics).toEqual([])
    }
  })

  it('does not lose a concurrent new session spill during empty-root cleanup', async () => {
    const baseDir = createIsolatedBaseDir()
    const diagnostics: SpillDiagnostic[] = []
    const manager = new AutoSpillManager({
      autoSpillBaseDir: baseDir,
      onError: d => diagnostics.push(d),
    })
    activeManagers.push(manager)

    for (let round = 0; round < 6; round += 1) {
      const oldSid = `old-root-session-${round}`
      const newSid = `new-root-session-${round}`
      for (let i = 0; i < 8; i += 1) {
        const oldPayload = `old-root-${round}-${i}-${'X'.repeat(4000)}`
        manager.maybeSpillOriginalContent({
          sessionId: oldSid,
          seq: SessionSeq(i + 1),
          blocks: [{ type: 'text', text: oldPayload }],
          totalChars: oldPayload.length,
          spillDir: 'auto',
          spillMinChars: 512,
          toolName: 'bash',
        })
      }

      manager.cleanupSessionSpill(oldSid)
      if (round % 3 === 1) {
        await Promise.resolve()
      } else if (round % 3 === 2) {
        await new Promise<void>(resolveTimer => setTimeout(resolveTimer, 1))
      }

      const newPayload = `new-root-survives-${round}-${'N'.repeat(4000)}`
      const newInfo = manager.maybeSpillOriginalContent({
        sessionId: newSid,
        seq: SessionSeq(1),
        blocks: [{ type: 'text', text: newPayload }],
        totalChars: newPayload.length,
        spillDir: 'auto',
        spillMinChars: 512,
        toolName: 'bash',
      })
      expect(newInfo?.path).toBeDefined()

      await manager.flush()
      expect(newInfo?.path !== undefined ? existsSync(newInfo.path) : false).toBe(true)
      expect(newInfo?.path !== undefined ? readFileSync(newInfo.path, 'utf8') : '').toBe(newPayload)
      expect(diagnostics).toEqual([])

      manager.cleanupSessionSpill(newSid)
      await manager.flush()
      expect(listAutoSpillDirsIn(baseDir)).toEqual([])
    }
  })

  it('survives double cancel-and-reuse cycles without ENOENT or dangling locators', async () => {
    const baseDir = createIsolatedBaseDir()
    const diagnostics: SpillDiagnostic[] = []
    const manager = new AutoSpillManager({
      autoSpillBaseDir: baseDir,
      onError: d => diagnostics.push(d),
    })
    activeManagers.push(manager)

    const sid = 'double-cancel-reuse-session'
    for (let iter = 0; iter < 15; iter += 1) {
      const p1 = `iter-${iter}-p1-${'A'.repeat(4000)}`
      const p2 = `iter-${iter}-p2-${'B'.repeat(4000)}`
      const p3 = `iter-${iter}-p3-${'C'.repeat(4000)}`

      manager.maybeSpillOriginalContent({
        sessionId: sid,
        seq: SessionSeq(1),
        blocks: [{ type: 'text', text: p1 }],
        totalChars: p1.length,
        spillDir: 'auto',
        spillMinChars: 512,
        toolName: 'bash',
      })
      manager.cleanupSessionSpill(sid)

      manager.maybeSpillOriginalContent({
        sessionId: sid,
        seq: SessionSeq(2),
        blocks: [{ type: 'text', text: p2 }],
        totalChars: p2.length,
        spillDir: 'auto',
        spillMinChars: 512,
        toolName: 'bash',
      })
      manager.cleanupSessionSpill(sid)

      const info3 = manager.maybeSpillOriginalContent({
        sessionId: sid,
        seq: SessionSeq(3),
        blocks: [{ type: 'text', text: p3 }],
        totalChars: p3.length,
        spillDir: 'auto',
        spillMinChars: 512,
        toolName: 'bash',
      })
      expect(info3?.path).toBeDefined()

      await manager.flush(sid)
      expect(info3?.path !== undefined && existsSync(info3.path)).toBe(true)
      expect(info3?.path !== undefined ? readFileSync(info3.path, 'utf8') : '').toBe(p3)
      expect(diagnostics).toEqual([])
    }
  })

  it('prevents speculative-shrink over-cap writes on failed async overwrite and rejects blank autoSpillBaseDir', async () => {
    expect(() => new AutoSpillManager({ autoSpillBaseDir: '   ' })).toThrow(/non-empty/)

    const baseDir = createIsolatedBaseDir()
    const diagnostics: SpillDiagnostic[] = []
    const manager = new AutoSpillManager({
      autoSpillBaseDir: baseDir,
      maxSessionSpillBytes: 10_000,
      onError: d => diagnostics.push(d),
    })
    activeManagers.push(manager)

    const sid = 'shrink-cap-session'
    const big1 = 'X'.repeat(8_000)
    const info1 = manager.maybeSpillOriginalContent({
      sessionId: sid,
      seq: SessionSeq(1),
      blocks: [{ type: 'text', text: big1 }],
      totalChars: big1.length,
      spillDir: 'auto',
      spillMinChars: 50,
      toolName: 'bash',
    })
    expect(info1?.path).toBeDefined()
    await manager.flush(sid)

    const seq1Path = info1?.path ?? ''
    if (process.platform === 'win32') {
      chmodSync(seq1Path, 0o444)
    }
    try {
      const small1 = 'S'.repeat(100)
      manager.maybeSpillOriginalContent({
        sessionId: sid,
        seq: SessionSeq(1),
        blocks: [{ type: 'text', text: small1 }],
        totalChars: small1.length,
        spillDir: 'auto',
        spillMinChars: 50,
        toolName: 'bash',
      })

      // Before small1 commits, seq-1 still occupies 8,000 B on disk so a 9,500 B concurrent spill MUST hit the 10,000 B cap.
      const big2 = 'Y'.repeat(9_500)
      const info2 = manager.maybeSpillOriginalContent({
        sessionId: sid,
        seq: SessionSeq(2),
        blocks: [{ type: 'text', text: big2 }],
        totalChars: big2.length,
        spillDir: 'auto',
        spillMinChars: 50,
        toolName: 'bash',
      })
      expect(info2?.path).toBeUndefined()
      expect(info2?.locatorLine).toContain('spill cap')
      await manager.flush(sid)
    } finally {
      if (process.platform === 'win32' && existsSync(seq1Path)) {
        chmodSync(seq1Path, 0o666)
      }
    }

    // Once a shrink actually succeeds on disk, the reclaimed quota becomes available for subsequent writes.
    const smallCommitted = 'T'.repeat(100)
    const shrinkOk = manager.maybeSpillOriginalContent({
      sessionId: sid,
      seq: SessionSeq(1),
      blocks: [{ type: 'text', text: smallCommitted }],
      totalChars: smallCommitted.length,
      spillDir: 'auto',
      spillMinChars: 50,
      toolName: 'bash',
    })
    expect(shrinkOk?.path).toBeDefined()
    await manager.flush(sid)
    const afterShrink = 'Z'.repeat(9_500)
    const info3 = manager.maybeSpillOriginalContent({
      sessionId: sid,
      seq: SessionSeq(3),
      blocks: [{ type: 'text', text: afterShrink }],
      totalChars: afterShrink.length,
      spillDir: 'auto',
      spillMinChars: 50,
      toolName: 'bash',
    })
    expect(info3?.path).toBeDefined()
    await manager.flush(sid)
    expect(info3?.path !== undefined ? readFileSync(info3.path, 'utf8') : '').toBe(afterShrink)
  })
})
