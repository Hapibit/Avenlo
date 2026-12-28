import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SkydiveTraceWriter, type SkydiveTraceEvent } from '../src/skydive-trace.ts'
import { parseSkydiveTraceJsonl, summarizeSkydiveTraceEvents } from '../../../../scripts/skydive-trace-report.ts'

describe('Skydive trace writer and report summary', () => {
  it('persists full untruncated traceIds as JSONL and summarizes latency/outcomes accurately', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skydive-trace-test-'))
    try {
      const logFile = join(dir, 'trace.jsonl')
      const debugSeen: SkydiveTraceEvent[] = []
      const writer = new SkydiveTraceWriter({
        filePath: () => logFile,
        onDebug: (ev) => { debugSeen.push(ev) },
      })
      const traceId = '11111111-2222-3333-4444-555555555555'
      writer.setActiveTraceId('session-1', traceId)
      expect(writer.getActiveTraceId('session-1')).toBe(traceId)

      const events: readonly SkydiveTraceEvent[] = [
        { traceId, sessionId: 'session-1', stage: 'speech_stopped', ts: 1000 },
        { traceId, sessionId: 'session-1', stage: 'asr_final', ts: 1450 },
        { traceId, sessionId: 'session-1', stage: 'route', ts: 1460, route: 'agent', reason: 'semantic' },
        { traceId, sessionId: 'session-1', stage: 'model_request', ts: 1500 },
        { traceId, sessionId: 'session-1', stage: 'model_first_token', ts: 2700, durationMs: 1200 },
        { traceId, sessionId: 'session-1', stage: 'input_ack', ts: 3100, captureMs: 210 },
        { traceId, sessionId: 'session-1', stage: 'verify_result', ts: 3250, verifyStatus: 'changed', captureMs: 15 },
        { traceId, sessionId: 'session-1', stage: 'turn_end', ts: 3300, outcome: 'succeeded' },
        { traceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', sessionId: 'session-1', stage: 'verify_result', ts: 4000, verifyStatus: 'unchanged' },
        { traceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', sessionId: 'session-1', stage: 'turn_end', ts: 4100, outcome: 'focus_lost' },
      ]
      for (const ev of events) writer.write(ev)
      await writer.flush()

      expect(debugSeen).toHaveLength(events.length)
      const raw = await readFile(logFile, 'utf8')
      const parsed = parseSkydiveTraceJsonl(`${raw}\n{truncated`)
      expect(parsed).toHaveLength(events.length)
      expect(parsed[0]?.traceId).toBe(traceId)

      const summary = summarizeSkydiveTraceEvents(parsed)
      expect(summary.traceCount).toBe(2)
      expect(summary.speechStoppedToFirstAck).toEqual({ n: 1, p50: 2100, p95: 2100, max: 2100 })
      expect(summary.asrFinalToFirstAck).toEqual({ n: 1, p50: 1650, p95: 1650, max: 1650 })
      expect(summary.modelStepLatency).toEqual({ n: 1, p50: 1200, p95: 1200, max: 1200 })
      expect(summary.screenshotLatency.n).toBe(2)
      expect(summary.succeededTurns).toBe(1)
      expect(summary.focusLostCount).toBe(1)
      expect(summary.changedVerifyCount).toBe(1)
      expect(summary.unchangedVerifyCount).toBe(1)
      expect(summary.modelCallsPerTurnP50).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('records one model_request/model_first_token pair per attemptId and computes modelCallsPerTurn=2', () => {
    const recorded: SkydiveTraceEvent[] = []
    const writer = new SkydiveTraceWriter({
      filePath: () => join(tmpdir(), 'skydive-trace-noop.jsonl'),
      onDebug: (ev) => { recorded.push(ev) },
    })
    writer.setActiveTraceId('session-2', 'trace-two-steps')
    writer.recordAssistantStream('session-2', { type: 'start', attemptId: 'att-1', turn: 1, time: 1000 })
    writer.recordAssistantStream('session-2', { type: 'chunk', attemptId: 'att-1', time: 1050, chunk: { type: 'text-delta', text: '' } })
    writer.recordAssistantStream('session-2', { type: 'chunk', attemptId: 'att-1', time: 1300, chunk: { type: 'text-delta', text: 'hi' } })
    writer.recordAssistantStream('session-2', { type: 'chunk', attemptId: 'att-1', time: 1400, chunk: { type: 'text-delta', text: '!' } })
    writer.recordAssistantStream('session-2', { type: 'end', attemptId: 'att-1' })
    writer.recordAssistantStream('session-2', { type: 'start', attemptId: 'att-2', turn: 1, time: 2000 })
    writer.recordAssistantStream('session-2', {
      type: 'chunk', attemptId: 'att-2', time: 2500, chunk: { type: 'tool-call-delta', name: 'avenlo_observe_act' },
    })
    writer.recordAssistantStream('session-2', { type: 'end', attemptId: 'att-2' })

    expect(recorded.map(e => [e.stage, e.durationMs])).toEqual([
      ['model_request', undefined],
      ['model_first_token', 300],
      ['model_request', undefined],
      ['model_first_token', 500],
    ])
    const summary = summarizeSkydiveTraceEvents(recorded)
    expect(summary.modelCallsPerTurnMean).toBe(2)
    expect(summary.modelCallsPerTurnP50).toBe(2)
    expect(summary.modelStepLatency).toEqual({ n: 2, p50: 300, p95: 500, max: 500 })
  })

  it('preserves activeTraceBySession, turnOutcome across tools_done, and counts fg_after/fgChanged', () => {
    const writer = new SkydiveTraceWriter({ filePath: () => join(tmpdir(), 'skydive-trace-noop2.jsonl') })
    writer.setActiveTraceId('s-active', 'trace-main')
    writer.write({ traceId: 'trace-noise', sessionId: 's-active', stage: 'speech_stopped', ts: 200 })
    writer.write({ traceId: 'trace-greet', sessionId: 's-active', stage: 'route', route: 'agent', ts: 210 })
    expect(writer.getActiveTraceId('s-active')).toBe('trace-main')

    const summary = summarizeSkydiveTraceEvents([
      { traceId: 't1', sessionId: 's1', stage: 'fg_after', ts: 100, fgChanged: false },
      { traceId: 't1', sessionId: 's1', stage: 'fg_after', ts: 150, fgChanged: true },
      { traceId: 't1', sessionId: 's1', stage: 'turn_end', ts: 200, outcome: 'succeeded' },
      { traceId: 't1', sessionId: 's1', stage: 'turn_end', ts: 250 },
    ])
    expect(summary.succeededTurns).toBe(1)
    expect(summary.fgSampleCount).toBe(2)
    expect(summary.fgChangedCount).toBe(1)
  })

  it('does not populate activeTraceBySession when writing a local_reflex route event', () => {
    const writer = new SkydiveTraceWriter({ filePath: () => join(tmpdir(), 'skydive-trace-noop3.jsonl') })
    writer.write({ traceId: 'trace-reflex-only', sessionId: 's-reflex', stage: 'route', route: 'local_reflex', ts: 300 })
    expect(writer.getActiveTraceId('s-reflex')).toBeUndefined()
  })

  it('tracks initial_frame count and captureMs percentiles additively', () => {
    const summary = summarizeSkydiveTraceEvents([
      { traceId: 't-init-1', sessionId: 's1', stage: 'verify_result', ts: 100, action: 'initial_frame', captureMs: 42 },
      { traceId: 't-init-2', sessionId: 's1', stage: 'verify_result', ts: 200, action: 'initial_frame', captureMs: 120 },
      { traceId: 't-init-3', sessionId: 's1', stage: 'verify_result', ts: 300, action: 'click', verifyStatus: 'changed', captureMs: 15 },
    ])
    expect(summary.initialFrameCount).toBe(2)
    expect(summary.initialFrameCaptureMs).toEqual({ n: 2, p50: 42, p95: 120, max: 120 })
    expect(summary.screenshotLatency).toEqual({ n: 3, p50: 42, p95: 120, max: 120 })
    expect(summary.changedVerifyCount).toBe(1)
  })
})
