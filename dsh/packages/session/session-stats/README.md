---
description: "Whole-log conversation counts, wall times, and context-efficiency figures for clients and maintainers choosing, composing, or debugging the sessionStats and sessionEfficiency projection units."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-stats

English | [中文](README.zh.md)

## Summary

This package gives clients whole-session turn and step counts plus LLM, tool, first-token, and decode wall times through `sessionStats`, alongside whole-session context-savings and tool-deferral metrics through `sessionEfficiency`. Both projections fold from the complete durable log, so paging and compaction do not change cumulative counters (while tool deferral reflects the latest `request/header` snapshot). Use it when a client must display consistent conversation statistics and harness efficiency figures across reloads and reduced history. When whole-session statistics are unavailable, clients can use window-scoped counting instead.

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

Mount the plugin beside the session store and the projection registry when clients should display whole-session conversation figures that survive paging and compaction. The unit registers only when the registry is present.

### Composition

```yaml
- name: '@deepseek-ai/dsh-session'
- name: '@deepseek-ai/dsh-session-projection'
- name: '@deepseek-ai/dsh-session-stats'
```

### What the figures mean

| Field | Meaning |
|---|---|
| `turns` | Distinct turns with at least one closed step; rejected or empty turns are uncounted |
| `steps` | Closed steps — completed, failed, cancelled, and max-tokens steps all count |
| `llmMs` | Summed model wall time over steps that assembled a message |
| `toolMs` | Summed matched `tool/call` → `tool/result` wall time |
| `ttftMs` / `ttftSteps` | Summed first-token latency and the steps carrying it |
| `decodeMs` / `decodeTokens` | Summed decode wall time and provider output tokens over usage-reporting steps |

Every `sessionStats` field is 0 until its first contributing event; the composed registry always serves both `sessionStats` and `sessionEfficiency`, so clients read the values rather than key presence. Clients render whole-log figures through the projection seam's snapshot and change feed; the reference consumer is the web chat stats strip, whose window fold mirrors the `sessionStats` field names as its no-unit fallback.

`sessionEfficiency` (`SessionEfficiencyProjection`) tracks whole-log harness context savings and latest-request tool deferral:

| Field | Meaning |
|---|---|
| `prunedTokens` | Cumulative heuristic tokens shadowed by model-free tool-result pruning and deduplication (`compaction/prune`) |
| `prunedCount` | Number of model-free `compaction/prune` replacements landed in this session |
| `compactedTokens` | Cumulative heuristic tokens shadowed by summary compactions (`compaction/summary`) |
| `compactionCount` | Number of summary compactions (`compaction/summary`) landed in this session |
| `offloadedImages` | Cumulative input-image occurrences offloaded to durable placeholders (`image/offload`) |
| `deferredTools` | Deferred tools (`deferLoading: true`) advertised in the latest `request/header` snapshot |
| `totalTools` | Total tools advertised in the latest `request/header` snapshot |

### Failures and recovery

Both units are inert without the projection registry: `inject` keeps the fiber pending and nothing registers, so other assemblies lack the `sessionStats` and `sessionEfficiency` keys. Unmounting the plugin removes both keys, because registrations are effects on the mounting fiber. A crash-interrupted step counts after the session reloads, when crash recovery appends its synthetic `step/end`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the fold behind the figures; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design concept

The unit is a pure fold over committed session events: `step/end` is the counted step event because the agent loop appends exactly one per entered step in a `finally`, so completed, failed, cancelled, and max-tokens steps all land one. Counting assembled assistant messages instead would overcount max-tokens usage-host messages (empty content, excluded from the surface) and undercount cancelled steps (aborted before the message assembles). The wall-time folds mirror the client window fold field by field.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `inject`, registration of `sessionStats` and `sessionEfficiency` on the mounting fiber |
| [`src/projection.ts`](src/projection.ts) | The `sessionStats` fold: state shape, per-event transitions, wire view |
| [`src/efficiency-projection.ts`](src/efficiency-projection.ts) | The `sessionEfficiency` fold over `compaction/prune`, `compaction/summary`, `image/offload`, and `request/header` (zero dependency on compaction/image plugins) |
| [`src/types.ts`](src/types.ts) | One home of the `sessionStats` and `sessionEfficiency` projection-key declarations and field types |

### Data model

The `sessionStats` fold state holds the eight totals plus in-flight boundaries: `lastTurn` (turn of the last counted `step/end`), `openStep` (the open step's boundary facts, closed by its `assistant/message`), and `pendingCalls` (tool dispatch times by callId). Its wire view is a strict subset — the eight totals — so the persisted-cache state schema extends the view schema with the boundary fields. The `sessionEfficiency` fold state is identical to its seven-field wire view (`SessionEfficiencyProjection`), validated with a strict `zod` schema at `stateVersion: 1`.

### Fold rules

- Uninteresting events (or unchanged `request/header` tool counts) return the same state reference; the registry's `Object.is` gate keeps the change feed quiet.
- First-token latency records the first non-empty delta chunk and survives an in-step `llm/retry`.
- Decode time and tokens accrue only over steps carrying both a first token and a valid provider usage report; malformed usage is ignored like the window fold guards node usage.
- Tool time pairs `tool/call` → `tool/result` by callId; unresolved calls are dropped at `turn/end` because results land within their turn, and a callId colliding with an `Object` prototype name reads as unmatched.
- `sessionEfficiency` stays decoupled from runtime compaction and image-offload packages by structurally validating `compaction/prune` (`shadowedTokenCount`), `compaction/summary` (`shadowedTokenCount`), `image/offload` (`targets[].imageIndexes`), and `request/header` (`header.tools[].deferLoading`), ignoring malformed payloads safely.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the unit's contract is not enough. They move from the registry that drives units to adjacent session packages.

- [Session projection subsystem](../../../docs/subsystems/session-projection.md) — the registry that drives units and serves snapshot and change-feed values.
- [Session projection registry package](../session-projection/README.md) — the registry contract units register against.
- [Session package map](../README.md) — adjacent persistence, projection, title, and telemetry packages.

-----

<a id="model-experience"></a>
## Model Experience

None, as the `sessionStats` and `sessionEfficiency` units fold already-logged session events into client-facing read models and register nothing model-facing.

#### KV Cache effect

None; the package never assembles or sends provider requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define what the figures describe and when the unit is absent. They are current package constraints.

- **Steps count work attempted, not visible output** — a step that failed before producing visible content still closes with `step/end` and counts; a step interrupted by a crash counts after the session reloads, when crash recovery appends its synthetic `step/end`.
- **A cancelled step is counted but untimed** — no assistant message assembles, so its partial stream time enters no wall-time figure; a max-tokens usage-host message conversely contributes model time the surface does not show.
- **Counts are log-scoped, not surface-scoped** — steps whose messages were later compacted away stay counted; the figures describe the whole session, not the current model-visible surface.
- **Mounted only where the projection registry is composed** — other assemblies serve no `sessionStats` or `sessionEfficiency` key, and their consumers fall back to window-scoped counting.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
