/**
 * Streaming download writer and platform archive inspection/extraction helpers for NapCat provisioning.
 *
 * @module packages/avenlo/qq/src/napcat-archive-io.ts
 */

import { once } from 'node:events'
import { createWriteStream } from 'node:fs'
import { finished } from 'node:stream/promises'
import { escapePowerShell, NapCatInstallError } from './napcat-provisioner-helpers.ts'
import { errorMessageOf } from './qq-shared-utils.ts'

/** Command runner callback injected from `NapCatProvisioner`. */
export type RunExecFn = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
  maxBuffer?: number,
) => Promise<{ readonly error: Error | null; readonly stdout: string; readonly stderr: string }>

const PROGRESS_BYTE_STEP = 262_144
const PROGRESS_INTERVAL_MS = 1_000

/**
 * Stream download chunks to `destFile` while resetting the stall timer on every chunk.
 * Flushes partial bytes cleanly on error for HTTP 206 resume without deadlocking on closed/destroyed streams.
 * @param source - Incoming byte chunk async iterable.
 * @param destFile - Temporary destination file path.
 * @param total - Expected total archive size in bytes (0 when unknown).
 * @param initialBytes - Already written prefix bytes when resuming.
 * @param append - Whether to open the file in append mode for HTTP 206 resume.
 * @param resetStall - Callback resetting the inactivity stall timeout.
 * @param onProgress - Progress reporter invoked periodically and on completion.
 */
export async function streamToFileWithStallGuard(
  source: AsyncIterable<Buffer | Uint8Array>,
  destFile: string,
  total: number,
  initialBytes: number,
  append: boolean,
  resetStall: () => void,
  onProgress: (rx: number, total: number) => void,
): Promise<void> {
  const out = createWriteStream(destFile, { flags: append ? 'a' : 'w' })
  const streamState: { error: Error | null } = { error: null }
  const onWriteError = (err: Error): void => {
    streamState.error ??= err
  }
  out.on('error', onWriteError)
  let received = initialBytes
  let lastReportBytes = initialBytes
  let lastReportAt = Date.now()
  try {
    for await (const chunk of source) {
      if (streamState.error) throw streamState.error
      resetStall()
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      received += buf.length
      if (!out.write(buf)) await once(out, 'drain')
      const now = Date.now()
      if (received - lastReportBytes >= PROGRESS_BYTE_STEP || now - lastReportAt >= PROGRESS_INTERVAL_MS) {
        lastReportBytes = received
        lastReportAt = now
        onProgress(received, total)
      }
    }
    if (streamState.error) throw streamState.error
    out.end()
    await finished(out)
  } catch (err) {
    if (!out.closed && !out.destroyed) {
      const done = finished(out)
      if (!out.writableEnded) out.end()
      try {
        await done
      } catch (closeErr) {
        out.destroy()
        console.warn(`[avenlo-qq/napcat] download stream close warning: ${errorMessageOf(closeErr)}`)
      }
    }
    throw err
  } finally {
    if (out.closed || out.destroyed) out.off('error', onWriteError)
  }
  onProgress(received, total || received)
}

/**
 * Enumerate relative entry names inside a ZIP archive via `tar` or PowerShell `.NET ZipFile`.
 * @param runExec - Subprocess executor.
 * @param platform - Host platform identifier.
 * @param zipPath - Absolute path to the ZIP archive.
 * @returns Entry names or `null` when listing fails.
 */
export async function listZipEntries(runExec: RunExecFn, platform: string, zipPath: string): Promise<string[] | null> {
  const tar = platform === 'win32' ? 'tar.exe' : 'tar'
  const res = await runExec(tar, ['-tf', zipPath], 120_000, 64 * 1024 * 1024)
  if (!res.error) return res.stdout.split(/\r?\n/u).map(s => s.trim()).filter(Boolean)
  if (platform !== 'win32') return null
  const cmd = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem;"
    + ` $z=[System.IO.Compression.ZipFile]::OpenRead('${escapePowerShell(zipPath)}');`
    + ' try { $z.Entries | ForEach-Object { $_.FullName } } finally { $z.Dispose() }'
  const ps = await runExec(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
    120_000,
    64 * 1024 * 1024,
  )
  return ps.error ? null : ps.stdout.split(/\r?\n/u).map(s => s.trim()).filter(Boolean)
}

/**
 * Extract a pre-validated ZIP archive into `destDir` via `tar` or PowerShell `Expand-Archive`.
 * @param runExec - Subprocess executor.
 * @param platform - Host platform identifier.
 * @param zipPath - Absolute path to the ZIP archive.
 * @param destDir - Extraction target directory.
 */
export async function extractZip(runExec: RunExecFn, platform: string, zipPath: string, destDir: string): Promise<void> {
  const tar = platform === 'win32' ? 'tar.exe' : 'tar'
  const res = await runExec(tar, ['-xf', zipPath, '-C', destDir], 300_000)
  if (!res.error) return
  if (platform !== 'win32') throw new NapCatInstallError('tar 解压失败', { stage: 'extract', code: 'EXTRACT_FAILED', targetDir: destDir })
  const cmd = `$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath '${escapePowerShell(zipPath)}'`
    + ` -DestinationPath '${escapePowerShell(destDir)}' -Force`
  const ps = await runExec(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
    300_000,
  )
  if (ps.error) {
    throw new NapCatInstallError('解压失败：tar 与 PowerShell Expand-Archive 均失败', {
      stage: 'extract',
      code: 'EXTRACT_FAILED',
      targetDir: destDir,
    })
  }
}
