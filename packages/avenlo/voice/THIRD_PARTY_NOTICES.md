# Third-party notices

This package adapts [aa2246740/dsh-livevoice](https://github.com/aa2246740/dsh-livevoice) (`0.1.7`, commit `66a83058cb449ef15608573ca48eddbafb84f57c`), preserved as a fixed reference copy under `dsh-plugins/dsh-livevoice` in the enclosing Avenlo repository.

## Scope of adaptation

- Adapted from `aa2246740/dsh-livevoice` (`0.1.7`, commit `66a83058cb449ef15608573ca48eddbafb84f57c`): remaining controller scaffolding (Host call exclusivity, stop confirmation receipts, `agent.steer` / `agent.followup` task delegation handoffs) and Client live chip/dock/session scaffolding. Note: Codex OAuth, WebRTC SDP/signaling, and sideband transport files from the upstream plugin were removed from this package; realtime transport is Aliyun DashScope WebSocket only.
- Avenlo additions and modifications: `avenlo-voice` plugin identity and credential/localStorage migration, Aliyun DashScope Omni realtime and separate ASR + TTS providers, voice enrollment/design/audition preview routes with disk cache, read-only companion persona/posture/silence prompt and audio suppression, session-scoped `pluginState` (`avenlo-voice`) registration and teardown, bound Session logical-model authority rules, and Client session-resolution and keyboard shortcut guards (`Ctrl+Shift+L` / `Cmd+Shift+L` and modal/input-safe `Escape`).

## Upstream license status and redistribution restriction

Upstream `aa2246740/dsh-livevoice` (`0.1.7`, commit `66a83058cb449ef15608573ca48eddbafb84f57c`) currently has no `LICENSE` file in its repository and no `license` field in its `package.json`.

Absence of an explicit license grants no default permission to redistribute upstream-derived code. Keep this package `private: true` for local workspace development and evaluation only; any external redistribution, public package publication, or packaged binary/Electron distribution requires an explicit upstream license clarification/grant from the copyright holder or a clean-room replacement of the upstream-derived portions.
