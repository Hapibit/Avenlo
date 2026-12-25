---
description: "Avenlo desktop pet settings page, proactive/organizer/rules controls, browser floating carrier, todo reminder scheduler, and native Electron bridge."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-pet

English | [中文](README.zh.md)

## Summary

Manage desktop pet profiles, appearances, growth stages, proactive companion presets, file organizer rules and history, and window preferences from Settings. Project active pets through the native Electron bridge or the in-page browser carrier, keeping each pet's call toolbar and push-to-talk bound to calls it started. The Host `avenloPet` service owns saved instances, assets, growth mappings, and window preferences; this package holds form drafts, reminder scheduling, tap click-sound feedback, and transient connection state.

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

Open **Pet** in Settings. In Desktop, enable a pet and select or import an appearance; the page supports additional pet instances. A browser can manage preferences and render the in-page carrier, while native window rendering and desktop integration require the native carrier.

Each pet shows controls only for calls it started. Calls from other pets, chat and Skydive leave its toolbar hidden. The bottom toolbar shows connection, mute, and speaking status. End notices and errors appear in a bubble. Push-to-talk stays bound to the originating pet and session.

The preview shows the current appearance and growth stage. Edit the name, size, corner, interaction and voice preferences on the main page. Expand the relevant row for margins, greetings, file organization, growth, imports, animation and exact window coordinates. Desktop-only settings carry a label in the browser. Profile edits keep Save settings and Discard in view while scrolling.

Startup greetings have Off, Display only and Display and read aloud modes, independent of chatter broadcasting. The page accepts up to 20 custom lines of 240 UTF-8 bytes each and uses the current broadcast voice for previews. Without custom lines, greetings vary locally by time of day. The Client keeps the last selected line for at most 32 pets in local browser storage without changing settings revisions. All pets share one startup synthesis attempt per Client lifetime. Display-only greetings and previews leave that attempt available. A greeting uses the same line for display and speech and requires a visible, awake window. The Client waits up to 30 seconds for the Companion status and falls back when the service is absent or exhausts retries. Confirmed silence persists until a fresh snapshot clears it. Synthesis and playback start have separate time limits, including a three-second audio resume limit. Speech already playing can finish naturally. Silence, calls, interaction, hiding, sleeping, window closure, appearance changes and expiration cancel the greeting as applicable. The settings page reports display and playback outcomes without the greeting text or provider errors.

Settings edits keep their original revision until saved. If another change causes a conflict, the draft stays visible; choose to discard it and load the latest received settings before editing again.

The manifest contains `id`, `version` and `actions`, whose entries contain `name`, `file` and `role` (`idle`, `action` or `speaking`). Include one idle action. File names must match the selected videos; the page uploads file contents, never a local filesystem root. The Host validates assets and budgets. Users are responsible for the rights to their selected media.

Appearance imports and growth stage application prepare a hidden candidate. Native first-frame preparation precedes the Host commit; only a matching activation receipt then enables actions. Decode failure confirms failure to the Host without trying to discard a candidate already released by the native carrier. Save failure discards the prepared candidate and retains the last valid appearance. Action acceptance, actual playback and terminal receipts remain separate.

### Proactive controls, file organizer UI, and client helpers

The ledger shows each file’s destination, status and time. Use **More** to reveal the file, change its category or undo the move. Check the original path before confirming an undo.

- **`PetProactiveSection` (`src/client/PetProactiveSection.tsx`)**: Manages proactive chat toggles, the 4-tier vibe preset selector (`focus-silent`, `quiet-companion`, `normal-buddy`, `chatty-clingy`), L0 ambient sight, desktop watcher / edge-peek / window-supervisor switches, daily turn/token usage ledger, voice broadcast, automatic whisper intervals, and push-to-talk hotkey settings.
- **`PetOrganizerLedgerSection` (`src/client/PetOrganizerLedgerSection.tsx`)**: Visual desktop file organizer history ledger supporting status (`all`, `moved`, `undone`) and search filtering plus per-entry reveal (`openOrganizedEntry`), refile (`refileOrganizedEntry`), and undo (`undoOrganizedEntry`).
- **`PetOrganizerRulesSection` (`src/client/PetOrganizerRulesSection.tsx`)**: Custom organizer rules editor (exclusion patterns, extension overrides, keyword overrides up to 64 rules per collection with Windows-safe category validation) paired with a dry-run preview panel (`previewOrganizeFiles`, up to 200 candidate paths).
- **Browser audio, reminder client, and balance formatting (`web-pet-voice-pack.ts`, `todo-reminder-client.ts`, `balance-display.ts`)**: `createWebPetVoicePackPlayer` plays a singleton inlined `click-duck.wav` (volume `0.5`, `100 ms` throttle) strictly on `'tap'` while leaving all other clip kinds silent so it never collides with live TTS speech. `todo-reminder-client.ts` (`createReminderTargets` and `TodoReminderClient` over `TodoReminderRunner`) tracks per-pet owner tokens, renderer generations, visibility, and sleep state to deliver due personal to-do reminders to awake pet windows or system notifications. `balance-display.ts` (`formatMoney`, `formatWallets`) formats wallet strings using string/BigInt arithmetic (zero floating-point drift) within a 256-character cap without cutting currency names or amounts.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`resource.ts` wraps raw owner watch frames in the standard resource result carrier. `mount.ts` injects plain callbacks and mounts the settings contribution; generated Remote values enter only through `client/index.ts`. `desktop-bridge.ts` subscribes before opening the native window, cancels superseded asset reads and forwards current-generation execution receipts.

Collection and pet watches retry temporary disconnections with backoff. The current windows and settings selection stay in place during those retries. If the collection retries run out, the UI closes its windows and offers a manual retry. An interrupted whisper is cancelled, and the watch reconnects separately. Unload cancels pending retries and requests, waits for bounded lease release and native hiding, then withdraws listeners. Pet input and voice share the Session selected at interaction time. Voice, model execution and memory stay with their existing owners. Native document, preload and IPC validation belong to the desktop application.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Automatic whispers and spoken playback have separate switches that save immediately. Edit the interval with the profile's Save action. Pet actions are available in the pet's own menu.

- [Host pet](../../avenlo/pet/README.md) — owns `PetStore`, asset validation, growth state, `avenlo-pet` state domain, and model tools.
- [Slots](../../../docs/subsystems/slots.md) — slot registration for `settings.section` and runtime hooks.
- [Third-party notices](THIRD_PARTY_NOTICES.md) — MIT attribution for the adapted reminder policy and desktop window reference.

-----

<a id="model-experience"></a>
## Model Experience

### Settings controls and pet carrier interactions

#### What the model sees

This client UI registers no model tools, system-prompt sections, or `pluginState` domains of its own; Host `@deepseek-ai/dsh-avenlo-pet` owns the `avenlo-pet` state domain and tools. Explicit pet chat input routes through `remote.avenloPet.sendInput` to enqueue a followup (`source.kind = 'avenlo-pet'`) into the active root Session, while manual or automatic whisper requests invoke Host transient generation and show accepted candidates only in the matching awake pet window.

#### Token effect

Opening Settings, previewing assets, and local video playback consume zero model tokens. Explicit pet chat submissions add one user-style followup turn to the target root Session, and whisper requests consume one Host-bounded transient generation outside Session history.

#### KV Cache effect

Client form drafts and local carrier connection state leave model request prefixes unchanged. Confirmed Settings writes update only the Host's `avenlo-pet` `runtime-context` suffix, while explicit pet chat inputs append to the Session history tail like any followup message.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Native window, transparency, focus, DPI, video, voice, model execution and installed resources require real-device verification; isolated fake tests do not establish those behaviors. The pet window itself has no microphone permission.

Owner-resource, control-page, bridge and player tests use isolated inputs and fake native/video carriers. They do not prove actual Windows transparency, focus, DPI, decoding, audio, model execution or installed resources; those require real-device desktop acceptance.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
