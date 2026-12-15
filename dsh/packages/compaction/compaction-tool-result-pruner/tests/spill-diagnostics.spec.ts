import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import {
  AutoSpillManager,
  spillToolOutputToDisk,
  spillToolOutputToDiskAsync,
  sweepStaleAutoSpillDirsAsync,
  type SpillDiagnostic,
} from '../src/spill.ts'

describe('spill diagnostics and async sweep', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('emits explicit error diagnostics when sync or async spill write fails instead of failing silently', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-spill-diag-'))
    tempDirs.push(root)
    const fileAsDir = join(root, 'not-a-directory')
    writeFileSync(fileAsDir, 'occupied')

    const syncDiagnostics: SpillDiagnostic[] = []
    const syncResult = spillToolOutputToDisk(
      fileAsDir,
      'sess-diag',
      SessionSeq(1),
      [{ type: 'text', text: 'payload to spill' }],
      diag => syncDiagnostics.push(diag),
    )
    expect(syncResult).toBeUndefined()
    expect(syncDiagnostics).toHaveLength(1)
    expect(syncDiagnostics[0]?.operation).toBe('spill-write')
    expect(syncDiagnostics[0]?.message.length).toBeGreaterThan(0)

    const asyncDiagnostics: SpillDiagnostic[] = []
    const asyncResult = await spillToolOutputToDiskAsync(
      fileAsDir,
      'sess-diag',
      SessionSeq(2),
      [{ type: 'text', text: 'payload to spill async' }],
      diag => asyncDiagnostics.push(diag),
    )
    expect(asyncResult).toBeUndefined()
    expect(asyncDiagnostics).toHaveLength(1)
    expect(asyncDiagnostics[0]?.operation).toBe('spill-write')

    // AutoSpillManager records diagnostics and logs warnings by default when no custom sink is provided.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const manager = new AutoSpillManager()
      const info = manager.maybeSpillOriginalContent({
        sessionId: 'sess-manager-diag',
        seq: SessionSeq(3),
        blocks: [{ type: 'text', text: 'X'.repeat(500) }],
        totalChars: 500,
        spillDir: fileAsDir,
        spillMinChars: 100,
        toolName: 'bash',
      })
      expect(info).toBeUndefined()
      expect(manager.getDiagnostics()).toHaveLength(1)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      manager.dispose()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('sweeps stale auto-spill dirs asynchronously and reports non-ENOENT directory errors', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'dsh-spill-async-sweep-'))
    tempDirs.push(baseDir)

    const staleDir = join(baseDir, 'dsh-tool-spill-old001')
    const activeDir = join(baseDir, 'dsh-tool-spill-act002')
    mkdirSync(staleDir, { recursive: true })
    mkdirSync(activeDir, { recursive: true })
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000)
    utimesSync(staleDir, oldTime, oldTime)
    utimesSync(activeDir, oldTime, oldTime)

    const removed = await sweepStaleAutoSpillDirsAsync(baseDir, 24 * 60 * 60 * 1000, activeDir)
    expect(removed).toBe(1)

    const fileAsBase = join(baseDir, 'not-a-dir')
    writeFileSync(fileAsBase, 'x')
    const sweepDiagnostics: SpillDiagnostic[] = []
    const failedCount = await sweepStaleAutoSpillDirsAsync(
      fileAsBase,
      24 * 60 * 60 * 1000,
      undefined,
      diag => sweepDiagnostics.push(diag),
    )
    expect(failedCount).toBe(0)
    expect(sweepDiagnostics).toHaveLength(1)
    expect(sweepDiagnostics[0]?.operation).toBe('sweep')
  })
})
