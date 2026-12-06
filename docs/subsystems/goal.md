# Same-session goals

English | [中文](goal.zh.md)

Types shared by the event-sourced goal service and its policy consumers. The [goal-domain reference](../../packages/goal/goal/README.md) owns the persistence and activation decisions; this page records the exact fields and variants from [`packages/goal/goal/src/types.ts`](../../packages/goal/goal/src/types.ts).

## Identity and lifecycle

`GoalId` is a [branded id](core.md#branded-ids). A caller mutates one exact revision through `GoalRef`; every accepted durable mutation increments the revision.

```ts type-equiv
/** Compare-and-set identity for one exact goal revision. */
interface GoalRef {
  /** Stable goal identity. */
  readonly id: GoalId
  /** Positive revision; every durable mutation increments it. */
  readonly revision: number
}
```

The durable phase answers what happened to the objective. Process-local activation separately answers whether a continuation consumer may start another round.

```ts type-equiv
/** Durable continuation phase. Activation is process-local and separate. */
type GoalPhase =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'complete'
```

Blocking is the single durable stopped-by-a-problem state. Its policy-owned reason carries a stable lower-kebab-case code for routing and a free-form explanation for humans and models.

```ts type-equiv
/** Machine-routable and human-readable explanation for a blocked goal. */
interface GoalBlockReason {
  /** Stable lower-kebab-case classification chosen by the blocking policy. */
  readonly code: string
  /** Non-empty explanation shown to humans and models. */
  readonly message: string
}
```

```ts type-equiv
/** Full durable state written by every non-clear goal mutation. */
interface GoalSnapshot extends GoalRef {
  /** Human-requested completion objective. */
  readonly objective: string
  /** Durable lifecycle phase. */
  readonly phase: GoalPhase
  /** Present exactly while `phase` is `blocked`. */
  readonly blockedReason?: GoalBlockReason
  /** Total admitted goal-round cap. */
  readonly maxGoalRounds: number
}
```

```ts type-equiv
/** Current goal projection, including values derived from the session log. */
interface GoalView extends GoalSnapshot {
  /** Highest admitted round number for this goal. */
  readonly roundsStarted: number
  /** Epoch milliseconds of the create mutation. */
  readonly createdAt: number
  /** Epoch milliseconds of the latest mutation. */
  readonly updatedAt: number
  /** Process-local continuation eligibility; never persisted. */
  readonly activation: GoalActivation
}
```

The service also publishes process-local activation edges without changing durable state; clients consume this event for live status.

```ts type-equiv
/** Live process-local activation update forwarded to UI clients. */
interface GoalActivationChanged {
  /** Session whose live goal activation changed. */
  readonly sessionId: SessionId
  /** Current exact activation, absent when no goal is current. */
  readonly goal?: {
    /** Exact current goal identity. */
    readonly id: GoalId
    /** Exact current goal revision. */
    readonly revision: number
    /** Current process-local continuation state. */
    readonly activation: GoalActivation
  }
}
```

## Durable changes

Every mutation is a durable `goal/change` session event whose payload is either a complete post-mutation snapshot or a clear tombstone. The strict fold and persisted projection derive lifecycle state only from these events; inbox mutations do not affect goal state.

```ts type-equiv
/** Full-snapshot goal mutation committed by a durable `goal/change` event. */
interface GoalSnapshotChangeMeta {
  readonly kind: 'goal/change'
  readonly version: 1
  readonly operation: Exclude<GoalOperation, 'clear'>
  readonly goal: GoalSnapshot
  readonly roundsStarted: number
  readonly createdAt: number
  readonly updatedAt: number
}
```

```ts type-equiv
/** Tombstone retained when the current goal is cleared. */
interface GoalClearChangeMeta {
  readonly kind: 'goal/change'
  readonly version: 1
  readonly operation: 'clear'
  readonly cleared: GoalRef
  readonly clearedAt: number
}
```

A continuation consumer attributes each admitted user-message turn with a positive, sequential round number and the current revision; only these admitted `user/message` events advance `roundsStarted`. Replay rejects non-positive rounds, gaps, stale revisions, stopped phases, and cap overflow.

```ts type-equiv
/** Message attribution for admitted continuation rounds. */
interface GoalMessageSource {
  readonly kind: 'goal'
  readonly goalId: GoalId
  readonly revision: number
  /** Positive admitted continuation round. */
  readonly round: number
}
```

## Requests and notifications

Creation separates caller omission from the deployment choice, which `create()` resolves internally. An edit is a partial replacement whose runtime validator requires at least one field. Every mutation notification carries the accepted operation and exact revision; clear omits `goal`.

```ts type-equiv
/** Input whose omitted round cap is resolved by the service configuration. */
interface CreateGoalRequest {
  readonly objective: string
  readonly maxGoalRounds?: number
}
```

```ts type-equiv
/** Fields changed by an edit; at least one must be present. */
interface EditGoalRequest {
  readonly objective?: string
  readonly maxGoalRounds?: number
}
```

```ts type-equiv
/** Live notification after one durable goal mutation commits. */
interface GoalChanged {
  readonly operation: GoalOperation
  readonly ref: GoalRef
  /** Absent for a clear tombstone. */
  readonly goal?: GoalView
}
```

## Service behavior

[`GoalService`](../../packages/goal/goal/src/index.ts) resolves creation defaults, reads strict replay from the optionally registered `goal` projection, enforces exact-live-agent identity and compare-and-set mutations, and emits contained `goal/changed` notifications. Its first dependent access fails if the projection registry or key is absent. The package [README](../../packages/goal/goal/README.md) defines the callable API and model-visible contract.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxgoals--goalservice"></a>

### `ctx.goals` — `GoalService`

Goal service (`ctx.goals`) backed exclusively by the owning session log.

```ts cordis-catalog
/**
 * Open a one-shot in-process proof for an owner-authorized Web prompt invocation.
 * This is not a Remote operation; other callers receive no admission capability.
 * @param sessionId - session named by the validated Remote request.
 * @param requestId - request identity named by that request.
 * @returns A capability to stage its exact message, or undefined outside the permitted invocation.
 */
openWebPromptAdmission(sessionId: SessionId, requestId: string): GoalWebPromptAdmission | undefined

/**
 * Open a one-shot in-process proof for a non-browser local host human prompt.
 * This is not a Remote operation and refuses Remote invocations and nested agent initiators.
 * @param channel - trusted local host channel issuing the prompt.
 * @param sessionId - target root session identity.
 * @returns A capability to stage one exact prompt message, or undefined when unauthorized.
 */
openHostPromptAdmission(channel: GoalHostPromptChannel, sessionId: SessionId): GoalWebPromptAdmission | undefined

/**
 * Check one unchanged feedback message without granting human authority.
 * @param agent - exact live recipient.
 * @param message - inbox message being classified.
 * @returns Whether the owning producer admitted this message in this process.
 */
isWorkFeedback(agent: Agent, message: UserMessage): boolean

/**
 * Preserve a producer-owned feedback proof only across an unadmitted restore.
 * @param agent - exact live owner of the claimed message.
 * @param message - unchanged message returned by the claim.
 * @param restore - synchronous reinsertion into the owner's inbox.
 */
withWorkFeedbackRestore(agent: Agent, message: UserMessage, restore: () => void): void

/**
 * Preserve an unadmitted Web prompt only across the driver's synchronous restore.
 * @param agent - exact live owner of the claimed message.
 * @param message - unchanged message returned by the claim.
 * @param restore - operation that reinserts that message into the owner's inbox.
 */
withWebPromptRestore(agent: Agent, message: UserMessage, restore: () => void): void

/**
 * Preserve an unadmitted direct human prompt only across a synchronous restore.
 * @param agent - exact live owner of the claimed message.
 * @param message - unchanged message returned by the claim.
 * @param restore - operation that reinserts that message into the owner's inbox.
 */
withDirectPromptRestore(agent: Agent, message: UserMessage, restore: () => void): void

/**
 * Check whether one unchanged Web prompt was admitted in the currently open turn.
 * @param agent - exact live root agent.
 * @param messageId - identity of the prompt being checked.
 * @param turnStartSeq - start of the current model turn.
 * @param ref - exact goal revision, or null when no goal was current.
 * @returns Whether this process retained a matching committed Web admission.
 */
hasWebPromptAdmission(agent: Agent, messageId: MessageId, turnStartSeq: SessionSeq, ref: GoalRef | null): boolean

/**
 * Check whether one unchanged direct human prompt was admitted in the currently open turn.
 * @param agent - exact live root agent.
 * @param messageId - identity of the prompt being checked.
 * @param turnStartSeq - start of the current model turn.
 * @param ref - exact goal revision, or null when no goal was current.
 * @returns Whether this process retained a matching committed direct human admission.
 */
hasDirectPromptAdmission(agent: Agent, messageId: MessageId, turnStartSeq: SessionSeq, ref: GoalRef | null): boolean

/**
 * Find the latest direct human prompt admitted in the currently open turn.
 * @param agent - exact live root agent.
 * @param turnStartSeq - start of the current model turn.
 * @param ref - exact goal revision, or null when no goal was current.
 * @returns The admitted prompt message id, or undefined when none qualifies.
 */
findDirectPromptAdmission(agent: Agent, turnStartSeq: SessionSeq, ref: GoalRef | null): MessageId | undefined

/**
 * Retain one verified Web request across its own synchronous Goal mutation.
 * Unrelated Goal changes or new input invalidate continuation authority.
 * @param agent - exact live request owner.
 * @param turnStartSeq - current model turn's start.
 * @param ref - exact Goal state before this operation, or null before creation.
 * @param mutate - one synchronous Goal operation returning its committed view.
 * @returns The operation's confirmed view; failed revalidation never retains the proof.
 * @throws GoalError when a concurrent Goal mutation makes the operation result stale.
 */
withWebPromptMutation(agent: Agent, turnStartSeq: SessionSeq, ref: GoalRef | null, mutate: () => GoalView): GoalView

/**
 * Retain one verified direct human prompt across its own synchronous Goal mutation.
 * Unrelated Goal changes or new input invalidate continuation authority.
 * @param agent - exact live request owner.
 * @param turnStartSeq - current model turn's start.
 * @param ref - exact Goal state before this operation, or null before creation.
 * @param mutate - one synchronous Goal operation returning its committed view.
 * @returns The operation's confirmed view; failed revalidation never retains the proof.
 * @throws GoalError when a concurrent Goal mutation makes the operation result stale.
 */
withDirectPromptMutation(agent: Agent, turnStartSeq: SessionSeq, ref: GoalRef | null, mutate: () => GoalView): GoalView

/**
 * Read the current goal for one exact live agent.
 * @param agent - owning live agent.
 * @returns a fresh view or `undefined` when no goal is current.
 * @throws {@link GoalError} when the agent is not the registry's live instance.
 */
@Remote('get') get(agent: Agent): GoalView | undefined

/**
 * Remove process-local continuation authority without changing durable goal
 * phase or revision. Lifecycle owners use this before unloading a driver;
 * a later human-authorized {@link resume} records the new activation edge.
 * @param agent - owning live agent.
 * @returns a fresh disarmed view, or `undefined` when no goal is current.
 */
disarm(agent: Agent): GoalView | undefined

/**
 * Create and arm a goal. A completed goal may be replaced; every other
 * current phase must be cleared or resumed instead.
 * @param agent - owning live agent.
 * @param request - objective and optional round cap.
 * @returns the created live view.
 */
create(agent: Agent, request: CreateGoalRequest): GoalView

/**
 * Edit objective and/or round cap without changing phase.
 * @param agent - owning live agent.
 * @param ref - expected current revision.
 * @param request - at least one replacement field.
 * @returns the edited view.
 */
@Remote('edit') edit(agent: Agent, ref: GoalRef, request: EditGoalRequest): GoalView

/**
 * Pause an active goal and disarm automatic continuation.
 * @param agent - owning live agent.
 * @param ref - expected current revision.
 * @returns the paused view.
 */
@Remote('pause') pause(agent: Agent, ref: GoalRef): GoalView

/**
 * Resume and arm a stopped goal, or rearm an active goal after a
 * session-start edge, while its round budget still has capacity.
 * @param agent - owning live agent.
 * @param ref - expected current revision.
 * @returns the active view.
 */
@Remote('resume') resume(agent: Agent, ref: GoalRef): GoalView

/**
 * Mark a current non-complete goal complete and disarm it.
 * @param agent - owning live agent.
 * @param ref - expected current revision.
 * @returns the completed view.
 */
@Remote('complete') complete(agent: Agent, ref: GoalRef): GoalView

/**
 * Mark an active goal blocked and disarm it.
 * @param agent - owning live agent.
 * @param ref - expected current revision.
 * @param reason - policy-owned stable code and human-readable explanation.
 * @returns the blocked view with its durable reason.
 */
block(agent: Agent, ref: GoalRef, reason: GoalBlockReason): GoalView

/**
 * Clear the current goal while retaining a durable tombstone and history.
 * @param agent - owning live agent.
 * @param ref - expected current revision.
 * @returns the tombstone ref whose revision is one past the cleared snapshot.
 */
@Remote('clear') clear(agent: Agent, ref: GoalRef): GoalRef

/**
 * Create one Goal through the remote boundary.
 * @param agent - exact live Agent resolved from the wire identity.
 * @param request - objective and optional round cap.
 * @returns the created Goal identity.
 */
@Remote('create') remoteExportCreate(agent: Agent, request: CreateGoalRequest): CreateGoalResult
```

Types: [Agent](core.md) · [MessageId](llm-streaming.md) · [SessionId](core.md) · [SessionSeq](session.md) · [UserMessage](session.md)

Source: [`packages/goal/goal/src/index.ts`](../../packages/goal/goal/src/index.ts)

<a id="goal-events"></a>

### `goal/*` events

<a id="goalactivation-changed--emit"></a>

#### `goal/activation-changed` — emit

Process-local goal activation changed for one session.

```ts cordis-catalog
/**
 * Process-local goal activation changed for one session.
 * @mode emit
 * @param payload - session id and the exact current goal activation, or no goal after a clear.
 */
'goal/activation-changed'(payload: GoalActivationChanged): void
```

Source: [`packages/goal/goal/src/types.ts`](../../packages/goal/goal/src/types.ts)

<a id="goalchanged--emit"></a>

#### `goal/changed` — emit

Goal mutation accepted by one live agent. The matching `goal/change` session event has already committed. Listener failures are contained. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent.

```ts cordis-catalog
/**
 * Goal mutation accepted by one live agent. The matching `goal/change`
 * session event has already committed. Listener failures are contained.
 * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent.
 * @param payload.agent - agent whose session owns the goal.
 * @param payload.change - fresh current projection or clear tombstone.
 * @mode emit
 */
'goal/changed'(this: import('@deepseek-ai/dsh-scope').Scoped<Agent>, payload: { agent: Agent; change: GoalChanged }): void
```

Types: [Agent](core.md) · [Scoped](scope.md)

Source: [`packages/goal/goal/src/domain.ts`](../../packages/goal/goal/src/domain.ts)

<a id="goaldecision--serial"></a>

#### `goal/decision` — serial

Ask the live goal driver to decide the exact current continuation boundary.

```ts cordis-catalog
/**
 * Ask the live goal driver to decide the exact current continuation boundary.
 * @param payload.agent - exact live owner of the goal.
 * @param payload.ref - goal identity and revision presented by the caller.
 * @param payload.round - latest admitted goal round.
 * @param payload.turnStartSeq - current model turn's committed start.
 * @param payload.action - whether to continue, yield, or wait.
 * @returns The driver's admission result, or undefined when no driver serves the agent.
 * @mode serial
 */
'goal/decision'(this: import('@deepseek-ai/dsh-scope').Scoped<Agent>, payload: { agent: Agent ref: GoalRef round: number turnStartSeq: SessionSeq action: GoalDecisionAction }): GoalDecisionResult | undefined
```

Types: [Agent](core.md) · [Scoped](scope.md) · [SessionSeq](session.md)

Source: [`packages/goal/goal/src/domain.ts`](../../packages/goal/goal/src/domain.ts)

<a id="goalmodel-resume--serial"></a>

#### `goal/model-resume` — serial

Resolve a model-origin resume while a driver-owned decision is pending.

```ts cordis-catalog
/**
 * Resolve a model-origin resume while a driver-owned decision is pending.
 * @param payload.agent - exact live owner of the goal.
 * @param payload.ref - goal identity and revision presented by the caller.
 * @param payload.turnStartSeq - current model turn's committed start.
 * @param payload.signal - cancellation of the originating model tool call.
 * @returns A resumed goal or a refusal; undefined means no driver is available.
 * @mode serial
 */
'goal/model-resume'(this: import('@deepseek-ai/dsh-scope').Scoped<Agent>, payload: { agent: Agent ref: GoalRef turnStartSeq: SessionSeq signal: AbortSignal }): { readonly kind: 'resumed'; readonly goal: GoalView } | { readonly kind: 'rejected'; readonly reason: string } | undefined
```

Types: [Agent](core.md) · [Scoped](scope.md) · [SessionSeq](session.md)

Source: [`packages/goal/goal/src/domain.ts`](../../packages/goal/goal/src/domain.ts)

<a id="goalround-authority--serial"></a>

#### `goal/round-authority` — serial

Complete or block a goal only while the exact driver round remains admitted.

```ts cordis-catalog
/**
 * Complete or block a goal only while the exact driver round remains admitted.
 * @param payload.agent - exact live owner of the goal.
 * @param payload.ref - current goal identity and revision.
 * @param payload.round - admitted positive round.
 * @param payload.turnStartSeq - current model turn's committed start.
 * @param payload.action - requested terminal transition.
 * @param payload.blockedReason - concrete condition when blocking.
 * @param payload.signal - cancellation of the originating model tool call.
 * @returns The committed view or a refusal; undefined means no driver is available.
 * @mode serial
 */
'goal/round-authority'(this: import('@deepseek-ai/dsh-scope').Scoped<Agent>, payload: { agent: Agent ref: GoalRef round: number turnStartSeq: SessionSeq action: 'complete' | 'blocked' blockedReason?: string signal: AbortSignal }): | { readonly accepted: true; readonly goal: GoalView } | { readonly accepted: false; readonly reason: string } | Promise<{ readonly accepted: true; readonly goal: GoalView } | { readonly accepted: false; readonly reason: string } | undefined> | undefined
```

Types: [Agent](core.md) · [Scoped](scope.md) · [SessionSeq](session.md)

Source: [`packages/goal/goal/src/domain.ts`](../../packages/goal/goal/src/domain.ts)

<a id="goalverify-completion--serial"></a>

#### `goal/verify-completion` — serial

Verify whether an autonomous goal round's claimed completion passes objective checks before committing.

```ts cordis-catalog
/**
 * Verify whether an autonomous goal round's claimed completion passes objective checks before committing.
 * @param payload.agent - exact live owner of the goal.
 * @param payload.ref - current goal identity and revision being completed.
 * @param payload.round - admitted positive round requesting completion.
 * @param payload.turnStartSeq - current model turn's committed start.
 * @param payload.signal - combined cancellation signal across tool call and driver unload.
 * @returns `{ passed: false, reason }` to reject completion, or `{ passed: true }` / `undefined` to continue remaining verifiers.
 * @mode serial
 */
'goal/verify-completion'(this: import('@deepseek-ai/dsh-scope').Scoped<Agent>, payload: { agent: Agent ref: GoalRef round: number turnStartSeq: SessionSeq signal: AbortSignal }): | { readonly passed: true } | { readonly passed: false; readonly reason: string } | Promise<{ readonly passed: true } | { readonly passed: false; readonly reason: string } | undefined | void> | undefined | void
```

Types: [Agent](core.md) · [Scoped](scope.md) · [SessionSeq](session.md)

Source: [`packages/goal/goal/src/domain.ts`](../../packages/goal/goal/src/domain.ts)
<!-- END GENERATED cordis-surface -->
