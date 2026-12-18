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

The desktop host waits for the current task's takeover listener before dispatching input. Interrupt retries use the same request ID across WebSocket and HTTP. Modifier release is reported separately. Action progress matches the session, turn, step, source event sequence and call ID. Only arrow keys can use the local shortcut. Enter and Space require normal control review. Voice sharing requires an observation grant for a specific window and excludes all display scopes.

For browser launch, Skydive observes the desktop and clicks a visible browser entry. Direct URL launch is excluded even inside a batch. A partial batch reports the completed step count and stop reason. Automatic continuation pauses after three rounds without verified progress. Revoking control retires pending Skydive instructions while preserving ordinary queued chat. Voice can receive recent frames from an authorized window when sharing is enabled. A desktop control grant alone does not transmit the entire display to voice.

Skydive splits real-time desktop control into three plugin-owned planes (zero global singletons): a Control Plane (`SkydiveCapabilityService`) that pre-arms `PreparedControlCapability` entries off the critical path (warm worker, confirmed CoDrive `WM_INPUT` lease, `windowId`/`pid`/`exePath` target identity, perception/security generations, and 4-second UIA coverage TTL); an Input Data Plane (`FastInputDispatcher`) routing all Skydive action sources (`voice-reflex`, `omni`, `model-tool`, `stream`, continuous play) through one `ActionEnvelope` with a 100 ms hard deadline, pure in-memory validation (plus bounded `ES_PASSWORD` focus probing for keyboard actions), immediate `input_ack`, and zero auto-retry—strictly excluding `R2` high-risk actions (which always require explicit user confirmation on the transactional path) and keeping ordinary non-Skydive chat transactional; and an asynchronous Verification Plane (`SkydiveInputVerificationService`) correlated by `requestId` that emits `verified` or `unknown`, invalidates stale capabilities on scene change, and distinguishes five evidence layers (OS input delivered, physical cursor read back, screen pixels changed, target app responded, and task goal completed).

Skydive starts desktop tasks through live voice only. The Host marks finalized speech and internal continuations with `source.skydive`. When desktop control is active and the session model accepts images, the Host can attach a fresh authorized primary-screen JPEG directly to the Skydive voice handoff and seed coordinate geometry so the model can act on Round 1 without an extra screen-observation turn. For image-capable observations, local OCR waits at most 40 ms inline before continuing in the background, and Skydive starts UI Automation security pre-scans in the background right after screenshots while preserving the 4-second coverage TTL and password/R2 rules. When multiple control targets are authorized, zero-LLM shortcuts and speech-onset UIA prewarm resolve the active foreground window (or a granted primary screen scope) rather than failing all shortcuts. Ordinary chat keeps its own tools.

For a verified live command using the official DeepSeek Flash route, the foreground tool can select `action="stream"` before the first regular action. It captures an authorized frame, then runs a separate non-thinking planner on that same model. This TypeScript port of [Freefall](https://github.com/walidboulanouar/freefall/tree/8fc22dd0255aebf05d1aa777dd2920ebdcdd472a) retains its [MIT license](FREEFALL-LICENSE.txt). Complete lines enter an ordered queue during generation. Every action re-enters the tool policy and permission pipeline. A changed scene discards later commands from the previous frame. At most three planning requests and six actions are allowed per invocation. A broken stream never flushes its incomplete tail. The host records the planning request, image reference and nested dispatch outcomes in the session log. `firstLineMs` and `firstInputAckMs` measure time from the start of the first plan to the first action line and the first backend input acknowledgement, respectively. Neither includes the initial capture. When present, `textAfterFirstInputAck` indicates whether more nonblank text arrived in the same planner stream after the first backend input acknowledgement. It does not prove application success.

On Windows, the planner waits up to 10 seconds for a complete first line and 4 seconds for further text. Each invocation shares a 5-second wait budget across replans. Fresh, byte-identical captures can reuse the same authorized attachment. The receipt separates attempted steps (`attemptedCount`), acknowledged inputs (`acknowledgedInputs`) and checked steps (`completedCount`). A missing result, a window change or an interruption stops further input and automatic continuation. Windows UI Automation checks up to 300 controls locally while the model sees at most 90. Missing or failed scans block protected actions. Partial scans retain password and confirmation candidates without granting full-window coverage.

On Windows, Skydive shares the system cursor. After each foreground mouse action, including each step of a batch, the worker reads the physical cursor position. The desktop receives a confirmed point only when both axes are within one pixel of the expected endpoint and CoDrive and Spotlight are enabled. Only clicks trigger a ripple. The readback stays out of the model reply. A missing readback never causes a retry, and confirming the cursor position alone does not establish that the app responded.

Skydive can start its Windows worker while the model plans. Startup queues no input or capture. For authorized named windows without a usable region sample, foreground verification can compare small grayscale samples tied to the original window and process. It never substitutes a full display for that window. If an immediate check finds no change, a second observation can use the remaining settle time. It never repeats the input. Input acknowledgements, changes in pixels and task success are distinct outcomes.

The root logical Agent receives the current `avenlo-observation` JSON entry inside `<current_plugin_state>` in the official `runtime-context` user message, including the epistemic note stating that visible UI state alone does not prove user emotion, being stuck, or program correctness. `avenlo_observe_windows` and `avenlo_observe_screen` declare `planAccess: 'read'`, while `avenlo_observe_act` omits `planAccess` and stays blocked in Plan Mode.

Live capture prefers an authorized window. Its screenshot fallback uses the standard 1568-pixel long-edge cap. Explicit high-detail and zoom requests remain available. Only a freshly captured, byte-identical image of the same target in the same session can reuse successful local OCR from the same provider or an action attachment of the same quality. Permission, window and coordinate checks still run on each capture.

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
