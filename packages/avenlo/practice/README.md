---
description: "Avenlo optional session-scoped practice boundary guard with root-to-subagent inheritance and plugin-state projection."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-practice

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-avenlo-practice` provides an optional per-session division-of-work boundary (`avenlo_practice_boundary`) and an inherited monotonic tool guard (`ctx.tools.guard` with `recheckAtDispatch` and `recheckBeforeOutput`) for root logical Sessions and all delegated `subagent`, `subagent_fork`, and `workflow` children. Every session defaults to `mode: 'free'` with general delegation and no practice prompts; when the user and AI agree to reserve core files for the user's own implementation (`mode: 'protected-core'`), each active root Session projects a bounded JSON summary into its own `avenlo-practice` domain in `ctx.pluginState` (capped at 4096 UTF-8 bytes).

## Table of Contents

- [Boundary modes and confirmation](#boundary-modes-and-confirmation)
- [Inherited tool guard and pluginState](#inherited-tool-guard-and-pluginstate)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="boundary-modes-and-confirmation"></a>
## Boundary modes and confirmation

Practice boundaries are owned per root `SessionId`:

- `mode: 'free'` (default) imposes no tool restrictions and projects nothing into `ctx.pluginState`.
- `avenlo_practice_boundary(action="protect", protectedGlobs, allowGlobs?, note?)` shows the exact paths before a model-proposed restriction starts or expands. `allowGlobs` takes precedence over `protectedGlobs`. Existing permissions apply to files outside the selected paths.
- Model-proposed restrictions, any relaxation, and `action="clear"` require explicit confirmation through `ctx.userQuestions`. When confirmation is unavailable, cancelled, or declined, the existing division of work remains in effect. For a specific edit, retain `protectedGlobs` and request confirmation to add the requested file or directory to `allowGlobs`.
- Delegated subagents may inspect the inherited boundary via `action="status"` (`planAccess: 'read'`) while `action="protect"` and `action="clear"` reject delegated callers with `SUBAGENT_DENIED`. Plan Mode keeps status read-only and permits the owner-facing protect/clear interaction without opening unrelated write tools.
- While protection is active, the guidance follows a tutorial sequence: confirm the goal and the user's current understanding, explain the key concept, give one minimal verifiable step, let the user try it, then respond to the result and escalate to a local or full example only when requested or clearly blocked.

The Session header shows the selected root Session's committed protection. Owners can select a folder with the configured directory picker or enter workspace-relative paths and optional allowed paths. After confirmation, the Host verifies that the selected path is a directory inside the current workspace and protects it and its descendants. Releasing protection checks the displayed version and uses the same confirmation as the tool.

<a id="inherited-tool-guard-and-pluginstate"></a>
## Inherited tool guard and pluginState

The monotonic guard walks `ctx.agents` ownership (`isOwnedBy`) and subagent `parentSession` lineage back to the governing root Session before dispatch and before output delivery:

- Direct file-modifying tools (`write`, `edit`, `multi_edit`, `apply_patch`, `patch`, `str_replace_editor` mutating commands, `create_file`, `replace_file`, `delete_file`, `notebook_edit`, `avenlo_graph_write`, and move/rename/copy tools) are checked against workspace-relative paths resolved from the executing Agent's working directory, validating `realpathSync` ancestors to reject symlinks that target protected areas or escape the workspace root without misclassifying out-of-workspace absolute paths.
- Raw shell, interactive terminal input and workflow scripts are unavailable under protection. The tool guard checks explicit file paths for feedback. Text inspection never authorizes a process. Protection activates only after the root and its managed children have ended writable or unverified raw executions, background jobs and terminal activity.
- A protected `run_code` program requires a fresh Node process and a runner that verifies full read-only enforcement. PTC also offers the guarded structured file tools and boundary tool directly. Direct and nested structured writes apply the same path checks. Subagent starts require the verified in-process provider and inherited preset.
- Read-only inspection and examples in the conversation remain available. Structured edits to unprotected or allowed paths follow ordinary tool permissions. A blocked edit reports the matching path and guides the model to seek confirmation for that path if the user assigns it.
- Per-session boundaries are persisted atomically to `$DSH_HOME/avenlo/practice/<sessionId>.json` on `protect` and `clear`, restored across Host restarts and session reloads, and fail closed with a `.corrupt.` backup copy when persisted JSON is corrupt. Disposing the root Session or unloading the plugin detaches the in-memory `avenlo-practice` `pluginState` fiber without deleting persisted boundaries.

-----

<a id="model-experience"></a>
## Model Experience

### Practice boundary projection and guard

#### What the model sees

While `mode === 'free'`, no `<current_plugin_state>` entry is emitted for `avenlo-practice`. While `mode === 'protected-core'`, the logical model receives `{ mode: 'protected-core', updatedAt, protectedGlobs, allowGlobs, note?, guidance }` inside `<current_plugin_state>` in `runtime-context`, and blocked write attempts return a descriptive policy message naming the matched path, matched rule, and allowed alternatives.

#### Token effect

The `avenlo-practice` `pluginState` envelope is bounded to at most `maxStateBytes` (default and ceiling 4096 UTF-8 bytes) with codepoint-safe truncation, and disappears completely whenever a session is in `'free'` mode.

#### KV Cache effect

Boundary changes never mutate `system/message`. Official `plugin-state:current` refreshes `<current_plugin_state>` in `runtime-context` on each step and overflow retry, preserving active practice boundaries across `compaction-basic` history compaction without invalidating cached system prefixes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- File patterns identify paths a user reserves for practice. Platforms whose sandbox runner reports partial enforcement refuse protected raw programs. Structured tools remain available according to their own file policy and the practice rules.
- Practice persistence relies on `$DSH_HOME/avenlo/practice/<sessionId>.json` readability and fails closed until user-confirmed recovery when corrupted.
- Real interactive browser confirmation cards and multi-turn collaborative coding workflows require separate window-level acceptance.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
