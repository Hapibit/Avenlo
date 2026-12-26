/** Session-scoped `avenlo-observation` `pluginState` registry and UTF-8 byte-budget truncation. */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { DomainHandle } from '@deepseek-ai/dsh-plugin-state'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  EPISTEMIC_NOTE,
  OBSERVATION_MAX_BYTES,
  OBSERVATION_STATE_DOMAIN,
  ObservationError,
} from './types.ts'
import type { ObservationSnapshot, ObservedWindow } from './types.ts'

type DomainJsonValue = Parameters<DomainHandle['write']>[0]

const MAX_WINDOWS = 30
const MAX_TITLE_CODEPOINTS = 160
const MAX_PROCESS_CODEPOINTS = 80
const MAX_TARGET_CODEPOINTS = 120
const MAX_ATTACHMENT_ID_CODEPOINTS = 160

/** Slice a string by Unicode codepoints so multi-byte UTF-8 sequences are never split mid-surrogate. */
function truncateCodepoints(text: string, maxCodepoints: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxCodepoints) return text
  if (maxCodepoints <= 1) return chars.slice(0, Math.max(0, maxCodepoints)).join('')
  return `${chars.slice(0, maxCodepoints - 1).join('')}…`
}

function sanitizeWindow(item: ObservedWindow): ObservedWindow {
  return {
    id: Number.isSafeInteger(item.id) ? item.id : 0,
    processName: truncateCodepoints(item.processName.trim(), MAX_PROCESS_CODEPOINTS),
    title: truncateCodepoints(item.title.trim(), MAX_TITLE_CODEPOINTS),
  }
}

function escapeXmlAngleBrackets(text: string): string {
  return text.replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
}

function windowToJson(item: ObservedWindow): DomainJsonValue {
  return {
    id: item.id,
    processName: item.processName,
    title: escapeXmlAngleBrackets(item.title),
  }
}

function snapshotToJson(snapshot: ObservationSnapshot): DomainJsonValue {
  const record: { [key: string]: DomainJsonValue } = {
    target: snapshot.target,
    epistemicNote: snapshot.epistemicNote,
  }
  if (snapshot.windows !== undefined) {
    record.windows = snapshot.windows.map(windowToJson)
  }
  if (snapshot.windowCount !== undefined) {
    record.windowCount = snapshot.windowCount
  }
  if (snapshot.activeWindow !== undefined) {
    record.activeWindow = windowToJson(snapshot.activeWindow)
  }
  if (snapshot.elementsSummary !== undefined) {
    record.elementsSummary = snapshot.elementsSummary
  }
  return record
}

function measureEnvelopeBytes(sessionId: SessionId, snapshot: ObservationSnapshot): number {
  return Buffer.byteLength(
    JSON.stringify({
      domain: OBSERVATION_STATE_DOMAIN,
      scope: { kind: 'session', id: sessionId },
      value: snapshotToJson(snapshot),
    }),
    'utf8',
  )
}

/** Input fields used to construct a bounded {@link ObservationSnapshot}. */
export interface ObservationSnapshotInput {
  /** ISO-8601 UTC observation timestamp. */
  readonly observedAt: string
  /** Target screen or window label. */
  readonly target: string
  /** Optional visible windows list. */
  readonly windows?: readonly ObservedWindow[]
  /** Optional compact visible window count replacing duplicated window arrays in `pluginState`. */
  readonly windowCount?: number
  /** Optional matched or foreground window. */
  readonly activeWindow?: ObservedWindow
  /** Optional UI text or elements summary. */
  readonly elementsSummary?: string
  /** Optional persisted screenshot attachment identifier. */
  readonly screenshotAttachmentId?: string
}

/**
 * Normalize and safely truncate an observation snapshot so its complete `pluginState` envelope fits within `maxBytes`.
 * @param sessionId - Owning root session identifier used in the `pluginState` envelope measurement.
 * @param input - Raw observation fields returned by the inspection path.
 * @param maxBytes - UTF-8 byte ceiling (1 to 8192, default {@link OBSERVATION_MAX_BYTES}).
 * @returns Lossless-JSON-ready snapshot guaranteed to fit within `maxBytes`.
 */
export function fitObservationSnapshot(
  sessionId: SessionId,
  input: ObservationSnapshotInput,
  maxBytes: number = OBSERVATION_MAX_BYTES,
): ObservationSnapshot {
  const budget = Math.min(OBSERVATION_MAX_BYTES, Math.max(512, Math.trunc(maxBytes)))
  const target = truncateCodepoints(input.target.trim() || 'screen', MAX_TARGET_CODEPOINTS)
  const screenshotAttachmentId = input.screenshotAttachmentId === undefined || input.screenshotAttachmentId.trim() === ''
    ? undefined
    : truncateCodepoints(input.screenshotAttachmentId.trim(), MAX_ATTACHMENT_ID_CODEPOINTS)
  const activeWindow = input.activeWindow === undefined ? undefined : sanitizeWindow(input.activeWindow)
  let windows = input.windows === undefined
    ? undefined
    : input.windows.slice(0, MAX_WINDOWS).map(sanitizeWindow)
  let elementsSummary = input.elementsSummary === undefined || input.elementsSummary.trim() === ''
    ? undefined
    : truncateCodepoints(input.elementsSummary.trim(), 4096)

  const windowCount = input.windowCount !== undefined && Number.isFinite(input.windowCount) && input.windowCount >= 0
    ? Math.trunc(input.windowCount)
    : undefined

  const build = (): ObservationSnapshot => ({
    observedAt: input.observedAt,
    target,
    ...(windows === undefined ? {} : { windows }),
    ...(windowCount === undefined ? {} : { windowCount }),
    ...(activeWindow === undefined ? {} : { activeWindow }),
    ...(elementsSummary === undefined ? {} : { elementsSummary }),
    ...(screenshotAttachmentId === undefined ? {} : { screenshotAttachmentId }),
    epistemicNote: EPISTEMIC_NOTE,
  })

  let candidate = build()
  while (measureEnvelopeBytes(sessionId, candidate) > budget && elementsSummary !== undefined) {
    const chars = Array.from(elementsSummary)
    if (chars.length <= 32) {
      elementsSummary = undefined
    } else {
      elementsSummary = truncateCodepoints(elementsSummary, Math.floor(chars.length * 0.6))
    }
    candidate = build()
  }

  while (measureEnvelopeBytes(sessionId, candidate) > budget && windows !== undefined && windows.length > 0) {
    windows = windows.slice(0, Math.max(0, windows.length - 1))
    candidate = build()
  }

  if (measureEnvelopeBytes(sessionId, candidate) > budget) {
    candidate = {
      observedAt: input.observedAt,
      target: truncateCodepoints(target, 32),
      ...(screenshotAttachmentId === undefined ? {} : { screenshotAttachmentId }),
      epistemicNote: EPISTEMIC_NOTE,
    }
  }

  return candidate
}

interface SessionDomainEntry {
  readonly handle: DomainHandle
  readonly fiber: Fiber
}

/** Owns per-session `avenlo-observation` `pluginState` child fibers and handles for live root Agents. */
export class ObservationStateRegistry {
  private readonly entries = new Map<SessionId, SessionDomainEntry>()
  private readonly latestSnapshots = new Map<SessionId, ObservationSnapshot>()
  private readonly lastSerialized = new Map<SessionId, string>()
  private readonly queues = new Map<SessionId, Promise<void>>()
  private readonly generations = new Map<SessionId, number>()
  private disposed = false
  private readonly maxBytes: number
  private readonly onChanged: ((sessionId: SessionId) => void) | undefined

  /**
   * Create a registry bound to the Host Cordis context.
   * @param ctx - Host plugin context used to spawn per-session disposable `pluginState` child fibers.
   * @param maxBytes - Maximum UTF-8 byte budget per session domain (default 8192).
   * @param onChanged - Optional callback notified when a session snapshot is written, cleared, or detached.
   */
  constructor(
    private readonly ctx: Context,
    maxBytes: number = OBSERVATION_MAX_BYTES,
    onChanged?: (sessionId: SessionId) => void,
  ) {
    this.maxBytes = Math.min(OBSERVATION_MAX_BYTES, Math.max(512, Math.trunc(maxBytes)))
    this.onChanged = onChanged
  }

  /**
   * Read the latest bounded snapshot stored for a session in memory, or `null` if none is active.
   * @param sessionId - Root session identity.
   * @returns Latest snapshot or `null`.
   */
  current(sessionId: SessionId): ObservationSnapshot | null {
    return this.latestSnapshots.get(sessionId) ?? null
  }

  /**
   * Read the current revocation generation counter for a root session.
   * @param sessionId - Root session identity.
   * @returns Monotonic non-negative generation incremented on every `clear` or `detach`.
   */
  generation(sessionId: SessionId): number {
    return this.generations.get(sessionId) ?? 0
  }

  /**
   * Register the `avenlo-observation` domain on a dedicated disposable child fiber for a live root session.
   * @param sessionId - Root session identity.
   * @returns Completion once the child fiber owns the session domain handle.
   */
  async attach(sessionId: SessionId): Promise<void> {
    await this.runSerially(sessionId, async () => {
      const disposed = (): boolean => this.disposed
      if (disposed() || this.entries.has(sessionId)) return
      const maxBytes = this.maxBytes
      const registration: { handle?: DomainHandle } = {}
      const fiber = await this.ctx.plugin({
        inject: ['pluginState'],
        apply(owner: Context) {
          registration.handle = owner.pluginState.register(OBSERVATION_STATE_DOMAIN, {
            scope: { kind: 'session', id: sessionId },
            maxBytes,
          })
        },
      })
      const { handle } = registration
      if (disposed() || handle === undefined) {
        await fiber.dispose()
        while (fiber.inertia !== undefined) await fiber.inertia
        return
      }
      this.entries.set(sessionId, { handle, fiber })
    })
  }

  /**
   * Clear and dispose the session's dedicated `pluginState` child fiber when the root Agent disposes or the plugin unloads.
   * @param sessionId - Root session identity to detach.
   * @returns Completion once the handle is cleared and its owning child fiber has fully unloaded.
   */
  async detach(sessionId: SessionId): Promise<void> {
    this.bumpGeneration(sessionId)
    this.latestSnapshots.delete(sessionId)
    this.lastSerialized.delete(sessionId)
    const immediate = this.entries.get(sessionId)
    if (immediate !== undefined) {
      try {
        immediate.handle.clear()
      } catch (error: unknown) {
        const raw: unknown = this.ctx
        if (typeof raw === 'object' && raw !== null) {
          (raw as { readonly logger?: { readonly debug?: (fmt: string, detail: string) => void } }).logger?.debug?.(
            '[avenlo-observation] immediate handle.clear skipped during detach: %s',
            error instanceof Error ? error.message : String(error),
          )
        }
      }
    }
    this.onChanged?.(sessionId)
    await this.runSerially(sessionId, async () => {
      const entry = this.entries.get(sessionId)
      if (entry === undefined) return
      this.entries.delete(sessionId)
      try {
        entry.handle.clear()
      } catch (error: unknown) {
        const raw: unknown = this.ctx
        if (typeof raw === 'object' && raw !== null) {
          (raw as { readonly logger?: { readonly debug?: (fmt: string, detail: string) => void } }).logger?.debug?.(
            '[avenlo-observation] serialized handle.clear skipped during detach: %s',
            error instanceof Error ? error.message : String(error),
          )
        }
      }
      await entry.fiber.dispose()
      while (entry.fiber.inertia !== undefined) await entry.fiber.inertia
      this.generations.delete(sessionId)
    })
  }

  /**
   * Clear the current observation snapshot for a session and advance its revocation generation while keeping its handle registered.
   * @param sessionId - Root session identity whose snapshot is cleared.
   */
  clear(sessionId: SessionId): void {
    this.bumpGeneration(sessionId)
    this.latestSnapshots.delete(sessionId)
    this.lastSerialized.delete(sessionId)
    const entry = this.entries.get(sessionId)
    if (entry !== undefined) {
      try {
        entry.handle.clear()
      } catch (error: unknown) {
        const raw: unknown = this.ctx
        if (typeof raw === 'object' && raw !== null) {
          (raw as { readonly logger?: { readonly debug?: (fmt: string, detail: string) => void } }).logger?.debug?.(
            '[avenlo-observation] handle.clear skipped during clear: %s',
            error instanceof Error ? error.message : String(error),
          )
        }
      }
    }
    this.onChanged?.(sessionId)
  }

  /**
   * Clear every tracked session's `avenlo-observation` `pluginState` domain and invalidate caches.
   * @returns Session identifiers cleared across all registered entries and cached snapshots.
   */
  clearAll(): readonly SessionId[] {
    const ids = new Set<SessionId>([...this.entries.keys(), ...this.latestSnapshots.keys()])
    for (const id of ids) {
      this.clear(id)
    }
    return [...ids]
  }

  /**
   * Fit and write a fresh read-only observation snapshot into the session's `avenlo-observation` domain.
   * @param sessionId - Live root session identity.
   * @param input - Raw snapshot fields from the completed observation.
   * @param expectedGeneration - Optional generation captured before async inspection; rejects stale writes after revocation.
   * @returns Exact bounded snapshot written to `pluginState`.
   */
  write(sessionId: SessionId, input: ObservationSnapshotInput, expectedGeneration?: number): ObservationSnapshot {
    if (expectedGeneration !== undefined && this.generation(sessionId) !== expectedGeneration) {
      throw new ObservationError('OBSERVE_DENIED', 'observation: 会话观察授权已在读取期间撤销或清空，已丢弃过期快照')
    }
    const entry = this.entries.get(sessionId)
    if (entry === undefined) {
      throw new ObservationError('CALLER_NOT_LIVE', 'observation: 当前根会话未挂载观察状态域或已关闭')
    }
    const snapshot = fitObservationSnapshot(sessionId, input, this.maxBytes)
    const payload = snapshotToJson(snapshot)
    const serialized = JSON.stringify(payload)
    if (this.lastSerialized.get(sessionId) !== serialized) {
      entry.handle.write(payload)
      this.lastSerialized.set(sessionId, serialized)
    }
    this.latestSnapshots.set(sessionId, snapshot)
    this.onChanged?.(sessionId)
    return snapshot
  }

  /**
   * Detach and dispose every tracked session child fiber during plugin teardown.
   * @returns Completion once all session fibers are disposed.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    const sessionIds = new Set<SessionId>([...this.entries.keys(), ...this.queues.keys()])
    await Promise.all([...sessionIds].map(sessionId => this.detach(sessionId)))
    this.generations.clear()
    this.latestSnapshots.clear()
    this.lastSerialized.clear()
  }

  private bumpGeneration(sessionId: SessionId): void {
    this.generations.set(sessionId, (this.generations.get(sessionId) ?? 0) + 1)
  }

  private async runSerially(sessionId: SessionId, task: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(sessionId) ?? Promise.resolve()
    const current = previous.then(task, task)
    this.queues.set(sessionId, current)
    try {
      await current
    } finally {
      if (this.queues.get(sessionId) === current) {
        this.queues.delete(sessionId)
      }
    }
  }
}
