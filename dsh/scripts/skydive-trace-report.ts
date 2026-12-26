/**
 * Summarize Skydive JSONL trace logs produced by `SkydiveTraceWriter`.
 *
 * Usage:
 *   pnpm exec tsx scripts/skydive-trace-report.ts [path/to/skydive-trace.jsonl]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SkydiveTraceEvent } from '../packages/avenlo/observation/src/skydive-trace.ts'

/** Aggregated latency and reliability metrics for a set of Skydive trace events. */
export interface SkydiveTraceSummary {
  readonly eventCount: number
  readonly traceCount: number
  readonly speechStoppedToFirstAck: PercentileStats
  readonly asrFinalToFirstAck: PercentileStats
  readonly modelStepLatency: PercentileStats
  readonly screenshotLatency: PercentileStats
  readonly initialFrameCount: number
  readonly initialFrameCaptureMs: PercentileStats
  readonly turns: number
  readonly succeededTurns: number
  readonly interruptedTurns: number
  readonly focusLostCount: number
  readonly fgSampleCount: number
  readonly fgChangedCount: number
  readonly unknownVerifyCount: number
  readonly unchangedVerifyCount: number
  readonly changedVerifyCount: number
  readonly modelCallsPerTurnMean: number
  readonly modelCallsPerTurnP50: number
}

/** Percentile summary in milliseconds. */
export interface PercentileStats {
  readonly n: number
  readonly p50: number | null
  readonly p95: number | null
  readonly max: number | null
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  const v = sorted[idx]
  return v === undefined ? null : Math.round(v * 10) / 10
}

function stats(values: readonly number[]): PercentileStats {
  if (values.length === 0) return { n: 0, p50: null, p95: null, max: null }
  const max = Math.max(...values)
  return { n: values.length, p50: percentile(values, 50), p95: percentile(values, 95), max: Math.round(max * 10) / 10 }
}

/** Parse newline-delimited JSONL text into typed trace events, skipping malformed lines. */
export function parseSkydiveTraceJsonl(text: string): SkydiveTraceEvent[] {
  const out: SkydiveTraceEvent[] = []
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (_parseError: unknown) {
      // Skip truncated trailing lines from an active writer.
      continue
    }
    if (typeof parsed === 'object' && parsed !== null) {
      const rec = parsed as Record<string, unknown>
      if (typeof rec.traceId === 'string' && typeof rec.stage === 'string' && typeof rec.ts === 'number') {
        out.push(parsed as SkydiveTraceEvent)
      }
    }
  }
  return out
}

/** Aggregate latency percentiles and outcome counts across trace events. */
export function summarizeSkydiveTraceEvents(events: readonly SkydiveTraceEvent[]): SkydiveTraceSummary {
  const byTrace = new Map<string, SkydiveTraceEvent[]>()
  for (const ev of events) {
    const list = byTrace.get(ev.traceId)
    if (list) list.push(ev)
    else byTrace.set(ev.traceId, [ev])
  }

  const speechToAck: number[] = []
  const asrToAck: number[] = []
  const modelLatencies: number[] = []
  const captureLatencies: number[] = []
  const initialFrameLatencies: number[] = []
  const modelCallsPerTurn: number[] = []
  let initialFrameCount = 0
  let turns = 0
  let succeededTurns = 0
  let interruptedTurns = 0
  let focusLostCount = 0
  let fgSampleCount = 0
  let fgChangedCount = 0
  let unknownVerifyCount = 0
  let unchangedVerifyCount = 0
  let changedVerifyCount = 0

  for (const list of byTrace.values()) {
    list.sort((a, b) => a.ts - b.ts)
    const speechStopped = list.find(e => e.stage === 'speech_stopped')
    const asrFinal = list.find(e => e.stage === 'asr_final')
    const firstAck = list.find(e => e.stage === 'input_ack')
    if (speechStopped && firstAck && firstAck.ts >= speechStopped.ts) {
      speechToAck.push(firstAck.ts - speechStopped.ts)
    }
    if (asrFinal && firstAck && firstAck.ts >= asrFinal.ts) {
      asrToAck.push(firstAck.ts - asrFinal.ts)
    }

    let pendingModelReq: number | undefined
    let modelCalls = 0
    let turnEnded = false
    let turnOutcome: SkydiveTraceEvent['outcome'] | undefined
    for (const ev of list) {
      if (typeof ev.captureMs === 'number' && Number.isFinite(ev.captureMs) && ev.captureMs >= 0) {
        captureLatencies.push(ev.captureMs)
      }
      if (ev.stage === 'model_request') {
        pendingModelReq = ev.ts
        modelCalls += 1
      } else if (ev.stage === 'model_first_token') {
        if (typeof ev.durationMs === 'number' && ev.durationMs >= 0) {
          modelLatencies.push(ev.durationMs)
        } else if (pendingModelReq !== undefined && ev.ts >= pendingModelReq) {
          modelLatencies.push(ev.ts - pendingModelReq)
        }
        pendingModelReq = undefined
      } else if (ev.stage === 'verify_result') {
        if (ev.action === 'initial_frame') {
          initialFrameCount += 1
          if (typeof ev.captureMs === 'number' && Number.isFinite(ev.captureMs) && ev.captureMs >= 0) {
            initialFrameLatencies.push(ev.captureMs)
          }
        }
        if (ev.verifyStatus === 'unknown') unknownVerifyCount += 1
        else if (ev.verifyStatus === 'unchanged') unchangedVerifyCount += 1
        else if (ev.verifyStatus === 'changed') changedVerifyCount += 1
      } else if (ev.stage === 'turn_end') {
        turnEnded = true
        if (ev.outcome !== undefined) turnOutcome = ev.outcome
      } else if (ev.stage === 'fg_after') {
        fgSampleCount += 1
        if (ev.fgChanged === true) fgChangedCount += 1
      }
      if (ev.outcome === 'focus_lost') focusLostCount += 1
    }

    if (turnEnded || modelCalls > 0 || firstAck !== undefined) {
      turns += 1
      modelCallsPerTurn.push(modelCalls)
      if (turnOutcome === 'succeeded') succeededTurns += 1
      if (turnOutcome === 'interrupted') interruptedTurns += 1
    }
  }

  const meanCalls = modelCallsPerTurn.length === 0
    ? 0
    : Math.round((modelCallsPerTurn.reduce((a, b) => a + b, 0) / modelCallsPerTurn.length) * 100) / 100

  return {
    eventCount: events.length,
    traceCount: byTrace.size,
    speechStoppedToFirstAck: stats(speechToAck),
    asrFinalToFirstAck: stats(asrToAck),
    modelStepLatency: stats(modelLatencies),
    screenshotLatency: stats(captureLatencies),
    initialFrameCount,
    initialFrameCaptureMs: stats(initialFrameLatencies),
    turns,
    succeededTurns,
    interruptedTurns,
    focusLostCount,
    fgSampleCount,
    fgChangedCount,
    unknownVerifyCount,
    unchangedVerifyCount,
    changedVerifyCount,
    modelCallsPerTurnMean: meanCalls,
    modelCallsPerTurnP50: percentile(modelCallsPerTurn, 50) ?? 0,
  }
}

function findLatestTraceFile(): string | undefined {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const dir = join(home, 'logs', 'skydive-trace')
  try {
    const candidates = readdirSync(dir)
      .filter(name => name.endsWith('.jsonl'))
      .map(name => ({ path: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    return candidates[0]?.path
  } catch {
    return undefined
  }
}

function fmt(s: PercentileStats): string {
  return `n=${s.n} p50=${s.p50 ?? '-'}ms p95=${s.p95 ?? '-'}ms max=${s.max ?? '-'}ms`
}

function main(): void {
  const arg = process.argv[2]
  if (arg === '--help' || arg === '-h') {
    console.log('Usage: tsx scripts/skydive-trace-report.ts [path/to/skydive-trace.jsonl]')
    return
  }
  const filePath = arg ? resolve(arg) : findLatestTraceFile()
  if (!filePath) {
    console.error('No Skydive trace JSONL file found. Pass a path or run Skydive first.')
    process.exitCode = 1
    return
  }
  const summary = summarizeSkydiveTraceEvents(parseSkydiveTraceJsonl(readFileSync(filePath, 'utf8')))
  console.log(`Skydive trace report: ${filePath}`)
  console.log(`events=${summary.eventCount} traces=${summary.traceCount} turns=${summary.turns}`)
  console.log(`speech_stopped -> first_ack : ${fmt(summary.speechStoppedToFirstAck)}`)
  console.log(`asr_final      -> first_ack : ${fmt(summary.asrFinalToFirstAck)}`)
  console.log(`model_step latency          : ${fmt(summary.modelStepLatency)}`)
  console.log(`screenshot latency          : ${fmt(summary.screenshotLatency)}`)
  console.log(`initial_frame latency       : ${fmt(summary.initialFrameCaptureMs)} (count=${summary.initialFrameCount})`)
  console.log(`outcomes: succeeded=${summary.succeededTurns} interrupted=${summary.interruptedTurns} focus_lost=${summary.focusLostCount}`)
  console.log(`verify  : changed=${summary.changedVerifyCount} unchanged=${summary.unchangedVerifyCount} unknown=${summary.unknownVerifyCount}`)
  console.log(`fg      : samples=${summary.fgSampleCount} changed=${summary.fgChangedCount}`)
  console.log(`model_calls/turn: mean=${summary.modelCallsPerTurnMean} p50=${summary.modelCallsPerTurnP50}`)
}

const isEntry = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isEntry) main()
