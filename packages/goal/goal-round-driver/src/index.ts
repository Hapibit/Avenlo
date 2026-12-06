/**
 * Same-session goal-round driver over public agent, session, and goal services.
 * @module @deepseek-ai/dsh-goal-round-driver
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { FiberState } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { agentCarrier } from '@deepseek-ai/dsh-agent'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { GoalError } from '@deepseek-ai/dsh-goal'
import type { GoalDecisionResult, GoalMessageSource, GoalRef, GoalView } from '@deepseek-ai/dsh-goal'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, MessageId, MessageSource } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import { renderGoalRoundPrompt } from './prompt.ts'

export { renderGoalRoundPrompt } from './prompt.ts'

export const name = 'goal-round-driver'
export const inject = ['agents', 'goals', 'sessions']

const VERIFIER_OUTPUT_TAIL_BYTES = 4 * 1024
const DEFAULT_VERIFIER_TIMEOUT_MS = 60_000
const TASKKILL_TIMEOUT_MS = 5_000
const SENSITIVE_ENV_KEY = /(?:key|secret|token|password|credential|passwd|auth)/i

/** External command configuration for verifying autonomous round completions. */
export interface CompletionVerifierConfig {
  /** Executable and arguments run to verify completion; empty or omitted disables command verification. */
  readonly command?: readonly string[]
  /** Maximum execution time in milliseconds before terminating the verifier process tree. */
  readonly timeoutMs?: number
  /** Working directory for the verifier command; falls back to session workingDirectory, then session header cwd, then host cwd. */
  readonly cwd?: string
}

/** Configuration options for the same-session goal-round driver. */
export interface Config {
  /** Optional command-based completion verifier; disabled by default when omitted or without a command. */
  readonly completionVerifier?: CompletionVerifierConfig
}

interface ResolvedCompletionVerifier {
  readonly command: readonly string[] | undefined
  readonly timeoutMs: number
  readonly cwd: string | undefined
}

interface ResolvedConfig {
  readonly completionVerifier: ResolvedCompletionVerifier
}

function resolveConfig(config: Config = {}): ResolvedConfig {
  const rawVerifier: unknown = config.completionVerifier
  if (rawVerifier === undefined) {
    return { completionVerifier: { command: undefined, timeoutMs: DEFAULT_VERIFIER_TIMEOUT_MS, cwd: undefined } }
  }
  if (typeof rawVerifier !== 'object' || rawVerifier === null || Array.isArray(rawVerifier)) {
    throw new TypeError('goal-round-driver: completionVerifier must be an object')
  }
  const fields = rawVerifier as Record<string, unknown>
  let command: readonly string[] | undefined
  if (fields['command'] !== undefined) {
    const rawCommand = fields['command']
    if (!Array.isArray(rawCommand) || rawCommand.some((part): part is unknown => typeof part !== 'string')) {
      throw new TypeError('goal-round-driver: completionVerifier.command must be an array of strings')
    }
    const strings: string[] = rawCommand.map(part => String(part))
    if (strings.length > 0) {
      const program = strings[0]
      if (program === undefined || program.trim().length === 0) {
        throw new RangeError('goal-round-driver: completionVerifier.command executable must be non-empty')
      }
      command = Object.freeze(strings)
    }
  }
  const timeoutMs = fields['timeoutMs'] === undefined ? DEFAULT_VERIFIER_TIMEOUT_MS : Number(fields['timeoutMs'])
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError('goal-round-driver: completionVerifier.timeoutMs must be a positive safe integer')
  }
  const cwd = fields['cwd']
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd.trim().length === 0)) {
    throw new RangeError('goal-round-driver: completionVerifier.cwd must be a non-empty string')
  }
  return {
    completionVerifier: { command, timeoutMs, cwd },
  }
}

function scrubbedVerifierEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !SENSITIVE_ENV_KEY.test(key) && !key.toUpperCase().startsWith('DSH_')) {
      env[key] = value
    }
  }
  return env
}

function appendBoundedTail(current: Buffer, chunk: Buffer): Buffer {
  if (chunk.length === 0) return current
  if (chunk.length >= VERIFIER_OUTPUT_TAIL_BYTES) {
    return chunk.subarray(chunk.length - VERIFIER_OUTPUT_TAIL_BYTES)
  }
  const total = current.length + chunk.length
  if (total <= VERIFIER_OUTPUT_TAIL_BYTES) return Buffer.concat([current, chunk])
  const keep = VERIFIER_OUTPUT_TAIL_BYTES - chunk.length
  return Buffer.concat([current.subarray(current.length - keep), chunk])
}

function formatBoundedTailMessage(prefix: string, tail: Buffer): string {
  if (tail.length === 0) return prefix
  const separator = ': '
  const headerBytes = Buffer.byteLength(`${prefix}${separator}`, 'utf8')
  const budget = Math.max(0, VERIFIER_OUTPUT_TAIL_BYTES - headerBytes)
  if (budget === 0) return prefix
  let slice = tail.length > budget ? tail.subarray(tail.length - budget) : tail
  // Skip any leading UTF-8 continuation bytes after slicing mid-sequence.
  let offset = 0
  while (offset < slice.length && ((slice[offset] ?? 0) & 0xc0) === 0x80) offset += 1
  if (offset > 0) slice = slice.subarray(offset)
  const text = slice.toString('utf8').trim()
  return text.length > 0 ? `${prefix}${separator}${text}` : prefix
}

function killChildFallback(child: ChildProcess): void {
  try {
    child.kill('SIGKILL')
  } catch {
    // Already exited or missing pid.
  }
}

async function terminateChildTree(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (pid !== undefined && pid > 0) {
    if (process.platform === 'win32') {
      await new Promise<void>((resolve) => {
        let killer: ChildProcess
        try {
          killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          })
        } catch {
          resolve()
          return
        }
        let settled = false
        const done = (): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          try {
            killer.kill('SIGKILL')
          } catch {
            // Helper already exited.
          }
          done()
        }, TASKKILL_TIMEOUT_MS)
        timer.unref()
        killer.once('error', done)
        killer.once('close', done)
      })
    } else {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        // Fallback below handles processes that left or never owned a group.
      }
    }
  }
  killChildFallback(child)
}

function resolveVerifierCwd(ctx: Context, agent: Agent, configuredCwd: string | undefined): string | undefined {
  if (configuredCwd !== undefined) return configuredCwd
  try {
    const workingDirectory: unknown = ctx.get('workingDirectory')
    if (typeof workingDirectory === 'object' && workingDirectory !== null && 'get' in workingDirectory
      && typeof workingDirectory.get === 'function') {
      const current: unknown = Reflect.apply(workingDirectory.get, workingDirectory, [agent.session])
      if (typeof current === 'string' && current.trim().length > 0) return current
    }
  } catch (error: unknown) {
    ctx.logger.warn(`goal-round-driver: could not read session working directory for agent "${agent.id}": ${renderThrown(error)}`)
  }
  const headerCwd = agent.session.header.cwd
  return typeof headerCwd === 'string' && headerCwd.trim().length > 0 ? headerCwd : undefined
}

function verificationRejectionReason(outcome: unknown): string | undefined {
  if (typeof outcome !== 'object' || outcome === null || !('passed' in outcome) || outcome.passed !== false) {
    return undefined
  }
  const rawReason = 'reason' in outcome && typeof outcome.reason === 'string' ? outcome.reason.trim() : ''
  return rawReason.length > 0 ? rawReason : 'completion verification failed'
}

async function runCompletionCommand(
  command: readonly string[],
  timeoutMs: number,
  cwd: string | undefined,
  signal: AbortSignal,
  unloadSignal: AbortSignal,
  trackVerification: (promise: Promise<void>) => void,
): Promise<{ readonly passed: true } | { readonly passed: false; readonly reason: string }> {
  const program = command[0]
  if (program === undefined) return { passed: true }
  const args = command.slice(1)
  const timeoutController = new AbortController()
  const timer = setTimeout(() => {
    timeoutController.abort(new Error(`completion verifier timed out after ${timeoutMs}ms`))
  }, timeoutMs)
  timer.unref()
  const combinedSignal = AbortSignal.any([signal, timeoutController.signal, unloadSignal])
  if (combinedSignal.aborted) {
    clearTimeout(timer)
    return {
      passed: false,
      reason: timeoutController.signal.aborted
        ? `completion verifier timed out after ${timeoutMs}ms`
        : 'completion verification was aborted',
    }
  }

  let child: ChildProcess
  try {
    child = spawn(program, args, {
      cwd,
      env: scrubbedVerifierEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    })
  } catch (error: unknown) {
    clearTimeout(timer)
    return { passed: false, reason: `completion verifier failed to launch: ${renderThrown(error)}` }
  }

  let tail: Buffer = Buffer.alloc(0)
  const onData = (chunk: Buffer): void => {
    tail = appendBoundedTail(tail, chunk)
  }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)

  let killedByAbort = false
  let terminationPromise: Promise<void> | undefined
  const killNow = (): void => {
    killedByAbort = true
    terminationPromise ??= terminateChildTree(child)
  }

  const runPromise = new Promise<{ readonly passed: true } | { readonly passed: false; readonly reason: string }>((resolve) => {
    let settled = false
    const finish = (outcome: { readonly passed: true } | { readonly passed: false; readonly reason: string }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      combinedSignal.removeEventListener('abort', killNow)
      child.stdout?.off('data', onData)
      child.stderr?.off('data', onData)
      resolve(outcome)
    }

    const abortPrefix = () => timeoutController.signal.aborted
      ? `completion verifier timed out after ${timeoutMs}ms`
      : 'completion verification was aborted'

    child.once('error', (error) => {
      finish({
        passed: false,
        reason: killedByAbort || combinedSignal.aborted
          ? formatBoundedTailMessage(abortPrefix(), tail)
          : formatBoundedTailMessage(`completion verifier failed (${error.message})`, tail),
      })
    })
    child.once('close', (code, exitSignal) => {
      if (killedByAbort || combinedSignal.aborted) {
        finish({ passed: false, reason: formatBoundedTailMessage(abortPrefix(), tail) })
        return
      }
      if (code === 0 && exitSignal === null) {
        finish({ passed: true })
        return
      }
      const status = code !== null ? `exit code ${code}` : `signal ${exitSignal ?? 'unknown'}`
      finish({
        passed: false,
        reason: formatBoundedTailMessage(`completion verifier failed with ${status}`, tail),
      })
    })
  })

  combinedSignal.addEventListener('abort', killNow, { once: true })
  const tracked = runPromise.then(
    async () => { await terminationPromise },
    async () => { await terminationPromise },
  )
  trackVerification(tracked)
  const outcome = await runPromise
  if (terminationPromise !== undefined) await terminationPromise
  return outcome
}

/** Identity reserved before a goal continuation enters the agent inbox. */
interface RoundIdentity {
  readonly goalId: GoalRef['id']
  readonly revision: number
  readonly round: number
}

/** One queued, claimed, or admitted goal message retained until whole-agent quiescence. */
interface RoundAttempt extends RoundIdentity {
  readonly messageId: MessageId
  readonly content: ContentBlock[]
  readonly inputVersion: number
  phase: 'queued' | 'claimed' | 'admitted'
  turnStartSeq: SessionSeq | undefined
  decision: 'continue' | 'yield' | 'wait' | undefined
  decisionVersion: number | undefined
  cancelled: boolean
  stale: boolean
}

/** Serialized process-local scheduling state for one exact Agent lifecycle. */
interface DriverState {
  readonly agent: Agent
  attempt: RoundAttempt | undefined
  competingQueued: boolean
  inputVersion: number
  heldGoalId: GoalRef['id'] | undefined
  heldMessageId: MessageId | undefined
  uncertainInputId: MessageId | undefined
  openTurnStartSeq: SessionSeq | undefined
  needsCheckpoint: boolean
  requested: boolean
  run: Promise<void> | undefined
  stopping: boolean
}

/** Whether a source identifies an automatic, positive-numbered goal round. */
function isGoalRoundSource(source: MessageSource): source is GoalMessageSource {
  return source.kind === 'goal' && source.round > 0
}

/** Compare a source to one reserved identity. */
function sameRound(source: GoalMessageSource, round: RoundIdentity): boolean {
  return source.goalId === round.goalId
    && source.revision === round.revision
    && source.round === round.round
}

/** Compare the complete queued record to the driver's reservation. */
function sameQueued(id: MessageId, content: readonly ContentBlock[], source: MessageSource, attempt: RoundAttempt): boolean {
  return id === attempt.messageId && isGoalRoundSource(source)
    && sameRound(source, attempt) && isDeepStrictEqual(content, attempt.content)
}

/** Exact current ref for a view. */
function goalRef(goal: GoalView): GoalRef {
  return { id: goal.id, revision: goal.revision }
}

/** Human-readable unexpected values for logs. */
function renderThrown(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

/**
 * Install automatic same-session continuation and its race fences.
 * @param ctx - Cordis context providing agent, goal, and session services.
 * @param config - optional completion-verification settings.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved = resolveConfig(config)
  const states = new Map<Agent, DriverState>()
  // Releases drivers still joining subagents when the plugin unloads.
  const unloading = Promise.withResolvers<void>()
  const unloadController = new AbortController()
  const activeVerifications = new Set<Promise<void>>()

  /** Create state for an exact currently live agent. */
  function stateFor(agent: Agent): DriverState {
    const existing = states.get(agent)
    if (existing !== undefined) return existing
    const state: DriverState = {
      agent,
      attempt: undefined,
      competingQueued: false,
      inputVersion: 0,
      heldGoalId: undefined,
      heldMessageId: undefined,
      uncertainInputId: undefined,
      openTurnStartSeq: undefined,
      needsCheckpoint: false,
      requested: false,
      run: undefined,
      stopping: false,
    }
    states.set(agent, state)
    return state
  }

  /** Read only when the exact Agent remains live. */
  function currentGoal(state: DriverState): GoalView | undefined {
    if (ctx.agents.get(state.agent.id) !== state.agent) return undefined
    return ctx.goals.get(state.agent)
  }

  /** Whether a goal may receive automatic rounds. */
  function drivable(goal: GoalView | undefined): goal is GoalView {
    return goal !== undefined && goal.phase === 'active' && goal.activation === 'armed'
  }

  /** Whether this exact lifecycle is quiescent with no competing prompt. */
  function readyToDrive(state: DriverState): boolean {
    return ctx.fiber.state === FiberState.ACTIVE
      && !state.stopping
      && ctx.agents.get(state.agent.id) === state.agent
      && state.agent.status === 'idle'
      && !state.competingQueued
  }

  /** Recheck every condition that an awaited checkpoint may have changed. */
  function readyAfterCheckpoint(state: DriverState): boolean {
    return readyToDrive(state) && !state.needsCheckpoint && state.heldGoalId === undefined
      && state.uncertainInputId === undefined
  }

  /** Remove automatic authority while preserving the durable phase. */
  function disarm(state: DriverState): boolean {
    try {
      const goal = currentGoal(state)
      if (goal?.activation === 'armed') ctx.goals.disarm(state.agent)
      return true
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not disarm agent "${state.agent.id}": ${renderThrown(error)}`)
      return false
    }
  }

  /** Preserve claimed step context when this driver drops only its own round. */
  function restoreOtherClaimed(agent: Agent, messages: UserMessage[], messageId: MessageId): void {
    const retained = messages.filter(message => message.id !== messageId
      && !(message.source.kind === 'goal' && message.source.round === 0))
    for (const message of retained.toReversed()) {
      if (agent.inbox.nextStep.some(candidate => candidate.id === message.id)
        || agent.inbox.nextTurn.some(candidate => candidate.id === message.id)) continue
      ctx.goals.withDirectPromptRestore(agent, message, () => {
        ctx.goals.withWorkFeedbackRestore(agent, message, () => { agent.inbox.prepend('next-step', message) })
      })
    }
  }

  /** Process admitted work at quiescence, then reserve at most one next round. */
  async function drive(state: DriverState): Promise<void> {
    const { agent } = state
    if (!readyToDrive(state)) return

    if (state.uncertainInputId !== undefined) {
      const goal = currentGoal(state)
      if (goal?.phase === 'active') {
        state.heldGoalId = goal.id
        state.heldMessageId = state.uncertainInputId
      }
      state.uncertainInputId = undefined
    }
    if (state.heldGoalId !== undefined) {
      const held = currentGoal(state)
      if (held?.id === state.heldGoalId) {
        disarm(state)
        return
      }
      state.heldGoalId = undefined
      state.heldMessageId = undefined
    }

    if (state.needsCheckpoint) {
      state.needsCheckpoint = false
      try {
        await ctx.sessions.flush(agent.session)
      } catch (error: unknown) {
        ctx.logger.warn(`goal-round-driver: durability checkpoint failed for agent "${agent.id}": ${renderThrown(error)}`)
        disarm(state)
        return
      }
      // A mutation or ordinary prompt may have arrived while the checkpoint
      // was settling. Give it its own checkpoint / turn before reserving.
      if (!readyAfterCheckpoint(state)) return
    }

    const attempt = state.attempt
    if (attempt !== undefined) {
      state.attempt = undefined
      const goal = currentGoal(state)
      if (attempt.phase === 'admitted' && (attempt.decision !== 'continue' || attempt.decisionVersion !== state.inputVersion)
        && goal?.id === attempt.goalId && goal.revision === attempt.revision
        && goal.phase === 'active' && goal.activation === 'armed') {
        state.heldGoalId = goal.id
        disarm(state)
      }
      state.needsCheckpoint = true
      state.requested = true
      return
    }

    const goal = currentGoal(state)
    if (!drivable(goal)) return
    // A round started while descendants progress would only wait for them.
    // Every goal mutation requests a checkpoint, so passing the recheck
    // proves this goal view is still current.
    const subagents = ctx.get('subagents')
    if (subagents !== undefined) {
      await Promise.race([subagents.waitForChildren(agent), unloading.promise])
      if (!readyAfterCheckpoint(state)) return
      const current = currentGoal(state)
      if (!drivable(current) || current.id !== goal.id || current.revision !== goal.revision) return
    }
    if (goal.roundsStarted >= goal.maxGoalRounds) {
      ctx.goals.block(agent, goalRef(goal), {
        code: 'round-limit',
        message: `Goal reached its configured limit of ${goal.maxGoalRounds} rounds.`,
      })
      return
    }

    const round = goal.roundsStarted + 1
    const content = renderGoalRoundPrompt(goal, round)
    const message = createUserMessage({
      content,
      source: { kind: 'goal', goalId: goal.id, revision: goal.revision, round },
    })
    const reservation: RoundAttempt = {
      goalId: goal.id,
      revision: goal.revision,
      round,
      messageId: message.id,
      content,
      inputVersion: state.inputVersion,
      phase: 'queued',
      turnStartSeq: undefined,
      decision: undefined,
      decisionVersion: undefined,
      cancelled: false,
      stale: false,
    }
    state.attempt = reservation
    try {
      agent.followup(message)
    } catch (error: unknown) {
      state.attempt = undefined
      ctx.logger.warn(`goal-round-driver: could not queue round ${round} for agent "${agent.id}": ${renderThrown(error)}`)
      const latest = currentGoal(state)
      if (latest !== undefined && latest.id === goal.id && latest.revision === goal.revision
        && latest.phase === 'active' && latest.activation === 'armed') {
        ctx.goals.block(agent, goalRef(latest), {
          code: 'queue-failed',
          message: `Could not queue goal round ${round}: ${renderThrown(error)}`,
        })
      }
    }
  }

  /** Coalesce triggers onto one agent-local serialized driver. */
  function requestDrive(state: DriverState): void {
    /* v8 ignore next -- teardown may race a final trigger after synchronously closing the step fence */
    if (state.stopping) return
    state.requested = true
    if (state.run !== undefined) return
    let run: Promise<void>
    try {
      run = ctx.agents.withoutInitiator(async () => {
        while (state.requested && !state.stopping) {
          state.requested = false
          try {
            await drive(state)
          } catch (error: unknown) {
            ctx.logger.warn(`goal-round-driver: driver failed for agent "${state.agent.id}": ${renderThrown(error)}`)
            disarm(state)
          }
        }
      })
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not start driver for agent "${state.agent.id}": ${renderThrown(error)}`)
      disarm(state)
      return
    }
    state.run = run
    const retire = (): void => {
      state.run = undefined
      if (state.requested && !state.stopping) requestDrive(state)
    }
    void run.then(retire, (error: unknown) => {
      ctx.logger.warn(`goal-round-driver: driver task rejected for agent "${state.agent.id}": ${renderThrown(error)}`)
      disarm(state)
      retire()
    })
  }

  // One composite effect keeps the step fence installed until this
  // plugin's own scheduling tasks settle.
  ctx.effect(function* () {
    ctx.on('agent/error', ({ agent }) => {
      const state = stateFor(agent)
      disarm(state)
    })

    ctx.on('agent/disposed', ({ agent }) => { states.delete(agent) })
    ctx.on('agent/created', ({ agent }) => {
      const state = stateFor(agent)
      state.attempt = undefined
      state.competingQueued = false
      state.inputVersion = 0
      state.heldGoalId = undefined
      state.heldMessageId = undefined
      state.uncertainInputId = undefined
      state.openTurnStartSeq = undefined
      state.needsCheckpoint = false
    })
    ctx.on('agent/status', ({ agent, status }) => {
      const state = stateFor(agent)
      if (status === 'idle') {
        state.competingQueued = false
        const attempt = state.attempt
        const goal = currentGoal(state)
        // Fence the pause to the exact dropped attempt's ref. A resume bumps
        // the revision, so a host pause followed by an immediate resume (before
        // the aborted turn converges to idle) must not re-pause the resumed goal.
        const pause = attempt !== undefined
          && (attempt.phase === 'queued' || attempt.phase === 'claimed' || attempt.cancelled)
          && goal !== undefined && goal.phase === 'active' && goal.activation === 'armed'
          && attempt.goalId === goal.id && attempt.revision === goal.revision
        // A reservation still queued when the agent reaches idle cannot run:
        // withdraw it so human input queued behind it is not stranded.
        if (pause || attempt?.phase === 'queued') {
          state.attempt = undefined
          try {
            if (attempt.phase === 'queued') agent.inbox.remove(attempt.messageId)
            if (pause) ctx.goals.pause(agent, goalRef(goal))
          } catch (error: unknown) {
            ctx.logger.warn(`goal-round-driver: could not settle cancelled goal round for agent "${agent.id}": ${renderThrown(error)}`)
            disarm(state)
          }
        }
        requestDrive(state)
      }
    })
    ctx.on('goal/changed', ({ agent, change }) => {
      const state = stateFor(agent)
      const hostResume = change.operation === 'resume' && ctx.agents.currentInitiator() !== agent
      if (hostResume || (state.heldGoalId !== undefined
        && (change.ref.id !== state.heldGoalId || change.operation === 'clear'))) {
        state.heldGoalId = undefined
        state.heldMessageId = undefined
        state.uncertainInputId = undefined
      }
      state.needsCheckpoint = true
      // A host-initiated pause stops goal execution: abort the live turn so the
      // model cannot keep acting or resume in the same turn. A model-initiated
      // pause (update_goal inside its own turn) finishes normally.
      if (change.operation === 'pause' && agent.status === 'running'
        && ctx.agents.currentInitiator() !== agent) {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      }
      requestDrive(state)
    })

    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      const state = stateFor(agent)
      const attempt = state.attempt
      if (attempt !== undefined && sameQueued(message.id, message.content, message.source, attempt)) return
      if (agent.inbox.nextTurn.some(candidate => candidate.id === message.id)) {
        state.competingQueued = true
        if (attempt?.phase === 'queued') attempt.stale = true
      }
      if (ctx.goals.isWorkFeedback(agent, message)) return
      state.inputVersion += 1
      let goal: GoalView | undefined
      try {
        goal = currentGoal(state)
      } catch (error: unknown) {
        state.uncertainInputId = message.id
        state.requested = true
        if (state.run === undefined) queueMicrotask(() => { requestDrive(state) })
        ctx.logger.warn(`goal-round-driver: could not classify new input for agent "${agent.id}": ${renderThrown(error)}`)
        return
      }
      if (goal !== undefined && goal.phase === 'active'
        && (goal.activation === 'armed' || state.heldGoalId === goal.id)) {
        state.heldGoalId = goal.id
        state.heldMessageId = message.id
        state.uncertainInputId = undefined
        if (attempt?.phase === 'queued') attempt.stale = true
        state.requested = true
        if (state.run === undefined) queueMicrotask(() => { requestDrive(state) })
      }
    })
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const state = stateFor(agent)
      const attempt = state.attempt
      if (attempt !== undefined && sameQueued(message.id, message.content, message.source, attempt)) {
        attempt.phase = 'claimed'
      }
    })
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      const state = stateFor(agent)
      const attempt = state.attempt
      if (attempt !== undefined && sameQueued(message.id, message.content, message.source, attempt)) {
        attempt.cancelled = true
      }
    })

    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      const agent = ctx.agents.get(session.id)
      if (agent === undefined || agent.session !== session) return
      const state = stateFor(agent)
      switch (event.type) {
        case 'turn/start':
          state.openTurnStartSeq = event.seq
          return
        case 'user/message':
          if (state.attempt !== undefined && event.data.id === state.attempt.messageId) {
            state.attempt.phase = 'admitted'
            state.attempt.turnStartSeq = state.openTurnStartSeq
          }
          return
        case 'turn/end':
          state.openTurnStartSeq = undefined
          if (event.data.reason.kind === 'max-tokens') {
            disarm(state)
            return
          }
          if (event.data.reason.kind !== 'aborted') return
          if (state.attempt?.phase === 'claimed' || state.attempt?.phase === 'admitted') {
            state.attempt.cancelled = true
          }
          else disarm(state)
          return
        default:
          return
      }
    })

    ctx.on('goal/decision', ({ agent, ref, round, turnStartSeq, action }): GoalDecisionResult => {
      const state = stateFor(agent)
      const goal = currentGoal(state)
      const reject = (reason: string): GoalDecisionResult => ({ accepted: false, reason })
      if (ctx.agents.currentInitiator() !== agent || agent.status !== 'running'
        || goal === undefined || goal.id !== ref.id || goal.revision !== ref.revision
        || goal.phase !== 'active' || goal.roundsStarted !== round
        || state.openTurnStartSeq !== turnStartSeq) {
        return reject('the decision does not match the current goal and model turn')
      }
      const attempt = state.attempt
      const matchingRound = attempt !== undefined && attempt.phase === 'admitted'
        && !attempt.cancelled && !attempt.stale && attempt.goalId === ref.id
        && attempt.revision === ref.revision && attempt.round === round
        && attempt.turnStartSeq === turnStartSeq
      if (action === 'continue') {
        if (state.uncertainInputId !== undefined) return reject('new input could not be classified safely')
        if (matchingRound && goal.activation === 'armed' && state.heldGoalId !== goal.id
          && attempt.inputVersion === state.inputVersion) {
          attempt.decision = action
          attempt.decisionVersion = state.inputVersion
          return { accepted: true }
        }
        if (goal.activation === 'armed' && state.heldGoalId === goal.id && state.heldMessageId !== undefined
          && ctx.goals.hasDirectPromptAdmission(agent, state.heldMessageId, turnStartSeq, ref)) {
          state.heldGoalId = undefined
          state.heldMessageId = undefined
          if (attempt !== undefined && attempt.phase === 'admitted' && attempt.goalId === ref.id
            && attempt.revision === ref.revision && !attempt.cancelled && !attempt.stale) {
            attempt.decision = action
            attempt.decisionVersion = state.inputVersion
          }
          return { accepted: true }
        }
        return reject('continuation requires the current authorized goal round or an admitted direct human prompt')
      }
      if (!matchingRound && state.heldGoalId !== goal.id) {
        return reject('there is no current goal round or pending input to defer')
      }
      if (matchingRound) attempt.decision = action
      state.heldGoalId = goal.id
      if (!disarm(state)) return reject('could not disarm goal continuation')
      return { accepted: true }
    })

    ctx.on('goal/round-authority', async ({ agent, ref, round, turnStartSeq, action, blockedReason, signal }) => {
      const state = stateFor(agent)
      const isRoundAdmitted = (abortSignal: AbortSignal): boolean => {
        const goal = currentGoal(state)
        const attempt = state.attempt
        return ctx.fiber.state === FiberState.ACTIVE && !state.stopping && !abortSignal.aborted
          && !unloadController.signal.aborted
          && ctx.agents.currentInitiator() === agent && agent.status === 'running'
          && goal?.id === ref.id && goal.revision === ref.revision && goal.phase === 'active'
          && goal.roundsStarted === round && state.openTurnStartSeq === turnStartSeq
          && state.heldGoalId !== goal.id && state.uncertainInputId === undefined
          && attempt !== undefined && attempt.phase === 'admitted' && !attempt.cancelled && !attempt.stale
          && attempt.goalId === ref.id && attempt.revision === ref.revision && attempt.round === round
          && attempt.turnStartSeq === turnStartSeq && attempt.inputVersion === state.inputVersion
      }
      // Step 1: pre-verify admission and blocker preconditions.
      if (!isRoundAdmitted(signal)) return { accepted: false as const, reason: 'the goal round is no longer current' }
      let validatedBlockedReason: string | undefined
      if (action === 'blocked') {
        if (blockedReason === undefined || blockedReason.trim().length === 0) {
          return { accepted: false as const, reason: 'a concrete blocker is required' }
        }
        validatedBlockedReason = blockedReason
      }

      // Step 2: run autonomous completion verifiers (direct-human never routes through goal/round-authority).
      if (action === 'complete') {
        const initialAttempt = state.attempt
        const initialInputVersion = state.inputVersion
        const verifySignal = AbortSignal.any([signal, unloadController.signal])
        const dispatchArgs: unknown[] = [agentCarrier(agent), 'goal/verify-completion', {
          agent,
          ref,
          round,
          turnStartSeq,
          signal: verifySignal,
        }]
        const verifiers = ctx.events.dispatch('serial', dispatchArgs)
        const isVerifyAborted = (): boolean => verifySignal.aborted
        let rejectionReason: string | undefined
        try {
          for (const verify of verifiers) {
            if (isVerifyAborted()) break
            const outcome: unknown = await verify(...dispatchArgs)
            if (isVerifyAborted()) break
            const rejected = verificationRejectionReason(outcome)
            if (rejected !== undefined) {
              rejectionReason = rejected
              break
            }
          }
        } catch (error: unknown) {
          return {
            accepted: false as const,
            reason: isVerifyAborted()
              ? 'completion verification was aborted'
              : `completion verification failed: ${renderThrown(error)}`,
          }
        }
        if (isVerifyAborted()) {
          return { accepted: false as const, reason: 'completion verification was aborted' }
        }
        if (rejectionReason !== undefined) {
          return { accepted: false as const, reason: rejectionReason }
        }
        if (!isRoundAdmitted(verifySignal) || state.attempt !== initialAttempt || state.inputVersion !== initialInputVersion) {
          return { accepted: false as const, reason: 'the goal round is no longer current' }
        }
        const command = resolved.completionVerifier.command
        if (command !== undefined) {
          const commandOutcome = await runCompletionCommand(
            command,
            resolved.completionVerifier.timeoutMs,
            resolveVerifierCwd(ctx, agent, resolved.completionVerifier.cwd),
            signal,
            unloadController.signal,
            (promise) => {
              activeVerifications.add(promise)
              void promise.finally(() => { activeVerifications.delete(promise) })
            },
          )
          if (!commandOutcome.passed) {
            return { accepted: false as const, reason: commandOutcome.reason }
          }
        }
        // Step 3: post-verify re-validation before committing durable state.
        if (!isRoundAdmitted(signal) || state.attempt !== initialAttempt || state.inputVersion !== initialInputVersion) {
          return { accepted: false as const, reason: 'the goal round is no longer current' }
        }
      }

      // Step 4: commit and compare-and-set verify.
      const result = validatedBlockedReason !== undefined
        ? ctx.goals.block(agent, ref, { code: 'model-reported', message: validatedBlockedReason })
        : ctx.goals.complete(agent, ref)
      if (!isDeepStrictEqual(ctx.goals.get(agent), result)) {
        throw new GoalError('Goal changed during the requested mutation; read the current Goal before continuing', 'GOAL_STALE_REVISION')
      }
      return { accepted: true as const, goal: result }
    })

    ctx.on('goal/model-resume', ({ agent, ref, turnStartSeq, signal }) => {
      const state = stateFor(agent)
      const goal = currentGoal(state)
      if (state.uncertainInputId !== undefined) {
        return { kind: 'rejected' as const, reason: 'new input could not be classified safely' }
      }
      if (signal.aborted || ctx.agents.currentInitiator() !== agent || agent.status !== 'running'
        || goal === undefined || goal.id !== ref.id || goal.revision !== ref.revision || state.openTurnStartSeq !== turnStartSeq) {
        return { kind: 'rejected' as const, reason: 'a pending goal decision requires an admitted direct human prompt or the user-facing control' }
      }
      const admittedMessageId = ctx.goals.findDirectPromptAdmission(agent, turnStartSeq, ref)
      if (admittedMessageId === undefined || (state.heldGoalId === goal.id
        && state.heldMessageId !== undefined && state.heldMessageId !== admittedMessageId)) {
        return { kind: 'rejected' as const, reason: 'a pending goal decision requires an admitted direct human prompt or the user-facing control' }
      }
      const inputVersion = state.inputVersion
      const messageId = state.heldMessageId
      signal.throwIfAborted()
      const resumed = ctx.goals.withDirectPromptMutation(agent, turnStartSeq, ref, () => ctx.goals.resume(agent, ref))
      if (state.inputVersion === inputVersion && state.heldGoalId === goal.id && state.heldMessageId === messageId) {
        state.heldGoalId = undefined
        state.heldMessageId = undefined
      }
      return { kind: 'resumed' as const, goal: resumed }
    })

    /** Fail closed unless the queued prompt still owns the exact live revision. */
    function validReservation(
      state: DriverState,
      id: MessageId,
      content: readonly ContentBlock[],
      source: GoalMessageSource,
    ): boolean {
      const attempt = state.attempt
      const goal = currentGoal(state)
      return ctx.fiber.state === FiberState.ACTIVE
        && !state.stopping && attempt !== undefined && attempt.phase === 'claimed'
      && !attempt.stale && sameQueued(id, content, source, attempt)
      && state.heldGoalId !== attempt.goalId && state.uncertainInputId === undefined
      && attempt.inputVersion === state.inputVersion
      && goal !== undefined && goal.id === source.goalId && goal.revision === source.revision
      && goal.phase === 'active' && goal.activation === 'armed'
      && source.round === goal.roundsStarted + 1
    }

    ctx.on('agent/pre-step', async ({ agent, messages, signal }, next): Promise<PreStepDecision> => {
      const submitted = messages.find((message): message is UserMessage & { source: GoalMessageSource } =>
        isGoalRoundSource(message.source))
      if (submitted === undefined) return next()
      const { content, source } = submitted
      const state = stateFor(agent)
      let valid = false
      try {
        valid = validReservation(state, submitted.id, content, source)
      } catch (error: unknown) {
        ctx.logger.warn(`goal-round-driver: pre-step check failed for agent "${agent.id}": ${renderThrown(error)}`)
        state.heldGoalId = source.goalId
        state.uncertainInputId = submitted.id
        disarm(state)
      }
      if (!valid) {
        const attempt = state.attempt
        if (attempt !== undefined && sameRound(source, attempt)) {
          attempt.stale = true
          state.attempt = undefined
        }
        restoreOtherClaimed(agent, messages, submitted.id)
        requestDrive(state)
        return { kind: 'reject' }
      }
      let decision: PreStepDecision
      try {
        decision = await next()
      } catch (error: unknown) {
        if (signal.aborted) throw error
        // A throwing downstream hook drops the whole step proposal. Clear the
        // reservation before the balanced no-step turn returns to idle so the
        // next drive pass can reschedule the round.
        state.attempt = undefined
        requestDrive(state)
        throw error
      }
      if (signal.aborted) {
        if (decision.kind === 'enter') restoreOtherClaimed(agent, decision.messages, submitted.id)
        return decision
      }
      if (decision.kind === 'reject') {
        state.attempt = undefined
        const goal = currentGoal(state)
        if (goal !== undefined && goal.id === source.goalId && goal.revision === source.revision
          && goal.phase === 'active' && goal.activation === 'armed') {
          ctx.goals.block(agent, goalRef(goal), {
            code: 'prompt-rejected',
            message: 'Goal round was rejected before entering its step.',
          })
        }
        return decision
      }
      try {
        valid = validReservation(state, submitted.id, content, source)
      } catch (error: unknown) {
        ctx.logger.warn(`goal-round-driver: post-decision check failed for agent "${agent.id}": ${renderThrown(error)}`)
        state.heldGoalId = source.goalId
        state.uncertainInputId = submitted.id
        disarm(state)
        valid = false
      }
      if (!valid) {
        state.attempt = undefined
        restoreOtherClaimed(agent, decision.messages, submitted.id)
        requestDrive(state)
        return { kind: 'reject' }
      }
      return { ...decision, startsRequestSeries: true }
    })

    // Loading a lifecycle driver over existing agents never inherits hidden
    // automatic authority from an earlier producer instance.
    for (const agent of ctx.agents.list()) {
      const state = stateFor(agent)
      disarm(state)
    }

    // Yielded after listener registration, so this close runs first and the
    // composite effect removes listeners only after its promise settles.
    yield async () => {
      unloadController.abort(new Error('goal-round-driver unloaded'))
      unloading.resolve()
      const waits: Promise<void>[] = [...activeVerifications]
      for (const state of states.values()) {
        state.stopping = true
        disarm(state)
        const attempt = state.attempt
        if (attempt !== undefined) {
          attempt.stale = true
          /* v8 ignore next -- followup reserves the live agent before publishing a queued attempt */
          if (state.agent.status === 'running') {
            state.agent.cancel({ kind: 'parent' })
            waits.push(state.agent.whenIdle())
          }
        }
        if (state.run !== undefined) waits.push(state.run)
      }
      await Promise.allSettled(waits)
      states.clear()
    }
  }, 'goal-round-driver lifecycle')
}
