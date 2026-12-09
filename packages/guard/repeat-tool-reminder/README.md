---
description: "Advisory loop-hygiene guard that nudges the model out of identical tool-call loops, for users and maintainers choosing, configuring, or debugging the plugin."
kind: "package-reference"
---

# @deepseek-ai/dsh-repeat-tool-reminder

English | [中文](README.zh.md)

## Summary

This package provides advisory loop-hygiene, edit-thrash, resource-pressure, and pre-completion verification nudges for autonomous agent turns. On `tools/post-execute`, it detects consecutive identical tool calls, 2-step `A -> B -> A -> B` oscillations, same-tool and optional cross-tool consecutive error streaks, and per-turn same-file edit thrashing. It also optionally emits coarse `[Context Meter]` pressure notices (`>= 72%` and `>= 88%`) on `agent/pre-step` and a Freehand-compliant pre-completion verification steer on `agent/turn-stopping`. All nudges are advisory and never veto a tool call. State is tracked per agent and cleared by a new user message. The `dsh` base bundle enables the package with exact-repeat thresholds `[3, 5, 8]` and file-edit thresholds `[4, 7]`.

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

Mount this plugin when the model should catch itself looping on identical tool calls. There is nothing to learn or wire: the `dsh` base bundle already runs it, and the defaults work for most sessions — tune the thresholds and tool scope below when you want the nudge sooner, later, or on fewer tools.

### When to choose it

Choose it when the model works autonomously for long stretches and you want advisory nudges to break stuck call loops, `A -> B -> A -> B` oscillations, consecutive error streaks, same-file edit thrashing, high context pressure, or unverified edits before turn stop. Avoid or narrow it with `exclude` when legitimate idempotent polling would trigger unwanted reminders; for non-error, non-edit calls with tweaked arguments, exact-repeat and 2-step oscillation detection still compare canonicalized arguments rather than fuzzy similarity.

### Setting the thresholds and scope

When you want to change when reminders fire or which tools they cover, mount the plugin with configuration:

```yaml
- name: '@deepseek-ai/dsh-repeat-tool-reminder'
  config:
    thresholds: [3, 5, 8]              # remind at 3, 5, and 8 consecutive repeats or same-tool errors
    include: []                        # track every tool; list patterns to track only some
    exclude: [todo_write]              # never track these tools
    argumentsPreviewChars: 500         # cap on arguments shown in the detailed reminder
    crossToolErrorThresholds: [3, 5]   # optional cross-tool consecutive error thresholds (default [])
    fileEditThresholds: [4, 7]         # per-turn same-file edit-thrash thresholds (default [4, 7], [] disables)
    preCompletionVerify: false         # optional one-shot pre-completion verification steer on agent/turn-stopping
    contextPressureMeter: false        # optional coarse [Context Meter] notice at >= 72% / >= 88%
```

| Field | Default | Meaning |
|---|---|---|
| `thresholds` | `[3, 5, 8]` | Consecutive exact-repeat counts (and same-tool consecutive error counts) that trigger a reminder |
| `include` | `[]` | Only these tools are tracked; empty means every tool |
| `exclude` | `[]` | These tools are never tracked; calls to them neither count nor reset |
| `argumentsPreviewChars` | `500` | How many characters of the repeated arguments the detailed reminder shows |
| `crossToolErrorThresholds` | `[]` | Consecutive error thresholds across *different* tools (`isError === true`); empty disables |
| `fileEditThresholds` | `[4, 7]` | Per-turn edit-count thresholds on the same file path (`edit`, `write`, `edit_file`, `write_file`, `str_replace_editor`, `avenlo_graph_write`, `avenlo_graph_patch`); pass `[]` to disable |
| `preCompletionVerify` | `false` | When `true`, listens on `agent/turn-stopping` and steers at most once per turn if mutating edits occurred without a subsequent passing verification check |
| `contextPressureMeter` | `false` | When `true`, injects a cache-safe 1-line `[Context Meter]` notice on `agent/pre-step` at most once per pressure tier (`>= 72%`, `>= 88%`) per compaction generation |

Invalid configuration fails at startup with a clear error — an empty `thresholds` list, a repeat count below 2, or a duplicate — never a silent change of behavior. The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-repeat-tool-reminder) documents every accepted value.

### What you get

On `tools/post-execute`, at most one reminder is emitted per tool call in strict priority order (never stacked):

1. **Exact consecutive repeats (`thresholds`)**: a gentle nudge at `thresholds[0]` (`3`), followed by detailed reminders at later thresholds (`5`, `8`) naming the tool, count, and truncated canonical arguments.
2. **2-step oscillation (`A -> B -> A -> B`)**: tracks a 6-call sliding window and nudges on complete alternating cycles (`>= 2`, i.e., the 4th, 6th, ... alternating call).
3. **Same-tool consecutive errors (`thresholds`)**: fires when the same tool returns `isError === true` consecutively (even if arguments change) at configured `thresholds`.
4. **Cross-tool consecutive errors (`crossToolErrorThresholds`)**: when enabled, fires when consecutive failing calls span multiple distinct tools (`anyErrorStreak > errorCount`).
5. **Same-file edit thrashing (`fileEditThresholds`)**: tracks per-turn edits per normalized path across file and graph mutation tools (`[4, 7]` by default) and nudges the model to re-read the section and isolate root cause instead of patch-on-patch edits.

Additionally, two optional lifecycle hooks are available:

- **`[Context Meter]` (`contextPressureMeter: true`)**: on `agent/pre-step`, measures session token usage against `min(compactionBudget, contextWindow)` (or `contextWindow` when no compaction budget is resolved) and appends a single cache-safe 1-line `[Context Meter]` notice at most once per pressure tier (`>= 72%` tier 1, `>= 88%` tier 2) per compaction `surface.replaceGeneration`.
- **Pre-completion verification gate (`preCompletionVerify: true`)**: Freehand-compliant listener on `agent/turn-stopping` that invokes `agent.steer(...)` at most once per turn if files or graph nodes were mutated without a subsequent passing verification check (shell/test/check/lint/build/read-back tool) or if the latest verification check failed.

A fresh user message clears per-agent loop, oscillation, error, and edit counters (retaining `[Context Meter]` tier state for the current compaction generation), and non-user turn starters (`pet`/`voice`/`goal`/`schedule`) reset per-turn edit-thrash and pre-completion verification state at `step === 1`. Reminders appear attributed to `{ kind: 'repeat-tool-reminder', form: 'notice' }`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the guard detects repeats and delivers reminders, and points at the code that realizes it; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The guard is built on four commitments:

- **Advisory, not veto.** The guard enriches post-execute decisions with model context; it never blocks or rewrites a call, so `PostToolDecision` blocking stays a later listener's job.
- **Count in post-execute.** Detection runs on `tools/post-execute`, which also fires for denied calls; counting there lets one listener cover every attempt with no cross-event state.
- **Exact-match canonicalization.** Arguments reach the guard as the loop's `JSON.parse` output (or its raw-string fallback), so JSON's value domain is the whole input domain and a deep key-sort plus `JSON.stringify` is a complete, deterministic identity — no bigint, cycle, or `undefined` handling exists because no input path can produce them.
- **Fail loud at load.** `thresholds` and `argumentsPreviewChars` validate in `apply` and throw, never falling back to defaults.

### Detection: the repeat chain

Each agent's chain is keyed by `(tool name, canonical arguments)` — two calls with the same tool and canonically identical arguments (property order ignored) count as consecutive, and a different tracked call resets the count to 1. The chain lives in a `WeakMap<Agent, Chain>`.

- **Untracked calls are transparent to the chain.** A call excluded by `include`/`exclude` neither increments nor resets the counter, so `grep X → todo_write → grep X` still counts as two consecutive `grep X` when `todo_write` is excluded — bookkeeping tools interleaved into a loop do not launder it.
- **Denied calls count.** Detection sits on `tools/post-execute`, which also runs for calls a `tools/pre-execute` listener denied; a model hammering a denied call is exactly the loop worth breaking.
- **Calls without an agent are ignored.** A direct `ctx.tools.execute()` caller has no model to remind and no live agent object to key on.
- **Per-agent keying, reset on user prompts.** One agent's repetition never trips another's reminder; a user prompt (`agent/pre-step`) deletes the submitting agent's chain, and object lifetime bounds the weak entry without a disposal listener.
- **In-memory only.** A session resumed from persistence starts with a fresh chain — the guard is a heuristic nudge, not a logged invariant, so reminders after a resume are the accepted cost.

### Reminder delivery

Reminders ride the post-execute decision's `additionalContexts` (source `{kind: 'repeat-tool-reminder', form: 'notice', summary: '<tool> × <count>'}`), never a `content` replacement: the `tool/result` event stays the tool's own output for audit. The loop buffers the context and appends it as an injected `user/message` after the step's tool results, which the session renders as a plain synthetic user message — model-visible, source-attributed, and reconstructable from the session log with no new session event. The guard always delegates via `next()` and prepends its reminder to the downstream decision's context array, so both decision variants (a blocked call included) still get the nudge while every entry retains its own source and metadata.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `Config` schema, fail-loud validation, chain listeners |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the tools waterfall to exhaustive configuration and the guard group map.

- [Tools subsystem reference](../../../docs/subsystems/tools.md) — the `tools/execute` waterfall, `additionalContexts`, and decision shapes this guard consumes.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-repeat-tool-reminder) — every accepted config field and its source declaration.
- [guard group map](../README.md) — the sibling guard packages and the loop-hygiene family.

-----

<a id="model-experience"></a>
## Model Experience

### First-threshold context message

#### What the model sees

At the first configured consecutive-repeat threshold, that agent receives the reminder below. No tool schema or normal-call text is added.

##### First-threshold reminder

```markdown
You are repeating the exact same tool call with identical arguments. Carefully analyze the previous result before calling again: if the task is not complete, try a different approach or different arguments instead of repeating the call.
```

#### Token effect

Zero tokens before the threshold. The reminder is retained history for that agent.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Later-threshold context message

#### What the model sees

A later threshold receives the detailed reminder template below. A capped argument preview ends exactly `… (+<omitted> more chars)`.

##### Later-threshold reminder

```markdown
Repeated tool call detected:
- tool: <toolName>
- consecutive_calls: <count>
- arguments: <canonicalArguments>
The repeated calls are not making progress. Do not call this tool with these exact arguments again. Inspect the latest result and choose a different action, different arguments, or finish the task if enough evidence has been gathered.
```

#### Token effect

Each reminder is retained history; `argumentsPreviewChars` bounds its data-dependent argument text, while agents keep independent counters.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the guard is a poor fit. They are current package constraints, not a task backlog.

- **Exact canonical matching for non-error repeat/oscillation detection** — exact-repeat and 2-step oscillation keys use deep key-sort canonicalization, so non-error calls with tweaked arguments evade those two detectors (while same-tool error streaks, cross-tool error streaks, and same-file edit thrashing still catch argument-tweaked retry/edit loops).
- **Compaction does not reset repeat chains** — a repeat chain spanning a compaction checkpoint keeps counting (whereas `[Context Meter]` tiers automatically reset when `surface.replaceGeneration` advances).
- **Advisory only** — escalating to a blocking form at a high threshold is not implemented, though `PostToolDecision` already supports blocking.
- **No subagent chain-sharing** — chains stay isolated per agent; a parent and its subagent repeating the same call never combine.
- **Legitimate idempotent polling still draws nudges** past the thresholds — the pressure valves are the `thresholds`/`exclude` config.
- **Past the highest threshold a chain goes silent** — reminders fire only at exact configured counts, never beyond them.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers: open questions and directions that are not decided. It is explicitly non-authoritative — shipped behavior and limits live in the sections above and in `src/index.ts`.

</details>
