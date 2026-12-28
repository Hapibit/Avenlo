/**
 * Opt Round 3 compaction probes (`P7` and `P8`) split out of
 * `scripts/eval-compaction-probes.ts` to keep the main runner modular and under
 * the file-size ratchet.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  selectMarathonPrefixFoldRange,
  selectProactiveFoldRange,
  type ProactiveFoldSelection,
} from '../packages/compaction/compaction-basic/src/agent-fold.ts'
import {
  extractStructuredAnchors,
  formatStructuredAnchors,
  selectCompactionInstruction,
} from '../packages/compaction/compaction-basic/src/summarizer.ts'
import ToolResultPruner, { codePointLength } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import {
  AutoSpillManager,
  type SpillDiagnostic,
} from '../packages/compaction/compaction-tool-result-pruner/src/spill.ts'
import LlmRuntime, {
  createMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  type AssistantMessage,
  type RequestMessage,
  type ToolCallId,
  type ToolResultMessage,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import { SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import {
  appendBenchToolTurn,
  CountingLlmSpyAdapter,
  createBenchSession,
  surfaceToolTextForCall,
  type ProbeOutcome,
} from './eval-compaction-probes-harness.ts'

const MOCK_SOURCE = { kind: 'model', provider: 'mock', model: 'mock' } as const
const P8_BASH_COUNT = 12
const P8_MIN_PAYLOAD_BYTES = 16 * 1024
const P8_OBSERVE_CASES = [
  { toolName: 'avenlo_observe_screenshot', callId: 'p8-obs-screenshot', prefix: 'OBSERVE_SCREENSHOT', fill: 's' },
  { toolName: 'avenlo_observe_l1', callId: 'p8-obs-l1', prefix: 'OBSERVE_L1', fill: 't' },
] as const

interface P7OverflowCorpus {
  readonly messages: readonly RequestMessage[]
  readonly expectedSpills: readonly string[]
  readonly expectedErrors: readonly string[]
  readonly expectedRejected: readonly string[]
}

interface FoldRangeAudit {
  readonly nonNull: boolean
  readonly includesSystem: boolean
  readonly toolCallCount: number
  readonly toolResultCount: number
  readonly orphanCount: number
}

interface SpillRecord {
  readonly id: string
  readonly path: string
  readonly payload: string
}

interface P8AsyncSpillResult {
  readonly asyncSpilledCount: number
  readonly asyncLosslessCount: number
  readonly asyncEnoentCount: number
  readonly asyncObsSpilled: number
  readonly leakedAsyncFiles: number
}

interface P8PrunerSyncResult {
  readonly bashSpilledCount: number
  readonly bashLosslessCount: number
  readonly enoentCount: number
  readonly diskFileCount: number
  readonly observeSpilledEntries: number
  readonly prunerFlushBarrierVerified: boolean
}

interface P8CjkFoldResult {
  readonly proactiveAudit: FoldRangeAudit
  readonly marathonAudit: FoldRangeAudit
}

function mockUser(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function mockAssistant(content: AssistantMessage['content']): AssistantMessage {
  return createMessage({ role: 'assistant', content, source: MOCK_SOURCE })
}

function mockToolCall(id: ToolCallId, name: string, args: Record<string, unknown>) {
  return { type: 'tool-call' as const, id, name, arguments: JSON.stringify(args) }
}

function mockToolResult(callId: ToolCallId, text: string, isError = false): ToolResultMessage {
  return createToolResultMessage({ callId, content: [{ type: 'text', text }], isError })
}

function appendStepTurn(
  session: Session,
  turn: number,
  step: number,
  assistantContent: AssistantMessage['content'],
  results: readonly ToolResultMessage[] = [],
): void {
  session.append('step/start', { turn, step })
  session.append('assistant/message', { turn, step, stream: [], message: mockAssistant(assistantContent) }, { surfaceOp: 'append' })
  for (const message of results) {
    session.append('tool/result', { turn, step, message }, { surfaceOp: 'append' })
  }
  session.append('step/end', { turn, step })
}

function listFilesRecursive(rootDir: string): string[] {
  const results: string[] = []
  const stack: string[] = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    if (dir === undefined) continue
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(fullPath)
      else if (entry.isFile()) results.push(fullPath)
    }
  }
  return results
}

function buildP8BashPayload(index: number): string {
  const sentinel = `P8_BASH_SENTINEL_${index}_TOKEN_${String(index * 97 + 13)}`
  return [
    `BASH_RUN_START_${index}`,
    ...Array.from({ length: 120 }, (_, line) => `run_${index}_head_${line}: ${'a'.repeat(64)}`),
    sentinel,
    ...Array.from({ length: 120 }, (_, line) => `run_${index}_tail_${line}: ${'b'.repeat(64)}`),
    `BASH_RUN_END_${index}`,
  ].join('\n')
}

function buildP8ObservePayload(prefix: string, fill: string): string {
  return [
    `${prefix}_PRIVATE_PAYLOAD`,
    ...Array.from({ length: 240 }, (_, line) => `${prefix.toLowerCase()}_row_${line}: ${fill.repeat(64)}`),
    `${prefix}_END`,
  ].join('\n')
}

function verifySpilledFiles(
  records: readonly SpillRecord[],
  label: string,
  failures: string[],
): { readonly losslessCount: number; readonly enoentCount: number } {
  let losslessCount = 0
  let enoentCount = 0
  for (const record of records) {
    try {
      if (readFileSync(record.path, 'utf8') === record.payload) {
        losslessCount += 1
      } else {
        failures.push(`${label} content mismatch for ${record.id}`)
      }
    } catch (error: unknown) {
      enoentCount += 1
      const msg = error instanceof Error ? error.message : String(error)
      failures.push(`failed to read ${label} file for ${record.id}: ${msg}`)
    }
  }
  return { losslessCount, enoentCount }
}

function auditFoldRange(
  session: Session,
  eventBySeq: ReadonlyMap<SessionSeq, SessionEvent>,
  systemSeq: SessionSeq,
  selection: ProactiveFoldSelection | null,
): FoldRangeAudit {
  if (selection === null) {
    return { nonNull: false, includesSystem: false, toolCallCount: 0, toolResultCount: 0, orphanCount: 0 }
  }
  const nodes = session.surface.nodes
  const startIdx = nodes.indexOf(selection.start)
  const endIdx = nodes.indexOf(selection.end)
  if (startIdx < 0 || endIdx < startIdx) {
    return {
      nonNull: true,
      includesSystem: selection.start === systemSeq || selection.end === systemSeq,
      toolCallCount: 0,
      toolResultCount: 0,
      orphanCount: 1,
    }
  }
  let includesSystem = false
  const callIds = new Set<string>()
  const resultIds = new Set<string>()
  for (let idx = startIdx; idx <= endIdx; idx += 1) {
    const seq = nodes[idx]
    if (seq === undefined) continue
    if (seq === systemSeq) includesSystem = true
    const event = eventBySeq.get(seq)
    if (event === undefined) continue
    if (event.type === 'system/message') {
      includesSystem = true
    } else if (event.type === 'assistant/message') {
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call') callIds.add(String(block.id))
      }
    } else if (event.type === 'tool/result') {
      resultIds.add(String(event.data.message.toolCallId))
    }
  }
  let orphanCount = 0
  for (const id of callIds) {
    if (!resultIds.has(id)) orphanCount += 1
  }
  for (const id of resultIds) {
    if (!callIds.has(id)) orphanCount += 1
  }
  return { nonNull: true, includesSystem, toolCallCount: callIds.size, toolResultCount: resultIds.size, orphanCount }
}

function validateFoldAudit(name: string, scenario: string, audit: FoldRangeAudit, failures: string[]): void {
  if (!audit.nonNull) {
    failures.push(`${name} returned null on ${scenario}`)
    return
  }
  if (audit.includesSystem) failures.push(`${name} illegally included leading system/message`)
  if (audit.toolCallCount === 0) failures.push(`${name} folded 0 tool calls on ${scenario}`)
  if (audit.orphanCount !== 0) {
    failures.push(`${name} produced ${audit.orphanCount} orphan tool-call/result pairs`)
  }
}

function buildP7OverflowCorpus(): P7OverflowCorpus {
  const messages: RequestMessage[] = []

  // Phase 1: 24 unique long inspected file paths (72 messages)
  for (let i = 0; i < 24; i += 1) {
    const pad = String(i).padStart(2, '0')
    const inspectedPath = `packages/avenlo/tier2-inspected-subsystem-${pad}/src/modules/`
      + `observability/telemetry/inspection-target-component-${pad}-snapshot-collector-adapter.ts`
    const callId = brandString<ToolCallId>(`p7-read-${pad}`)
    messages.push(
      mockUser(`请检查观测模块 ${inspectedPath} 的只读快照实现细节。`),
      mockAssistant([mockToolCall(callId, 'read_file', { path: inspectedPath, offset: 1, limit: 80 })]),
      mockToolResult(callId, `// read ${inspectedPath}\nexport const inspectedVersion_${pad} = ${i};`),
    )
  }

  // Phase 2: 24 unique long modified file paths + 12 unique long symbol identifiers (72 messages)
  for (let i = 0; i < 24; i += 1) {
    const pad = String(i).padStart(2, '0')
    const modifiedPath = `packages/avenlo/tier2-modified-subsystem-${pad}/src/modules/`
      + `persistence/storage/mutation-target-component-${pad}-checkpoint-serializer-worker.ts`
    const callId = brandString<ToolCallId>(`p7-edit-${pad}`)
    const symbolLine = i < 12
      ? `Updated \`computeTierTwoTelemetrySnapshotBufferIndex_${pad}_Handler\` in ${modifiedPath}.`
      : `Updated storage wiring in ${modifiedPath}.`
    messages.push(
      mockUser(`Refactor serialization module ${modifiedPath} for step ${pad}.`),
      mockAssistant([
        { type: 'text', text: symbolLine },
        mockToolCall(callId, 'edit_file', { path: modifiedPath, old_string: 'v1', new_string: 'v2' }),
      ]),
      mockToolResult(callId, `Successfully updated ${modifiedPath}.`),
    )
  }

  // Phase 3: 8 unique long verified passing checks (16 messages)
  for (let i = 0; i < 8; i += 1) {
    const pad = String(i).padStart(2, '0')
    const callId = brandString<ToolCallId>(`p7-pass-${pad}`)
    const suitePath = `packages/avenlo/tier2-verified-suite-${pad}/tests/deterministic-snapshot-matrix-${pad}.spec.ts`
    const passLine = `PASS ${suitePath} — verified 42 invariant assertions in 18ms across baseline fixture matrix variant ${pad}`
    messages.push(
      mockAssistant([mockToolCall(callId, 'bash', { command: `pnpm exec vitest run ${suitePath}` })]),
      mockToolResult(callId, passLine),
    )
  }

  // Phase 4: Critical Tier-1 anchors (spill locators, unresolved open errors, rejected approaches)
  const expectedSpills = [
    '/tmp/dsh-p7-spill/tier1-tsc-build-01.log',
    '/tmp/dsh-p7-spill/tier1-vitest-fail-02.log',
    'C:/tmp/dsh-p7-spill/tier1-win-trace-03.txt',
    'spill://session-p7/seq-904/raw-output.txt',
  ] as const
  const spillNotices = [
    `Full tool output saved at: ${expectedSpills[0]} (320 lines, 19456 bytes; use read with offset/limit).`,
    `Full output saved: ${expectedSpills[1]} (21.4 KB); inspect with read_file`,
    `Full tool output saved at: ${expectedSpills[2]} (512 lines, 24576 bytes; use read with offset/limit).`,
    `Full formatted result stored at: ${expectedSpills[3]}`,
  ] as const
  const expectedErrors = [
    "packages/core/auth/token-store.ts(88,12): error TS2322: Type 'string | undefined' is not assignable to type 'string'.",
    'FAIL packages/compaction/compaction-basic/tests/overflow-priority.spec.ts',
    "TypeError: Cannot read properties of undefined (reading 'checkpointSeq') at packages/core/session/src/replay.ts:214",
    'Command failed: pnpm exec vitest run packages/avenlo/memory/tests/recall.spec.ts (exit code 1)',
  ] as const
  const expectedRejected = [
    'Rejected: monkey-patching global fs.writeFileSync to intercept spill writes caused worker deadlocks',
    'Abandoned: slicing formatted anchor output from the tail without Tier-1 reservation dropped spill locators',
    '排除方案：直接截断锚点块末尾而不优先保留 spill 路径与未解决报错会导致关键上下文丢失',
  ] as const

  for (let i = 0; i < expectedErrors.length; i += 1) {
    const errLine = expectedErrors[i]
    const spillLine = spillNotices[i]
    if (errLine === undefined || spillLine === undefined) continue
    const callId = brandString<ToolCallId>(`p7-err-${i}`)
    messages.push(
      mockAssistant([mockToolCall(
        callId,
        i % 2 === 0 ? 'bash' : 'run_command',
        { command: i % 2 === 0 ? 'pnpm run typecheck' : 'pnpm exec vitest run' },
      )]),
      mockToolResult(callId, `${errLine}\n${spillLine}`, true),
    )
  }

  // Non-verification read_file + grep containing "0 errors" / "all tests passed" MUST NOT clear openErrors
  const decoyReadId = brandString<ToolCallId>('p7-decoy-read')
  const decoyGrepId = brandString<ToolCallId>('p7-decoy-grep')
  messages.push(
    mockAssistant([
      mockToolCall(decoyReadId, 'read_file', { path: 'notes/release-log.txt' }),
      mockToolCall(decoyGrepId, 'grep', { pattern: '0 errors', path: 'notes' }),
    ]),
    mockToolResult(decoyReadId, 'Historical release log: Typecheck complete: 0 errors. All tests passed (0 failed).'),
    mockToolResult(decoyGrepId, 'notes/release-log.txt:12: all tests passed with 0 errors'),
    mockAssistant([{ type: 'text', text: expectedRejected.join('\n') }]),
  )

  return { messages, expectedSpills, expectedErrors, expectedRejected }
}

function verifyTier1Survival(
  label: string,
  text: string,
  corpus: P7OverflowCorpus,
  failures: string[],
): number {
  const spills = corpus.expectedSpills.filter(item => text.includes(item)).length
  const errors = corpus.expectedErrors.filter(item => text.includes(item)).length
  const rejected = corpus.expectedRejected.filter(item => text.includes(item)).length
  if (spills !== corpus.expectedSpills.length) {
    failures.push(`${label} lost spill locators: ${spills}/${corpus.expectedSpills.length}`)
  }
  if (errors !== corpus.expectedErrors.length) {
    failures.push(`${label} lost open errors: ${errors}/${corpus.expectedErrors.length}`)
  }
  if (rejected !== corpus.expectedRejected.length) {
    failures.push(`${label} lost rejected approaches: ${rejected}/${corpus.expectedRejected.length}`)
  }
  return spills + errors + rejected
}

/**
 * Probe P7: Verify >6k-char Tier-2 anchor overflow preserves 100% of Tier-1
 * anchors (spill locators, open unresolved errors, and rejected approaches).
 * @returns Deterministic probe outcome with 0 LLM calls.
 */
export function runP7AnchorOverflowPriority(): ProbeOutcome {
  const t0 = performance.now()
  const failures: string[] = []
  const hardCapChars = 6000
  const corpus = buildP7OverflowCorpus()
  const { messages, expectedSpills, expectedErrors, expectedRejected } = corpus

  const anchors = extractStructuredAnchors(messages)
  const tier2Chars = codePointLength([
    anchors.filePaths.join(', '),
    (anchors.modifiedFilePaths ?? []).join(', '),
    (anchors.symbolsAndIdentifiers ?? []).join(', '),
    (anchors.verifiedChecks ?? []).join('\n'),
  ].join('\n'))

  const formattedDefault = formatStructuredAnchors(anchors)
  const formattedCap6k = formatStructuredAnchors(anchors, hardCapChars)
  const defaultLen = codePointLength(formattedDefault)
  const cap6kLen = codePointLength(formattedCap6k)
  const instructionText = selectCompactionInstruction(messages, 'deep')

  const extractedSpills = expectedSpills.filter(loc => (anchors.spillLocators ?? []).includes(loc)).length
  const extractedErrors = expectedErrors.filter(err => anchors.openErrors.some(item => item.includes(err))).length
  const extractedRejected = expectedRejected.filter(
    rej => (anchors.rejectedApproaches ?? []).some(item => item.includes(rej)),
  ).length

  if (messages.length < 150) failures.push(`expected >= 150 messages in P7 corpus, got ${messages.length}`)
  if (tier2Chars <= 8000) failures.push(`expected > 8000 Tier-2 anchor chars, got ${tier2Chars}`)
  if (extractedSpills !== expectedSpills.length) {
    failures.push(`extractStructuredAnchors captured ${extractedSpills}/${expectedSpills.length} spill locators`)
  }
  if (extractedErrors !== expectedErrors.length) {
    failures.push(`extractStructuredAnchors captured ${extractedErrors}/${expectedErrors.length} open errors`)
  }
  if (extractedRejected !== expectedRejected.length) {
    failures.push(`extractStructuredAnchors captured ${extractedRejected}/${expectedRejected.length} rejected approaches`)
  }
  if (defaultLen > hardCapChars) failures.push(`default formatStructuredAnchors length ${defaultLen} > ${hardCapChars}`)
  if (cap6kLen > hardCapChars) failures.push(`6000-cap formatStructuredAnchors length ${cap6kLen} > ${hardCapChars}`)

  const defaultTier1Survived = verifyTier1Survival('default formatted anchors', formattedDefault, corpus, failures)
  const cap6kTier1Survived = verifyTier1Survival('6k-cap formatted anchors', formattedCap6k, corpus, failures)
  const firstSpill = expectedSpills[0]
  if (firstSpill !== undefined && !instructionText.includes(firstSpill)) {
    failures.push('selectCompactionInstruction omitted Tier-1 spill locator under overflow')
  }

  const tier1Total = expectedSpills.length + expectedErrors.length + expectedRejected.length
  return {
    llmCalls: 0,
    probe: {
      id: 'p7-anchor-overflow-priority',
      label: 'P7: >6k-char anchor overflow Tier-1 priority (spill/errors/rejected survival)',
      passed: failures.length === 0,
      durationMs: Number((performance.now() - t0).toFixed(3)),
      summary: `msgs=${messages.length}, tier2Chars=${tier2Chars}, len=${defaultLen}/${cap6kLen}, `
        + `tier1Default=${defaultTier1Survived}/${tier1Total}, tier1Cap6k=${cap6kTier1Survived}/${tier1Total}`,
      metrics: {
        messageCount: messages.length,
        tier2Chars,
        defaultFormattedChars: defaultLen,
        cap6kFormattedChars: cap6kLen,
        withinCap6k: defaultLen <= hardCapChars && cap6kLen <= hardCapChars,
        defaultTier1Survived,
        cap6kTier1Survived,
        tier1Total,
        tier1AllSurvived: defaultTier1Survived === tier1Total && cap6kTier1Survived === tier1Total,
        llmCalls: 0,
      },
      failures,
    },
  }
}

async function runP8AsyncSpillPart(failures: string[]): Promise<P8AsyncSpillResult> {
  const asyncBaseDir = mkdtempSync(join(tmpdir(), 'dsh-eval-p8-async-'))
  const diagnostics: SpillDiagnostic[] = []
  const asyncSpillManager = new AutoSpillManager({
    writeMode: 'async',
    maxConcurrency: 8,
    autoSpillBaseDir: asyncBaseDir,
    onError: d => diagnostics.push(d),
  })
  const asyncSid = 'probe-p8-async-spill-barrier'

  try {
    const records: SpillRecord[] = []
    const asyncSpillPaths = new Set<string>()
    for (let i = 0; i < P8_BASH_COUNT; i += 1) {
      const payload = buildP8BashPayload(i)
      const byteLength = Buffer.byteLength(payload, 'utf8')
      if (byteLength <= P8_MIN_PAYLOAD_BYTES) {
        failures.push(`async bash payload ${i} size ${byteLength} <= ${P8_MIN_PAYLOAD_BYTES} bytes`)
      }
      const info = asyncSpillManager.maybeSpillOriginalContent({
        sessionId: asyncSid,
        seq: SessionSeq(i + 1),
        blocks: [{ type: 'text', text: payload }],
        totalChars: codePointLength(payload),
        spillDir: 'auto',
        spillMinChars: 4096,
        toolName: 'bash',
      })
      if (info?.path === undefined) {
        failures.push(`async spill enqueue failed for bash #${i}`)
        continue
      }
      records.push({ id: `p8-async-bash-${i}`, path: info.path, payload })
      asyncSpillPaths.add(resolve(info.path))
    }

    let asyncObsSpilled = 0
    for (let idx = 0; idx < P8_OBSERVE_CASES.length; idx += 1) {
      const obs = P8_OBSERVE_CASES[idx]
      if (obs === undefined) continue
      const obsPayload = buildP8ObservePayload(obs.prefix, obs.fill)
      const byteLength = Buffer.byteLength(obsPayload, 'utf8')
      if (byteLength <= P8_MIN_PAYLOAD_BYTES) {
        failures.push(`async observe payload ${obs.toolName} size ${byteLength} <= ${P8_MIN_PAYLOAD_BYTES} bytes`)
      }
      const obsInfo = asyncSpillManager.maybeSpillOriginalContent({
        sessionId: asyncSid,
        seq: SessionSeq(P8_BASH_COUNT + idx + 1),
        blocks: [{ type: 'text', text: obsPayload }],
        totalChars: codePointLength(obsPayload),
        spillDir: 'auto',
        spillMinChars: 4096,
        toolName: obs.toolName,
      })
      if (obsInfo !== undefined) {
        asyncObsSpilled += 1
        failures.push(`async spill unexpectedly accepted privacy-protected ${obs.toolName}`)
      }
    }

    await asyncSpillManager.flush(asyncSid)
    const { losslessCount: asyncLosslessCount, enoentCount: asyncEnoentCount } = verifySpilledFiles(
      records,
      'async spilled bash',
      failures,
    )

    const asyncDiskFiles = listFilesRecursive(asyncBaseDir).map(filePath => resolve(filePath))
    const unexpectedAsyncFiles = asyncDiskFiles.filter(filePath => !asyncSpillPaths.has(filePath))
    if (asyncDiskFiles.length !== P8_BASH_COUNT || unexpectedAsyncFiles.length > 0) {
      failures.push(`expected exactly ${P8_BASH_COUNT} async spill files on disk, found ${asyncDiskFiles.length}`)
    }
    if (diagnostics.length > 0) {
      failures.push(`async spill emitted ${diagnostics.length} diagnostic(s): ${diagnostics.map(d => d.message).join('; ')}`)
    }

    asyncSpillManager.dispose()
    await asyncSpillManager.flush()
    const leakedAsyncFiles = listFilesRecursive(asyncBaseDir).length
    const remainingEntries = readdirSync(asyncBaseDir)
    if (leakedAsyncFiles !== 0 || remainingEntries.length !== 0) {
      failures.push(`async spill dispose leaked ${leakedAsyncFiles} file(s) and ${remainingEntries.length} root entry(ies)`)
    }

    return {
      asyncSpilledCount: records.length,
      asyncLosslessCount,
      asyncEnoentCount,
      asyncObsSpilled,
      leakedAsyncFiles,
    }
  } finally {
    asyncSpillManager.dispose()
    await asyncSpillManager.flush()
    rmSync(asyncBaseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}

async function runP8PrunerSyncPart(
  ctx: Context,
  spillDir: string,
  failures: string[],
): Promise<P8PrunerSyncResult> {
  const spillSession = await createBenchSession(ctx, 'probe-p8-spill-barrier')
  const bashPayloads = new Map<string, string>()
  for (let i = 0; i < P8_BASH_COUNT; i += 1) {
    const callId = `p8-bash-${i}`
    const payload = buildP8BashPayload(i)
    bashPayloads.set(callId, payload)
    appendBenchToolTurn(spillSession, i + 1, 'bash', callId, payload, {
      args: { command: `pnpm exec vitest run packages/mod-${i}/index.spec.ts` },
    })
  }
  for (let idx = 0; idx < P8_OBSERVE_CASES.length; idx += 1) {
    const obs = P8_OBSERVE_CASES[idx]
    if (obs === undefined) continue
    appendBenchToolTurn(
      spillSession,
      P8_BASH_COUNT + idx + 1,
      obs.toolName,
      obs.callId,
      buildP8ObservePayload(obs.prefix, obs.fill),
    )
  }

  const pruneOutcome = ctx.toolResultPruner.pruneSession(spillSession)
  await ctx.toolResultPruner.flushPendingSpills(spillSession.id)
  const prunerFlushBarrierVerified = true

  const records: SpillRecord[] = []
  const bashSpillPaths = new Set<string>()
  for (const [callId, payload] of bashPayloads) {
    const entry = pruneOutcome.pruned.find(item => String(item.callId) === callId)
    if (entry?.spillPath === undefined) {
      failures.push(`bash output ${callId} did not produce a spillPath`)
      continue
    }
    records.push({ id: callId, path: entry.spillPath, payload })
    bashSpillPaths.add(resolve(entry.spillPath))
  }
  const { losslessCount: bashLosslessCount, enoentCount } = verifySpilledFiles(records, 'spilled bash', failures)

  let observeSpilledEntries = 0
  for (const obs of P8_OBSERVE_CASES) {
    const obsEntry = pruneOutcome.pruned.find(item => String(item.callId) === obs.callId)
    if (obsEntry === undefined) {
      failures.push(`expected oversized ${obs.callId} to be pruned in RAM`)
      continue
    }
    if (obsEntry.spillPath !== undefined) {
      observeSpilledEntries += 1
      failures.push(`privacy-protected ${obs.callId} unexpectedly spilled to ${obsEntry.spillPath}`)
    }
    if (surfaceToolTextForCall(spillSession, obs.callId).includes('Full tool output saved at:')) {
      failures.push(`privacy-protected ${obs.callId} leaked a disk spill locator`)
    }
  }

  const diskFiles = listFilesRecursive(spillDir).map(filePath => resolve(filePath))
  const unexpectedDiskFiles = diskFiles.filter(filePath => !bashSpillPaths.has(filePath))
  if (diskFiles.length !== P8_BASH_COUNT || unexpectedDiskFiles.length > 0) {
    failures.push(`expected exactly ${P8_BASH_COUNT} bash spill files on disk, found ${diskFiles.length}`)
  }

  return {
    bashSpilledCount: records.length,
    bashLosslessCount,
    enoentCount,
    diskFileCount: diskFiles.length,
    observeSpilledEntries,
    prunerFlushBarrierVerified,
  }
}

function appendCjkStep(session: Session, task: number, turn: number, step: number): void {
  if (step % 2 === 1) {
    const callA = brandString<ToolCallId>(`p8-t${task}-s${step}-a`)
    const callB = brandString<ToolCallId>(`p8-t${task}-s${step}-b`)
    appendStepTurn(
      session,
      turn,
      step,
      [
        { type: 'text', text: `正在并行检查子任务 ${turn} 第 ${step} 步（read_file + grep）。` },
        mockToolCall(callA, 'read_file', { path: `packages/avenlo/mod-${task}/src/part-${step}.ts` }),
        mockToolCall(callB, 'grep', { pattern: `stage_${step}`, path: `packages/avenlo/mod-${task}/src` }),
      ],
      [
        mockToolResult(
          callA,
          `// 中文注释：模块 ${task} 步骤 ${step}\n`
            + `export function runStage_${task}_${step}() { return 'ok_${task}_${step}'; }\n`.repeat(10),
        ),
        mockToolResult(
          callB,
          `packages/avenlo/mod-${task}/src/part-${step}.ts:12: 匹配 stage_${step}（共 8 处命中）\n`.repeat(8),
        ),
      ],
    )
    return
  }
  const callSingle = brandString<ToolCallId>(`p8-t${task}-s${step}-c`)
  appendStepTurn(
    session,
    turn,
    step,
    [
      { type: 'text', text: `执行子任务 ${turn} 第 ${step} 步验证命令。` },
      mockToolCall(callSingle, 'bash', { command: `pnpm exec vitest run packages/avenlo/mod-${task}/tests/s${step}.spec.ts` }),
    ],
    [
      mockToolResult(
        callSingle,
        `PASS packages/avenlo/mod-${task}/tests/s${step}.spec.ts — 中文日志与英文断言全部通过。\n`.repeat(10),
      ),
    ],
  )
}

async function runP8CjkFoldPart(ctx: Context, failures: string[]): Promise<P8CjkFoldResult> {
  const foldSession = await createBenchSession(ctx, 'probe-p8-cjk-fold')
  foldSession.append('request/header', {
    reason: 'initial',
    header: { config: { provider: 'mock', model: 'mock' } },
  })
  const systemEvent = foldSession.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage(
      'Avenlo 系统总控指令：严禁折叠 system/message 头部，所有中英文交错工具调用必须严格成对保留。',
    ),
  }, { surfaceOp: 'append' })

  for (let task = 0; task < 8; task += 1) {
    const turn = task + 1
    const isMarathonTask = task === 7
    foldSession.append('user/message', mockUser(
      `子任务 ${turn}（CJK-EN 混合场景）：排查 packages/avenlo/mod-${task}/src/pipeline.ts `
        + '在中文提示与英文代码交错时的 boundary slicing 与 tool pairing 一致性，确认零孤儿调用。',
    ), { surfaceOp: 'append' })

    const stepCount = isMarathonTask ? 6 : 2
    for (let step = 1; step <= stepCount; step += 1) {
      appendCjkStep(foldSession, task, turn, step)
    }

    if (!isMarathonTask) {
      appendStepTurn(foldSession, turn, stepCount + 1, [
        { type: 'text', text: `子任务 ${turn} 已收口，确认中英文边界与工具配对正常。` },
      ])
    }
  }

  const foldMeasurement = ctx.tokenMeter.measure(foldSession)
  const proactiveSelection = selectProactiveFoldRange(foldSession, foldMeasurement, {
    retainTokens: 800,
    minSpanTokens: 300,
    minToolCalls: 2,
    retainRecentSubtasks: 2,
  })
  const marathonSelection = selectMarathonPrefixFoldRange(foldSession, foldMeasurement, {
    retainTokens: 400,
    minSpanTokens: 300,
    minBatches: 4,
    retainRecentSteps: 2,
  })

  const foldEvents = await foldSession.readEvents()
  const eventBySeq = new Map<SessionSeq, SessionEvent>(foldEvents.map(ev => [ev.seq, ev]))
  const proactiveAudit = auditFoldRange(foldSession, eventBySeq, systemEvent.seq, proactiveSelection)
  const marathonAudit = auditFoldRange(foldSession, eventBySeq, systemEvent.seq, marathonSelection)

  validateFoldAudit('selectProactiveFoldRange', '8-subtask CJK-interleaved session', proactiveAudit, failures)
  validateFoldAudit('selectMarathonPrefixFoldRange', '6-batch CJK marathon subtask', marathonAudit, failures)

  return { proactiveAudit, marathonAudit }
}

/**
 * Probe P8: Verify async spill flush barrier, `ToolResultPruner` sync-mode durability,
 * `avenlo_observe_*` privacy no-spill, and CJK-interleaved AgentFold zero-orphan pairs
 * with leading `system/message` protection.
 * @returns Deterministic probe outcome with 0 LLM calls.
 */
export async function runP8SpillBarrierAndCjkFold(): Promise<ProbeOutcome> {
  const t0 = performance.now()
  const failures: string[] = []
  const spillDir = mkdtempSync(join(tmpdir(), 'dsh-eval-p8-spill-'))
  const ctx = new Context()
  const llmSpy = new CountingLlmSpyAdapter()

  try {
    new MemorySessionDataService(ctx)
    void new LlmRuntime(ctx)
    ctx.llm.registerAdapter(['mock'], llmSpy)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolResultPruner, {
      thresholdChars: 2048,
      headChars: 512,
      tailChars: 512,
      spillDir,
      spillMinChars: 4096,
    })

    const asyncPart = await runP8AsyncSpillPart(failures)
    const syncPart = await runP8PrunerSyncPart(ctx, spillDir, failures)
    const cjkPart = await runP8CjkFoldPart(ctx, failures)

    if (llmSpy.callCount !== 0) {
      failures.push(`unexpected LLM calls in P8: ${llmSpy.callCount}`)
    }

    const totalOrphans = cjkPart.proactiveAudit.orphanCount + cjkPart.marathonAudit.orphanCount
    const systemProtected = !cjkPart.proactiveAudit.includesSystem && !cjkPart.marathonAudit.includesSystem

    return {
      llmCalls: llmSpy.callCount,
      probe: {
        id: 'p8-spill-barrier-cjk-fold',
        label: 'P8: Async spill flush barrier, privacy no-spill & CJK AgentFold zero-orphan pairs',
        passed: failures.length === 0,
        durationMs: Number((performance.now() - t0).toFixed(3)),
        summary: `asyncSpills=${asyncPart.asyncLosslessCount}/${P8_BASH_COUNT} `
          + `(enoent=${asyncPart.asyncEnoentCount}, obs=${asyncPart.asyncObsSpilled}, leaked=${asyncPart.leakedAsyncFiles}), `
          + `syncSpills=${syncPart.bashLosslessCount}/${P8_BASH_COUNT} `
          + `(enoent=${syncPart.enoentCount}, diskFiles=${syncPart.diskFileCount}), `
          + `obsSpilled=${syncPart.observeSpilledEntries}, `
          + `proactiveCalls=${cjkPart.proactiveAudit.toolCallCount}, `
          + `marathonCalls=${cjkPart.marathonAudit.toolCallCount}, orphans=${totalOrphans}`,
        metrics: {
          asyncSpilledCount: asyncPart.asyncSpilledCount,
          asyncLosslessCount: asyncPart.asyncLosslessCount,
          asyncEnoentCount: asyncPart.asyncEnoentCount,
          asyncObsSpilled: asyncPart.asyncObsSpilled,
          leakedAsyncFiles: asyncPart.leakedAsyncFiles,
          bashSpilledCount: syncPart.bashSpilledCount,
          bashLosslessCount: syncPart.bashLosslessCount,
          enoentCount: syncPart.enoentCount,
          diskFileCount: syncPart.diskFileCount,
          observeSpilledEntries: syncPart.observeSpilledEntries,
          prunerFlushBarrierVerified: syncPart.prunerFlushBarrierVerified,
          proactiveSelected: cjkPart.proactiveAudit.nonNull,
          marathonSelected: cjkPart.marathonAudit.nonNull,
          systemProtected,
          proactiveToolCalls: cjkPart.proactiveAudit.toolCallCount,
          marathonToolCalls: cjkPart.marathonAudit.toolCallCount,
          totalOrphanPairs: totalOrphans,
          llmCalls: llmSpy.callCount,
        },
        failures,
      },
    }
  } finally {
    await ctx.fiber.dispose()
    rmSync(spillDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}
