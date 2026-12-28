---
description: "Avenlo Skydive voice control launcher/bar, unified observation settings page, and 12 observation tool cards."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-observation

English | [中文](README.zh.md)

## Summary

Control desktop observation and live Skydive voice control from DSH with minimal chrome. When a session holds active screen view/control grants or live streaming, an on-demand `ObservationStatusCapsule` appears in the conversation header with one-click revocation. Launch Skydive from `SkydiveLauncher` in the sidebar footer to open `SkydiveFloatingBar` with live read-only captions, media state badge, and voice controls (backed by an isolated controller session). Manage global desktop control, L0 ambient scene sensing, grounding, co-driving, saved desktop skills, and one-click revocation in `ObservationSettingsPage`, and inspect desktop tool executions through 12 dedicated `tool.call.toolview` cards.

## Table of Contents

- [Live stream and instant revocation](#live-stream-and-instant-revocation)
- [Observation settings page](#observation-settings-page)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="live-stream-and-instant-revocation"></a>
## Live stream and instant revocation

The plugin mounts `@deepseek-ai/dsh-avenlo-observation/remote` via `mountObservationUi` (`src/client/mount.ts`) and accesses `remote.avenloObservation` inside `ctx.inject(['remote:avenloObservation'])`. It leaves `shell.overlay` empty, registering the on-demand `ObservationStatusCapsule` on `conversation.session.header.utilities` (`id: 'avenlo-observation-status'`, `order: -12`), `SkydiveLauncher` on `sidebar.footer.action`, `ObservationSettingsPage` on `settings.section`, and 12 keyed tool cards (`OBSERVATION_TOOLVIEW_NAMES`, rendered by `ObservationToolView`) on `tool.call.toolview` via `registerAvenloToolViews`. `ObservationStatusCapsule` stays hidden (`null`) when the current session has no active `observe`/`control` grants, live vision, or in-flight control, and otherwise shows status plus one-click `revoke(sessionId)` without adding approval modals. Active `observe` / `control` grants are monitored via `watch` and revoked from `ObservationStatusCapsule`, `SkydiveLauncher` / `SkydiveFloatingBar`, or `ObservationSettingsPage` (`revokeAllGlobal`).

### Skydive control bar and controller session

Skydive opens a separate controller session with the current model and working directory when available. It inherits no chat history, drafts or approvals. Controller records stay out of ordinary conversation lists and search. DSH retention rules still apply to sessions and attachments. The app displays pending approvals in a dedicated dialog. Exit waits for the task and call to stop. Double Escape keeps its emergency revocation behavior.

The bar names Voice control and shows the current state. A rounded navy pointer stays centered as a cyan band moves through the blue cloud. Voice levels change the brightness and lift the edges. Muting or enabling reduced motion freezes the cloud. The web bar can be dragged by the cloud and reset with a double-click. Only the desktop app can display a confirmed Windows cursor position over another application.

The browser and desktop bars show live Skydive speech and assistant text for the active control task. The first visible fragment appears immediately. Later fragments are coalesced over 40 ms and the final text replaces the preview. A recognized tool name can show a preparation hint during generation. A tool request indicates a pending result. Neither signal confirms desktop input. Approvals take priority over activity captions. Captions never replay history or display reasoning, tool arguments, or raw receipts.

<a id="observation-settings-page"></a>
## Observation settings page

`ObservationSettingsPage` (`src/client/ObservationSettingsPage.tsx`) mounts under `settings.section` (`OBSERVATION_SETTINGS_SECTION_ID = 'avenlo-observation'`, order `48`) and consumes `getSettings`, `watchSettings`, `setControlEnabled`, `setAmbientEnabled`, `revokeAllGlobal`, optional `setFeatureSettings`, and desktop skill recipe callbacks (`ObservationSkillsPanel`, `src/client/ObservationSkillsPanel.tsx`), refreshing on `connection/reset`. Owners can hot-toggle global desktop mouse/keyboard control (`avenlo_observe_act`), toggle L0 zero-token ambient foreground rhythm sensing with a live classified scene indicator (`coding`, `terminal`, `browser`, `video`, `docs`, `chat`, `meeting`, `game`, `idle`, `blind`, `dnd`, `other`), configure Vision Grounder / Co-Driving / Spotlight settings, inspect active observe/control session counts, review or delete saved desktop skills, and trigger global one-click revocation across all sessions.

`ObservationToolView` (`src/client/observation-toolviews.tsx`) renders 12 dedicated `tool.call.toolview` cards: `avenlo_observe_screen`, `avenlo_observe_zoom`, `avenlo_observe_act`, `avenlo_observe_ptc`, `avenlo_observe_windows`, `avenlo_observe_clear`, `avenlo_browser_act`, `avenlo_observe_list_skills`, `avenlo_observe_save_skill`, `avenlo_observe_replay_skill`, `avenlo_observe_l1`, and `avenlo_voice_hangup`. Cards resolve lifecycle status and strip opaque UUID/SHA-256 identifiers via `@deepseek-ai/dsh-client-ui-avenlo-kit/client` helpers (`resolveAvenloToolStatus`, `stripOpaqueIds`), lazily load image thumbnails via `loadImage`, and hide internal warning dumps and `<spoken>` prompt markup.

Skydive takes commands by live call only. Captions are read-only. The bar has no text field, send queue or recorded-message submission. When real-time voice is unavailable, reconnect from the bar. Ordinary chat and dictation remain separate.

Open Skydive from the sidebar or use `Ctrl/Cmd+Shift+Space` to start a call with approved-window sharing. The microphone toggles mute or reconnects an offline call. Stop revokes access for this task and mutes the microphone while keeping the call open. Unmute to continue. The × button hangs up and exits. Press Esc twice for an emergency stop. Changing chats stops the original control session. If exit is unconfirmed, retry from the bar.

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

- **No overlay approval host** — `ui-avenlo-observation` intentionally registers nothing on `shell.overlay`; `ObservationStatusCapsule` (`conversation.session.header.utilities`, `order: -12`) is strictly a read-only status indicator with one-click session revocation and never renders R2 confirmation dialogs.
- **Coarse revocation actions** — revoking desktop access clears all active `observe` and `control` targets for the current Session (or globally in `ObservationSettingsPage`) rather than toggling individual window grants one by one.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
