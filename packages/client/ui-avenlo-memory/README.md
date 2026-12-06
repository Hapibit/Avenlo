---
description: "Avenlo memory book with scoped editing, evolution history and companion controls."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-memory

English | [中文](README.zh.md)

## Summary

Open Companion from the left sidebar to edit persona and traits or manage memory without choosing a Session. Use the Session-header Memory book for scoped views. Memory keeps working independently of the companion service. Search, filter, correct, forget, and review cautious drafts. History separates record changes from evolutions. Settings growth uses the selected main Session and reports traits saved by its existing growth tool. The memory review action returns suggestions.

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

On the full Companion page, open Life and switch between Current body state, Diary/review and Routine. The default view shows readable moods, body feelings and actions; transmitter and hormone indicators expand under View detailed indicators. Cycles are optional for the character and have no phase until configured. Indicator and cycle colors follow home@1.3.4, without fixed gendered labels. `CompanionLifestyle` stores only tab/day/month/revision and uses the official `avenlolifestyle` Resource to read the same Host. Writes use existing Remotes and the same Store. Month changes, leaving the page and unmount cancel the infinite stream. Midnight updates the default date/month while retaining a deliberately browsed historical month.

Reading and direct editing need no Session. When a generation callback exists, actions use the user's selected original main conversation and its logical model. Without a selection only generation is disabled. A queue receipt displays “Queued”; committed artifacts arrive through the resource stream. The UI states the replacement effect for existing reviews, plans and routines. Without a generation callback, both buttons and selection prompts are hidden. The settings presentation uses DSH tokens and its native Menu, without another browser Store or model.

Style trials use the root Session selected when the owner clicks. The `enqueueStyleTrial` Remote uses that Session model and the saved persona and returns the temporary reply to the settings card. Lifestyle generation retains its original Session queue and task authorization.

The main page uses authenticated owner RPC without an Agent. Ordinary memory writes save directly; sensitive or guarded operations display a Host-authored exact preview and submit only its one-use plan ID. Persona saving displays before/after values and checks the original base under the Store lock. Success, cancellation and failure remain distinct. No model prompt or extra model call is sent. Session shortcuts retain their original Agent lookup and official question path.

Current facts, history and evolution have independent page numbers and bounds, with twenty rows per page. Navigating history never moves the current-fact page. Pending pages contain eight rows and recent notes retain the Host bound. A failed action retains the old displayed facts and reports an error for retry; cautious writes explicitly report a retained draft. The growth switch and cautious-mode switch belong only to this human entry, not model tools.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Lifestyle drafts survive top-level tab changes and temporary owner-resource loading. An inactive Life tab releases its stream while retaining the mounted editor state. Plan editing calls owner `readDayPlan` before opening and submits that observed complete baseline; diary editing submits the original text, date and mood. Conflicts retain drafts. A successful importance update clears only its submitted draft, preserving later input.

The Life panel appears only in its selected tab; its hidden rule overrides the parent layout. Intimacy retains a native 0–400 range and keyboard behavior, with separate label/value alignment, a thin filled track, a 44px input area, narrow-width support and visible focus/disabled states.

client/mount.ts registers official sidebar.panellist/main entries and finite avenloowner/avenlomemory resources over the original Remotes. The memory page remains available when the optional companion Remote is absent. The global main panel has no SessionProvider or fabricated Session identity. Owner read permissions do not change model usage scopes; selecting All shows the user's library while records retain global/workspace/session scope. Global entry creation defaults to global; scoped target selection remains the Session shortcut. Unload withdraws registrations and partial mounting rolls back.

CompanionSettings adapts home@1.3.4 PersonaTab and PersonaEvoCard editable drafts, save/cancel and per-entry add/edit/pin/enable/delete actions. The global memory flow also references SafetyTab memories and LearnTab actions. Only the UI flow is reused: [MIT attribution](THIRD_PARTY_NOTICES.md) is retained; the home API, private generation and whole-library text replacement are excluded. Human-only callbacks use the existing Store and never become model tools. Persona/trait drafts and their CAS baseline belong to MemoryEntry, surviving tab and resource-loading transitions. Raw word-list text is parsed only for confirmation/saving.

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
- Semantic search, voice, graph, observation and pet UI are outside this package. Global management can retain an existing scope or confirm promoting it to global; choosing a different concrete workspace/Session remains the context shortcut.
- Component, resource and Host tests are distinct from real-browser, device and installer acceptance.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
