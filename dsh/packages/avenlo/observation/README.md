---
description: "Avenlo computer observation plugin with split observe/control consent, L0 ambient pulse, UI Automation snapshots, persistent Win32 PowerShell host, and 9-RPC settings/revocation Remote."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-observation

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-avenlo-observation` equips root Agents with read-only desktop inspection tools (`avenlo_observe_windows`, `avenlo_observe_screen`), revocation (`avenlo_observe_clear`), separately gated input control (`avenlo_observe_act`, including UIA semantic `invoke_element` and post-action verification), L0 ambient pulse (`avenloDesktopPulse`), persisted settings (`ObservationSettingsStore`), and the 9-RPC owner-only `avenloObservation` Remote. Each live root Session projects its `avenlo-observation` `ctx.pluginState` domain (capped at 8192 UTF-8 bytes); delegated subagents receive none of these tools, and all four tools defer through optional `ctx.avenloToolDeferral`.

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
- Tier 2 (`control`) covers `click`, `double_click`, `scroll`, `type_text`, `press_key`, `hotkey`, and UIA semantic `invoke_element` operations, requiring separate human confirmation warning that input control is requested and staying confined to the primary display (`screen`) or an explicit window target (`screen:all` and `screen:N` remain read-only `observe` scopes).
- Holding `observe` permission never authorizes `control`. `performControlAction` captures both `states.generation(sessionId)` and `consent.controlGeneration(sessionId)` before prompting and re-verifies them alongside `!signal.aborted` after `authorize` resolves so revocations made while awaiting confirmation block execution.
- Aborting a Session turn (`turn/end` with `reason.kind === 'aborted'`) automatically revokes temporary high-risk `control` grants for that Session while keeping read-only `observe` grants intact.

Every successful read-only observation writes `{ target, windows?, activeWindow?, elementsSummary?, screenshotAttachmentId?, epistemicNote }` into the session's `avenlo-observation` `pluginState` domain (keeping `observedAt` on the in-memory UI snapshot and immediate tool result while omitting volatile timestamps from `pluginState`). Calling `avenlo_observe_clear`, invoking `ObservationUiRemote.revoke` / `revokeAllGlobal` / `revokeAll`, disposing the Agent, or unloading the plugin clears the projected state and revokes grants.

Global Tier-2 control and L0 ambient sensing preferences persist atomically (`0o600` temp file + rename with Windows transient rename retries) via `ObservationSettingsStore` (`src/settings-store.ts`) at `$DSH_HOME/avenlo/observation/settings.json` (`{ format: 1, enableControl, ambientEnabled }`). The owner-only `avenloObservation` Remote (`ObservationUiRemote` in `src/remote.ts`) exposes all nine RPCs: `status` and `watch` (per-session status and stream), `getSettings` and `watchSettings` (global settings and active observe/control session counts), `setControlEnabled` (hot-toggles `avenlo_observe_act` and synchronously revokes all active Tier-2 `control` grants when turned off), `setAmbientEnabled` (toggles L0 ambient sensing and clears watch RAM when off), `revoke` (single-session revocation), and `revokeAllGlobal` / `revokeAll` (global panic revocation across all sessions, clearing all `pluginState` domains and volatile watch keyframes).

`ctx.avenloDesktopPulse` (`AmbientSenseMonitor` in `src/ambient-sense.ts`) provides an L0 privacy-first foreground rhythm sensor (default 20 s poll, never installs global OS input hooks, never writes disk, never retains raw private window titles, classifies privacy vaults/meetings/games/coding/terminal, pauses on `'avenlo/silent-changed'`, and halts within `<10 ms` on `'avenlo/panic-silent'`) plus a Tier-1 consented `64x36` grayscale MAD pixel-diff 2-frame volatile RAM ring buffer (`WATCH_DIFF_POLL_MS = 2000`, static `< 6%`, capture `>= 12%`, adaptive backoff).

<a id="backend-seam-and-windows-png-capture"></a>
## Backend seam and Windows PNG capture

Host compositions may provide `ctx.avenloObservationBackend` (implementing `ObservationBackend`) to supply custom window inspection, screenshots, or input execution. When no external backend is registered, the plugin mounts `createLocalObservationBackend`:

- On `win32`, `PersistentPowerShellHost` (`src/backend-win32-exec.ts`) maintains a resident NDJSON PowerShell worker (`windows`, `screen`, `uia`, `act`, `sense`, `watch_thumb`, and `focus_probe` ops, `DEFAULT_PERSISTENT_IDLE_MS = 60000` idle recycle, 16 MiB per-line stdout cap, per-request timeout and abort isolation) so `listWindows` (`windowListLimit` default 30, `commandTimeoutMs` default 5000 ms), DPI-aware display/window PNG capture (`PrintWindow` + DWM bounds crop, max 4096 px, 8000 ms default timeout, persisted via `ctx.attachments`), UI Automation inspection, and post-action `postActionDiff` verification (MAD pixel delta plus focused UIA element probe) avoid repeated cold process spawns. On other platforms without a custom provider, `listWindows` returns `[]`.
- `UiTreeSnapshot` (`src/types.ts`, `op: 'uia'`) captures a bounded single-window UI Automation control tree (`UiElementNode[]` in physical `'screen'` coordinates with depth, visited-node, element-count, and timeout caps, `automationId` capped at 120 chars, whitelisted `patterns`, secret-scrubbed names/values, and password controls marked `isPassword: true` whose `value` is never read and which `invoke_element` skips).
- `performAction` executes Win32 coordinate and UIA `invoke_element` controls (scrubbing secret tokens from receipts) or delegates to a custom backend only when global `enableControl` and Tier-2 consent are active; otherwise it rejects with `ACTION_DRIVER_UNAVAILABLE`.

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

- **Platform and opt-in input control boundaries** — built-in input execution (`click`, keyboard, and UIA `invoke_element`) is implemented for `win32` when global `enableControl` and Tier-2 consent are active; non-Windows hosts remain read-only unless a custom `avenloObservationBackend` provider is mounted.
- **In-memory session grants** — session consent grants live in Host memory for the active root Session lifetime and clear on `avenlo_observe_clear`, UI Stop revocation, Agent disposal, or Host restart (`control` grants also clear on aborted turns).
- **Point-in-time snapshots** — a single observation snapshot reflects only the visible window titles or screenshot at `observedAt`; live desktop changes require calling `avenlo_observe_windows` or `avenlo_observe_screen` again.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
