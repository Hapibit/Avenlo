---
description: "Avenlo scoped memory, in-turn evolution and bounded recent notes."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-memory

English | [中文](README.zh.md)

## Summary

One Host owns the single authoritative `node:sqlite` WAL database at `$DSH_HOME/avenlo/avenlo-core.sqlite` (resolved by `dshHomePath` and shared with sibling Avenlo plugins via `ctx.avenloCoreDb`), replacing legacy `memories.json`, `recent.json`, `cues.json`, and secondary `episodic.sqlite` / `memory-budget.sqlite` / `memory-vectors.sqlite` files. Memories take effect directly by default; optional cautious mode retains drafts. The three categories remain `user_fact`, `ai_background` and `shared_experience`. Knowledge-base data remains separately owned, while companion and pet persist their domain tables in the same core SQLite database.

## Table of Contents

- [Ownership and writes](#ownership-and-writes)
- [Recent events](#recent-events)
- [Source reuse](#source-reuse)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="ownership-and-writes"></a>
## Ownership and writes

The global user manager has its own authenticated-owner RPC path on this same Store and does not require an Agent or a selected Session. Owner management can read the library while each record keeps its model usage scope. Its Host-created owner-ui source records an operation identity and reported user input without a fabricated Session or transcript sequence. Recent-note sources remain actual Session sources. Model tools and MemoryView retain their original restrictions; owner methods are not model tools.

Owner writes prepare an exact Host snapshot, then commit only its one-use ID. Sensitive/scope/draft confirmations show that snapshot in the user page; caller-provided owner/confirmed/source fields cannot authorize a write. Locked commit checks reject stale library contents, changed official workspace membership, expiry, cancellation and replay. Backup IO is followed by a fresh admission check before the first business atomic write. No-change reads and recall misses do not write or upgrade the library.

All long-term facts, drafts, approvals, evolution audits, recent notes, preferences, hippocampal cues, tombstones, op logs, derived runtime/vector indices, episodic FTS events, and memory budget ledgers live in normalized tables inside `avenlo-core.sqlite` (`PRAGMA journal_mode = WAL`, `foreign_keys = ON`, `busy_timeout = 5000`). SQLite cascade triggers (`trg_memories_cascade_persona_evidence_update` and `trg_memories_cascade_persona_evidence_delete`) automatically clean up `persona_insight_evidence` and orphaned `persona_insights` rows whenever a memory is deleted or invalidated (`0%` orphans). Any Markdown cards emitted under `files/cards/**/*.md` are strictly read-only unidirectional exports that never overwrite SQLite state, and export failures never roll back a committed SQLite transaction. Unified `todo` / `promise` / `prospective` records live in the shared `commitments` and `commitment_tombstones` tables under a causal-watermark invariant preventing late writes from resurrecting resolved items.

remember/correct deduplicate literal equivalents, replace explicit or narrowly recognized facts, and merge explicit complementary targets. Replacement invalidates dependent facts; deleting a new value never revives an old row. Fact changes and evolution audit commit atomically in the same SQLite transaction. Undo creates new versions and remaps the affected dependency chain. Concurrent or already-forgotten changes reject stale undo.

Finite matching recognizes complete user/I and prefer/like equivalents, opposite preferences about the same object, names and explicit current residences. A complete plan can enumerate its tasks to supplement plans for the same time and action. Different times, actions or scopes are not merged, and unstated tasks are never inferred. Direct writes and cautious approvals share one commit path. Every commit checks remaining same-slot facts outside its actual invalidation closure, including writes with explicit targets; conflicting drafts fail the whole batch without silently replacing newer facts. Conflict checks cover scopes that can appear together: global conflicts with any narrower scope, and the current view combines its Session and workspace facts. Disjoint private Sessions stay independent. Automatic target selection still uses the exact scope. Undo applies the same conflict checks before restoring a new version. Source confirmation, human editing and scope changes never bypass cautious mode.

Personal preferences and names default to global. Project facts and verified experiences default to the registered workspace, falling back to the current Session if it has no workspace membership. An explicit workspace write requires that membership. Temporary circumstances and facts with expiry default to the Session. SDK-minimal does not infer membership from cwd. Search and user lists filter by current visibility. ISO UTC expiresAt is strictly parsed. Expired records remain in history, and model recall updates lastUsedAt/useCount without counting user browsing.

Scope classification does not require workspace identity. Explicit global selection for project content requires confirmation. Reads evaluate expiry and dependencies along the current version's directed history. Settlement covers every expired item at its existing scope. Merged sources retain external dependencies. An independent branch restored by undo excludes dependencies added only by the undone revision.

Missing optional scope/use fields default to global, no expiry, count zero and lastUsedAt=createdAt; missing evolution/cautious fields default to an empty audit and cautious mode off. Malformed records fail without wiping stored data. Secrets, passwords, passphrases, identity and bank numbers are refused before draft, long-term or recent writes; other sensitive content needs confirmation.

Model tools check verified full source text and candidate text before clause matching. The Host rechecks before confirmation and Store entries recheck before writing. Labelled credential checks include parenthesized descriptions, values without a colon, retention verbs after the label, PIN/passport values and grouped card numbers; ordinary technical topics remain supported. Full source text travels only in the non-persistent verifiedSourceText call argument, never a model parameter or file field. Unextracted direct user input uses its own text as the source. Confirmation cannot authorize credential retention.

Sensitive retention checks cover both saved text and source.detail, including bounded first-person diabetes and hypertension statements; unused source text alone does not add a card. The card displays those fields, scope and explicit or inferred evolution references before saving. Confirmation freezes its target set; a new automatic target appearing during the wait requires another operation. Retention permission leaves a draft inactive in cautious mode and never automatically opens another approval card. Sensitive shared notes use the existing sharing card. Draft review validates replacement, merge and derivation references against the current view before issuing any question, so another Session cannot obtain a private old value from a global draft. Omitting the view limits review and forgetting to global records and references; internal ID reads retain their trusted behavior.

The Host validates source_seq against this Session's own native user messages. It can be omitted when the Session has a sole eligible input or when the current turn has a single eligible input; when the current turn needs disambiguation, omitting it returns up to eight recent Session source references (`source_refs`) for an explicit retry without silent guessing. Direct authority additionally needs an owner marker, this tool's current turn, and local safety gating: either the owner user-rpc marker or a final ASR source carrying `voice-final` (plus Host-verified Omni ASR text); internal voice handoffs remain `avenlo-voice` (legacy read-only `dsh-livevoice`) and do not qualify. Runtime contexts and inherited/foreign sequences fail. An unmarked user message, including /plan, does not establish human authority and requires confirmation; SDK/ACP callers share that limitation. Negative instructions reject drafts too. Base-persona changes, ambiguous deletion and global scope elevation retain official userQuestions confirmation; no model approved flag substitutes for a human answer.

The user-only avenloMemory Remote exposes the same Store through the [memory book](../../client/ui-avenlo-memory/README.md): manual remembering, correction, forgetting, scope changes, audit undo, sanitized digest reading, and cautious-mode control, backed by inline one-click undo chips in chat; verified pet inputs travel through the unified root Session (`avenlo-pet` source verified via `avenloPetPresence`), while any legacy `avenlo-pet:<petId>` cue namespaces stay isolated without touching root Session sequences. Session-scoped and owner-scoped backup imports use the typed boundary contracts `MemoryBackupImportInput` (`importMemory`) and `MemoryOwnerBackupImportInput` (`importOwnerMemory`), preserving metadata (`domain`, `kind`, `topic`, `tags`, `pinned`, `expiresAt`) under strict Host validation (including explicit non-elevating scope checks for owner imports). Optional draft review uses one single-choice item per draft; skipped/text-only answers retain it.

Remember, correct, draft, and recent tools preserve all hard safety redlines (refusing secrets/credentials, cancellation gestures, questions/hypotheticals, injected instruction tokens, fabricated technical entities or identities, and same-topic polarity flips) while permitting natural semantic paraphrasing, cross-lingual summarization, and natural corrections from the cloud model; exact clause matching preserves negation and identifiers such as C++. Save-prefix separators and cross-session global promise expiry remain guarded, and whole-line cancellation gestures block retention. “The last one” identifies only the uniquely latest fact sourced from this Session's own input, never a global entry updated by another Session. The zero-token hippocampal cue ring (`memory_cues` table) consolidates under a per-session single-flight lock on manual trigger, compaction, or nightly dream without silently dropping rejected candidates.

The read-only evolution projection includes an undone flag computed from the complete audit before private filtering and pagination. It exposes no hidden undo record and promises only prior-undo status, not that every other undo precondition is satisfied. The flag is absent from the persisted format-one audit.

### Maintenance, FSRS study review, and multi-agent bridge

- **Local health audit (`memory-health.ts`)**: `inspectMemoryHealth` runs a zero-LLM deterministic local audit producing a 0–100 score and grade (`healthy`, `attention`, `rot_risk`), duplicate clusters, slot and bilingual polarity contradictions, attention items, anti-rot candidates (low-retention and stale-session items, exempting pinned/invariant/closed-mastery records), Layer-3 topic buckets, and `flakyProcedures` (low-reliability procedural records flagged from retrieval utility history).
- **Auto-Dream 2.0 hygiene (`dream-hygiene.ts`)**: `runDreamHygieneStaging` consumes health duplicate clusters and idempotently stages human-reviewable merge drafts (default max 3, clamped 1–5) after same-scope/category and secret checks without ever silently deleting or overwriting user memories, while surfacing `flakyProceduralIds` for diagnostic review.
- **Layer-3 topic index (`avenlo_memory_index`)**: Read-only concurrency-safe tool over `memory-index-dir.ts` that exposes the structured `domain`/`topic` directory, record counts, keyword hints, and high-level health summary so `chat` root Agents can inspect coverage before calling `avenlo_memory_search`.
- **FSRS-6 study review (`fsrs.ts`, `avenlo_memory_study_review`)**: Tracks study-domain (`domain: 'study'`, `kind: 'mistake' | 'weak_concept'`) records with the 21-parameter FSRS-6 DSR power-law forgetting model. `avenlo_memory_study_review` advances review state with ratings `1` (Again) through `4` (Easy) strictly against the user's latest turn (`source_seq`) and promotes to `mastered` only after at least 2 spaced intervals (`>= 20 h`) and `stabilityDays >= 21`.
- **Bi-temporal PPR, 2-hop conflict closure, ReasoningBank, MemRL Q-rerank, and static preset tool freeze (`validity.ts`, `experience.ts`, `store-recall.ts`, `runtime-db.ts`)**: `runBipartitePPR` prunes edges outside `validFrom`/`validTo` validity windows (`isRecordValidAtTime`), and fact replacements propagate 2-hop causal conflict closure to flag downstream dependents `stale_suspect` without mutating user-pinned records. `distillProceduralSkill` distills structured success/failure procedural rules (title, trigger, guardrails, anti-patterns), while `rerankProceduralCandidatesWithQValue` applies MemRL two-stage Q-value weighting over retrieval utility history. At `agent/created`, root Agents statically freeze their memory tool table by `agent.session.header.agentPreset`: `standard` and `super-agent` register the three core memory tools (`avenlo_memory_search`, `avenlo_memory_remember`, `avenlo_memory_correct`) plus `avenlo_memory_experience` for verified tool outcomes. `chat` registers all ten memory tools.
- **Subagent governance bridge (`subagent-bridge.ts`)**: Uses the symmetric root guard `isLiveNonSubagentRoot` and dual-lineage root resolution `resolveRootSessionId`. Delegated subagents never receive root mutation tools or pop approval cards; instead, independent `spawn`/teammate subagents (`inheritedEventCount === 0`) receive a bounded read-only `<workspace_memory_readonly>` snapshot (up to 2048 bytes of non-sensitive workspace conventions/decisions/pitfalls/references and non-study feedback, tracking `projectedIds` for targeted `<memory_invalidation>`) and the append-only `avenlo_memory_propose` outbox tool (refusing secrets/denied writes, fail-closed `taintedByExternal` tagging to `T3_UNTRUSTED` vs `T2_CONSOLIDATED`, settled by the root Session's Lead-Gate once sibling subagents are idle).

Procedural recovery cards use bounded summaries of failed tool attempts that occurred before a successful call in the same completed turn. Memory checks the original diagnostic text before shortening it and caps skill fields at their UTF-8 storage limits.

<a id="recent-events"></a>
## Recent events

One root-only required literal context, avenlo-memory:recent at order 230, projects up to 4096 UTF-8 bytes across reserved budgets for `<recent_memory>`, `<core_memory>` (pinned, workspace, top user facts, and top shared experiences / AI background), and local BM25 `<recalled_memory>`, truncating oversized entries instead of dropping entire sections. Notes retain sources and memory links; shared notes require a user sharing decision; untrusted-source session notes require confirmation. Fact invalidation and same-source cleanup remove linked recent content, including legacy copies. Same-source cleanup is deliberately conservative and can remove independent events from the same input. Visible transcript sources suppress duplicate recent text. Compaction only marks existing note sources; no transcript summarizer runs here. Live-voice projection `avenloMemoryContext.renderForSession` fits the voice summary and UTF-8 bounded `<recent_memory>` within 1200 chars without duplicating `<core_memory>`.

Copy matching requires complete normalized equality; explicit memoryIds and shared source attribution still apply. A recent note created before its long-term fact also becomes invalid after correction/replacement when it shares a source or the complete old text; unrelated notes from other sources remain. Forgetting a merge traverses every historical source and cleans old recent notes; independent branches restored by undo remain separate. Historical-source coverage for recent references supports linking and cleanup, but a new version ID cannot make superseded text current again.

<a id="source-reuse"></a>
## Source reuse

The pinned slow-stack/mneme source supplies BM25 ranking, vector serialization and SQLite metadata, hybrid ranking, and structured tool receipts. Avenlo keeps its own fact storage and permissions. Adaptation details and MIT attribution are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

-----

<a id="model-experience"></a>
## Model Experience

### Recent context and retrieval

#### What the model sees

The root logical Agent receives `<recent_memory>` in the official runtime-context user message (`avenlo-memory:recent`). On `agent/pre-step`, live root Agents additionally receive incremental `<memory_invalidation>` and `<memory_update>` deltas (preserving prefix cache without rewriting earlier `<core_memory>`), per-turn `<recalled_memory>` pre-recall, and `<study_review_due>` when study/review intent is detected (inserted ahead of `skill-invocation` messages). Long-term facts arrive through `avenlo_memory_index` and bounded `avenlo_memory_search` filtered by scope and expiry. Delegated subagents cannot directly mutate the `memories` table or call root long-term memory tools; through `subagent-bridge.ts`, independent subagents receive a least-privilege read-only `<workspace_memory_readonly>` snapshot (with targeted `<memory_invalidation>` on revocation) on `agent/pre-step` and the append-only `avenlo_memory_propose` outbox tool for root Lead-Gate settlement, while official forks retain historical parent context without duplicating the snapshot.

#### Token effect

Recent context is byte-bounded. Search defaults to five and caps at twenty current records. Blank queries return an empty result, and drafts, expired facts, invalidated facts and records outside the current scope are excluded. `Config` supports hot-switchable `embeddingMode`, loopback `localEmbedding`, `bailianEmbedding`, generic OpenAI-compatible `remoteEmbedding` (with explicit `authorizeGlobal`, `authorizeSession`, and `workspaceIds` scope authorization), and `recallStrategy` (`'model-first' | 'embedding-only' | 'lexical'`, defaulting to `'model-first'` to match the settings UI and web-app bundle); configured embedding requests enable hybrid recall, otherwise the same tool reports lexical BM25. `runtime-db.ts` combines Mneme-derived SQLite vector storage (reused across restarts by record revision and model fingerprint, rebuildable with no source text or authorization stored) with bounded 2-hop bipartite Personalized PageRank (`runBipartitePPR`, default `alpha = 0.55`, suppressing `> 48`-neighbor hub entities). `retrieval-harness.ts` persists MemoHarness feedback calibration in SQLite `meta.memo_harness_state`, adapting bounded thresholds (`lexicalNoiseRatio`, `pprMinScore`, `recommendedLimit`, `listwiseTriggerCount`) globally and independently across the three domains (`project`, `study`, `daily` via `inferRecallQueryDomain` and `resolveHarnessKnobsForDomain` once a domain reaches 3 observations), computing Laplace-smoothed Bayesian reliability multipliers (`[0.72, 1.38]`), and attributing genuinely adopted vs unadopted recalls (`computeAdoptedMemoryIds`) from assistant prose and tool arguments. Plan-mode recall does not write the cache, harness feedback, or usage statistics. Search and mutation tools expose structured results while preserving their existing rendered text.

#### KV Cache effect

No system-head rewrite occurs. Official refresh reprojects recent notes on every attempt, including overflow retries, after compaction can shadow an old snapshot; mid-session core memory additions and revocations append incremental `<memory_update>` / `<memory_invalidation>` blocks via `agent/pre-step` instead of mutating previously cached `<core_memory>`. Long-term evolution does not create another context provider.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Rule matching cannot understand arbitrary paraphrases; unsupported or ambiguous instructions fail or ask. Host code and the question answerer are trusted, not a malicious-plugin sandbox.
- SQLite WAL transactions with `BEGIN IMMEDIATE` serialize concurrent writes and commit long-term invalidation, recent cleanup, tombstones, and persona-insight cascade triggers atomically inside `avenlo-core.sqlite`. Read-only Markdown card exports run outside the core transaction; export failures are isolated and never roll back committed database state. Cross-process live reload is not guaranteed. A Session's memory lens (`full` / `workspace` / `incognito`) is persisted under `memory_meta` and restored when the same Session reopens; per-item Session mutes stay runtime-only.
- Cancellation is effective before atomic commit. After commit, the audit and actual facts remain even if the official tool response later becomes cancelled. Stop is not rollback.
- Logical forgetting excludes future retrieval and recent projection; audit history, original Session messages and already-sent remote contexts are not erased.
- Real models, browser/device interaction and installation packaging require separate acceptance.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
