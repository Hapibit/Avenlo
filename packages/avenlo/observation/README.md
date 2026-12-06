---
description: "Avenlo computer observation plugin with split observe vs control user consent, win32 screenshot capture, and plugin-state projection."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-observation

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-avenlo-observation` equips root logical Agents with read-only desktop inspection tools (`avenlo_observe_windows`, `avenlo_observe_screen`), an explicit revocation tool (`avenlo_observe_clear`), a separately gated desktop input tool (`avenlo_observe_act`, registered only when the active backend defines `performAction`), and the owner-only `avenloObservation` Remote surface (`status`, `watch`, `revoke`). Each live root Session registers its own `avenlo-observation` domain in `ctx.pluginState` with a hard ceiling of 8192 UTF-8 bytes; delegated subagents receive none of the `avenlo_observe_*` tools.

## Table of Contents

- [Consent, revocation guards, and pluginState ownership](#consent-revocation-guards-and-pluginstate-ownership)
- [Backend seam and Windows PNG capture](#backend-seam-and-windows-png-capture)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="consent-revocation-guards-and-pluginstate-ownership"></a>
## Consent, revocation guards, and pluginState ownership

Permissions are tracked per root `SessionId` and normalized target through `ctx.userQuestions`. The existing `screen` scope covers the primary display. `screen:all` covers every display on the Windows desktop, and `screen:N` covers the Windows display device named `DISPLAYN`. These scopes require separate read-only grants.

- Tier 1 (`observe`) covers read-only window listing, UI summary inspection, and optional PNG screenshot capture; users choose session-scoped read-only observation, one-time observation, or denial.
- Tier 2 (`control`) covers `click`, `type_text`, and `press_key` input operations and requires a separate human confirmation warning that input control is requested.
- Holding `observe` permission never authorizes `control`. `performControlAction` captures both `states.generation(sessionId)` and `consent.controlGeneration(sessionId)` before prompting and re-verifies them alongside `!signal.aborted` after `authorize` resolves so revocations made while awaiting confirmation block execution.
- Aborting a Session turn (`turn/end` with `reason.kind === 'aborted'`) automatically revokes temporary high-risk `control` grants for that Session while keeping read-only `observe` grants intact.

Every successful read-only observation writes `{ observedAt, target, windows?, activeWindow?, elementsSummary?, screenshotAttachmentId?, epistemicNote }` into the session's `avenlo-observation` `pluginState` domain. Calling `avenlo_observe_clear`, invoking `ObservationUiRemote.revoke`, disposing the Agent, or unloading the plugin clears the projected state and revokes all grants.

<a id="backend-seam-and-windows-png-capture"></a>
## Backend seam and Windows PNG capture

Host compositions may provide `ctx.avenloObservationBackend` (implementing `ObservationBackend`) to supply custom window inspection, screenshots, or input execution. When no external backend is registered, the plugin mounts `createLocalObservationBackend`:

- On `win32`, `listWindows` executes a no-profile, non-interactive PowerShell query over visible `MainWindowTitle` entries (`windowListLimit`, default 30; `commandTimeoutMs`, default 5000 ms). On other platforms without a custom provider, `listWindows` returns `[]`.
- On `win32`, the read-only backend uses per-monitor DPI awareness and signed desktop coordinates for a display capture. Window capture uses `PrintWindow` and crops the invisible frame using DWM bounds when available. A failed window capture returns only matching metadata with a diagnostic. PNG dimensions are downscaled to at most 4096 px, subprocess capture defaults to an 8000 ms timeout, and successful images can be persisted via `ctx.attachments`.
- `performAction` delegates only when an input-capable backend defines `performAction`; otherwise it rejects with `ACTION_DRIVER_UNAVAILABLE`.

-----

<a id="model-experience"></a>
## Model Experience

### Observation projection and tools

#### What the model sees

The root logical Agent receives the current `avenlo-observation` JSON entry inside `<current_plugin_state>` in the official `runtime-context` user message, including the epistemic note stating that visible UI state alone does not prove user emotion, being stuck, or program correctness. `avenlo_observe_windows` and `avenlo_observe_screen` declare `planAccess: 'read'`, while `avenlo_observe_act` omits `planAccess` and stays blocked in Plan Mode.

#### Token effect

Each session's `avenlo-observation` `pluginState` envelope is truncated on codepoint boundaries to at most `maxStateBytes` (default and maximum 8192 UTF-8 bytes). PNG screenshots are stored through `ctx.attachments` and referenced by `screenshotAttachmentId` rather than inlining raw image bytes into `pluginState`.

#### KV Cache effect

Observation updates never rewrite the `system/message` head. Official `plugin-state:current` projection refreshes `<current_plugin_state>` in `runtime-context` on each step and overflow retry, so conversation compaction can shadow historical snapshots while the next model request retains the current `avenlo-observation` state.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Read-only default driver for input actions** — the built-in local backend captures window lists and `win32` PNG screenshots but does not inject mouse or keyboard events without an external `avenloObservationBackend` provider.
- **In-memory session grants** — session consent grants live in Host memory for the active root Session lifetime and clear on `avenlo_observe_clear`, UI Stop revocation, Agent disposal, or Host restart (`control` grants also clear on aborted turns).
- **Point-in-time snapshots** — a single observation snapshot reflects only the visible window titles or screenshot at `observedAt`; live desktop changes require calling `avenlo_observe_windows` or `avenlo_observe_screen` again.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
