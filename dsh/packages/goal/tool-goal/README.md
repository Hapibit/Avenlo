---
description: "The model-facing goal tools for users and maintainers choosing, composing, or debugging get_goal, create_goal, and update_goal."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-goal

English | [中文](README.zh.md)

## Summary

`dsh-tool-goal` lets a model read persisted goals and infer a goal for automatic continuation across rounds from a direct human request. Creating, editing, pausing, or resuming requires that direct request in a top-level agent turn; completing or blocking also works in an autonomous goal round. Updates require the exact goal id and revision returned by a prior read. `resume` rearms active-but-disarmed or blocked goals with remaining round capacity, while users resume durable paused goals through Web or `/goal resume`. Autonomous blocking requires the same condition for a configurable threshold of three consecutive rounds by default.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `dsh-tool-goal` beside the goal service when the model should create and update persisted goals itself. The tools are the model-facing half of the goal surface; the `/goal` command is the human-facing half, and the continuation driver uses the same tools to complete or block goals at the end of autonomous rounds.

### Tools

All three tools return the same compact JSON — `{ goal: null }` when no goal is current, otherwise the goal's id, revision, objective, phase, rounds started, round cap, optional blocker reason, and whether continuation is armed — matching what Native callers already render.

| Tool | What it does |
|---|---|
| `get_goal()` | Reads the current goal, or `null` when none is current |
| `create_goal(objective, max_goal_rounds?)` | Creates one goal from a direct top-level human turn |
| `update_goal(goal_id, revision, action, objective?, max_goal_rounds?, blocked_reason?, decision_round?)` | Mutates the exact goal revision or submits a `continue`, `yield`, or `wait` decision |

Call `get_goal` before `update_goal` and copy the exact `goal_id` and `revision`; all calls are exclusive, so a model-ordered batch observes earlier mutations and their new revisions. Replacements belong only to `edit`; `blocked_reason` is required only for `blocked` and is persisted with the stable code `model-reported`. Strict-schema empty-string and zero fillers count as omitted, while meaningful values remain limited to their action.

For `continue`, `yield`, or `wait`, set `decision_round` to the current `roundsStarted`. The driver binds the decision to the current live agent and turn. New input invalidates an older decision. `wait` and `yield` disarm later goal rounds without cancelling work already running; they do not schedule unstarted work by dependency.

### Configure it

```yaml
- id: tool-goal
  name: '@deepseek-ai/dsh-tool-goal'
  config:
    blockedAfterConsecutiveRounds: 3
```

The value must be a positive safe integer. It supplies both the hard lower bound on model self-blocking and the number named in model guidance. The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-goal) is the exhaustive source for every accepted field.

### Authority rules

The tools execute only for the exact live calling agent inside its active driver with an open turn. `create`, `edit`, `pause`, and `resume` require an admitted owner Web prompt for the current Goal state; a `user` source label alone is insufficient. `resume` rejects a durable paused goal before the goal service runs; that state belongs to the user-facing resume path, and all resume paths require remaining round capacity. `complete` and `blocked` also accept a current goal round verified and committed by the driver: an autonomous blocked call is mechanically rejected until the configured number of goal rounds has been admitted; the model judges whether the same condition persisted across consecutive rounds and must describe it in `blocked_reason`.

An autonomous round that successfully reports `complete` or `blocked` also ends the physical turn after that step, and the model receives a closing instruction to write the final message to the user. Direct-human mutations never trigger that stop: the assistant may acknowledge the change and the loop keeps concurrent human steering available.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the tools enforce authority and render output; the observable contract is covered in [Use this package](#use-this-package).

### Design

- **Authority at execution.** Every call resolves the exact live agent, its inherited `AgentRegistry` initiator, running status, and an open turn; `create`, `edit`, `pause`, and `resume` additionally require the current root agent's exact admitted owner Web prompt. A durable paused goal fails the `resume` action with `GOAL_TOOL_RESUME_PAUSED`; the user-facing command or Web control owns that transition. Durable fork lineage does not demote a resumed root; live subagent ownership does.
- **Input attribution.** The process-local Web admission binds the authenticated browser Gateway invocation, message, turn, and current Goal state; a verified synchronous tool mutation can advance that same request to its resulting revision. A `user` source label alone does not grant this authority.
- **System-prompt guidance with the configured threshold.** The package registers one `tool:goal` system-prompt section whose fixed text interpolates `blockedAfterConsecutiveRounds`; the same value is the hard lower bound for autonomous blocked calls at execution.
- **Wrap-up context for terminal rounds.** A successful autonomous `complete` or `blocked` defers a closing `<goal_complete>` or `<goal_blocked>` instruction so the model addresses the user once before the turn ends; direct-human mutations never defer this context.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: tool registration, config, system-prompt section, result rendering |
| [`src/authority.ts`](src/authority.ts) | Execution-time authority checks and goal-round acceptance |
| [`src/wrapup.ts`](src/wrapup.ts) | Closing-message instruction for terminal autonomous updates |

### Tool output

All three tools share one canonical output: the compact JSON `{ goal: null }` or `{ goal: { id, revision, objective, phase, roundsStarted, maxGoalRounds, blockedReason? }, activation }`. `activation` in a result is a live observation and never becomes replay authority. UI clients receive pure generic cards — read for `get_goal`, other for mutations.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The tools are the model-facing half of the goal surface; read these pages for the state they mutate and the policy they defer to.

- [Goal service](../goal/README.md) — the goal state and lifecycle the tools mutate.
- [Goal group map](../README.md) — the goal packages and how they compose.
- [Generated tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-goal) — the exact schemas the model receives.
- [Goal-tool Agent Note](../../../.agents/notes/implemented/feature/2026-07-19-model-facing-goal-tools.md) — the authority split and UX decisions.

-----

<a id="model-experience"></a>
## Model Experience

### System prompt

#### What the model sees

A fixed goal policy describes when to infer intent for automatic continuation, checks current state and remaining rounds before rearming, explains paused-goal recovery, and distinguishes autonomous blocking from direct human requests. Durable paused resume is rejected at execution with `GOAL_TOOL_RESUME_PAUSED`; the user-facing goal control owns that transition. The configured threshold is interpolated into that guidance.

##### Goal policy

```markdown
create_goal may infer goal intent from a direct human request only when the request calls for automatic cross-round continuation; ordinary multi-step requests, investigation, or delegation do not need a goal. Resume or fork disarms an active goal; read get_goal first if available before continuing or acting on it, and never resume an unrelated goal or raise max_goal_rounds without explicit user approval. paused goals cannot be resumed with update_goal — direct the user to a goal resume control when rounds remain. Mark complete only when the objective is genuinely achieved; mark autonomous blocked only after the same condition persists for at least 3 consecutive goal rounds (threshold skipped on explicit human request). Before an automatic round ends with authorized work remaining, call get_goal and submit update_goal(continue|yield|wait, decision_round=roundsStarted); an undecided goal disarms automatically and held unverified input needs owner Web approval or the UI control.
```

#### Token effect

Small fixed input cost on every request where this plugin's prompt registration is in scope.

#### KV Cache effect

Prefix-stable while the plugin scope, configured threshold, and guidance text are unchanged. Activation, disposal, or configuration changes may invalidate reuse from this prompt section.

### Tool schemas and results

#### What the model sees

The generated [`get_goal`, `create_goal`, and `update_goal` schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-goal). Successful results are compact JSON. A mutation appends the goal domain's durable `goal/change` event without queuing model context. `activation` in a result is a live observation and never becomes replay authority.

#### Token effect

Fixed schema cost plus one compact result per call. The durable mutation adds no separate model-visible context.

#### KV Cache effect

Schemas are prefix-stable while their definitions and visibility are unchanged. Calls and results append after the reusable request prefix without invalidating earlier entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the goal tools are a poor fit or need special care. They are current package constraints, not a task backlog.

- **Input and intent limits** — model-initiated mutations requiring direct input currently accept owner Web prompts only; SDK, voice, and pet inputs are not connected to this proof. The proof does not establish a physical person's identity or the model's interpretation of the request, and does not isolate malicious plugins in the same process.
- **Same-condition blocking remains model judgment** — the runtime counts admitted rounds for autonomous blocking, not consecutive occurrences of the same obstacle; an independent evaluator is deferred.
- **No scheduling or direct human rendering** — these tools mutate state only; the same-session driver and `dsh-command-goal` are independent consumers of the same domain.
- **Goal-round authority requires a driver** — the autonomous `complete`/`blocked` path is dormant unless a continuation driver admits goal-sourced user turns; mounting this tool package alone does not create them.
- **Prompt registration is independent of filtering** — a scope may hide any of `get_goal`, `create_goal`, or `update_goal` while retaining their guidance. Hidden tools cannot be called; the prompt does not restore them.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers; it is explicitly non-authoritative. Open question: whether the goal-policy section should be independently scoped from the tool registrations, so a scope cannot hide the tools while keeping the guidance.

</details>
