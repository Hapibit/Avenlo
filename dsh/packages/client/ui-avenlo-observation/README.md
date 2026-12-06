---
description: "Avenlo computer observation privacy indicator capsule and one-click revocation control in the session header."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-observation

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-client-ui-avenlo-observation` mounts a real-time privacy status capsule and one-click revocation button in `conversation.session.header.utilities`. Whenever the active Session holds `observe` or `control` grants, the capsule highlights the active target tier and lets the user revoke all desktop permissions immediately.

## Table of Contents

- [Live stream and instant revocation](#live-stream-and-instant-revocation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="live-stream-and-instant-revocation"></a>
## Live stream and instant revocation

The plugin mounts `@deepseek-ai/dsh-avenlo-observation/remote` and accesses `remote.avenloObservation` inside `ctx.inject(['remote.avenloObservation'])`. `ObservationCapsule` subscribes to `watch(sessionId)` so read-only observation (`Observing: <target>`) and elevated input control (`Control enabled: <target>`) render with distinct visual urgency, hiding automatically when no permissions are active. Clicking Stop invokes `revoke(sessionId)` to clear in-memory grants, abort pending confirmation prompts, and wipe the Session's `avenlo-observation` `pluginState` domain.

-----

The same header slot hosts the practice capsule. The owner can select a folder through the composed DSH directory picker or enter workspace-relative paths, then confirm to activate protection. The capsule shows the committed protected paths for the selected root Session. Requesting release opens the existing confirmation card. Switching Sessions cancels the outgoing subscription and confirmation request.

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
