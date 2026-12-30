/**
 * Shared AuxiliaryModel selection helper for background QQ tasks (curator, proactive reachout, fallback).
 *
 * @module packages/avenlo/qq/src/qq-auxiliary-selection.ts
 */

import type { LoggerLike } from './types.ts'

/** Structural contract matching `@deepseek-ai/dsh-auxiliary-model` `resolveForTask`. */
export interface AuxiliaryModelLike {
  resolveForTask(
    task: {
      readonly id: string
      readonly defaultModel: 'auxiliary'
      readonly defaultEffort: 'lowest' | 'inherit'
    },
    primary?: { readonly provider: string; readonly model: string },
    signal?: AbortSignal,
    options?: { readonly allowPrimaryFallback?: boolean },
  ): Promise<{
    readonly route: { readonly provider: string; readonly model: string }
    readonly release?: (() => void | Promise<void>) | undefined
  }>
}

/**
 * Resolve a background QQ LLM route strictly through `ctx.auxiliaryModel` with
 * `allowPrimaryFallback: false`. Never silently falls back to the primary chat model
 * or a hardcoded vendor model when `auxiliaryModel` is missing or exhausted.
 * @param opts - Auxiliary model service, task id, optional primary hint, signal, and logger.
 * @returns Selected `{ route, release }` or `{ route: null }` when unavailable.
 */
export async function resolveQqAuxiliarySelection(opts: {
  readonly auxiliaryModel: AuxiliaryModelLike | undefined
  readonly taskId: string
  readonly primaryHint?: { readonly provider: string; readonly model: string } | undefined
  readonly signal?: AbortSignal | undefined
  readonly log?: LoggerLike | undefined
}): Promise<{
  readonly route: { readonly provider: string; readonly model: string } | null
  readonly release?: (() => void | Promise<void>) | undefined
}> {
  const aux = opts.auxiliaryModel
  if (!aux || typeof aux.resolveForTask !== 'function') {
    opts.log?.warn?.(`[avenlo-qq] ${opts.taskId} skipped: auxiliaryModel service unavailable`)
    return { route: null }
  }
  const hasHint = Boolean(opts.primaryHint?.provider.trim() && opts.primaryHint.model.trim())
  try {
    const selected = await aux.resolveForTask(
      { id: opts.taskId, defaultModel: 'auxiliary', defaultEffort: 'lowest' },
      hasHint ? opts.primaryHint : undefined,
      opts.signal,
      { allowPrimaryFallback: false },
    )
    const provider = selected.route.provider.trim()
    const model = selected.route.model.trim()
    if (!provider || !model) {
      await selected.release?.()
      return { route: null }
    }
    return { route: { provider, model }, ...(selected.release !== undefined ? { release: selected.release } : {}) }
  } catch (err) {
    opts.log?.warn?.(
      `[avenlo-qq] ${opts.taskId} skipped: auxiliaryModel unavailable (${err instanceof Error ? err.message : String(err)})`,
    )
    return { route: null }
  }
}
