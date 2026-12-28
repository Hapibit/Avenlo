---
description: "Avenlo session-bound desktop pet with reversible file organizer, desktop watcher, proactive/flow-break/inner-state schedulers, personal todos, whispers, and appearance growth."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-pet

English | [中文](README.zh.md)

## Summary

Reference for the Host-owned, root-Session-bound desktop pet. One PetStore persists pet settings, leases, proactive feedback, organizer undo history, and unified personal commitments inside the single authoritative `node:sqlite` WAL database at `$DSH_HOME/avenlo/avenlo-core.sqlite` (reusing `ctx.avenloCoreDb` when mounted, replacing legacy `pet.json`, `todos.json`, `todo-reminder-leases.json`, `proactive-feedback.json`, and `organizer.sqlite`). The Client and Electron adapters consume this owner; they do not maintain another persona, memory store or agent loop.

## Table of Contents

- [Settings and assets](#settings-and-assets)
- [Appearance confirmation and growth](#appearance-confirmation-and-growth)
- [Actions and lifecycle](#actions-and-lifecycle)
- [Configuration](#configuration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="settings-and-assets"></a>
## Settings and assets

`profile.startupGreeting` retains the legacy `enabled` switch and optionally stores `mode` (`off`, `display`, `speak`) and up to 20 distinct `lines`, each limited to 240 UTF-8 bytes. Reading an explicit mode normalizes `enabled` to match it. Legacy enabled greetings without a mode follow `voiceBroadcast` for speech. Runtime greeting selection and browser-local rotation history do not increment the settings revision.

Pet state is persisted in the `pet_state` singleton table of `$DSH_HOME/avenlo/avenlo-core.sqlite` (storing the collection revision and pet records with independent settings, confirmed appearance, growth stages, and DIP placement), alongside `pet_leases`, `pet_proactive_feedback`, `pet_organized_entries`, and shared `commitments` / `commitment_tombstones`. Empty databases initialize a disabled default pet; corrupt stored payloads fail to open and are not overwritten. Playback, renderer readiness and whisper requests are process-local, not saved in the database.

If the database watcher fails, PetStore attempts to reopen it with backoff and falls back to periodic refreshes if those attempts run out. Locked state reads retry temporary filesystem errors within a short limit. Corrupt state still yields a read error, and closing the store stops watcher recovery and background refreshes.

Every settings mutation runs inside a SQLite transaction, rereads the stored revision, checks the displayed revision and commits atomically. Cancellation before the transaction starts prevents that commit; cancellation after commit does not roll it back. Two stores with the same old revision cannot both commit. Owner Remotes authenticate the owner; executable Session actions also resolve and verify the exact live root. Carrier readiness and an owner's stop request grant no model execution authority.

Each profile stores the configured frame width separately from its actual desktop placement. Older records without a configured width use their saved placement width; users can restore the 462 px default in settings. The native carrier applies the percentage cap to the target display without changing the configured width.

Owner-triggered balance queries identify the default model provider. `deepseek-account` uses the existing account service and sums recharge and bonus wallets by currency. `deepseek-official`, `opencode-go` and `commandcode` use their configured Host credential references and fixed provider endpoints; other providers return an unsupported result. Credentials never enter the Remote response.

Imports accept a JSON appearance declaration and relative-path/base64 files. The Store places immutable versions beneath its controlled assets directory, verifies file digests and serves only admitted current or pending action names. It accepts local WebM/MOV actions with exactly one idle role; file existence and extension do not establish successful decoding. A version cannot be overwritten with different content. There is no arbitrary client filesystem root or URL playback.

Importing an appearance folder preserves each clip path relative to the manifest directory. The library lets the owner reuse an installed version or confirm deletion of one unused custom version. The Host rechecks current appearances, stage mappings and live same-machine candidate markers under the collection writer lock. The built-in appearance is protected.

<a id="appearance-confirmation-and-growth"></a>
## Appearance confirmation and growth

Changing appearance prepares an in-memory `pendingAppearance` and advances the Host renderer generation. The committed appearance remains the last good version. Only `confirmAppearance(requestId, true, ...)`, after actual renderer decoding, commits the selection and associated growth event. A continuously valid prepared lease retains its generation. Confirmation rechecks the pending object, generation and expected revision immediately before entering the atomic writer. Revocation before that point rejects without saving. Once the writer starts, its atomic rename is not rolled back; the same transaction blocks readiness and new actions until settlement. A revoked lease cannot be inherited after I/O: publishing the new selection requires another fresh generation, with readiness false. Saving a decoded selection does not establish physical activation; the Client must activate it and observe the matching renderer acknowledgement. Restart reopens the previous confirmed selection. Other persistent writes reject while confirmation is pending, except a standalone owner disable. An unbound, disabled carrier can confirm an initial candidate; readiness with a null Session grants no action permission.

Provisioning the built-in standing appearance records it as stage 1 and leaves growth disabled. The same stage is recorded for an untouched built-in pet with both revisions still at zero. When an edited pet has no stages, the user can assign the current confirmed appearance to stage 1. The user chooses an appearance and creates stage 2.

Only users configure stages, mappings and the growth switch. The root model can explicitly request one configured target stage through `avenlo_pet_grow`. It cannot invent XP, create stages or enable growth. Growth-event deduplication is bounded by `maxGrowthEvents`; the original Session remains the durable request history. Personality growth belongs to the companion owner and is independent of these appearance stages.

<a id="actions-and-lifecycle"></a>
## Actions and lifecycle

Tools derive identity from the actual live root Agent and reject child or stale callers. A `pet_id` selects the target; omission is accepted only for the sole original pet. A new command is accepted only when that pet's appearance revision and renderer generation are ready; accepted replacement requests remain subject to the renderer's actual receipts.

Owner input reuses an existing live root directly. For a cold existing Session, it uses the optional official `sessionController.resolveAgent` capability, then verifies the exact returned Session and live root identity. Resolver failures propagate unchanged; cancellation before admission prevents queuing input. The resolver owns activation; this package never starts another AgentLoop. The legacy stored binding is not used to select the shared conversation.

Playback states are accepted, playing, ended, failed and cancelled. `requestCancel` only records intent; `rendererTerminalReported` distinguishes renderer terminal reports from local command supersession. A tool returns the actual receipt or current status after the configured wait budget. Accepted, timeout and a cancellation request never claim visible completion. The lower-level ledger preserves the source plugin's superseded-command rule for callers that have already authorized replacement, and keeps playing commands active. Deduplication lasts only for retained records; `maxPlaybackRecords` caps that memory.

Explicit sleep and wake gestures and completed owner-requested `baifan` clips can update the companion's simulated state for the selected live root. The bridge drops gestures from a retired selection. Pet verifies the current renderer generation and action identity, and Companion applies its existing mood and body settings before writing. Startup, idle animation and model-requested feeding clips do not create these updates.

The `avenlo-pet` state domain publishes a bounded path-free collection summary. Owner streams expose the collection and individual pet views; their durable revisions are not frame counters. Collection reads in these streams await external state reconciliation and propagate cancellation or synchronization failures. Unload stops the file watcher, aborts operations and waits for accepted writes before releasing runtime state. `sendInput` queues a followup to the selected original root with `avenlo-pet` source, not user authorship, and `ctx.avenloPetPresence` (`src/index.ts`, in-memory zero-disk `isVerifiedPetMessage` and `verifiedPetTextForMessage` keyed by `sessionId`, `messageId`, and `requestId`) lets sibling Host plugins (`avenlo-memory`) verify authentic pet-originated owner inputs. Whisper requests use a short-lived per-pet identity. Hidden, removed, cancelled or expired requests cannot publish a candidate. Candidate generation does not prove that a native window displayed it.

### File organizer, desktop watcher, and proactive schedulers

- **Reversible file organizer & user rules (`PetFileOrganizer` in `src/file-organizer.ts`, `src/file-organizer-rules.ts`, `WindowsDesktopEnvironment` in `src/windows-known-folders.ts`)**: Pure TypeScript, zero-Python move-only archiver backed by the `pet_organized_entries` undo ledger table in `avenlo-core.sqlite` (replacing the standalone `organizer.sqlite`) into the owner's UTF-8 resolved Windows `MyDocuments\Avenlo大肥鱼仓库` (or `$HOME/Documents/Avenlo大肥鱼仓库` fallback) across 16 built-in semantic categories (8 KiB header sniffing, 512 MiB file ceiling, never auto-deletes, skips dehydrated Windows OneDrive cloud-placeholder files with zero `open()`/`read()` hydration and fail-closed probe handling, and skips sensitive credential/key files, `.ssh`/`.gnupg`/`.aws`/`.kube`/`.dsh`/`.git`, and transient browser downloads). Cross-volume moves preserve the original access and modification times when the destination filesystem allows it. `file-organizer-rules.ts` adds zero-I/O, ReDoS-immune (no user-compiled RegExp) rule evaluation (`MAX_ORGANIZE_USER_RULES = 64`) for `excludePatterns`, `extensionOverrides`, `keywordOverrides`, `sanitizeCategoryName`, and discriminated dry-run previews (`PetOrganizePreviewItem`).
- **Desktop watcher (`DesktopFileWatcher` in `src/desktop-watcher.ts`)**: Opt-in top-level Desktop watcher that resolves Windows OneDrive/KnownFolder `Desktop` redirection via UTF-8 `[Environment]::GetFolderPath('Desktop')` with UTF-16LE `User Shell Folders\Desktop` fallback, settles newly written regular files, classifies dehydrated OneDrive cloud-placeholder files by filename only without `open()` hydration, and resolves read-only Windows desktop icon coordinates via `IShellWindows` -> `IFolderView::GetItemPosition`.
- **Two-tier proactive engine (`ProactiveEngine` in `src/proactive-engine.ts`)**: Driven by the unified event-driven `AttentionArbiter` (`ctx.avenloAttentionArbiter`, coalesced wakeup timer replacing blind 60 s polling, `L0_CODING_FLOW` 100% silence, and hard-locked `allowReasoningModels: false` for background LLM permits). Combines Tier A zero-token triggers (late-night grind sleep nudge and `> 3 h` neglect poke) with Tier B bounded LLM openers (`maxTokens <= 512`, `[SKIP]` allowed, zero unsolicited TTS: daily first-open, next-day digest continuation, late-night stay-up scolding, AFK welcome back, focus-to-video teasing, IDE-terminal stuck care, schedule transitions, and daytime check-ins). Strictly enforces 4 `PetVibePreset` tiers, micro-pause hold-off, natural jitter, 90 s hot-chat protection, privacy shields, `<10 ms` `panic-silent` halt, and persists Pro-Memory feedback calibration in `pet_proactive_feedback` plus retired one-shot prospective intents in `commitments` / `commitment_tombstones` inside `avenlo-core.sqlite`.
- **Flow-break & inner-state schedulers (`FlowBreakTracker` in `src/flow-break.ts`, `InnerStateNoticeScheduler` in `src/inner-state-notices.ts`)**: `FlowBreakTracker` is a pure in-memory break-reminder tracker driven solely by root Session timestamps and optional `avenloDesktopPulse` external IDE/docs focus (`>= 50 min`), never reading conversation text, persisting state, or waking TTS. `InnerStateNoticeScheduler` surfaces transient silent nudges from simulated companion vitals (`HUNGER_THRESHOLD = 0.56`, `THIRST_THRESHOLD = 0.55`, `SLEEPINESS_THRESHOLD = 0.72`, respecting explicit `userSleeping`) and diary-ready notices via event-driven coalesced wakeups under `ctx.avenloAttentionArbiter` (enforcing `L0_CODING_FLOW` silence and replacing blind 60 s polling).

Whispers use the root Session's transient generation entry. Recent text is supplied only to that request and is not written to Session history; long-term memory is currently disabled to avoid using stale authorization from another Host. Input, cancellation or a Session change invalidates the candidate. Automatic whispers are disabled by default and require a model that supports transient generation: Client `desktop-bridge.ts` (`@deepseek-ai/dsh-client-ui-avenlo-pet`) owns the configurable random interval timer and checks window visibility, sleep state, non-silence and active Session selection; Host `pet/remote.ts` (`PetUiRemote.requestAutomaticWhisper`) enforces owner authorization, non-silence and live root verification, while `AutomaticWhisperLease` coordinates the same-machine file lease and single-flight commit, leaving no standalone whisper timer in this package.

Personal todos are stored in the unified `commitments` (`kind = 'todo'`) and `commitment_tombstones` causal-watermark tables inside `$DSH_HOME/avenlo/avenlo-core.sqlite` (with reminder leases in `pet_leases`), shared by the pet and companion owner views while preventing late writes from resurrecting resolved items. Corrupt rows are not silently overwritten. A due reminder is recorded after the desktop confirms display; speech uses the configured Aliyun TTS only while realtime calls are idle, with separate display and playback receipts. The companion tool delegates to this shared service; model-side writes remain gated by trusted human input checks.

For a selected built-in picture, the Host accepts only a known picture name and supplies its fixed description to the same Session request. The requested name is part of retry identity; the renderer displays its matching local picture with the resulting text.

Automatic whispers can skip generation output marked `[SKIP]`. The Host checks current companion silence and proactivity before generation and again at publication. Each live Session retains the last published line for each pet across Session switches. The Host supplies that line to generation and filters repeated or near-identical results before publishing.

<a id="configuration"></a>
## Configuration

Config exposes `maxPets` (1–16), `maxSnapshotBytes` (512–16384), asset and appearance limits, growth and playback limits, `playbackKeepMs` and `actionWaitMs` (0–10000). Defaults and validated ranges are owned by [config.ts](src/config.ts). Long work descriptions may be shortened in a bounded view while preserving the actual work state. Growth is not timer-driven.

-----

<a id="model-experience"></a>
## Model Experience

### Current pet state

#### What the model sees

The required plugin-state provider projects a path-free collection summary. Tools registered in live root scopes select a pet explicitly when required and enforce the actual root identity. Their definitions are owned by [tools.ts](src/tools.ts).

#### Token effect

The complete state domain is capped by `maxSnapshotBytes`. Action results retain their actual receipt in the original tool history. Pet input adds a bounded, explicitly non-user followup to the same Session. Whispers make a separate transient model request without appending it to Session history.

#### KV Cache effect

State changes replace the package's current-context contribution and can invalidate that changing suffix. Tool results and pet followups append to Session history. Provider cache availability remains outside this package.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Media decode success requires the real renderer handshake; Host file checks do not prove Windows input, physical stopping, audio or installed-package behavior. Immutable assets have no automatic garbage collection. Process-local receipt and input deduplication do not promise cross-restart exactly-once execution.

Under the Store file lock, imports recover crash leftovers only in the reserved `.import-<UUID-v4>` directories directly beneath the controlled asset root. Recovery checks the full staging tree, rejects symlinks and unknown root entries, and removes ordinary staging files and empty directories without traversing published hash packages. It does not clean arbitrary user directories.

Source adaptation and the retained MIT license are documented in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
