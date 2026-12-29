---
description: "Avenlo memory book and companion workbench with health audit, FSRS study review, personal todos, backup portability, daily overview, global panic switch, and retrieval settings."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-memory

English | [中文](README.zh.md)

## Summary

Open Companion from the left sidebar to access the daily overview (`CompanionLifeHero`), edit persona and traits, manage personal todos (`PersonalTodos`), inspect memory health (`MemoryHealthPanel`), run FSRS-6 study review (`StudyReviewModal`), export/import backups (`memory-export.ts`), or trigger the global silence shortcut (`Ctrl/Cmd+Shift+M` via `PanicSwitch`) without choosing a Session. Use the Session-header Memory book for scoped search, correction, forgetting, draft review, and history, and Settings → Memory (`MemorySettingsPage`) for retrieval modes and cloud consent; Memory works independently of the companion service.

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

On the owner overview, open **Diary** and choose **Read all diaries** for **Life → Diary/review**. The link after a successful write goes to the same place. Entries show their full text, newest diary date first, with the latest entry first on the same day. This changes only the reading order. The session popover does not load the private journal.

On the full Companion page, Life opens with the five latest diaries. Search covers all entries. Routine previews four time slots per day around the current activity and lets you expand each day. The QQ companion groups remote tasks, proactive messages and voice settings in expandable rows. Its activity feed shows three videos and six memories before expansion. Body shows moods, body feelings and actions. Body, routine and life settings start collapsed. Transmitter and hormone indicators expand under View detailed indicators. Cycles are optional for the character and have no phase until configured. The overview and body panel share color-coded meters and numeric readings. Low reserves switch to amber or red. The current activity uses text and a highlighted line. A single entry shows the complete date, mood and text. Open search to filter entries. The writing menu groups dates, manual entries and generated reviews. The promise form opens on request. Routine marks the current segment of today’s plan using local time. `CompanionLifestyle` stores only tab/day/month/revision and uses the official `avenlolifestyle` Resource to read the same Host. Writes use existing Remotes and the same Store. Month changes, leaving the page and unmount cancel the infinite stream. Midnight updates the default date/month while retaining a deliberately browsed historical month.

Reading and direct editing need no Session. When a generation callback exists, actions use the user's selected original main conversation and its logical model. Without a selection only generation is disabled. A queue receipt displays “Queued”; committed artifacts arrive through the resource stream. The UI states the replacement effect for existing reviews, plans and routines. Without a generation callback, both buttons and selection prompts are hidden. The settings presentation uses DSH tokens and its native Menu, without another browser Store or model.

Style trials use the root Session selected when the owner clicks. The `enqueueStyleTrial` Remote uses that Session model and the saved persona and returns the temporary reply to the settings card. Lifestyle generation retains its original Session queue and task authorization.

The main page uses authenticated owner RPC without an Agent. Ordinary memory writes save directly; sensitive or guarded operations display a Host-authored exact preview and submit only its one-use plan ID. Persona saving displays before/after values and checks the original base under the Store lock. Success, cancellation and failure remain distinct. No model prompt or extra model call is sent. Session shortcuts retain their original Agent lookup and official question path.

**Memory book** keeps the main text, category and scope together. Use **Filters** for domains, categories, scopes and topics. In the right-sidebar popover, expand the current memory mode or pending updates to review them. The header badge counts buffered conversation cues plus drafts awaiting review; the popover names both beside the saved-memory count, so cue counts stay visible below the consolidation prompt threshold and point to consolidation in the full studio. The plus shortcut focuses the manual editor. Each row keeps correction and details on hand, with pinning, promotion and forgetting in the action menu. Promotion and forgetting retain confirmation. Expand a healthy score for its metrics and topic directory. Issues open automatically. Empty recent notes occupy no space.

Current facts, history and evolution have independent page numbers and bounds, with twenty rows per page. Navigating history never moves the current-fact page. Pending pages contain eight rows and recent notes retain the Host bound. A failed action retains the old displayed facts and reports an error for retry; cautious writes explicitly report a retained draft. The growth switch and cautious-mode switch belong only to this human entry, not model tools.

### Health audit, study review, portability, and controls

- **`CompanionLifeHero`** puts interactions first. Diary and schedule start closed. The schedule lists times and highlights the current activity. The owner view can show the enabled primary pet’s muted, confirmed WebM idle clip. It uses the text layout when the clip is missing, unsupported or over the preview budget (4 MiB encoded). Open Companion settings for persona, expression and growth, then return to the overview without losing edits. One detail section opens at a time. Expand Vitals and growth for reserves and milestones, or Updates and learning to complete promises and resume study. Companion preferences includes four vibe presets, teaching style synced with explanation cards, proactive chat, voice and automatic diary controls.
- **Memory** offers manual entry and backup import first in an empty library. The full page shows one pending change in full and folds longer queues behind the count. The evolution count belongs to the memory maintenance log. Next-time reminders expand below the list. History shows inherited source, category, domain, scene and scope filters with a reset action. The local-index badge describes the index only. Companion identity editing keeps templates, card transfers and baseline actions in disclosures.
- **`MemoryHealthPanel`** follows search and filters when records or a filter are present. It shows a single percentage in a segmented ring, actionable warnings when needed, the KPI ledger, duplicate clusters with idempotent merge-draft staging (`onStageHygiene`), slot/polarity contradictions with keep-newer resolution, anti-rot candidates, Layer-3 topic filter buckets, and low-reliability procedural entries (`flakyProcedures`) with direct reverify actions.
- **`StudyReviewModal`**: Active-recall self-test modal stepping through due FSRS-6 study items one by one with masked answers until revealed and recording 4-level recall ratings (`1` Again, `2` Hard, `3` Good, `4` Easy) with mastery promotion notices.
- **`PersonalTodos`**: Shared personal to-do list backed by the desktop pet Host (`avenloPetTodos`, enforcing `TODO_TEXT_MAX`), supporting item creation, due-date chips with overdue indicators, optimistic-version inline editing, completion toggles, and confirmed deletion.
- **Portability (`memory-export.ts`, `companion-card.ts`, `companion-diary-export.ts`)**: Pure client-side long-term memory Markdown and schema-v2 JSON export/import (`exportMemoriesToJson` emits deterministic schema-v2 JSON preserving rich metadata—`domain`, `kind`, `topic`, `tags`, `pinned`—for portability and round-trip parsing while `parseMemoryBackupJson` remains backward-compatible with schema-v1; capped at `4 MiB` / `2,000` items / `4096` UTF-8 bytes per body; UI backup import deduplicates via `deduplicateImportedMemories`, enforces fail-closed `workspace` and `session` scope resolution via `resolveImportedMemoryScope` without escalating unbound entries to `global`, and submits `body`, `category`, and `scopeKind` through `remember`), shareable companion persona card export/import (`.avenlo-companion.json`, `64 KB` cap, strictly identity and `CompanionStyle` with private memories/mood/vitals/diaries excluded), and Markdown journal export (`exportCompanionJournalToMarkdown` for diaries, reviews, promises, and achieved milestones).
- **`PanicSwitch`**: Global silence coordinator (`createPanicController`) bound to the global `Ctrl/Cmd+Shift+M` keyboard shortcut and `PANIC_TOGGLE_EVENT = 'avenlo:panic-toggle'` (hidden from the sidebar footer for layout cleanliness) synchronizing companion silence, live voice teardown, global computer observation revocation, and transient pet hiding (`PANIC_HIDE_PET_EVENT = 'avenlo:panic-hide-pet'`, without mutating durable `pet.json` toggles) with persistent retry alerts on failure.
- **`MemorySettingsPage`** separates the keyword or embedding index from chat model assistance. Cloud embedding permissions appear only for a remote service. The header flags unsaved changes. Storage includes directory copying and backup guidance. With model assistance enabled, a cloud chat model can receive search terms and memory excerpts.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Lifestyle drafts survive top-level tab changes and temporary owner-resource loading. An inactive Life tab releases its stream while retaining the mounted editor state. Plan editing calls owner `readDayPlan` before opening and submits that observed complete baseline; diary editing submits the original text, date and mood. Conflicts retain drafts. A successful importance update clears only its submitted draft, preserving later input.

The Life panel appears only in its selected tab; its hidden rule overrides the parent layout. Intimacy retains a native 0–400 range and keyboard behavior, with separate label/value alignment, a thin filled track, a 44px input area, narrow-width support and visible focus/disabled states.

client/mount.ts registers official sidebar.panellist/main entries and finite avenloowner/avenlomemory resources over the original Remotes. The memory page remains available when the optional companion Remote is absent. The global main panel has no SessionProvider or fabricated Session identity. Owner read permissions do not change model usage scopes; selecting All shows the user's library while records retain global/workspace/session scope. Global entry creation defaults to global; scoped target selection remains the Session shortcut. Unload withdraws registrations and partial mounting rolls back.

CompanionSettings adapts home@1.3.4 PersonaTab and PersonaEvoCard editable drafts, save/cancel and per-entry add/edit/pin/enable/delete actions. The global memory flow also references SafetyTab memories and LearnTab actions. Only the UI flow is reused: [MIT attribution](THIRD_PARTY_NOTICES.md) is retained; the home API, private generation and whole-library text replacement are excluded. Human-only callbacks use the existing Store and never become model tools. Persona/trait drafts and their CAS baseline belong to MemoryEntry, surviving tab and resource-loading transitions. Raw word-list text is parsed only for confirmation/saving.

The desktop tabs share compact secondary navigation. Export offers a readable Markdown document or a JSON backup for import. Sync local changes previews edits before applying them. Personal Todos groups text, due date and submission in a single entry bar.

HomeCard/HomeField retain the reference Card/Field hierarchy. Settings content is capped at 960px, with 14px corners, consistent padding and a clear type hierarchy. The header keeps navigation visible while scrolling. Name/description fields, style choices and lifestyle forms change column count with their container width, and save rows align with their field groups. Persona fields are directly editable, and expression controls retain a dedicated save action. Shared DSH controls supply focus and error semantics, while HomeTabs supports arrow/Home/End navigation.

CompanionSummary adapts percentage rows and state groups from fixed dsh-dafeiyu-home@1.3.4 client.js MoodCard.bar and BodyTab.vBar, with [MIT attribution](THIRD_PARTY_NOTICES.md). Official DSH Button, Checkbox, SegmentedTabs, Tag and navigation artwork replace the reference renderer and colors. Hunger/thirst/sleepiness use the existing settled Host snapshot; older responses explicitly report unavailable data. No home HTTP API, keywords, cycles, hormones or private model is copied. globalCurrent reads the same Store; only root-bound views expose existing write actions.

MemoryEntry uses framework-derived resource/locale hooks and plain action callbacks. Correction drafts belong to the Session entry and are keyed by record ID, surviving tab/page changes, refresh and popup dismissal. Successful Host submission or explicit edit cancellation clears them; failed/cancelled writes retain them. A changed text/expiry baseline blocks saving until the user restarts editing; drafts never transfer to a new record ID. User-requested visibility is separate from temporary question hiding, so late results cannot reopen an explicitly closed popup. Record edit drafts and page/tab/feedback state are local; shared displayed facts come from the Host resource. Components own no fetch, subscription, database or authoritative cache. Unmount cancels outstanding actions and resource reads. Escape closes the panel and restores trigger focus. Labels follow the existing typed English/Chinese locale dictionaries and styles use official theme tokens.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Host memory](../../avenlo/memory/README.md) owns scope, expiry, evolution, retrieval and forgetting.
- [Host companion](../../avenlo/companion/README.md) owns global persona/mood and Session posture.
- [Slots](../../../docs/subsystems/slots.md) and [Client resources](../../../docs/subsystems/client-resources.md) own the extension mechanisms.

-----

<a id="model-experience"></a>
## Model Experience

### Human memory book

#### What the model sees

The `conversation.session.header.utilities` entry adds no model tools, sections or runtime context. Model-visible facts and state retain their Host owners.

#### Token effect

Opening, editing and browsing the book call the existing Host Remotes without an extra model. Optional confirmation retains the official question path.

#### KV Cache effect

Presentation and local edit drafts do not enter model requests. Subsequent Host projections and retrieval follow their existing policies.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The finite memory resources still require reopening or Refresh. The “她” tab subscribes to commits from the same Host; month changes and unmount release its stream. Cross-process hot updates are not provided. Historical Session logs and already-sent remote contexts are not erased.
- Voice, graph, observation and pet UI belong to their own packages (`MemorySettingsPage` covers memory retrieval modes and cloud consent only). Global management can retain an existing scope or confirm promoting it to global; choosing a different concrete workspace/Session remains the context shortcut.
- Component, resource and Host tests are distinct from real-browser, device and installer acceptance.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
