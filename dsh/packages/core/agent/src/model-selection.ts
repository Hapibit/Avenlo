/** Agent-owned model selection, its durable projection, and scoped switch notices.
 * @module @deepseek-ai/dsh-agent/model-selection
 */
import type { Context } from '@deepseek-ai/cordis'
import type {
  Model,
  AgentOptions,
  PreStepDecision,
  ReasoningEffortSource,
  SourcedModelSelection,
  UserMessageSourceClassification,
  UserMessageSourceLike,
} from './runtime-types.ts'
import type { ModelSelection } from './types.ts'
import { boundContextSummary, createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import type { Session, EpochHeader } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'

/**
 * Durable model-selection state for one Session. An effort the adapter
 * defaulted on a recorded request is omitted, so later requests resolve the
 * default again instead of pinning it as a choice.
 */
export interface ModelSelectionProjectionState {
  /** Selection used by the latest recorded model request. */
  readonly lastUsed: ModelSelection | null
  /** Later recorded selection not yet used by a matching model request. */
  readonly pending: ModelSelection | null
}

/** Valid {@link ReasoningEffortSource} values accepted on model selections. */
const EFFORT_SOURCES: ReadonlySet<string> = new Set(['user', 'default', 'auto'])

/** Canonical `ContextFormed` forms identifying injected auxiliary user messages. */
export const AUXILIARY_USER_MESSAGE_FORMS: ReadonlySet<string> = new Set([
  'instructions',
  'catalog',
  'snapshot',
  'notice',
  'relay',
  'recall',
])

/** Known system-injected `user/message` source kinds that remain auxiliary even without `form`. */
export const AUXILIARY_USER_MESSAGE_KINDS: ReadonlySet<string> = new Set([
  'runtime-context',
  'model-selection',
  'repeat-tool-reminder',
  'memory-recall',
  'time-context',
  'tmux-context',
  'agent-instructions',
  'session-reference',
  'compaction',
])

/**
 * Classify a `user/message` source into direct human input, auxiliary
 * system/context injection, or another external source.
 * @param source - message source object carrying `kind` and optional `form`.
 * @returns structured classification metadata for downstream guards and plugins.
 */
export function classifyUserMessageSource(source: UserMessageSourceLike): UserMessageSourceClassification {
  if (source.kind === 'user') return { category: 'human', kind: 'user' }
  const form = typeof source.form === 'string' && AUXILIARY_USER_MESSAGE_FORMS.has(source.form)
    ? source.form
    : undefined
  if (AUXILIARY_USER_MESSAGE_KINDS.has(source.kind) || form !== undefined) {
    return {
      category: 'auxiliary',
      kind: source.kind,
      ...form === undefined ? {} : { form },
    }
  }
  return { category: 'other', kind: source.kind }
}

/**
 * Return whether a `user/message` source represents injected auxiliary context
 * (such as `runtime-context`, snapshots, notices, or reminders) rather than human input.
 * @param source - message source object carrying `kind` and optional `form`.
 * @returns true when the message is an auxiliary injected context message.
 */
export function isAuxiliaryUserMessageSource(source: UserMessageSourceLike): boolean {
  return classifyUserMessageSource(source).category === 'auxiliary'
}

/**
 * Return whether a `user/message` source represents direct human user input.
 * @param source - message source object carrying `kind` and optional `form`.
 * @returns true when the source kind is `'user'`.
 */
export function isHumanUserMessageSource(source: UserMessageSourceLike): boolean {
  return classifyUserMessageSource(source).category === 'human'
}

/**
 * Read a validated optional {@link ReasoningEffortSource} from a selection or options object.
 * @param selection - selection or options record that may carry `effortSource`.
 * @returns `'user'`, `'default'`, `'auto'`, or `undefined` when absent/unrecognized.
 */
export function readModelSelectionEffortSource(
  selection: Readonly<ModelSelection> | Readonly<AgentOptions> | null | undefined,
): ReasoningEffortSource | undefined {
  if (selection == null || !('effortSource' in selection)) return undefined
  const raw = (selection as { readonly effortSource?: unknown }).effortSource
  return typeof raw === 'string' && EFFORT_SOURCES.has(raw) ? (raw as ReasoningEffortSource) : undefined
}

/**
 * Attach an optional {@link ReasoningEffortSource} to a detached {@link ModelSelection}.
 * @param selection - base provider/model/effort selection.
 * @param effortSource - attribution for the reasoning effort (`'user'`, `'default'`, or `'auto'`).
 * @returns a detached {@link SourcedModelSelection} carrying `effortSource`.
 */
export function withEffortSource(
  selection: Readonly<ModelSelection>,
  effortSource: ReasoningEffortSource,
): SourcedModelSelection {
  return toSelection(selection.provider, selection.model, selection.reasoningEffort, effortSource)
}

/**
 * Build a detached selection, omitting absent effort and source attribution.
 * @param provider - provider route.
 * @param model - provider-owned model id.
 * @param reasoningEffort - explicit effort; omission follows adapter defaults.
 * @param effortSource - optional attribution for how the effort was selected.
 * @returns a detached selection.
 */
function toSelection(
  provider: string,
  model: string,
  reasoningEffort: ReasoningEffortId | undefined,
  effortSource?: ReasoningEffortSource,
): SourcedModelSelection {
  return {
    provider,
    model,
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
    ...effortSource === undefined ? {} : { effortSource },
  }
}

/**
 * Compare provider and model without comparing reasoning effort.
 * @param left - first selection.
 * @param right - second selection.
 * @returns whether both selections name the same route.
 */
function sameRoute(left: ModelSelection, right: ModelSelection): boolean {
  return left.provider === right.provider && left.model === right.model
}

/** Compare route and reasoning effort, ignoring optional effortSource attribution. */
function sameRouteAndEffort(left: ModelSelection | null, right: ModelSelection | null): boolean {
  return left === right || (left !== null && right !== null
    && sameRoute(left, right) && left.reasoningEffort === right.reasoningEffort)
}

/**
 * Compare complete selections, treating absent effort and effortSource as distinct values.
 * @param left - first selection, or no recorded selection.
 * @param right - second selection, or no recorded selection.
 * @returns whether both selections agree.
 */
function sameModelSelection(left: ModelSelection | null, right: ModelSelection | null): boolean {
  return sameRouteAndEffort(left, right)
    && readModelSelectionEffortSource(left) === readModelSelectionEffortSource(right)
}

/** Selection a recorded request used, omitting an effort the adapter defaulted. */
function selectionOfHeader({ config, adapterDefaults }: EpochHeader): ModelSelection {
  return toSelection(config.provider, config.model, adapterDefaults?.reasoningEffort === true ? undefined : config.reasoningEffort)
}

const effortSourceSchema = z.enum(['user', 'default', 'auto'])

const selectionSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1).transform(brandString<ReasoningEffortId>).exactOptional(),
  effortSource: effortSourceSchema.exactOptional(),
}).nullable()

/**
 * Session selection fold: recorded selections become
 * the pending choice, and each request header retires a matching one.
 */
export const modelSelectionProjectionDefinition: Required<ProjectionDefinition<'modelSelection', ModelSelectionProjectionState>> = {
  key: 'modelSelection',
  stateVersion: 3,
  stateSchema: z.object({ lastUsed: selectionSchema, pending: selectionSchema }),
  init: () => ({ lastUsed: null, pending: null }),
  apply: (state, event) => {
    if (event.type === 'model/selection') {
      const next = toSelection(
        event.data.provider,
        event.data.model,
        event.data.reasoningEffort,
        readModelSelectionEffortSource(event.data),
      )
      return sameModelSelection(state.pending, next) ? state : { ...state, pending: next }
    }
    if (event.type !== 'request/header') return state
    const headerSelection = selectionOfHeader(event.data.header)
    const pendingMatched = sameRouteAndEffort(state.pending, headerSelection)
    let carriedSource: ReasoningEffortSource | undefined
    if (pendingMatched) {
      carriedSource = readModelSelectionEffortSource(state.pending)
    } else if (sameRouteAndEffort(state.lastUsed, headerSelection)) {
      carriedSource = readModelSelectionEffortSource(state.lastUsed)
    }
    const lastUsed = toSelection(
      headerSelection.provider,
      headerSelection.model,
      headerSelection.reasoningEffort,
      carriedSource,
    )
    const pending = pendingMatched ? null : state.pending
    return sameModelSelection(state.lastUsed, lastUsed) && pending === state.pending ? state : { lastUsed, pending }
  },
  wire: {
    viewSchema: z.object({ lastUsed: selectionSchema, next: selectionSchema }),
    view: state => ({ lastUsed: state.lastUsed, next: state.pending ?? state.lastUsed }),
  },
}

/**
 * Read and record one Agent's model choices without resolving adapter defaults.
 * @param readState - driver-owned reader for this Session's selection projection.
 * @param session - Session receiving durable model selections.
 * @param options - live route fallback until a selection or request is recorded.
 */
export class AgentModel implements Model {
  constructor(
    private readonly readState: () => ModelSelectionProjectionState,
    private readonly session: Session,
    private readonly options: AgentOptions,
  ) {}

  current(): Readonly<ModelSelection> | undefined {
    const recorded = this.recordedSelection()
    if (recorded !== null) return { ...recorded }
    const { provider, model, reasoningEffort } = this.options
    const effortSource = readModelSelectionEffortSource(this.options)
    return provider && model ? toSelection(provider, model, reasoningEffort, effortSource) : undefined
  }

  select(selection: Readonly<SourcedModelSelection>): void {
    const normalized = toSelection(
      selection.provider,
      selection.model,
      selection.reasoningEffort,
      readModelSelectionEffortSource(selection),
    )
    if (sameModelSelection(this.recordedSelection(), normalized)) return
    this.session.append('model/selection', normalized)
  }

  private recordedSelection(): ModelSelection | null {
    const state = this.readState()
    return state.pending ?? state.lastUsed
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'model-selection': { kind: 'model-selection' } & ContextFormed
  }
}

function routeLabel(route: ModelSelection, other: ModelSelection): string {
  return route.provider === other.provider ? route.model : `${route.provider}/${route.model}`
}

function modelSwitchNotice(previous: ModelSelection, selected: ModelSelection) {
  const from = routeLabel(previous, selected)
  const to = routeLabel(selected, previous)
  return createUserMessage({
    content: [{
      type: 'text',
      text: `[model changed: assistant turns above this point were generated by ${from}; the session continues with ${to}]`,
    }],
    source: {
      kind: 'model-selection',
      form: 'notice',
      summary: boundContextSummary(`${from} → ${to}`),
    },
  })
}

/**
 * Add a model-switch notice when the step's fixed route differs from the
 * last request header. The notice follows the step's input and precedes any
 * context snapshot, so it stays adjacent to the history it describes. Effort-only
 * changes and empty no-request decisions add no notice; a failure before header
 * persistence repeats it on the next step.
 * Install in the selected Agent's unpublished setup scope.
 * @param agentCtx - The selected Agent's scoped context.
 * @returns Disposer for the scoped pre-step listener.
 */
export function installModelSelection(agentCtx: Context): () => void {
  return agentCtx.on(
    'agent/pre-step',
    async ({ agent, messages, signal, step, modelSelection }, next): Promise<PreStepDecision> => {
      const decision = await next()
      if (decision.kind === 'reject' || signal.aborted) return decision
      // The loop skips an empty first step and an emptied offered continuation.
      if (decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision
      const previous = agent.session.requestHeader()?.config
      if (
        previous === undefined
        || (modelSelection.provider === previous.provider && modelSelection.model === previous.model)
      ) return decision
      const admitted = decision.messages
      // Context snapshots (runtime, time, tmux) trail the input; the notice goes before the first one.
      const snapshot = admitted.findIndex(message => 'form' in message.source && message.source.form === 'snapshot')
      const at = snapshot === -1 ? admitted.length : snapshot
      return { ...decision, messages: [...admitted.slice(0, at), modelSwitchNotice(previous, modelSelection), ...admitted.slice(at)] }
    },
    { prepend: true },
  )
}
