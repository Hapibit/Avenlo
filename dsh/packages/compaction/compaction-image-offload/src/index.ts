/**
 * Image offload executor for the compaction seam. When configured with
 * `maxRetainedImages`, a pre-step listener proactively offloads the oldest live
 * input images strictly before the protected recent user turns. When an
 * image-capable route fails a request with `IMAGE_OFFLOAD_REQUIRED`, the plugin
 * records one `image/offload` decision selecting the oldest retained input
 * occurrences and retries through the agent or compaction summary error
 * waterfall. Every route sends placeholder text for those occurrences in
 * subsequent requests.
 *
 * @module @deepseek-ai/dsh-compaction-image-offload
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-compaction'
import type { PreStepDecision, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import { IMAGE_OFFLOAD_REQUIRED_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_PROTECT_RECENT_OBSERVATION_STEPS,
  DEFAULT_PROTECT_RECENT_USER_TURNS,
  offloadAgedImages,
  offloadOldestImages,
  resolveImageOffloadConfig,
} from './image-offload.ts'
import type { ImageOffloadConfig } from './image-offload.ts'
import { imageOffloadProjection } from './projection.ts'

export {
  DEFAULT_PROTECT_RECENT_OBSERVATION_STEPS,
  DEFAULT_PROTECT_RECENT_USER_TURNS,
  offloadAgedImages,
  resolveImageOffloadConfig,
} from './image-offload.ts'
export type {
  ImageOffloadConfig,
  OffloadAgedImagesOptions,
  ResolvedProactiveImageOffloadConfig,
} from './image-offload.ts'

export const name = 'compaction-image-offload'
export const inject = ['agents', 'sessions']

export const Config: z<ImageOffloadConfig> = z.object({
  maxRetainedImages: z.number().step(1).min(0),
  offloadTargetImages: z.number().step(1).min(0),
  protectRecentUserTurns: z.number().step(1).min(0).default(DEFAULT_PROTECT_RECENT_USER_TURNS),
  protectRecentObservationSteps: z.number().step(1).min(0).default(DEFAULT_PROTECT_RECENT_OBSERVATION_STEPS),
})

/**
 * Mount proactive pre-step offloading (when `maxRetainedImages` is configured)
 * and reactive agent and summary recovery listeners.
 * @param ctx - the plugin context.
 * @param config - optional proactive aged-image offload configuration.
 */
export function apply(ctx: Context, config: ImageOffloadConfig = {}): void {
  const proactive = resolveImageOffloadConfig(config)
  ctx.sessions.registerMessageProjection(imageOffloadProjection)

  if (proactive !== undefined) {
    ctx.on('agent/pre-step', ({ agent, signal }, next): Promise<PreStepDecision> => {
      if (!signal.aborted) {
        try {
          const offloaded = offloadAgedImages(agent.session, proactive)
          if (offloaded > 0) {
            ctx.logger.info(
              `proactive image offload: offloaded ${String(offloaded)} aged image(s) `
              + `(maxRetainedImages=${String(proactive.maxRetainedImages)}, `
              + `protectRecentUserTurns=${String(proactive.protectRecentUserTurns)}, `
              + `protectRecentObservationSteps=${String(proactive.protectRecentObservationSteps)})`,
            )
          }
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`proactive image offload failed: ${message}; continuing the turn`)
        }
      }
      return next()
    })
  }

  ctx.on('agent/request-error', ({ agent, failure, signal }, next): Promise<RequestErrorAction> => {
    if (failure.code !== IMAGE_OFFLOAD_REQUIRED_CODE || failure.offloadImages === undefined || signal.aborted) return next()
    // A durable surface repair, not a provider retry: it spends no retry budget and logs no retry event.
    if (!offloadOldestImages(agent.session, agent.session.surface.nodes, failure.offloadImages)) return next()
    return Promise.resolve<RequestErrorAction>({ kind: 'retry' })
  })
  ctx.on('compaction/summary-error', ({ session, sourceEventSeqs, error, signal }, next) => {
    if (!(error instanceof LlmError)
      || error.code !== IMAGE_OFFLOAD_REQUIRED_CODE
      || error.failure.offloadImages === undefined) return next()
    signal?.throwIfAborted()
    if (!offloadOldestImages(session, sourceEventSeqs, error.failure.offloadImages)) return next()
    return true
  })
}
