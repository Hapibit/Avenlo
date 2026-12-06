# Plan Mode

English | [中文](plan.zh.md)

Plan mode is logged per-agent collaboration state owned by [dsh-plan-mode](../../packages/plan/plan-mode) (`ctx.planMode`, `PlanModeController`): while active, a deployment-owned guidance section is included in each model request, and a guard denies tools without a proven read-only or allowed interaction definition. [Sandbox mode](sandbox.md) and [approval policy](approval.md) enforce restrictions independently. The guard relies on trusted Host definitions and hooks; it does not isolate malicious same-process plugins. The package is optional and does not replace the agent loop. The [package README](../../packages/plan/plan-mode/README.md) owns model experience and limitations.

Source: [`packages/plan/plan-mode/src/index.ts`](../../packages/plan/plan-mode/src/index.ts)

## Logged state and recovery

`plan/mode` (`{ active: boolean }`) is a log-only, whole-value-replace [session event](session.md): durable and replayable, never in the model transcript. The optionally registered `plan` unit folds committed mode, command settlement, and the mode recorded at the latest request header. `ctx.planMode` reads that state through `stateOf()`; the first dependent access fails if the registry, `plan` key, or `turnBoundary` key is absent. Clients receive only `{ active, pending }`; resume, fork, and compaction recover both from the log. The complete event declaration is in the [persistence log event catalog](../persistence-catalog.md).

## Pending selections and the pre-step append

With no open turn, a selection commits immediately. During an open turn it remains pending until the next accepted in-turn pre-step; selecting plan is restrictive immediately, and a pending exit stays restrictive until it commits. A selection never forces continuation. `set(agent, active)` and `get(agent)` expose the selected and committed states.

While a turn is open, the prepended `agent/pre-step` listener calls downstream listeners first and appends the pending selection only after they accept the step. An append failure leaves the selection pending for a later accepted pre-step. A user selection produces a notice only when the last logged request header described the other state. A selection made after a turn's final accepted pre-step remains process-local and is lost if the process exits before another accepted pre-step ([README limitation](../../packages/plan/plan-mode/README.md#known-limitations-and-deferred-work)).

## Configuration

```ts type-equiv
/** Deployment-owned plan guidance. */
interface PlanModeConfig {
  /** Guidance rendered as the `plan:policy` prompt section while plan mode is active. */
  section: string
}
```

A missing, blank, or non-string `section` and any unknown key fail at plugin load rather than being ignored. While plan mode is active, the exact `section` text renders as the `plan:policy` [system-prompt section](system-prompt.md) at order 500; inactive plan mode contributes no text.

## The exit tool and the `/plan` command

[`exit_plan_mode`](../tool-catalog.md#deepseek-aidsh-plan-mode) stays registered while inactive; execution outside plan mode fails. In plan mode it requires a complete markdown plan starting with a `#` heading and presents it through the [user-questions seam](user-questions.md). Approval records a pending exit, so the current tool batch remains restricted. PTC deployments present native tools during planning and restore PTC on exit; arbitrary programs and unclassified tools fail closed. A dismissed review concludes the turn, and a missing interaction channel or service reload fails the call without leaving plan mode.

When [`ctx.commands`](commands.md) is composed, the plugin registers `/plan [off|message]`: bare `/plan` selects plan mode, any other non-empty message selects it and then submits the text through `agent.steer()` so it becomes the next step's ordinary logged user message under plan guidance, and the exact argument `off` selects inactive, which also cancels a pending entry before it is appended and becomes visible to a request.

## The service

`ctx.planMode` owns the logged plan state, applies and narrates selected state at step start, and owns the `plan:policy` section, the `/plan` command, and the stable exit tool; `get`/`set` signatures are in the generated [service catalog](#ctxplanmode--planmodecontroller).

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxplanmode--planmodecontroller"></a>

### `ctx.planMode` — `PlanModeController`

`ctx.planMode`: owns logged plan state, applies and narrates selected state at step start, the `plan:policy` section, the `/plan` command, and the stable exit tool. Client carriers expose the projection's cropped `{ active, pending }` view.

```ts cordis-catalog
/**
 * Read the logged plan state and any selected state awaiting the next
 * accepted in-turn pre-step.
 *
 * @param agent The agent to read.
 * @returns Current logged state plus a pending selection, when present.
 */
get(agent: Agent): { active: boolean; pending?: boolean }

/**
 * Whether this Agent or an exact live runtime owner is in or entering plan mode.
 * @param agent The agent whose plan-mode restriction is read.
 * @returns Whether this agent or an exact live runtime owner in its chain is in or entering plan mode.
 */
isRestricted(agent: Agent): boolean

/**
 * Subscribe to runtime plan-mode transitions (parent mode switches, pending-intent
 * changes, and agent ownership creation/disposal) so control streams can push
 * derived child updates without fabricating child session events.
 *
 * @param listener - Zero-argument callback invoked synchronously after transitions.
 * @returns Unsubscribe callback.
 */
subscribe(listener: () => void): () => void

/**
 * Whether a live runtime owner ancestor (`agents.isOwnedBy`) of `agent` is
 * currently in or entering plan mode.
 *
 * @param agent - The agent whose live owning lineage is checked.
 * @returns `true` when any live owner above `agent` restricts it to plan mode.
 */
hasRestrictedOwner(agent: Agent): boolean

/**
 * Compute the live wire projection for `agent`, combining its own logged/pending
 * plan mode with any runtime-inherited restriction from live owning parent sessions
 * without mutating or fabricating events in `agent.session`.
 *
 * @param agent - Live Agent whose effective plan projection is computed.
 * @param base - Optional already-read wire projection from `sessionProjections`.
 * @returns Enriched {@link PlanProjection} carrying `effectiveActive` and `inheritedActive`.
 */
effectiveProjection(agent: Agent, base?: PlanProjection): PlanProjection

/**
 * Select whether plan mode should be active. Between turns the method
 * appends the change immediately because no in-turn pre-step will run until
 * another prompt starts a turn. The open-turn fold is the idle signal:
 * agent status stays `running` through post-turn checkpointing, when no
 * further in-turn pre-step runs. During an open turn the selection remains
 * pending until the next accepted in-turn pre-step. Repeated selection of
 * the current or already-pending state is a no-op.
 *
 * @param agent The agent to switch.
 * @param active Whether plan mode should be active.
 * @returns what happened: `committed` (logged now), `queued` (awaiting the
 * next accepted in-turn pre-step), `cancelled` (an opposite pending selection
 * was cleared; the logged state already matches), or `noop` (already in that
 * state).
 */
set(agent: Agent, active: boolean): 'committed' | 'queued' | 'cancelled' | 'noop'
```

Types: [Agent](core.md)

Source: [`packages/plan/plan-mode/src/index.ts`](../../packages/plan/plan-mode/src/index.ts)
<!-- END GENERATED cordis-surface -->
