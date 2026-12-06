/**
 * Process-local provider for the background-job capability seam
 * (`ctx.jobs`). It keeps every job — lifecycle state, the bounded output
 * ring, and the model cursor — in memory and hands out fresh projections and
 * chunk copies, never live state.
 *
 * Registrations outlive producer and controller fibers. Agent or service
 * disposal cancels live work and awaits compliant producers; a throwing
 * teardown cancel force-fails only the record and reports a possible orphan.
 * @module @deepseek-ai/dsh-jobs-local
 */

import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ScopedLayers, scopeOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { JobRegistry, JobId, createJobCompletionMessage } from '@deepseek-ai/dsh-jobs'
import type {
  JobAppendOptions, JobEvent, JobEvents, JobHandle, JobKind, JobOutcome, JobOutputRead, JobOutputSource,
  JobRead, JobReadStage, JobRegisteredData, JobSettleCause, JobSettledData, JobSpec, JobStatus, JobToolCall, JobView,
} from '@deepseek-ai/dsh-jobs'
import { JobEventHub, JobLayer } from './events.ts'
import { startPump } from './pump.ts'
import type { PumpHandle } from './pump.ts'
import { OutputRing } from './ring.ts'

/** Timeout code that distinguishes a bounded wait from caller cancellation. */
export const TASK_WAIT_TIMEOUT = 'TASK_WAIT_TIMEOUT'

/** Default maximum number of active jobs in one exact-owner bucket. */
const DEFAULT_MAX_CONCURRENT_JOBS_PER_OWNER = 10

/** Default live ring retention per job, in UTF-8 bytes. */
const DEFAULT_RETAIN_BYTES = 256 * 1024

/** Default ring retention kept after settlement, in UTF-8 bytes. */
const DEFAULT_SETTLED_RETAIN_BYTES = 16 * 1024

/** Default poll interval for pull sources, in milliseconds. */
const DEFAULT_PUMP_POLL_MS = 150

/** Configuration for the process-local job registry. */
export interface Config {
  /**
   * Maximum `running` plus `stopping` jobs per exact owner or in the shared unowned bucket;
   * omission defaults to 10.
   */
  maxConcurrentJobsPerOwner?: number
  /** Live ring retention per job in UTF-8 bytes; omission defaults to 262144. */
  retainBytes?: number
  /**
   * Ring retention kept after a job settles, in UTF-8 bytes; omission defaults to 16384.
   * Settlement keeps every byte the model cursor has not consumed on top of
   * this cap; the first terminal model read then trims to it.
   */
  settledRetainBytes?: number
  /** Poll interval for a job's pull sources, in milliseconds; omission defaults to 150. */
  pumpPollMs?: number
}

/**
 * Producer-written state shared between the {@link JobHandle} and the
 * registered record: the starter call writes through it before the commit,
 * the same object serves the job for its whole life afterwards.
 */
interface ProducerState {
  /** Live progress line until settlement clears it. */
  progress: string | undefined
  /** The committed registry record; undefined exactly during the starter call. */
  job: TrackedJob | undefined
}

/** The registry's mutable per-job record (never handed out — see {@link LocalJobRegistry.view}). */
interface TrackedJob {
  id: JobId
  toolCall: JobToolCall | undefined
  kind: JobKind
  label: string
  outputLimitBytes: number | undefined
  /** Exact lifecycle owner; session-id authorization is derived from it. */
  owner: Agent | undefined
  cancel: (reason?: string) => void
  status: JobStatus
  ring: OutputRing
  /** The model's consuming cursor; {@link JobRegistry.readAt} never moves it. */
  modelCursor: number
  /** Whether a read already handed out `result`. */
  resultDelivered: boolean
  /** Uncommitted deliveries staged by {@link JobRegistry.stageRead}, keyed by token. */
  pendingReads: Map<object, PendingJobRead>
  /** Disjoint committed slices ahead of {@link modelCursor} from out-of-order completions. */
  ackedRanges: { from: number; next: number }[]
  /** Producer-shared progress line and commit binding. */
  state: ProducerState
  /** Terminal reason; a recorded kill reason is merged in at settlement. */
  detail: string | undefined
  result: string | undefined
  /** Producer-reported cleanup failures at settlement; absence means unreported. */
  cleanupFailures: number | undefined
  startedAt: number
  finishedAt: number | undefined
  /** Reason recorded by {@link JobRegistry.kill}, merged into a `killed` settlement's detail. */
  killReason: string | undefined
  /** Set once a kill or teardown cancel ran; settlement reports it as the cause. */
  settleCause: JobSettleCause | undefined
  /** Whether the first settlement came from the producer fulfilling `done`. */
  producerReported: boolean | undefined
  /** Resolves once the terminal record is committed and announced. */
  settled: Promise<void>
  /** Resolver for {@link settled}, called by the first effective settlement. */
  markSettled: () => void
  /** Removable resolvers for live waits; timeout/abort unregister before the job settles. */
  waitResolvers: Set<() => void>
  /** The registry-owned pump over the spec's pull sources, when it named any. */
  pump: PumpHandle | undefined
  /**
   * The spill file each pull source reported on its latest read, by source
   * index; an entry is undefined while that source keeps none. Source
   * metadata rather than per-chunk metadata, so it survives ring eviction and
   * follows a source that withdraws its file.
   */
  spillPaths: (string | undefined)[]
}

/** One half-open byte range `[from, next)` in a job's output stream. */
interface ByteRange {
  readonly from: number
  readonly next: number
}

/** One read staged for a tool result that has not been accepted yet. */
interface PendingJobRead {
  readonly token: object
  readonly job: TrackedJob
  readonly chunks: JobRead['chunks']
  readonly lossy: boolean
  readonly result: string | undefined
  readonly ranges: readonly ByteRange[]
}

/** First readable unclaimed output slice plus any evicted unclaimed gaps skipped to reach it. */
interface UnclaimedJobSlice {
  readonly ranges: readonly ByteRange[]
  readonly chunks: JobRead['chunks']
  readonly lossy: boolean
}

/** True for the three terminal {@link JobStatus} values. */
function isTerminal(status: JobStatus): boolean {
  return status === 'completed' || status === 'killed' || status === 'failed'
}

/**
 * The in-memory `jobs` registry. See the Service Definition contract in
 * `@deepseek-ai/dsh-jobs` for the ownership, isolation, and lifecycle
 * semantics this implementation honors.
 */
export class LocalJobRegistry extends JobRegistry {
  static Config: z<Config> = z.object({
    maxConcurrentJobsPerOwner: z.number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(DEFAULT_MAX_CONCURRENT_JOBS_PER_OWNER),
    retainBytes: z.number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(DEFAULT_RETAIN_BYTES),
    settledRetainBytes: z.number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(DEFAULT_SETTLED_RETAIN_BYTES),
    pumpPollMs: z.number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(DEFAULT_PUMP_POLL_MS),
  })

  /** Schemastery-defaulted active-job limit. */
  private readonly maxConcurrentJobsPerOwner: number
  /** Schemastery-defaulted live ring retention cap. */
  private readonly retainBytes: number
  /** Schemastery-defaulted settled ring retention cap. */
  private readonly settledRetainBytes: number
  /** Schemastery-defaulted pull-source poll interval. */
  private readonly pumpPollMs: number
  private store = new Map<JobId, TrackedJob>()
  private readonly pendingReads = new Map<object, PendingJobRead>()
  private readonly suppressedWakes = new WeakSet<TrackedJob>()
  /** Terminal wait views retain their exact job only while the view is reachable. */
  private readonly stopWaitReceipts = new WeakMap<JobView, TrackedJob>()
  private readonly settlementDeliveries = new Map<JobEvent, { job: TrackedJob; delivered: boolean }>()
  private readonly feedbackDeliveries = new Map<UserMessage, {
    agent: Agent
    fromSeq: number
    nextTurn: readonly UserMessage[]
    nextStep: readonly UserMessage[]
  }>()
  /**
   * Controllers and scoped subscriptions layered by the scope that registered
   * them, in the tools-registry shape: a contribution files into its
   * registering context's scope, and a read unions the global layer with the
   * owner's scope chain.
   *
   * The registry is one process-wide instance serving every composition, so a
   * flat table would answer a per-owner question process-wide: one preset's
   * job controls would hold `start()` open for an agent whose own composition
   * loads none, and one settlement would reach every preset's notice listener.
   * Layers make both reads owner-relative. Nothing derives a cache from a
   * layer, so change notification is a no-op.
   */
  private readonly layers = new ScopedLayers<JobLayer>(() => new JobLayer(), () => {})
  private readonly hub: JobEventHub
  /** Owner agents with attached scope cleanup, mapped to the exact disposer. */
  private ownerCleanups = new Map<Agent, () => Promise<void> | void>()
  /** Service context used by detached settlement continuations and teardown. */
  private readonly selfCtx: Context

  constructor(ctx: Context, config: Config) {
    super(ctx)
    // Schemastery validates and fills the defaults before constructing the service.
    const resolved = config as Required<Config>
    this.maxConcurrentJobsPerOwner = resolved.maxConcurrentJobsPerOwner
    this.retainBytes = resolved.retainBytes
    this.settledRetainBytes = resolved.settledRetainBytes
    this.pumpPollMs = resolved.pumpPollMs
    this.selfCtx = ctx
    this.hub = new JobEventHub(this.layers, (message) => { ctx.logger.warn(message) })
    ctx.effect(() => () => this.disposeAll(), 'jobs teardown')
  }

  /**
   * The event stream bound to the accessing context: a subscription is an
   * effect of that context, and `{ owners: 'scope' }` names its scope.
   */
  get events(): JobEvents {
    const registrar = this.ctx
    return {
      subscribe: (filter, listener) => this.hub.subscribe(registrar, filter, listener),
    }
  }

  override suppressCompletionWake(id: JobId, caller: SessionId): void { this.suppressedWakes.add(this.expect(id, caller)) }
  override isCompletionWakeSuppressed(id: JobId, caller: SessionId): boolean { return this.suppressedWakes.has(this.expect(id, caller)) }
  override isProducerReportedForStop(view: JobView, id: JobId, owner: SessionId): boolean {
    const job = this.stopWaitReceipts.get(view)
    if (job === undefined || job.id !== id || job.owner?.id !== owner || job.producerReported !== true) return false
    // Workflow producers must report cleanup; absence is unconfirmed, not zero.
    if ((job.kind as string) === 'workflow') return job.cleanupFailures === 0
    return (job.cleanupFailures ?? 0) === 0
  }
  override isDeliveringWorkFeedback(agent: Agent, message: UserMessage): boolean {
    if (this.selfCtx.get('agents')?.get(agent.id) !== agent) return false
    for (const [original, window] of this.feedbackDeliveries) {
      if (window.agent !== agent) continue
      if (original === message) return true
      // Session append detaches the message; accept only its exact committed insertion snapshot.
      // oxlint-disable-next-line typescript/no-deprecated -- map the producer window to the durable insertion identity.
      const events = agent.session.snapshotEvents().slice(window.fromSeq)
      const canonical = JSON.stringify(original)
      const pending = { 'next-turn': [...window.nextTurn], 'next-step': [...window.nextStep] }
      let firstInsertion: UserMessage | undefined
      let canceled = false
      for (const event of events) {
        if (event.type !== 'agent/inbox/spliced') continue
        const splice = event.data
        const removed = pending[splice.target].splice(splice.start, splice.removedCount ?? 0, ...splice.inserted)
        if (firstInsertion !== undefined && removed.includes(firstInsertion) && splice.outcome === 'canceled') canceled = true
        firstInsertion ??= splice.inserted.find(item => JSON.stringify(item) === canonical)
      }
      if (firstInsertion === message && !canceled) return true
    }
    return false
  }
  override deliverCompletionNotice(event: Extract<JobEvent, { type: 'settled' }>, deliver: (message: UserMessage) => void): boolean {
    const active = this.settlementDeliveries.get(event)
    if (active === undefined || active.delivered) return false
    const owner = active.job.owner
    if (owner === undefined || this.selfCtx.get('agents')?.get(owner.id) !== owner) return false
    active.delivered = true
    const message = createJobCompletionMessage(this.view(active.job))
    if (!this.suppressedWakes.has(active.job)) this.feedbackDeliveries.set(message, { agent: owner, fromSeq: owner.session.seq,
      nextTurn: [...owner.inbox.nextTurn], nextStep: [...owner.inbox.nextStep] })
    try { deliver(message) } finally { this.feedbackDeliveries.delete(message) }
    return true
  }

  start(spec: JobSpec): JobId {
    const owner = this.resolveOwner(spec.owner)
    if (!this.servesOwner(owner)) {
      throw new Error('background jobs unavailable: no job controller serves this agent (load @deepseek-ai/dsh-tool-jobs in its composition)')
    }
    if (spec.kind.length === 0) throw new Error('invalid job kind: expected a non-empty string')
    if (spec.label.length === 0) throw new Error('invalid job label: expected a non-empty string')
    if (spec.outputLimitBytes !== undefined
      && (!Number.isSafeInteger(spec.outputLimitBytes) || spec.outputLimitBytes <= 0)) {
      throw new Error(`invalid outputLimitBytes: expected a positive safe integer, got ${JSON.stringify(spec.outputLimitBytes)}`)
    }
    if (owner !== undefined) this.ensureOwnerCleanup(owner)

    const active = this.activeJobCount(owner)
    if (active >= this.maxConcurrentJobsPerOwner) {
      throw new Error(
        `background job limit reached for this owner (limit: ${this.maxConcurrentJobsPerOwner}); use job_kill to stop an unneeded job, wait for it to finish, then retry`,
      )
    }

    // The producer uses the same short UUID identity as controls and durable lifecycle records.
    // Retry a collision while this registry still holds an earlier id.
    let id: JobId
    do {
      id = JobId(`${spec.kind}-${randomUUID().replaceAll('-', '').slice(0, 16)}`)
    } while (this.store.has(id))
    const toolCall = spec.toolCall === undefined ? undefined : { ...spec.toolCall }
    const ring = new OutputRing()
    const state: ProducerState = { progress: undefined, job: undefined }
    const handle: JobHandle = {
      id,
      append: (text, options) => { this.appendRing(state, ring, text, options, 'producer') },
      updateProgress: (line) => { this.updateProgress(state, line) },
    }
    const hooks = spec.run(handle)

    let markSettled!: () => void
    const settled = new Promise<void>((resolve) => { markSettled = resolve })
    const job: TrackedJob = {
      id,
      toolCall,
      kind: spec.kind,
      label: spec.label,
      outputLimitBytes: spec.outputLimitBytes,
      owner,
      cancel: hooks.cancel.bind(hooks),
      status: 'running',
      ring,
      modelCursor: 0,
      resultDelivered: false,
      pendingReads: new Map(),
      ackedRanges: [],
      state,
      detail: undefined,
      result: undefined,
      cleanupFailures: undefined,
      startedAt: Date.now(),
      finishedAt: undefined,
      killReason: undefined,
      settleCause: undefined,
      producerReported: undefined,
      settled,
      markSettled,
      waitResolvers: new Set(),
      pump: undefined,
      spillPaths: [],
    }
    // Binding the shared producer state is the commit: writes staged inside
    // the starter are already in the ring and `state`, and every later handle
    // call reaches the registered record for its terminal checks and signals.
    state.job = job
    this.store.set(id, job)
    this.recordSessionEvent(job)
    // Registration is complete and cannot fail from here, so the visible set
    // has genuinely changed. The announcement precedes the pump because the
    // pump drains its sources once synchronously, and that drain may append
    // and announce output: a job's first event is always `registered`.
    this.emit({ type: 'registered', job: this.view(job) }, owner)

    // The producer's settlement or a registry-forced one ends the pump; the
    // pump's final drain then lands before this registry trims the ring.
    const producerDone = hooks.done.then(
      outcome => ({ outcome, producerReported: true }),
      (error: unknown): { outcome: JobOutcome; producerReported: boolean } => {
        // Contain a producer contract violation (`done` rejected) so cleanup and waiters cannot hang.
        this.selfCtx.logger.warn(`jobs: job ${job.id} producer done promise rejected (producer contract violation): ${String(error)}`)
        return { outcome: { status: 'failed', detail: String(error) }, producerReported: false }
      },
    )
    if (spec.output !== undefined && spec.output.length > 0) {
      job.pump = startPump(
        spec.output.map(source => this.guardSource(job, source)),
        {
          append: (text, options) => { this.appendRing(state, ring, text, options, 'pump') },
          spill: (index, path) => { job.spillPaths[index] = path },
        },
        this.pumpPollMs,
        Promise.race([producerDone, settled]),
      )
    }
    void producerDone.then(async ({ outcome, producerReported }) => {
      if (job.pump !== undefined) await job.pump.done
      this.settle(job, outcome, job.settleCause ?? 'producer', producerReported)
    })
    return id
  }

  list(caller?: SessionId): JobView[] {
    return [...this.store.values()]
      .filter(job => job.owner === undefined || job.owner.id === caller)
      .map(job => this.view(job))
  }

  get(id: JobId, caller?: SessionId): JobView {
    return this.view(this.expect(id, caller))
  }

  read(id: JobId, caller?: SessionId): JobRead {
    return this.readJob(this.expect(id, caller))
  }

  override stageRead(id: JobId, caller?: SessionId): JobReadStage {
    const job = this.expect(id, caller)
    const slice = this.nextUnclaimedSlice(job)
    const result = this.claimableResult(job)
    const token = {}
    const pending: PendingJobRead = {
      token,
      job,
      chunks: slice.chunks,
      lossy: slice.lossy,
      result,
      ranges: slice.ranges,
    }
    job.pendingReads.set(token, pending)
    this.pendingReads.set(token, pending)
    return {
      chunks: pending.chunks,
      lossy: pending.lossy,
      ...result !== undefined ? { result } : {},
      job: this.view(job),
      token,
    }
  }

  override ackRead(token: object, caller?: SessionId): void {
    const pending = this.takePendingRead(token, caller)
    if (pending === undefined) return
    this.commitRead(pending.job, pending.ranges, pending.result !== undefined)
  }

  override releaseRead(token: object, caller?: SessionId): void {
    this.takePendingRead(token, caller)
  }

  readAt(id: JobId, from: number, caller?: SessionId): JobOutputRead {
    const job = this.expect(id, caller)
    if (!Number.isSafeInteger(from) || from < 0) {
      throw new Error(`invalid output read offset: expected a non-negative safe integer, got ${JSON.stringify(from)}`)
    }
    return job.ring.readFrom(from)
  }

  kill(id: JobId, caller?: SessionId, reason?: string): 'requested' | 'already-finished' {
    return this.killJob(this.expect(id, caller), reason)
  }

  async wait(id: JobId, timeoutMs: number, caller?: SessionId, signal?: AbortSignal): Promise<JobView> {
    return this.waitJob(this.expect(id, caller), timeoutMs, signal)
  }

  remove(id: JobId, caller?: SessionId): void {
    const job = this.expect(id, caller)
    if (!isTerminal(job.status)) throw new Error(`job ${id} is still ${job.status}; kill it and wait for settlement before removing it`)
    this.drop([job])
  }

  attachController(name: string): () => void {
    // One token per call keeps duplicate labels independently disposable.
    const token = Symbol(name)
    return this.layers.effect(
      this.ctx,
      layer => layer.controllers.append(token),
      { label: 'jobs.attachController()' },
    )
  }

  /**
   * Resolve a spec's owner session to its live Agent. An owned registration
   * needs the agent registry, and the session must currently have a live
   * instance: that instance's disposal is what cancels and drops the job.
   */
  private resolveOwner(session: SessionId | undefined): Agent | undefined {
    if (session === undefined) return undefined
    const agents = this.selfCtx.get('agents')
    if (agents === undefined) {
      throw new Error('background job ownership requires the agent registry (load @deepseek-ai/dsh-agent)')
    }
    const owner = agents.get(session)
    if (owner === undefined) {
      throw new Error(`session "${session}" has no live agent (background job owner must be live)`)
    }
    return owner
  }

  /**
   * Whether an attached job controller can collect and stop work owned by
   * `owner`. The global layer holds every controller attached from an unscoped
   * context — a host composition's own controls — and therefore serves every
   * owner; a scoped controller serves exactly the agents composed under it.
   * @param owner - the job's owner, or undefined for unowned work.
   * @returns whether some reachable controller serves the owner.
   */
  private servesOwner(owner?: Agent): boolean {
    if (!this.layers.global.controllers.isEmpty()) return true
    return this.layers.chainLayers(owner === undefined ? undefined : scopeOf(owner.ctx))
      .some(layer => !layer.controllers.isEmpty())
  }

  /** Count authoritative active records for one exact owner or the shared unowned bucket. */
  private activeJobCount(owner: Agent | undefined): number {
    let count = 0
    for (const job of this.store.values()) {
      if (job.owner === owner && (job.status === 'running' || job.status === 'stopping')) count += 1
    }
    return count
  }

  /** Look up a job and enforce caller access. */
  private expect(id: JobId, caller?: SessionId): TrackedJob {
    const job = this.store.get(id)
    if (job === undefined) throw new Error(`unknown job ${id}`)
    this.assertAccess(job, caller)
    return job
  }

  /**
   * The isolation fence: a job with an owner is reachable only by callers
   * whose session id matches (`!== undefined` semantics — an unowned job is
   * open, and a caller-less view can never match an owned one).
   */
  private assertAccess(job: TrackedJob, caller: SessionId | undefined): void {
    if (job.owner !== undefined && job.owner.id !== caller) {
      throw new Error(`job ${job.id} belongs to another session`)
    }
  }

  /** Project a fresh read-only view from the mutable record. */
  private view(job: TrackedJob): JobView {
    const owner = job.owner?.id
    const spillPaths = [...new Set(job.spillPaths.filter((path): path is string => path !== undefined))]
    return {
      id: job.id,
      kind: job.kind,
      label: job.label,
      ...owner !== undefined ? { owner } : {},
      ...job.outputLimitBytes !== undefined ? { outputLimitBytes: job.outputLimitBytes } : {},
      status: job.status,
      ...job.state.progress !== undefined ? { progress: job.state.progress } : {},
      ...job.detail !== undefined ? { detail: job.detail } : {},
      ...job.cleanupFailures === undefined ? {} : { cleanupFailures: job.cleanupFailures },
      startedAt: job.startedAt,
      ...job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {},
      output: {
        total: job.ring.total,
        earliest: job.ring.earliest,
        ...spillPaths.length > 0 ? { spillPaths } : {},
      },
    }
  }

  private emit(event: JobEvent, owner: Agent | undefined): void {
    const job = event.type === 'settled' ? this.store.get(event.job.id) : undefined
    if (job !== undefined) this.settlementDeliveries.set(event, { job, delivered: false })
    try { this.hub.emit(event, owner) } finally { this.settlementDeliveries.delete(event) }
  }

  /** Publish committed facts before live subscribers or completion waiters react. */
  private recordSessionEvent(
    job: TrackedJob,
    settlement?: Pick<JobSettledData, 'finishedAt' | 'status' | 'cause' | 'producerReported' | 'cleanupFailures' | 'detail'>,
  ): void {
    const owner = job.owner
    if (owner === undefined) return
    const session = owner.session
    const data: JobRegisteredData = {
      jobId: job.id, owner: owner.id,
      kind: job.kind, label: job.label, startedAt: job.startedAt,
      ...job.toolCall !== undefined ? { toolCall: job.toolCall } : {},
    }
    try {
      if (settlement === undefined) session.append('job/registered', data)
      else session.append('job/settled', { ...data, ...settlement })
    } catch (error: unknown) {
      // Recording cannot orphan already-started work or prevent waiter release.
      this.selfCtx.logger.warn(`jobs: failed to record lifecycle for ${job.id}: ${String(error)}`)
    }
  }

  /**
   * Consume the next unclaimed ring slice ahead of {@link TrackedJob.modelCursor};
   * the terminal result rides one read after settlement only. Out-of-order
   * completions hold {@link TrackedJob.modelCursor} behind any earlier unclaimed
   * slice so its bytes stay retained until the contiguous prefix catches up.
   */
  private readJob(job: TrackedJob): JobRead {
    const slice = this.nextUnclaimedSlice(job)
    const result = this.claimableResult(job)
    this.commitRead(job, slice.ranges, result !== undefined)
    return {
      chunks: slice.chunks,
      lossy: slice.lossy,
      ...result !== undefined ? { result } : {},
      job: this.view(job),
    }
  }

  /**
   * Locate the first readable unclaimed byte slice at or above `modelCursor`,
   * carrying any completely evicted unclaimed gaps skipped along the way so
   * acknowledgement advances past them and reports the loss once.
   */
  private nextUnclaimedSlice(job: TrackedJob): UnclaimedJobSlice {
    const occupied: ByteRange[] = [...job.ackedRanges]
    for (const pending of job.pendingReads.values()) {
      for (const range of pending.ranges) occupied.push(range)
    }
    occupied.sort((a, b) => a.from - b.from)

    const earliest = job.ring.earliest
    const total = job.ring.total
    const claimed: ByteRange[] = []
    let active: ByteRange | undefined
    let cursor = job.modelCursor
    for (const range of occupied) {
      if (range.from > cursor) {
        active = { from: cursor, next: range.from }
        claimed.push(active)
        if (active.next > earliest) break
      }
      cursor = Math.max(cursor, range.next)
    }
    if ((active === undefined || active.next <= earliest) && cursor < total) {
      active = { from: cursor, next: total }
      claimed.push(active)
    }

    if (active === undefined) {
      return { ranges: [], chunks: [], lossy: false }
    }
    if (active.next <= earliest) {
      return { ranges: claimed, chunks: [], lossy: true }
    }
    const read = job.ring.readFrom(active.from)
    return {
      ranges: claimed,
      chunks: read.chunks.filter(chunk => chunk.at < active.next),
      lossy: claimed.length > 1 || active.from < earliest,
    }
  }

  /** Return the producer's terminal result only when no earlier read or active stage owns it. */
  private claimableResult(job: TrackedJob): string | undefined {
    if (!isTerminal(job.status) || job.resultDelivered || job.result === undefined) return undefined
    for (const pending of job.pendingReads.values()) {
      if (pending.result !== undefined) return undefined
    }
    return job.result
  }

  /** Validate caller access and detach one pending read token from both indexes. */
  private takePendingRead(token: object, caller?: SessionId): PendingJobRead | undefined {
    const pending = this.pendingReads.get(token)
    if (pending === undefined) return undefined
    this.expect(pending.job.id, caller)
    pending.job.pendingReads.delete(token)
    this.pendingReads.delete(token)
    return pending
  }

  /**
   * Merge committed ranges into {@link TrackedJob.ackedRanges}, advance
   * {@link TrackedJob.modelCursor} along any contiguous prefix, and trim a
   * settled ring down to the remaining unconsumed tail.
   */
  private commitRead(job: TrackedJob, ranges: readonly ByteRange[], deliveredResult: boolean): void {
    if (deliveredResult) job.resultDelivered = true
    if (ranges.length > 0) {
      job.ackedRanges.push(...ranges)
      job.ackedRanges.sort((a, b) => a.from - b.from)
      const merged: { from: number; next: number }[] = []
      for (const range of job.ackedRanges) {
        if (range.from <= job.modelCursor) {
          job.modelCursor = Math.max(job.modelCursor, range.next)
          continue
        }
        const last = merged.at(-1)
        if (last !== undefined && range.from <= last.next) {
          last.next = Math.max(last.next, range.next)
        } else {
          merged.push({ from: range.from, next: range.next })
        }
      }
      job.ackedRanges = merged
    }
    // Same rule as settlement: an acknowledgement consumes only the bytes its
    // read captured, while out-of-order commits keep unconsumed front bytes
    // retained on top of the settled cap until modelCursor catches up.
    if (isTerminal(job.status)) {
      job.ring.trim(Math.max(this.settledRetainBytes, job.ring.total - job.modelCursor))
    }
  }

  private killJob(job: TrackedJob, reason?: string): 'requested' | 'already-finished' {
    if (isTerminal(job.status)) return 'already-finished'
    // Cancel first so a throw leaves lifecycle state unchanged.
    job.cancel(reason)
    job.status = 'stopping'
    // Last writer wins on purpose: the detail reports the latest kill intent.
    if (reason !== undefined) job.killReason = reason
    job.settleCause = 'kill'
    this.emit({ type: 'stopping', job: this.view(job) }, job.owner)
    return 'requested'
  }

  private async waitJob(job: TrackedJob, timeoutMs: number, signal?: AbortSignal): Promise<JobView> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error(`invalid wait timeout: expected a positive number of milliseconds, got ${JSON.stringify(timeoutMs)}`)
    }
    if (!isTerminal(job.status)) {
      if (signal?.aborted) throw new Error('wait aborted')
      // The scoped deadline distinguishes a successful wait timeout from
      // caller cancellation and clears its timer on every exit.
      using d = deadline(signal, timeoutMs, TASK_WAIT_TIMEOUT)
      await new Promise<void>((resolve, reject) => {
        const onSettled = (): void => {
          job.waitResolvers.delete(onSettled)
          d.signal.removeEventListener('abort', onAbort)
          resolve()
        }
        const onAbort = (): void => {
          job.waitResolvers.delete(onSettled)
          // A settled job cannot reach here: settlement releases every waiter
          // before it announces, and each released waiter detaches this
          // listener in the same synchronous span, so nothing that reacts to a
          // settlement can abort a wait the settlement already owed.
          if (timeoutOf(d.signal, TASK_WAIT_TIMEOUT) !== undefined) {
            resolve()
          } else {
            reject(new Error('wait aborted'))
          }
        }
        job.waitResolvers.add(onSettled)
        d.signal.addEventListener('abort', onAbort, { once: true })
      })
    }
    const view = this.view(job)
    if (isTerminal(job.status)) this.stopWaitReceipts.set(view, job)
    return view
  }

  /**
   * Append one chunk to the ring. A producer chunk against a settled job is
   * logged and dropped; the registry's own pump drains silently after
   * settlement (a forced settlement may precede the producer's). A chunk
   * staged inside the starter call is retained and signals no observer — the
   * registration commit publishes it.
   */
  private appendRing(
    state: ProducerState,
    ring: OutputRing,
    text: string,
    options: JobAppendOptions | undefined,
    writer: 'producer' | 'pump',
  ): void {
    const job = state.job
    if (job !== undefined && isTerminal(job.status)) {
      if (writer === 'producer') this.selfCtx.logger.warn(`jobs: append to settled job ${job.id} dropped`)
      return
    }
    if (!ring.append(text, options, this.retainBytes)) return
    if (job !== undefined) this.emitOutput(job)
  }

  /**
   * Contain a failing pull source: the first throw is logged, and the source
   * reads as exhausted from then on, so the job runs to its own settlement
   * with whatever the ring holds instead of freezing on a pump failure.
   */
  private guardSource(job: TrackedJob, source: JobOutputSource): JobOutputSource {
    let failed = false
    return {
      ...source.channel !== undefined ? { channel: source.channel } : {},
      read: (fromByte) => {
        if (failed) return { text: '', nextOffset: fromByte, lossy: false }
        try {
          return source.read(fromByte)
        } catch (error: unknown) {
          failed = true
          this.selfCtx.logger.warn(`jobs: output source for ${job.id} failed; its stream stops here: ${String(error)}`)
          return { text: '', nextOffset: fromByte, lossy: false }
        }
      },
    }
  }

  /** Announce that one job's ring advanced (append or settlement). */
  private emitOutput(job: TrackedJob): void {
    const owner = job.owner?.id
    this.emit({ type: 'output', id: job.id, ...owner !== undefined ? { owner } : {}, total: job.ring.total }, job.owner)
  }

  /**
   * Replace the live progress line through a producer face; a write against a
   * settled job is logged and dropped. A write staged inside the starter call
   * seeds the registered projection and signals no observer.
   */
  private updateProgress(state: ProducerState, line: string): void {
    const job = state.job
    if (job !== undefined && isTerminal(job.status)) {
      this.selfCtx.logger.warn(`jobs: progress update on settled job ${job.id} dropped`)
      return
    }
    state.progress = line
    if (job !== undefined) this.emit({ type: 'progress', job: this.view(job) }, job.owner)
  }

  /**
   * Record the first terminal outcome, release waiters, then announce the
   * settlement. First-wins preserves a teardown force-failure against late
   * producer settlement. The settled event follows every released waiter and
   * reports whether it released one: a timed-out or aborted wait has already
   * left the set, so only a wait still owed the projection counts.
   */
  private settle(job: TrackedJob, outcome: JobOutcome, cause: JobSettleCause, producerReported: boolean): void {
    if (isTerminal(job.status)) return
    job.producerReported = producerReported
    job.status = outcome.status
    // A killed settlement carries the recorded kill reason in its detail:
    // producer facts first (`signal: SIGTERM; cancelled by the user`). A job
    // that outran its kill request (settled `completed`/`failed`) keeps the
    // producer detail alone — the reason describes a kill that never landed.
    if (outcome.status === 'killed' && job.killReason !== undefined) {
      job.detail = outcome.detail !== undefined
        ? `${outcome.detail}; ${job.killReason}`
        : job.killReason
    } else if (outcome.detail !== undefined) {
      job.detail = outcome.detail
    }
    job.state.progress = undefined
    job.result = outcome.result
    job.cleanupFailures = outcome.cleanupFailures
    job.finishedAt = Date.now()
    this.recordSessionEvent(job, {
      finishedAt: job.finishedAt, status: outcome.status, cause, producerReported,
      ...job.cleanupFailures === undefined ? {} : { cleanupFailures: job.cleanupFailures },
      ...job.detail !== undefined ? { detail: job.detail } : {},
    })
    // Settlement ends the stream: trim to the settled cap before any observer
    // reads the terminal projection, but never below the bytes the model
    // cursor has not consumed. A job that finishes before its first model
    // read keeps everything the live cap retained until that read.
    job.ring.trim(Math.max(this.settledRetainBytes, job.ring.total - job.modelCursor))
    const waitResolvers = [...job.waitResolvers]
    job.waitResolvers.clear()
    for (const resolveWait of waitResolvers) resolveWait()
    job.markSettled()
    this.emit({ type: 'settled', job: this.view(job), cause, awaited: waitResolvers.length > 0 }, job.owner)
    // The ring's stream ends with settlement; the signal follows the committed
    // settlement so an observer that wakes on it reads the terminal state.
    this.emitOutput(job)
  }

  /**
   * Attach one awaited cleanup through the exact owner's scope. This survives
   * producer reloads and joins agent quiescence; the retained disposer lets
   * service teardown detach the cross-fiber effect.
   */
  private ensureOwnerCleanup(owner: Agent): void {
    if (this.ownerCleanups.has(owner)) return
    // Record only after attach succeeds; a disposing scope rejects new effects.
    const detach = owner.ctx.effect(() => async () => {
      this.ownerCleanups.delete(owner)
      await this.disposeOwned(owner)
    }, 'jobs.ownerCleanup()')
    this.ownerCleanups.set(owner, detach)
  }

  /** Cancel, await terminal records, and drop every job owned by one exact agent lifecycle. */
  private async disposeOwned(owner: Agent): Promise<void> {
    const owned = [...this.store.values()].filter(job => job.owner === owner)
    this.cancelForTeardown(owned, 'owner disposed')
    await Promise.all(owned.map(job => job.settled))
    this.drop(owned)
  }

  /** Drop settled records and announce each removal, the one visible-set change no per-job record carries. */
  private drop(jobs: readonly TrackedJob[]): void {
    for (const job of jobs) {
      for (const token of job.pendingReads.keys()) {
        this.pendingReads.delete(token)
      }
      job.pendingReads.clear()
      this.store.delete(job.id)
      this.emit({ type: 'removed', job: this.view(job) }, job.owner)
    }
  }

  /**
   * Cancel live jobs, await settlement, drop every record, and detach owner
   * effects. Throwing cancels are force-failed to avoid teardown deadlock.
   */
  private async disposeAll(): Promise<void> {
    const all = [...this.store.values()]
    this.cancelForTeardown(all, 'jobs service disposed')
    await Promise.all(all.map(job => job.settled))
    // A subscriber mounted outside this service — the job controller's rows
    // stream registers from its own context — is still reachable here.
    // Without the removals it keeps the rows it last received after a
    // registry reload.
    this.drop(all)
    // Detach cross-fiber owner effects after the shared store is quiescent.
    const ownerCleanups = [...this.ownerCleanups.values()]
    this.ownerCleanups.clear()
    await Promise.all(ownerCleanups.map(cleanup => Promise.resolve(cleanup())))
  }

  /**
   * Cancel jobs during teardown with per-job containment. A throwing cancel
   * force-fails the record and reports a possible orphan; a cancel that returns
   * without settling remains indistinguishable from a slow stop and may stall.
   */
  private cancelForTeardown(jobs: TrackedJob[], reason: string): void {
    for (const job of jobs) {
      if (isTerminal(job.status)) continue
      // Whatever settles this job from here on, its owner or the service is
      // being destroyed: the settlement announces `teardown` so a completion
      // reporter does not address a reader that no longer exists.
      job.settleCause = 'teardown'
      try {
        job.cancel(reason)
        job.status = 'stopping'
        // Teardown reaches settlement only after the producer releases, which a
        // slow stop can defer; announcing the transition here is what keeps an
        // observer from showing `running` for that whole window.
        this.emit({ type: 'stopping', job: this.view(job) }, job.owner)
      } catch (error: unknown) {
        const detail = `cancel threw during teardown; work may be orphaned: ${String(error)}`
        this.selfCtx.logger.warn(`jobs: cancel of ${job.id} threw during teardown; job record forced failed and work may be orphaned: ${String(error)}`)
        this.settle(job, { status: 'failed', detail }, 'teardown', false)
      }
    }
  }
}

export default LocalJobRegistry
