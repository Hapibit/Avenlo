---
description: "Avenlo computer observation header capsule, unified observation/ambient settings page, and session practice boundary capsule."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-observation

English | [中文](README.zh.md)

## Summary

Control desktop observation, live Skydive voice control, and practice work boundaries from DSH without cluttering the conversation header. Use the observation settings page to toggle global Tier-2 mouse/keyboard control, enable L0 ambient scene sensing, view active session counts, or revoke all desktop grants in one click. Confirm high-risk (R2) actions in a dedicated session-scoped modal portal, follow live read-only captions and status in the Skydive bar (backed by an isolated controller session), and manage workspace-relative protected/allow globs and handoff leases from the practice capsule.

## Table of Contents

- [Live stream and instant revocation](#live-stream-and-instant-revocation)
- [Observation settings page](#observation-settings-page)
- [Practice boundary capsule](#practice-boundary-capsule)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="live-stream-and-instant-revocation"></a>
## Live stream and instant revocation

The plugin mounts `@deepseek-ai/dsh-avenlo-observation/remote` via `mountObservationUi` (`src/client/mount.ts`) and accesses `remote.avenloObservation` inside `ctx.inject(['remote.avenloObservation'])`. `ObservationCapsule` subscribes to live R2 confirmation prompts (`watchR2Prompt` / `getR2Preview`) and renders the high-risk confirmation modal portal when confirmation is required, leaving the conversation header utility bar free of status pills. Active `observe` / `control` grants are inspected and revoked via Skydive and `ObservationSettingsPage` (`revokeAllGlobal`).

### Skydive control bar and controller session

Skydive opens a separate controller session with the current model and working directory when available. It inherits no chat history, drafts or approvals. Controller records stay out of ordinary conversation lists and search. DSH retention rules still apply to sessions and attachments. The app displays pending approvals in a dedicated dialog. Exit waits for the task and call to stop. Double Escape keeps its emergency revocation behavior.

The bar names Voice control and shows the current state. A rounded navy pointer stays centered as a cyan band moves through the blue cloud. Voice levels change the brightness and lift the edges. Muting or enabling reduced motion freezes the cloud. The web bar can be dragged by the cloud and reset with a double-click. Only the desktop app can display a confirmed Windows cursor position over another application.

The browser and desktop bars show live Skydive speech and assistant text for the active control task. The first visible fragment appears immediately. Later fragments are coalesced over 40 ms and the final text replaces the preview. A recognized tool name can show a preparation hint during generation. A tool request indicates a pending result. Neither signal confirms desktop input. Approvals take priority over activity captions. Captions never replay history or display reasoning, tool arguments, or raw receipts.

<a id="observation-settings-page"></a>
## Observation settings page

`ObservationSettingsPage` (`src/client/ObservationSettingsPage.tsx`) mounts under `settings.section` (`OBSERVATION_SETTINGS_SECTION_ID = 'avenlo-observation'`, order `48`) and consumes `getSettings`, `watchSettings`, `setControlEnabled`, `setAmbientEnabled`, and `revokeAllGlobal` (refreshing on `connection/reset`). Owners can hot-toggle global Tier-2 desktop mouse/keyboard control (`avenlo_observe_act`), toggle L0 zero-token ambient foreground rhythm sensing with a live classified scene indicator (`coding`, `terminal`, `browser`, `video`, `docs`, `chat`, `meeting`, `game`, `idle`, `blind`, `dnd`, `other`), inspect active observe/control session counts, and trigger global one-click revocation across all sessions.

Skydive takes commands by live call only. Captions are read-only. The bar has no text field, send queue or recorded-message submission. When real-time voice is unavailable, reconnect from the bar. Ordinary chat and dictation remain separate.

Open Skydive from the sidebar or use `Ctrl/Cmd+Shift+Space` to start a call with approved-window sharing. The microphone toggles mute or reconnects an offline call. Stop revokes access for this task and mutes the microphone while keeping the call open. Unmute to continue. The × button hangs up and exits. Press Esc twice for an emergency stop. Changing chats stops the original control session. If exit is unconfirmed, retry from the bar.

<a id="practice-boundary-capsule"></a>
## Practice boundary capsule

`mountPracticeUi` (`src/client/mount.ts`) mounts `@deepseek-ai/dsh-avenlo-practice/remote` and registers `PracticeCapsule` (`src/client/PracticeCapsule.tsx`) in `conversation.session.header.utilities`. Subscribing to the root Session's live `PracticeUiStatus` stream with bounded reconnect backoff, the owner can pick a directory via the composed `conversation.session.header.directoryFlow` picker or enter workspace-relative `protectedGlobs` and `allowGlobs` (with local path-protection preview via `practice-path-preview.ts`), inspect collaboration slots (`inspectSlots` / `listProtectedSlots`), grant an individual allow path (`grantAllowPath`), monitor or revoke an active turn handoff lease (`revokeTurnLease`), and request confirmed release (`clear` / `clearDirect`). Switching Sessions cancels outgoing subscriptions and pending requests.

-----

<a id="model-experience"></a>
## Model Experience

### Privacy revocation effect

#### What the model sees

The UI component adds no tool schemas or system-prompt sections of its own; when the user revokes access via Skydive or `ObservationSettingsPage`, `revoke` / `revokeAllGlobal` clears the Session's `avenlo-observation` `pluginState` domain so the next model step no longer receives prior desktop snapshots in `<current_plugin_state>`.

#### Token effect

Zero additional tokens; revoking active observation removes up to 8192 UTF-8 bytes of projected `avenlo-observation` state from subsequent `runtime-context` messages.

#### KV Cache effect

Revocation updates only the dynamic `runtime-context` tail via official `pluginState` clearing and never rewrites the `system/message` prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Session-scoped R2 confirmation modal** — `ObservationCapsule` stays mounted in `conversation.session.header.utilities` purely as an invisible host for the live R2 confirmation modal portal and renders no header status pill.
- **Coarse revocation actions** — revoking desktop access clears all active `observe` and `control` targets for the current Session (or globally in `ObservationSettingsPage`) rather than toggling individual window grants one by one.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
