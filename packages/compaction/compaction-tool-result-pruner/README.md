---
description: "Tool-output trimming for deployments composing compaction: choosing size limits or debugging why oversized tool results get shortened."
kind: "package-reference"
---

# @deepseek-ai/dsh-compaction-tool-result-pruner

English | [中文](README.zh.md)

## Summary

`dsh-compaction-tool-result-pruner` keeps oversized and redundant tool output from filling the context window without calling an LLM. It provides four replay-safe, shadow-priced passes: full over-budget head/tail trimming (`pruneSession`), age-aware progressive observation masking with tail-heavy error preservation (`pruneAgedToolResults`), lossless duplicate tool-result deduplication (`deduplicateRepeatedToolResults`), and stale file-read folding (`foldSupersededFileReads`, including `avenlo_graph_*` reads/mutations). `dsh-compaction-basic` runs the progressive masking passes below the hard compaction threshold once `progressiveMaskRatio` is reached, and runs full pruning before proactive folding, threshold compaction, or overflow recovery. The complete original result remains in the session log for exact replay and inspection. Character budgets only approximate token use; the token meter determines whether pressure was relieved.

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

Mount this package next to `dsh-compaction-basic` when tool output regularly dominates the conversation window. Trimming changes what the model sees — shorter results — and gives compaction less history to condense.

### Smallest working composition

Mount token measurement, this package, and the backend in this order:

```yaml
- name: '@deepseek-ai/dsh-token-meter'
- name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
- name: '@deepseek-ai/dsh-compaction-basic'
```

With these rows, oversized tool results are trimmed automatically as part of condensation. You can verify success by checking that future requests show the trimmed results; the full originals remain in the session log.

### What gets trimmed

The service exposes four deterministic, 0-LLM passes over the current session surface (all using the same `compaction/prune` shadow-price + `surfaceOp: replace` protocol, preserving rich non-text blocks, tool call metadata, errors, and full originals in the append-only log):

- **Full over-budget trimming (`pruneSession`)**: Every tool result whose text exceeds `thresholdChars` (`8192`) is replaced with its configured head (`4096`), `\n\n[... tool result middle pruned ...]\n\n`, and tail (`1024`).
- **Age-aware progressive masking with error-preserving budgets (`pruneAgedToolResults`)**: Keeps the most recent `protectRecentUserTurns` (default `2`) user turns 100% verbatim while trimming older normal results with tighter aged budgets (`agedThresholdChars`: `2048`, `agedHeadChars`: `768`, `agedTailChars`: `512`). Older **error** results (`isError === true` or `event.data.error !== undefined`) automatically receive a **tail-heavy `errorBudget`** (when `agedThresholdChars >= 1024`, threshold at least `3072`, head at most `512`, and tail boosted to at least `max(agedTailChars × 3, 1536)` within the budget) so stack traces, compiler diagnostics, and assertion failures at the end of error outputs stay readable.
- **Lossless duplicate deduplication (`deduplicateRepeatedToolResults`)**: When the same tool emits byte-identical text-only non-error outputs of at least `minDuplicateChars` (default `512`) code points across multiple surface nodes, retains the latest occurrence verbatim and replaces older duplicates with `[Duplicate output of <toolName> (<charsBefore> chars) omitted — identical content appears verbatim later in this conversation]`.
- **Stale file-read folding (`foldSupersededFileReads`)**: Tracks canonicalized paths across file/graph read tools (`read`, `read_file`, `avenlo_graph_read`) and mutation tools (`edit`, `write`, `edit_file`, `write_file`, `str_replace_editor`, `avenlo_graph_write`, `avenlo_graph_patch`). Any read of at least `minStaleReadChars` (default `512`) code points is folded into a short `[Stale file read of <path> (<charsBefore> chars) omitted — ...]` notice when either (1) a newer intact verbatim read of the same path covers its full line interval (excluding pruned reads and partial `avenlo_graph_read` results with `summaryOnly`/`truncated: true` as covering witnesses), or (2) a newer successful mutation of that path occurred before the protected `protectRecentUserTurns` (default `1`) boundary.

If a replacement cannot be recorded, the run fails and replacements already applied stay durable.

### Setting the size limits

All settings are optional; the defaults trim any result with more than 8,192 text characters to its first 4,096 plus its last 1,024, joined by the marker. The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-compaction-tool-result-pruner) is the exhaustive source.

| Field | Default | Meaning |
|---|---|---|
| `thresholdChars` | `8192` | Trim when combined text exceeds this many Unicode code points. |
| `headChars` | `4096` | Leading Unicode code points retained. |
| `tailChars` | `1024` | Trailing Unicode code points retained. |

Character counts are Unicode code points, so slicing never splits an emoji pair, though a multi-character grapheme can still be cut. The head plus the marker plus the tail must fit within the threshold, so a valid configuration trims every over-budget result without growth or repeated rewriting. An unknown setting rejects the plugin at construction.

### When trimming runs

Trimming makes no model call and runs in two tiers when paired with `dsh-compaction-basic`:

- **Pre-threshold progressive masking**: Once usage reaches `progressiveMaskRatio` (default `0.55`, or `0.14` in shipped Web presets) — still below the hard compaction threshold — `dsh-compaction-basic` runs `deduplicateRepeatedToolResults`, `foldSupersededFileReads`, and `pruneAgedToolResults` while keeping the newest user turns verbatim.
- **Threshold, proactive-fold, and overflow recovery**: When proactive AgentFold, full pressure compaction, or provider-confirmed context-overflow recovery qualifies, `dsh-compaction-basic` runs `deduplicateRepeatedToolResults`, `foldSupersededFileReads`, and full `pruneSession` before selecting a span to summarize. If pruning alone brings usage below threshold, summarization is skipped.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the pruner; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The pruner is built on three commitments:

- **Deterministic one-pass convergence.** Slicing is by Unicode code point with fixed budgets, so every emitted result has exactly the configured head, marker, and tail in text code points, is no larger than `thresholdChars`, and is strictly smaller than the triggering input.
- **Replay-safe replacement.** The original event remains in the append-only log; the replacement cites it through `sourceEventSeqs`, so replay recovers the exact input that produced the pruned result.
- **The shadow-price protocol.** `compaction/prune` immediately precedes its replacement, pricing the exact replaced range through the injected token meter so pure consumers subtract it without per-node state — the shared protocol documented on the `compaction/prune` event.

### Pruning mechanics

Pruning measures `text` blocks by Unicode code point (non-text blocks cost zero), produces a bounded replacement — or none when content is already within budget — and swaps each over-budget tool result for one newly appended `tool/result` that replaces the original event and cites it through `sourceEventSeqs`, immediately preceded by a `compaction/prune` shadow-price event. A session that rejects a replacement fails the run synchronously; replacements committed earlier in the pass stay durable. Non-text blocks keep their original relative positions, and slicing never splits a UTF-16 surrogate pair. Exact signatures are in [`src/index.ts`](src/index.ts).

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `ToolResultPruner` service (`pruneSession`, `pruneAgedToolResults`, `deduplicateRepeatedToolResults`, `foldSupersededFileReads`, `pruneContent`, `measureContent`) |
| [`src/config.ts`](src/config.ts) | `PRUNE_MARKER`, `DEFAULTS`, `AGED_PRUNE_DEFAULTS`, `DUPLICATE_PRUNE_DEFAULTS`, `STALE_READ_PRUNE_DEFAULTS`, code-point helpers, option validation |
| [`src/types.ts`](src/types.ts) | `ToolResultPruneConfig`, aged/duplicate/stale-read option types, `PrunedEntry`, `PruneResult` |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough; they move from the consuming backend to the shared seam and the pricing service.

- [Compaction basic backend](../compaction-basic/README.md) — the backend that trims oversized tool outputs before condensing.
- [Compaction seam](../compaction/README.md) — the condensation contract this package plugs into.
- [Compaction subsystem reference](../../../docs/subsystems/compaction.md) — the condensation vocabulary, results, and service behavior.
- [Token meter](../../llm/token-meter/README.md) — the measurement service that decides whether trimming relieved pressure.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-compaction-tool-result-pruner) — every accepted config field and its source declaration.

-----

<a id="model-experience"></a>
## Model Experience

### Pruned tool result

#### What the model sees

During pre-threshold progressive masking (`progressiveMaskRatio`) or once a compaction trigger qualifies, future requests see compact replacements in place of older redundant or oversized tool outputs: head + `\n\n[... tool result middle pruned ...]\n\n` + tail (with a tail-heavy `errorBudget` for aged error results), `[Duplicate output of <toolName> (<chars> chars) omitted — identical content appears verbatim later in this conversation]` for older identical results, or `[Stale file read of <path> (<chars> chars) omitted — ...]` for superseded or post-mutation reads. Rich blocks keep their order, recent turns protected by `protectRecentUserTurns` stay verbatim during aged masking, and the model never sees a second copy of the original.

#### Token effect

Each rewritten tool result has at most `thresholdChars` text code points. Pruning itself makes no model call; compaction-basic skips summarization when the remeasured request falls below pressure, otherwise the summarizer reads the pruned surface.

#### KV Cache effect

Replacing an earlier result invalidates reuse from the first changed token. The pruned prefix is eligible for reuse while its route, envelope, and preceding history remain identical.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when trimming is a poor fit or needs special care; they are the current package constraints.

- **Character budgets are not token budgets** — provider token density varies, so `ctx.tokenMeter` remains the authority for deciding whether trimming relieved request pressure.
- **Pruning is syntactic** — it retains the beginning and end without interpreting which middle lines are semantically important.
- **Grapheme clusters can split** — code-point slicing protects surrogate pairs but does not perform locale-aware grapheme segmentation.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers and is explicitly non-authoritative; shipped behavior lives in the sections above, the package code, and the linked Agent Notes.

- **Semantic middle selection, undecided** — pruning keeps the head and tail blindly; interpreting which middle lines matter would need a model or structured heuristics, neither of which ships.
- **Token-based budgets, deferred** — budgets are Unicode code points; switching to token-based budgets would require an estimator contract the token meter does not expose.

</details>
