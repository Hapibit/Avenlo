/** Select and log permanent image omissions in current model-request order. */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ImageOffloadTarget } from './projection.ts'

/** Default number of recent user-initiated turns protected during proactive offloading. */
export const DEFAULT_PROTECT_RECENT_USER_TURNS = 2

/** Default number of recent observation tool-result steps protected during intra-turn proactive offloading. */
export const DEFAULT_PROTECT_RECENT_OBSERVATION_STEPS = 2

/** Configuration for proactive aged-image offloading in `compaction-image-offload`. */
export interface ImageOffloadConfig {
  /**
   * Maximum number of live input images retained across the session surface before
   * proactive pre-step offloading activates (`integer >= 0`). When omitted (`undefined`),
   * proactive pre-step offloading is disabled and only reactive error recovery runs.
   */
  readonly maxRetainedImages?: number
  /**
   * Number of most recent user-initiated turns whose images are protected from proactive
   * offloading (`integer >= 0`). Defaults to `2` when `maxRetainedImages` is configured.
   */
  readonly protectRecentUserTurns?: number
  /**
   * Number of most recent observation tool-result steps whose images remain protected
   * inside the current user-turn window (`integer >= 0`). Defaults to `2` when `maxRetainedImages` is configured.
   */
  readonly protectRecentObservationSteps?: number
  /**
   * Low-watermark target image count retained after a batch proactive offload (`integer >= 0`).
   * When omitted (`undefined`), defaults to `Math.min(protectRecentObservationSteps, maxRetainedImages)`
   * whenever `maxRetainedImages > protectRecentObservationSteps`, evicting in batches instead of 1-by-1.
   */
  readonly offloadTargetImages?: number
}

/** Options controlling one proactive aged-image offloading pass. */
export interface OffloadAgedImagesOptions {
  /** Maximum number of live input images retained across the session surface (`integer >= 0`). */
  readonly maxRetainedImages: number
  /** Number of most recent user-initiated turns protected from offloading (`integer >= 0`; defaults to `2`). */
  readonly protectRecentUserTurns?: number
  /** Number of most recent observation tool-result steps protected intra-turn (`integer >= 0`; defaults to `2`). */
  readonly protectRecentObservationSteps?: number
  /** Low-watermark target image count retained after batch offloading (`integer >= 0`). */
  readonly offloadTargetImages?: number
}

/** Validated proactive aged-image offloading budget. */
export interface ResolvedProactiveImageOffloadConfig {
  /** Maximum live input images retained across the session surface. */
  readonly maxRetainedImages: number
  /** Number of most recent user-initiated turns protected from proactive offloading. */
  readonly protectRecentUserTurns: number
  /** Number of most recent observation tool-result steps protected intra-turn. */
  readonly protectRecentObservationSteps: number
  /** Explicit low-watermark target image count when configured. */
  readonly offloadTargetImages?: number
}

/** Standard Schema v1 validation result for `compaction-image-offload` configuration. */
export type ImageOffloadConfigValidationResult =
  | { readonly value: ImageOffloadConfig }
  | { readonly issues: readonly { readonly message: string }[] }

/** Standard Schema v1 validator shape accepted by Cordis without extra schema dependencies. */
export interface ImageOffloadConfigSchema {
  /** Standard Schema v1 descriptor consumed by Cordis runtime config validation. */
  readonly '~standard': {
    /** Standard Schema specification version. */
    readonly version: 1
    /** Validator vendor identifier. */
    readonly vendor: 'dsh-compaction-image-offload'
    /** Synchronously validate and normalize raw plugin configuration. */
    readonly validate: (value: unknown) => ImageOffloadConfigValidationResult
  }
}

/** Explicit whitelist of user-authored / user-scheduled turn origins that open a user turn. */
const USER_TURN_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'user',
  'avenlo-pet',
  'avenlo-voice',
  'goal',
  'schedule',
])

const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'maxRetainedImages',
  'protectRecentUserTurns',
  'protectRecentObservationSteps',
  'offloadTargetImages',
])

function assertNonNegativeInteger(scope: string, name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw /* plain-error: invalid image offload configuration value */ new Error(
      `${scope}: ${name} (${String(value)}) must be a non-negative integer`,
    )
  }
}

function assertAllowedKeys(scope: string, record: object): void {
  for (const key of Object.keys(record)) {
    if (!CONFIG_KEYS.has(key)) {
      throw /* plain-error: unknown image offload configuration key */ new Error(
        `${scope}: unknown key "${key}" (allowed: maxRetainedImages, protectRecentUserTurns, protectRecentObservationSteps, offloadTargetImages)`,
      )
    }
  }
}

/**
 * Validate plugin configuration and resolve proactive aged-image offloading settings.
 * @param config - raw plugin configuration, or `undefined` when unconfigured.
 * @returns validated proactive settings when `maxRetainedImages` is set, or `undefined` when proactive offloading is disabled.
 */
export function resolveImageOffloadConfig(
  config: ImageOffloadConfig | undefined,
): ResolvedProactiveImageOffloadConfig | undefined {
  if (config === undefined) return undefined
  assertAllowedKeys('ImageOffloadConfig', config)
  if (config.protectRecentUserTurns !== undefined) {
    assertNonNegativeInteger('ImageOffloadConfig', 'protectRecentUserTurns', config.protectRecentUserTurns)
  }
  if (config.protectRecentObservationSteps !== undefined) {
    assertNonNegativeInteger(
      'ImageOffloadConfig',
      'protectRecentObservationSteps',
      config.protectRecentObservationSteps,
    )
  }
  if (config.offloadTargetImages !== undefined) {
    assertNonNegativeInteger('ImageOffloadConfig', 'offloadTargetImages', config.offloadTargetImages)
  }
  if (config.maxRetainedImages === undefined) return undefined
  assertNonNegativeInteger('ImageOffloadConfig', 'maxRetainedImages', config.maxRetainedImages)
  return {
    maxRetainedImages: config.maxRetainedImages,
    protectRecentUserTurns: config.protectRecentUserTurns ?? DEFAULT_PROTECT_RECENT_USER_TURNS,
    protectRecentObservationSteps:
      config.protectRecentObservationSteps ?? DEFAULT_PROTECT_RECENT_OBSERVATION_STEPS,
    ...(config.offloadTargetImages === undefined ? {} : { offloadTargetImages: config.offloadTargetImages }),
  }
}

/**
 * Build the Standard Schema v1 validator wrapping `resolveImageOffloadConfig`.
 * @returns synchronous Cordis-compatible config schema.
 */
export function createImageOffloadConfigSchema(): ImageOffloadConfigSchema {
  return {
    '~standard': {
      version: 1,
      vendor: 'dsh-compaction-image-offload',
      validate(value: unknown): ImageOffloadConfigValidationResult {
        if (value === undefined) return { value: {} }
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          return { issues: [{ message: 'ImageOffloadConfig: config must be a plain object' }] }
        }
        try {
          const candidate = value as ImageOffloadConfig
          const resolved = resolveImageOffloadConfig(candidate)
          if (resolved !== undefined) return { value: resolved }
          const normalized: ImageOffloadConfig = {
            ...(candidate.protectRecentUserTurns === undefined
              ? {}
              : { protectRecentUserTurns: candidate.protectRecentUserTurns }),
            ...(candidate.protectRecentObservationSteps === undefined
              ? {}
              : { protectRecentObservationSteps: candidate.protectRecentObservationSteps }),
            ...(candidate.offloadTargetImages === undefined
              ? {}
              : { offloadTargetImages: candidate.offloadTargetImages }),
          }
          return { value: normalized }
        } catch (error: unknown) {
          return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
        }
      },
    },
  }
}

function readSurfaceEvent(session: Session, seq: SessionSeq): SessionEvent | undefined {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing sync Session log read; async readEvents migration deferred.
  return session.eventAt(seq)
}

function hasRawImageBlock(
  event: SessionEvent<'user/message'> | SessionEvent<'tool/result'>,
): boolean {
  const rawContent = event.type === 'user/message'
    ? event.data.content
    : event.data.message.content
  for (const block of rawContent) {
    if (block.type === 'image') return true
  }
  return false
}

function countLiveInputImages(
  session: Session,
  event: SessionEvent<'user/message'> | SessionEvent<'tool/result'>,
): number {
  if (!hasRawImageBlock(event)) return 0
  const message = session.deriveEventMessage(event)
  if (message === null) return 0
  let live = 0
  for (const block of message.content) {
    if (block.type === 'image' && block.offloaded !== true) live += 1
  }
  return live
}

function resolveEffectiveTargetImages(
  maxRetainedImages: number,
  protectRecentObservationSteps: number,
  offloadTargetImages: number | undefined,
): number {
  const defaultTarget = protectRecentObservationSteps > 0
    && maxRetainedImages > protectRecentObservationSteps
    ? Math.min(protectRecentObservationSteps, maxRetainedImages)
    : maxRetainedImages
  return Math.min(offloadTargetImages ?? defaultTarget, maxRetainedImages)
}

function offloadOldestImageOccurrences(
  session: Session,
  sourceEventSeqs: readonly SessionSeq[],
  count: number,
): number {
  if (count <= 0) return 0
  let remaining = count
  let offloaded = 0
  const targets: ImageOffloadTarget[] = []
  for (const seq of sourceEventSeqs) {
    if (remaining === 0) break
    const event = readSurfaceEvent(session, seq)
    if (event === undefined || (event.type !== 'user/message' && event.type !== 'tool/result')) continue
    if (!hasRawImageBlock(event)) continue
    const message = session.deriveEventMessage(event)
    if (message === null) continue
    const imageIndexes: number[] = []
    let imageIndex = 0
    const visit = (blocks: readonly ContentBlock[]): void => {
      for (const block of blocks) {
        if (remaining === 0) break
        if (block.type === 'image') {
          if (block.offloaded !== true) {
            imageIndexes.push(imageIndex)
            remaining -= 1
            offloaded += 1
          }
          imageIndex += 1
        }
      }
    }
    visit(message.content)
    if (imageIndexes.length > 0) targets.push({ seq, imageIndexes })
  }
  if (targets.length === 0) return 0
  session.append('image/offload', { targets })
  return offloaded
}

/**
 * Record one decision omitting the oldest retained input-image occurrences.
 * Assistant nodes carry model output and are excluded. Image indexes count
 * every occurrence, including previously offloaded ones, within each message.
 * @param session - session whose next request applies the decision.
 * @param sourceEventSeqs - input message events in the failed request's order.
 * @param count - additional retained occurrences the adapter needs omitted.
 * @returns whether any occurrence remained to offload.
 */
export function offloadOldestImages(session: Session, sourceEventSeqs: readonly SessionSeq[], count: number): boolean {
  return offloadOldestImageOccurrences(session, sourceEventSeqs, count) > 0
}

/**
 * Proactively batch-offload the oldest live input-image occurrences exceeding
 * `maxRetainedImages` down to the low-watermark `offloadTargetImages`, strictly
 * outside the protected recent user turns and recent observation steps, emitting
 * at most one durable `image/offload` event to avoid KV-cache prefix thrashing.
 * @param session - session whose current surface is inspected and updated.
 * @param options - hysteresis thresholds and recent-window protection policy.
 * @returns number of newly offloaded input-image occurrences.
 */
export function offloadAgedImages(
  session: Session,
  options: OffloadAgedImagesOptions,
): number {
  assertAllowedKeys('OffloadAgedImagesOptions', options)
  assertNonNegativeInteger('OffloadAgedImagesOptions', 'maxRetainedImages', options.maxRetainedImages)
  const protectRecentUserTurns = options.protectRecentUserTurns ?? DEFAULT_PROTECT_RECENT_USER_TURNS
  assertNonNegativeInteger('OffloadAgedImagesOptions', 'protectRecentUserTurns', protectRecentUserTurns)
  if (options.protectRecentObservationSteps !== undefined) {
    assertNonNegativeInteger(
      'OffloadAgedImagesOptions',
      'protectRecentObservationSteps',
      options.protectRecentObservationSteps,
    )
  }
  if (options.offloadTargetImages !== undefined) {
    assertNonNegativeInteger('OffloadAgedImagesOptions', 'offloadTargetImages', options.offloadTargetImages)
  }
  const protectRecentObservationSteps = options.protectRecentObservationSteps
    ?? (protectRecentUserTurns === 0 ? 0 : DEFAULT_PROTECT_RECENT_OBSERVATION_STEPS)

  const surfaceNodes = [...session.surface.nodes]
  const userTurnStartIndices: number[] = []
  const fallbackTurnStartIndices: number[] = []
  const observationStepImageIndices: number[] = []
  const liveImageNodes: Array<{ readonly idx: number; readonly seq: SessionSeq; readonly isObservationStep: boolean }> = []
  let lastFallbackTurn: number | undefined
  let totalLiveImages = 0

  for (let idx = 0; idx < surfaceNodes.length; idx += 1) {
    const seq = surfaceNodes[idx]
    /* v8 ignore next -- index bounded by surfaceNodes.length. */
    if (seq === undefined) continue
    const event = readSurfaceEvent(session, seq)
    /* v8 ignore next -- surface seqs are validated contiguous log references. */
    if (event === undefined) continue

    if (event.type === 'user/message') {
      const source: { readonly kind: string } = event.data.source
      if (USER_TURN_SOURCE_KINDS.has(source.kind)) {
        userTurnStartIndices.push(idx)
      }
      const live = countLiveInputImages(session, event)
      if (live > 0) {
        totalLiveImages += live
        liveImageNodes.push({ idx, seq, isObservationStep: false })
      }
    } else if (event.type === 'tool/result') {
      if (event.data.turn !== lastFallbackTurn) {
        lastFallbackTurn = event.data.turn
        fallbackTurnStartIndices.push(idx)
      }
      const live = countLiveInputImages(session, event)
      if (live > 0) {
        observationStepImageIndices.push(idx)
        totalLiveImages += live
        liveImageNodes.push({ idx, seq, isObservationStep: true })
      }
    } else if (event.type === 'assistant/message') {
      if (event.data.turn !== lastFallbackTurn) {
        lastFallbackTurn = event.data.turn
        fallbackTurnStartIndices.push(idx)
      }
    }
  }

  if (totalLiveImages <= options.maxRetainedImages) return 0

  const turnStartIndices = userTurnStartIndices.length > 0
    ? userTurnStartIndices
    : fallbackTurnStartIndices

  let turnProtectedFromIdx: number
  if (protectRecentUserTurns === 0) {
    turnProtectedFromIdx = surfaceNodes.length
  } else if (turnStartIndices.length < protectRecentUserTurns) {
    turnProtectedFromIdx = 0
  } else {
    const boundaryIdx = turnStartIndices[turnStartIndices.length - protectRecentUserTurns]
    /* v8 ignore next -- length guard above guarantees an in-bounds index. */
    turnProtectedFromIdx = boundaryIdx ?? 0
  }

  let obsProtectedFromIdx: number
  if (protectRecentObservationSteps === 0) {
    obsProtectedFromIdx = surfaceNodes.length
  } else if (observationStepImageIndices.length <= protectRecentObservationSteps) {
    obsProtectedFromIdx = 0
  } else {
    const obsBoundaryIdx = observationStepImageIndices[
      observationStepImageIndices.length - protectRecentObservationSteps
    ]
    /* v8 ignore next -- length guard above guarantees an in-bounds index. */
    obsProtectedFromIdx = obsBoundaryIdx ?? 0
  }

  const eligibleSeqs: SessionSeq[] = []
  for (const node of liveImageNodes) {
    if (node.idx < turnProtectedFromIdx || (node.isObservationStep && node.idx < obsProtectedFromIdx)) {
      eligibleSeqs.push(node.seq)
    }
  }
  if (eligibleSeqs.length === 0) return 0

  const target = resolveEffectiveTargetImages(
    options.maxRetainedImages,
    protectRecentObservationSteps,
    options.offloadTargetImages,
  )
  const batchCount = totalLiveImages - target
  return offloadOldestImageOccurrences(session, eligibleSeqs, batchCount)
}
