---
description: "Avenlo computer observation header capsule, unified observation/ambient settings page, and session practice boundary capsule."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-observation

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-client-ui-avenlo-observation` mounts `ObservationCapsule` and `PracticeCapsule` in `conversation.session.header.utilities` plus `ObservationSettingsPage` in `settings.section` (`id: 'avenlo-observation'`, order `48`). Whenever the active Session holds `observe` or `control` grants, `ObservationCapsule` highlights the active target tier and lets the user revoke all desktop permissions immediately; `ObservationSettingsPage` manages global Tier-2 control, L0 ambient sensing, and global revocation, while `PracticeCapsule` manages the root Session's practice division-of-work boundary.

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

The plugin mounts `@deepseek-ai/dsh-avenlo-observation/remote` via `mountObservationUi` (`src/client/mount.ts`) and accesses `remote.avenloObservation` inside `ctx.inject(['remote.avenloObservation'])`. `ObservationCapsule` subscribes to `watch(sessionId)` so read-only observation (`Observing: <target>`) and elevated input control (`Control enabled: <target>`) render with distinct visual urgency, hiding automatically when no permissions are active. Clicking Stop invokes `revoke(sessionId)` to clear in-memory grants, abort pending confirmation prompts, and wipe the Session's `avenlo-observation` `pluginState` domain.

<a id="observation-settings-page"></a>
## Observation settings page

`ObservationSettingsPage` (`src/client/ObservationSettingsPage.tsx`) mounts under `settings.section` (`OBSERVATION_SETTINGS_SECTION_ID = 'avenlo-observation'`, order `48`) and consumes `getSettings`, `watchSettings`, `setControlEnabled`, `setAmbientEnabled`, and `revokeAllGlobal` (refreshing on `connection/reset`). Owners can hot-toggle global Tier-2 desktop mouse/keyboard control (`avenlo_observe_act`), toggle L0 zero-token ambient foreground rhythm sensing with a live classified scene indicator (`coding`, `terminal`, `browser`, `video`, `docs`, `chat`, `meeting`, `game`, `idle`, `blind`, `dnd`, `other`), inspect active observe/control session counts, and trigger global one-click revocation across all sessions.

<a id="practice-boundary-capsule"></a>
## Practice boundary capsule

`mountPracticeUi` (`src/client/mount.ts`) mounts `@deepseek-ai/dsh-avenlo-practice/remote` and registers `PracticeCapsule` (`src/client/PracticeCapsule.tsx`) in `conversation.session.header.utilities`. Subscribing to the root Session's live `PracticeUiStatus` stream with bounded reconnect backoff, the owner can pick a directory via the composed `conversation.session.header.directoryFlow` picker or enter workspace-relative `protectedGlobs` and `allowGlobs` (with local path-protection preview via `practice-path-preview.ts`), inspect collaboration slots (`inspectSlots` / `listProtectedSlots`), grant an individual allow path (`grantAllowPath`), monitor or revoke an active turn handoff lease (`revokeTurnLease`), and request confirmed release (`clear` / `clearDirect`). Switching Sessions cancels outgoing subscriptions and pending requests.

-----

<a id="model-experience"></a>
## Model Experience

### Privacy revocation effect

#### What the model sees

The UI component adds no tool schemas or system-prompt sections of its own; when the user clicks Stop, `revoke` clears the Session's `avenlo-observation` `pluginState` domain so the next model step no longer receives prior desktop snapshots in `<current_plugin_state>`.

#### Token effect

Zero additional tokens; revoking active observation removes up to 8192 UTF-8 bytes of projected `avenlo-observation` state from subsequent `runtime-context` messages.

#### KV Cache effect

Revocation updates only the dynamic `runtime-context` tail via official `pluginState` clearing and never rewrites the `system/message` prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Header-scoped indicator** — the privacy capsule renders inside the active Session header utilities rather than an OS-level floating overlay outside the application window.
- **Coarse session-wide Stop action** — clicking Stop revokes all active `observe` and `control` targets for the current Session together rather than toggling individual window grants one by one.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
