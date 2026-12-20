/** Durable model-selection intent and request-use projection. */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type {
  ModelSelection,
  ModelSelectionProjection,
  ModelSelectionProjectionState,
} from './types.ts'

type ModelSelectionStateEntry = ModelSelection & {
  readonly effortSource?: 'default' | 'explicit'
}

const modelSelectionSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1).optional(),
}).transform((value): ModelSelection => ({
  provider: value.provider,
  model: value.model,
  ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }),
})) satisfies z.ZodType<ModelSelection>

const modelSelectionStateEntrySchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1).optional(),
  effortSource: z.enum(['default', 'explicit']).optional(),
}).transform((value): ModelSelectionStateEntry => ({
  provider: value.provider,
  model: value.model,
  ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }),
  ...(value.effortSource === undefined ? {} : { effortSource: value.effortSource }),
})) satisfies z.ZodType<ModelSelectionStateEntry>

const modelSelectionProjectionStateSchema = z.object({
  lastUsed: modelSelectionStateEntrySchema.nullable(),
  pending: modelSelectionStateEntrySchema.nullable(),
}) as z.ZodType<ModelSelectionProjectionState>

const modelSelectionProjectionSchema = z.object({
  lastUsed: modelSelectionSchema.nullable(),
  next: modelSelectionSchema.nullable(),
}) as z.ZodType<ModelSelectionProjection>

/**
 * Advance durable model-selection state by one Session event.
 * @param state - selection state before the event.
 * @param event - next committed Session event.
 * @returns the original or advanced selection state.
 */
function applyModelSelectionProjection(
  state: ModelSelectionProjectionState,
  event: SessionEvent,
): ModelSelectionProjectionState {
  const currentLastUsed: ModelSelectionStateEntry | null = state.lastUsed
  const currentPending: ModelSelectionStateEntry | null = state.pending
  if (event.type === 'model/selection') {
    const normalized: ModelSelectionStateEntry = {
      provider: event.data.provider,
      model: event.data.model,
      ...(event.data.reasoningEffort === undefined ? {} : { reasoningEffort: event.data.reasoningEffort }),
      ...(event.data.effortSource === undefined ? {} : { effortSource: event.data.effortSource }),
    }
    return sameStateSelection(currentPending, normalized)
      ? state
      : { lastUsed: state.lastUsed, pending: normalized }
  }
  if (event.type !== 'request/header') return state
  const lastUsed: ModelSelectionStateEntry = {
    provider: event.data.header.config.provider,
    model: event.data.header.config.model,
    ...(event.data.header.config.reasoningEffort === undefined
      ? {}
      : {
        reasoningEffort: String(event.data.header.config.reasoningEffort),
        ...(event.data.header.adapterDefaults?.reasoningEffort === true ? { effortSource: 'default' as const } : {}),
      }),
  }
  const pending = sameSelection(currentPending, lastUsed) ? null : state.pending
  return sameStateSelection(currentLastUsed, lastUsed) && pending === state.pending
    ? state
    : { lastUsed, pending }
}

/** Model-selection projection retaining `effortSource` in Host state while exposing clean wire selections. */
export const modelSelectionProjection = {
  key: 'modelSelection',
  stateSchema: modelSelectionProjectionStateSchema,
  init: () => ({ lastUsed: null, pending: null }),
  apply: applyModelSelectionProjection,
  wire: {
    viewSchema: modelSelectionProjectionSchema,
    view: state => ({
      lastUsed: toWireSelection(state.lastUsed),
      next: toWireSelection(state.pending ?? state.lastUsed),
    }),
  },
  stateVersion: 3,
} satisfies ProjectionDefinition<'modelSelection', ModelSelectionProjectionState>

function toWireSelection(selection: ModelSelection | null): ModelSelection | null {
  return selection === null ? null : {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
  }
}

function sameSelection(left: ModelSelection | null, right: ModelSelection | null): boolean {
  return left === right || (left !== null && right !== null
    && left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort)
}

function sameStateSelection(
  left: ModelSelectionStateEntry | null,
  right: ModelSelectionStateEntry | null,
): boolean {
  return sameSelection(left, right) && left?.effortSource === right?.effortSource
}

/**
 * Register the durable model-selection projection when the registry is present.
 * @param ctx - Session Controller context.
 */
export function installModelSelectionProjection(ctx: Context): void {
  ctx.sessionProjections.register(modelSelectionProjection)
}
