/**
 * Bounded O(1)-memory streaming slot-completion scanning for snapshotted protected files
 * in `@deepseek-ai/dsh-avenlo-practice`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/snapshot-slots
 */

import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import type { Context } from '@deepseek-ai/cordis'
import { debugPracticeFallback, isErrno } from './shared.ts'
import { inspectFileSlots } from './slots.ts'
import {
  advanceLexerAcrossLine,
  parseLineDirective,
  usesGoRawBackticks,
  usesRustLifetimes,
  type LexerMode,
} from './slots-lexer.ts'
import type { ProtectedSnapshotResult } from './snapshot.ts'
import type { PracticeVerifiedSlotSummary } from './types.ts'

const DEFAULT_MAX_VERIFIED_SLOT_FILES = 200
const DEFAULT_MAX_VERIFIED_SLOT_FILE_BYTES = 262_144
const DEFAULT_MAX_STREAM_SLOT_SCAN_BYTES = 16_777_216
const MAX_STREAM_SLOT_LINE_BYTES = 262_144
const BINARY_PROBE_HEADER_BYTES = 8192

/** Slot-completion summary returned by {@link collectVerifiedSlotSummaries}. */
export interface VerifiedSlotSummaryCollection {
  readonly slots: readonly PracticeVerifiedSlotSummary[]
  readonly remainingHumanSlotCount: number
  readonly unscannedProtectedFiles: number
  readonly allHumanSlotsCompleted: boolean
}

/** Optional bounds for {@link collectVerifiedSlotSummaries}. */
export interface CollectVerifiedSlotsOptions {
  readonly maxSlotFiles?: number
  readonly maxInlineBytes?: number
  readonly maxStreamScanBytes?: number
  readonly ctx?: Context
}

async function isBinaryHeaderOnDisk(sourcePath: string, ctx?: Context): Promise<boolean | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(sourcePath, 'r')
    const probe = Buffer.allocUnsafe(BINARY_PROBE_HEADER_BYTES)
    const { bytesRead } = await handle.read(probe, 0, BINARY_PROBE_HEADER_BYTES, 0)
    return probe.subarray(0, bytesRead).includes(0)
  } catch (error: unknown) {
    if (!isErrno(error, 'ENOENT')) {
      debugPracticeFallback(ctx, 'practice: binary header probe skipped (%s)', error)
    }
    return undefined
  } finally {
    if (handle !== undefined) await handle.close()
  }
}

type StreamSlotScanResult =
  | { readonly kind: 'binary' }
  | { readonly kind: 'unscanned' }
  | { readonly kind: 'scanned'; readonly summary: PracticeVerifiedSlotSummary }

async function scanStreamedProtectedSlots(
  sourcePath: string,
  relPath: string,
  fileSize: number,
  maxStreamScanBytes: number,
  ctx?: Context,
): Promise<StreamSlotScanResult> {
  if (fileSize > maxStreamScanBytes) {
    const isBin = await isBinaryHeaderOnDisk(sourcePath, ctx)
    return isBin === true ? { kind: 'binary' } : { kind: 'unscanned' }
  }

  const rawBackticks = usesGoRawBackticks('', relPath)
  const rustLifetimes = usesRustLifetimes(relPath)
  const lexState: { mode: LexerMode; readonly templateExprBraces: number[] } = {
    mode: 'normal',
    templateExprBraces: [],
  }
  const closedHumanSlots: Array<{ readonly id: string; readonly startLine: number; readonly endLine: number }> = []
  const aiSlotIds: string[] = []
  const malformed: string[] = []
  const todoLines: number[] = []
  let active: {
    readonly kind: 'human' | 'ai'
    readonly id: string
    readonly hasExplicitId: boolean
    readonly startLine: number
  } | undefined
  let autoId = 0
  let lineNumber = 0

  const processLine = (rawLine: string): void => {
    lineNumber += 1
    const line = rawLine.replace(/\r$/u, '')
    const canCarryDirective = advanceLexerAcrossLine(line, lexState, undefined, rawBackticks, rustLifetimes)
    if (!canCarryDirective) return
    const directive = parseLineDirective(line)
    if (directive === null) return
    if (directive.type === 'todo-human') {
      todoLines.push(lineNumber)
      return
    }
    const upperKind = directive.slotKind.toUpperCase()
    if (directive.edge === 'start') {
      if (active !== undefined) {
        malformed.push(
          directive.slotKind === 'human'
            ? `Nested AVENLO:${active.kind.toUpperCase()} / HUMAN-START at line ${String(lineNumber)}`
            : `Nested AVENLO:AI-START inside "${active.id}" at line ${String(lineNumber)}`,
        )
        return
      }
      autoId += 1
      active = {
        kind: directive.slotKind,
        id: directive.id ?? `${directive.slotKind}-${String(autoId)}`,
        hasExplicitId: directive.id !== undefined,
        startLine: lineNumber,
      }
      return
    }
    if (active === undefined || active.kind !== directive.slotKind) {
      malformed.push(`Unexpected AVENLO:${upperKind}-END at line ${String(lineNumber)}`)
      return
    }
    if (directive.id !== undefined && directive.id !== active.id) {
      const startLabel = active.hasExplicitId ? `"${active.id}"` : `auto "${active.id}"`
      malformed.push(
        `Mismatched AVENLO:${upperKind}-END id "${directive.id}" for ${startLabel} at line ${String(lineNumber)}`,
      )
      active = undefined
      return
    }
    if (directive.slotKind === 'human') {
      closedHumanSlots.push({ id: active.id, startLine: active.startLine, endLine: lineNumber })
    } else {
      aiSlotIds.push(active.id)
    }
    active = undefined
  }

  try {
    const decoder = new StringDecoder('utf8')
    let remainder = ''
    let sawBytes = false
    for await (const rawChunk of createReadStream(sourcePath)) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      if (chunk.includes(0)) return { kind: 'binary' }
      sawBytes = true
      remainder += decoder.write(chunk)
      let nlIndex = remainder.indexOf('\n')
      while (nlIndex !== -1) {
        processLine(remainder.slice(0, nlIndex))
        remainder = remainder.slice(nlIndex + 1)
        nlIndex = remainder.indexOf('\n')
      }
      if (Buffer.byteLength(remainder, 'utf8') > MAX_STREAM_SLOT_LINE_BYTES) {
        return { kind: 'unscanned' }
      }
    }
    remainder += decoder.end()
    if (remainder.length > 0 || !sawBytes) processLine(remainder)
  } catch (error: unknown) {
    if (!isErrno(error, 'ENOENT')) {
      debugPracticeFallback(ctx, 'practice: streamed slot scan failed (%s)', error)
    }
    return { kind: 'unscanned' }
  }

  if (active !== undefined) {
    malformed.push(`Unclosed AVENLO:${active.kind.toUpperCase()}-START "${active.id}" at line ${String(active.startLine)}`)
  }

  const uncoveredTodos: Array<{ readonly id: string; readonly startLine: number }> = []
  for (const todoLine of todoLines) {
    const covered = closedHumanSlots.some(slot => todoLine >= slot.startLine && todoLine <= slot.endLine)
    if (!covered) {
      uncoveredTodos.push({ id: `todo-human-${String(uncoveredTodos.length + 1)}`, startLine: todoLine })
    }
  }
  const mergedHuman = [
    ...closedHumanSlots.map(slot => ({ id: slot.id, startLine: slot.startLine })),
    ...uncoveredTodos,
  ].sort((a, b) => a.startLine - b.startLine)
  const remainingHumanSlotIds = mergedHuman.map(item => item.id)

  return {
    kind: 'scanned',
    summary: {
      filePath: relPath,
      hasMarkers: remainingHumanSlotIds.length > 0 || aiSlotIds.length > 0,
      remainingHumanSlotIds,
      aiSlotIds,
      malformed,
    },
  }
}

/**
 * Inspect snapshotted protected files for remaining human collaboration slots (`TODO(human)` / `AVENLO:HUMAN-*`).
 * Uses in-memory inspection for small buffered files, bounded O(1)-memory streaming line scans for larger or
 * disk-backed files, and fails closed (`allHumanSlotsCompleted: false`) whenever any non-binary protected file
 * could not be inspected.
 * @param before - Baseline snapshot of protected files.
 * @param options - Optional file-count and byte-size scan bounds.
 * @returns Per-file slot summaries, remaining slot count, unscanned count, and fail-closed completion flag.
 */
export async function collectVerifiedSlotSummaries(
  before: ProtectedSnapshotResult,
  options: CollectVerifiedSlotsOptions = {},
): Promise<VerifiedSlotSummaryCollection> {
  const maxSlotFiles = options.maxSlotFiles ?? DEFAULT_MAX_VERIFIED_SLOT_FILES
  const maxInlineBytes = options.maxInlineBytes ?? DEFAULT_MAX_VERIFIED_SLOT_FILE_BYTES
  const maxStreamScanBytes = options.maxStreamScanBytes ?? DEFAULT_MAX_STREAM_SLOT_SCAN_BYTES

  const slots: PracticeVerifiedSlotSummary[] = []
  let remainingHumanSlotCount = 0
  let unscannedProtectedFiles = 0
  let hasMalformed = false

  const sortedPaths = [...before.entries.keys()].sort((a, b) => a.localeCompare(b))
  for (const relPath of sortedPaths) {
    const entry = before.entries.get(relPath)
    if (entry === undefined) continue
    if (entry.bytes !== undefined && entry.bytes.includes(0)) continue

    if (slots.length >= maxSlotFiles) {
      if (entry.bytes !== undefined) {
        unscannedProtectedFiles += 1
      } else {
        const isBin = await isBinaryHeaderOnDisk(entry.backupPath ?? entry.absPath, options.ctx)
        if (isBin !== true) unscannedProtectedFiles += 1
      }
      continue
    }

    if (entry.bytes !== undefined && entry.bytes.byteLength <= maxInlineBytes) {
      const inspection = inspectFileSlots(entry.bytes.toString('utf8'), { filePath: relPath })
      const remainingHumanSlotIds = inspection.humanSlots.map(slot => slot.id)
      remainingHumanSlotCount += remainingHumanSlotIds.length
      if (inspection.malformed.length > 0) hasMalformed = true
      slots.push({
        filePath: relPath,
        hasMarkers: inspection.hasMarkers,
        remainingHumanSlotIds,
        aiSlotIds: inspection.aiSlots.map(slot => slot.id),
        malformed: inspection.malformed,
      })
      continue
    }

    const sourcePath = entry.backupPath ?? entry.absPath
    const streamed = await scanStreamedProtectedSlots(sourcePath, relPath, entry.size, maxStreamScanBytes, options.ctx)
    if (streamed.kind === 'binary') continue
    if (streamed.kind === 'unscanned') {
      unscannedProtectedFiles += 1
      continue
    }
    remainingHumanSlotCount += streamed.summary.remainingHumanSlotIds.length
    if (streamed.summary.malformed.length > 0) hasMalformed = true
    slots.push(streamed.summary)
  }

  return {
    slots,
    remainingHumanSlotCount,
    unscannedProtectedFiles,
    allHumanSlotsCompleted: remainingHumanSlotCount === 0 && !hasMalformed && unscannedProtectedFiles === 0,
  }
}
