---
description: "Avenlo global persona, independent simulated mood and physiology, and per-conversation posture."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-companion

English | [中文](README.zh.md)

## Summary

One Host persists companion persona, mood, vitals, life/body records, subjective insights, and shared commitments inside the single authoritative `node:sqlite` WAL database at `$DSH_HOME/avenlo/avenlo-core.sqlite` (reusing `ctx.avenloCoreDb` when mounted, replacing legacy `persona.json`, `mood.json`, `vitals.json`, and `life/*.json` files). Its fiber owns one global `avenlo-companion` domain: bounded base persona, visible simulated growth, decayed mood and settled physiology. Each root Session separately gets `avenlo-companion-posture`. No plugin maintains a second shadow memory backend.

## Table of Contents

- [Life and body interface](#life-and-body-interface)
- [Task context](#task-context)
- [Persona and simulated state](#persona-and-simulated-state)
- [Source reuse](#source-reuse)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="life-and-body-interface"></a>
## Life and body interface

`CompanionStore` privately holds `HomeLifeStore` and `HomeBodyStore`, backed by normalized tables in `avenlo-core.sqlite` (`companion_kv`, `companion_diary`, `companion_reviews`, `companion_dayplans`, `companion_rhythm_days`, `persona_insights`, `persona_insight_evidence`, and shared `commitments` / `commitment_tombstones`) rather than separate JSON files. Missing rows yield read-only defaults; corrupt stored payloads fail. They register no independent storage service and do not duplicate the canonical hunger, thirst or sleepiness axes. The library build emits JS and declarations for `life.ts`, `life-store.ts`, `body.ts`, `body-state.ts` and `body-store.ts`; public types are exported through the package entry and `./types`.

Authenticated owner UI reads use `lifeOverview`, `bodyOverview` or `watchLifestyle`; writes use `applyLife`, `updateBody` and `actBody` on that same Store. `watchLifestyle` is an official stream Remote yielding bare `CompanionLifestyleView` values. The Client Resource wraps each as `{ok:true,value}`. A successful commit follows `publish→changed`; month changes, leaving the tab and unmount cancel the stream and release its listener. Diaries, reviews and plans are simulated character artifacts, not automatic evidence of real experiences. Diaries are not injected into every model request.

The owner-only `watchExpression` stream supplies the pet with the global silence decision and simulated mood label from the same Store. It emits when these fields change and ends on client cancellation or plugin unload.

`CompanionPetAction` covers confirmed pet sleep, waking and feeding. The Host-only `recordPetInteraction` service checks the active root Session again before committing. It requires both mood and body features to be enabled. Sleep reduces simulated sleepiness, feeding reduces hunger, and waking updates mood and energy.

The Host provides the unified event-driven `AttentionArbiter` (`src/attention-arbiter.ts`, exposed as `ctx.avenloAttentionArbiter` and superseding the removed `attention-gate.ts`) to govern ambient notices, background LLM permits, and coalesced wakeup timers. It tracks five focus states (`L0_CODING_FLOW`, `L1_ACTIVE_CHAT`, `L2_IDLE_TRANSITION`, `L3_DEEP_IDLE`, `DND_OR_CALL`), enforces 100% silence for ambient interruptions and background LLM polling during `L0_CODING_FLOW`, hard-locks `allowReasoningModels: false` in `acquireBackgroundLlmPermit` (rejecting always-on reasoning models, enforcing daily caps of `12,000` tokens / `12` calls, and blocking `incognito` sessions), replaces blind periodic polling with event-driven `scheduleNextWakeup` coalescing, and isolates low-priority `ambient` notices (12-minute min gap, 8 daily cap, 2-hour per-category cooldown scaled on `[0.65, 4.0]`, bounded 5-item TTL pool) from high-priority `escalation` items (capped at 16 per Session, suspended during `panic-silent`, broadcast via `'avenlo/attention-escalation-changed'`). On root Agents, `registerPersonalTodoTool` (`src/personal-todo-tool.ts`) mounts `avenlo_companion_todo` (`list`, `add`, `update`, `remove`, with `planAccess: 'read'` and concurrency safety on `list` and optimistic `expected_updated_at` checks) delegating directly to the shared `avenloPetTodos` service backed by `commitments`.

`setVibePreset` (`CompanionVibePreset`: `'focus-silent' | 'quiet-companion' | 'normal-buddy' | 'chatty-clingy'`, exposed on both `avenloCompanion` and `CompanionUiRemote`) tunes runtime proactivity overrides and attached root Sessions' transient posture across the four presets, syncing the stored persona `silent` flag only when explicitly entering or leaving `focus-silent` (unless `preserveSilent: true`), and broadcasting `'avenlo/silent-changed'` and `'avenlo/companion-updated'`. `teachingStyle` (`CompanionTeachingStyle`: `'balanced' | 'analogy-first' | 'hands-on-lab' | 'concise-direct'`) persists in `companion_kv`, is readable and writable via `avenloCompanion.teachingStyle()` and `setTeachingStyle()`, and dynamically shapes tutoring adaptation. `recordVoiceCommitment` (`src/voice-commitment.ts`) persists post-call verbal commitments into the unified `commitments` table (`kind = 'promise'`) with causal-watermark tombstones in `commitment_tombstones` under silence and `promiseEnabled` gates with `(callId, normalizedText)` cross-status idempotency, a 4-gate structured matcher (explicit time-slot conflicts across `daySlot`/`periodSlot`/`clockSlot`, polarity and lifecycle opposition, directional-complement conflicts, and strict core-stem equality or 1–2 character Chinese verb-object rotation), and causal-watermark anti-resurrection (`0.00%` zombie resurrection) within a 10-minute recent resolution window (`RECENT_VOICE_RESOLUTION_WINDOW_MS`).

`enqueueGeneration` sends the user's action to the selected original root Session's official `followup` queue. Its original logical model calls `avenlo_companion_life` or `avenlo_companion_body` without receiving owner privileges. Cross-source replacement requires a one-use real UI request, the exact claimed turn and target comparison under its file lock. A queue receipt is not a saved artifact; only a committed tool write pushes the new resource frame. Role tools return only current-Session and owner-ui content, report credential-pattern omissions and retain legitimate role self-description. Human and model writes share the parent queue, with switches checked at execution. No automation, private generation model or new Loop is added.

Life/body remain outside `CompanionSnapshot` and plugin-state, preserving the existing 16KiB domain limit and Session/Loop. [The dsh-dafeiyu-home MIT notice](THIRD_PARTY_NOTICES.md) is retained. Only its fields, deterministic logic and DSH wiring are adapted; QQ/NapCat, the private ChatEngine and old SDK are excluded.

<a id="task-context"></a>
## Task context

CompanionStore passes one initialization time to both private child stores. Missing life rows receive a 09:00 wake time, 01:00 sleep time and nine-part plans for the initial today and tomorrow inside a SQLite transaction, writing the `life-settings` key in `companion_kv` last as the completion marker. Retries preserve existing artifacts, and reopening retains the original dates. A missing body configuration receives a 28-day cycle, five-day period and zero jitter, anchored eleven days before the initial local date, plus state notes and persistent expression guidance. Existing records and explicit empty values remain readable, while ordinary reads and watches stay read-only. Built-in plans and routines use builtin-default as their source and can be read and replaced by root conversations. Other sources retain their permission filtering.

Claimed generation tasks receive data through `avenlo-companion:task`. This official required runtime-context provider selects the exact live root Agent and claimed requests, reading the same CompanionStore on each step and overflow retry. Persona, mood, canonical physiology and recent memory use their existing projections.

`context.ts` owns shared date selection, source filtering and presentation. Life reads accept date/period/offset/limit; routine blocks also use offset/limit. Single-day plans support itemOffset/itemLimit, and explicit dates return the complete valid hint. Omitted query parameters retain the original recent view. Explicit queries select a day, ISO week or calendar month and read the plan snapshot at the range end. Day-plan and tomorrow tasks include up to five safe plans from the preceding seven days with per-date follow-up reads. Weekly/monthly tasks prioritize the existing target review and report date coverage and gaps after filtering. Routine generation uses the ISO week containing the target date. Current body data has its own capturedAt and actual observation day, with retention-checked note, alwaysPrompt and the currently valid extraPrompt in config.

Each complete projection of active task data for one Session is bounded to 24KiB. The JSON bodies collection deduplicates body snapshots, referenced by task bodyRef values. Budgeted presentation retains request identities, notes and paging metadata and explicitly reports truncation. An oversized mandatory skeleton throws. Context reads are read-only, and CompanionStore owns the data. The official Session retains appended historical snapshots, and normal context budgeting and compaction handle token usage across the message history.

Generation write tickets are valid for 15 minutes; projections expose available, consumed or expired. A queued task retains read-only data after expiry and through its claimed turn. All retained tasks share a limit of 32. Consumed or expired tickets reject writes. A generation target requires its original ticket throughout that turn. Independent human life instructions merged into a generation turn undergo operation-category checks using conservative Chinese and English instruction patterns. Official queue steering preserves registration when it reinserts the same message identity and content; edited text loses the grant. Discard, turn end, Agent disposal and plugin unload clear the corresponding registrations. The owner Remote `enqueueStyleTrial` uses the selected root Session model and saved persona for a temporary, tool-free preview. It returns the text to the settings card and leaves the conversation history intact.

Owners use `readDayPlan` to read the complete plan for a date from the same Store. Submission compares the observed `expected` baseline under the file lock; legacy calls without a baseline can only create an absent target. Diary correction compares the original text, date and mood. Conflicts preserve disk state. Missing-date reads return null.

The current task provider serves root conversations. Official forks may inherit older runtime-context snapshots through completed-turn history. Current projections and inherited history retain their respective sources and observation times.

Companion governance restricts companion, pet, QQ, widget, and voice tools for freshly spawned subagents. It leaves the tool registry intact for providers that inherit the parent context, including a fork created before its parent completes a turn. Agent resume and plugin reload recover the provider from the child's saved startup descriptor.

<a id="persona-and-simulated-state"></a>
## Persona and simulated state

At plugin startup, a complete match for the old built-in blank starter (Avenlo, empty description, original style, enabled growth with no traits) receives the “大肥鱼” defaults after validating against the existing budget, committing atomically in `companion_kv` and publishing current state. A customized name, description, style, growth switch or trait prevents this match. A user configuration identical to the complete old template also matches this rule.

First initialization of the persona record uses the built-in “大肥鱼” background, complete custom speech style and three initial simulated traits with a built-in-setting source label. The editable background describes a virtual home and a gentle, curious, slightly playful personality. Speech defaults to concise Chinese with moderate teasing and cute expression, fillers and self-deprecation. Traits respect maxGrowthEntries and the complete state budget. Reopening retains stored identities and timestamps. Existing records preserve customized values and explicitly cleared fields.

Base-persona changes use CompanionHost and the official userQuestions card with old/new fields and global effect. Only Apply commits; cancel, skip and text-only answers preserve the file. The lock rechecks the shown base revision. Style fields include swear_words, filler and self_mock; omitted fields remain unchanged. No provider means no silent change.

Growth defaults on, including old files missing growthEnabled; explicit false remains false. Only the user Remote controls the switch. The model tool supports add/edit/remove during a root turn and requires a current own user source_seq; it cannot enable/disable growth. Missing multi-input source arguments return bounded current-turn references for an explicit retry. Disabled growth is saved but omitted from projection and additions fail. The appendix stays below the base persona and never becomes factual memory. Default stored/visible bounds remain 12/8, configurable within 1–30/1–12.

Growth additions and edits check the source text and subsequent cancellation; an explicit retention denial prevents writing. Credentials, passphrases and finitely recognized user facts cannot masquerade as simulated growth. Removal remains available. Simulated expression traits need not repeat the user's words, and arbitrary fact paraphrases are not claimed to be fully detectable.

`persona-tree.ts` layers DualMem subjective insights (`stream: 'subjective_insight'`, persisted in `persona_insights` and linked via `persona_insight_evidence`) and a 3-layer traceable PersonaTree (`evidence -> pattern -> trait`) over growth records anchored to up to 8 objective `avenlo-memory` IDs (`buildPersonaTree`, `queryPersonaTree`, `reconcileGrowthWithMemoryChange`). Alongside SQLite cascade triggers on `memories` (`trg_memories_cascade_persona_evidence_update` and `trg_memories_cascade_persona_evidence_delete`, guaranteeing `0%` orphaned insights on delete or invalidation), the Host listens to `'avenlo/memory-changed'` at runtime and runs idempotent startup reconciliation (`reconcileStartupMemoryEvidence` in `src/index-runtime-helpers.ts`) once `avenloMemoryContext` mounts (`classifyMemoryIds` / `hasLiveMemory`, performing zero writes when already consistent or while the memory store is unready) to demote or flag (`grounded`, `needs_review`, `demoted`) dependent nodes, while `quantizeCompanionSnapshotForPluginState` filters `subjective_insight` out of `pluginState` `growth` so insights project solely through `<companion_expression>`.

Settings growth submits an append-only request to the selected root Session. Its existing model can use the growth tool for up to three proposals. A result identifies the request, Session, turn, source event and surviving trait revisions. An explicit all-session request runs one turn at a time in up to 32 live roots, with three proposals across the request. Each root keeps its own transcript and returns its own outcome.

Mood is global and persistent: label, energy/warmth/calm, reason, event time and lastSource. Initial lastSource is null; real writes increment a Store eventNo and record the actual root Session, not a Session seq. A write locks the latest disk value, settles decay, applies the event and commits. Reads never advance updatedAt. The baseline is (0.5,0.3,0.5): dt=min(max(0,now-updatedAt),86400000), value=baseline+(stored-baseline)*2^(-dt/21600000), clamped to [0,1]. When all differences are below .02 or dt reaches 24h, label becomes calm with an explicit time-decay reason. A request samples decay on every agent/request attempt, including same-step overflow retries, before official refreshContext; prepareCall can add an asynchronous interval after sampling.

Physiology is stored as a separate `vitals` record in `companion_kv`: hunger/thirst/sleepiness in [0,1], event time and lastSource. Missing fields receive fixed defaults; corrupt records fail to open. Reads return a settled copy with simulated: true, label and bounded hints, without changing the stored event time or source. All Store snapshots, get-tool results and CompanionUiRemote.current include it; the optional wire field allows older consumers. It never reads or overwrites mood axes, persona or memories.

Time settlement is capped at 24 hours, including the circadian clock. Hunger, thirst and sleepiness use the source rates for the first six hours (with passive sleepiness capped at 0.92, evening wind-down monotonic toward bedtime, and morning wake recovery); thereafter a two-hour half-life follows the daily circadian anchors (the same curve used at initialization). This sleepiness mapping and circadian follow are Avenlo adaptations. There is no timer, text detector or asleep state; hunger and tiredness never refuse, delay or shorten a task.

Explicit avenlo_companion_vitals events and confirmed pet sleep and feeding change the durable record. The ate event reduces hunger by .22, drank reduces thirst by .55, slept reduces sleepiness by .35 and stayed_up adds .05, all clamped to [0,1]. Optional extra delta values are restricted to these three axes, finite and within [-.25,.25]. The slept decrease reuses the source's night-waking value; the original text-event handler instead increases tiredness for both sleep and staying up. Writes settle the latest locked disk value, assign the real root Session and next Store eventNo, validate the complete entry and commit atomically. User meals, preferences and health statements are not body events.

Posture is a short root-Session label with optional constraints. Attach/detach only changes posture, never global mood or physiology. Mood/physiology/posture writes require the exact live root Agent. Child tasks see global persona/growth/mood/physiology through the unchanged official plane but cannot write these states. The user [Companion page and memory book](../../client/ui-avenlo-memory/README.md) read the same Store and control growth without a model request. globalCurrent returns persona and settled global state without an Agent or posture, checking cancellation and plugin lifetime. Session-scoped current and all write requirements remain unchanged.

maxSnapshotBytes defaults to 16384 and can decrease to 512. Persona/mood/physiology checks count the complete global entry and its future settlement over 24 hours, reserving 26 bytes for each of the six numeric axes; posture checks its complete Session entry. Oversized changes reject before publishing or committing; no prompt-time truncation occurs. Unload waits for pending writes.

Authenticated owner UI methods savePersona and the global growth actions do not require a Session. The user sees the before/after persona and confirms saving; the Store checks that exact base under lock. Growth adds/edits share the model tool's existing retention checks, with Host-owned UI origin text. Non-owner or absent invocations, cancellation and unload reject these human write methods. They do not register model tools or relax the original root/tool confirmation rules. Name/description/style and growth remain in the `persona` key; mood and vitals stay in separate `companion_kv` keys.

<a id="source-reuse"></a>
## Source reuse

Style, trait ranking, numeric mood, physiology, cycles, diaries/reviews, promises and routine/plan fields and deterministic logic are ported from fixed dsh-dafeiyu-home@1.3.4. [MIT attribution and adaptation details](THIRD_PARTY_NOTICES.md) are retained. Avenlo supplies persistence, source verification, time and DSH tool/Remote wiring. QQ/NapCat, reference IO, ChatEngine, private generation and background learning are excluded. Avenlo memory retains ownership of factual memory.

-----

<a id="model-experience"></a>
## Model Experience

### Persona and current expression

#### What the model sees

The existing `plugin-state:current` required runtime-context provider projects the quantized global `avenlo-companion` entry (and a root's own `avenlo-companion-posture`) to live root Agents. Each installed root Agent registers an `agent.ctx`-scoped `plugin-state:current` shadow that returns the global `<current_plugin_state>` verbatim for non-incognito Sessions (causing zero global `pluginState` rewrites and zero cross-session KV-Cache bust) while redacting `avenlo-companion` `value.growth` to `[]` (`redactIncognitoCompanionPluginStateText`) when `readMemorySessionLens` is `'incognito'`. In addition, `src/index.ts` registers two root-only static `systemPrompt.section` blocks (`COMPANION_PERSONA_STATIC_SECTION_NAME` = `'avenlo-companion:persona-static'` at order 235 and `'avenlo-companion:tutoring-affect-guide'` at order 350, both `interpolate: false`) and three root-only required `systemPrompt.context` providers (`'avenlo-companion:tutoring-affect'` at order 238 carrying `teachingStyle` and recent learning trail, `'avenlo-companion:expression'` at order 239 carrying mood/ambient/pet-moment/desktop-pulse/relationship/subjective-insights, and `'avenlo-companion:task'` at order 240 carrying claimed generation task data). Under `'incognito'`, `'avenlo-companion:expression'` strips `subjectiveInsights`, `sharedMemoryCount`, `duePromises`, and `relationship`, `avenlo_companion_get` redacts `persona.growth` and `current.growth` to `[]`, and `avenlo_companion_life` (`action: 'get'`) filters diaries, reviews, and promises strictly to `agent.session.id`. Literal braces stay literal.

#### Token effect

State domains and task data have separate byte bounds. Active task data is limited to 24KiB. Actual token usage depends on the model, and task data participates in the current request budget.

#### KV Cache effect

Static persona and tutoring boundary prose resides in low-order `systemPrompt.section` entries so system-prompt prefixes stay cached. For dynamic `avenlo-companion:expression` and `avenlo-companion:tutoring-affect`, `CompanionContextCache` (`kv-cache-shield.ts`) separates urgent state keys (silence, persona/mood/life revisions, `teachingStyle`) from 30-minute coarse-bucketed ambient drift protected by a 20-minute freeze window (observable via `contextCacheTelemetry()`). Across both passive `agent/request` resampling and routine publishes (such as micro pet interactions), `quantizeCompanionSnapshotForPluginState` quantizes continuous mood/vitals axes to `0.01`, and `floatDriftOnly` suppresses global `pluginState` rewrites whenever the discrete structure (`zeroCompanionContinuousFloats`) is unchanged unless an explicit state-mutating tool (`avenlo_companion_mood`, `avenlo_companion_vitals`) passes `forcePluginState: true`, preventing KV-Cache invalidation storms from continuous float drift.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Mood, physiology and growth are simulations, not evidence of user emotion, health or real events. Posture is released with the root Session; it is not a persistent task history.
- SQLite WAL transactions serialize concurrent writes inside `avenlo-core.sqlite`, but do not promise cross-process live reload. Cancellation before commit prevents a write; after commit actual state remains.
- An unmarked /plan/SDK source cannot silently create growth; use the verified user dialogue entry. Trusted Host code remains outside the plugin-fiber threat model.
- Voice, pet rendering, real-model behavior and Windows/Electron acceptance remain separate work.
- Remaining plan items use itemOffset/itemLimit follow-up reads. Complete task projections retain the 24KiB bound. The project work record tracks current task-context and Remote validation.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
