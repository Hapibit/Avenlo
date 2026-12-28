---
description: "Avenlo interactive explanation widget and on-demand read-only PTC Host tools for root Agents."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-explain

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-avenlo-explain` provides two root-Session Host tools (`avenlo_explain_widget` for AV-12 offline interactive explanation cards and `avenlo_readonly_ptc` from `src/readonly-ptc.ts` for strict read-only programmatic tool calling when `ctx.ptcRuntime` is mounted) plus pure stateless 1-hop parameter diagnostics (`src/tool-call-diagnostics.ts`) on `tools/post-execute` and same-turn widget self-repair (`src/self-repair.ts`). Validated inline HTML fragments are stored directly inside durable `tool/result` `meta` without writing workspace files, guaranteeing deterministic session replay across restarts.

## Table of Contents

- [Validation and durability](#validation-and-durability)
- [Source reuse](#source-reuse)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="validation-and-durability"></a>
## Validation and durability

Live root Agents using the `chat` or `super-agent` preset receive `avenlo_explain_widget`. They also receive `avenlo_readonly_ptc` when `peekPtcRuntime(ctx)?.supportsStrictReadOnlyProcess === true` and the Host supplies a full OS read-only sandbox. Both tools declare `planAccess: 'read'` and run in Plan Mode without modifying workspace files. `avenlo_explain_widget` declares `isConcurrencySafe: () => true`, whereas `avenlo_readonly_ptc` declares `isConcurrencySafe: () => false` to serialize top-level scripts.

`prepareExplainWidgetMeta` enforces a configurable UTF-8 size ceiling (`maxWidgetBytes`, default 128 KiB), strips outer `<!doctype>`, `<html>`, `<head>`, `<body>`, `<base>`, and `<meta http-equiv="content-security-policy" | "refresh">` wrappers while preserving inline `<style>` and `<script>` blocks, and rejects external `http(s)` script/link/media URLs as well as nested `<iframe>`, `<object>`, and `<embed>` elements.

`registerReadonlyPtcTool` (`src/readonly-ptc.ts`) runs an async JavaScript body (`code`, up to `MAX_READONLY_PTC_CODE_BYTES` = 32 KiB UTF-8, optional `purpose`) inside a strict read-only process sandbox (`strictReadOnly: true`, `sandboxPolicy.mode = 'read-only'`, requiring `runtime.supportsStrictReadOnlyProcess === true`). `collectReadonlyTools` exposes only statically admitted `planAccess === 'read'` tools visible to the root Agent under the global `tools` namespace while excluding all `mcp__*` external MCP tools and `READONLY_PTC_EXCLUDED_TOOLS`. Every nested `tools.<name>(args)` invocation routes through `ToolExecutionPipeline` so full guards and sandboxes apply, throttled to `MAX_READONLY_PTC_CONCURRENCY` (4 concurrent in-script sub-calls) and capped at `MAX_READONLY_PTC_TOOL_CALLS` (40), `READONLY_PTC_TIMEOUT_MS` (60 s), and `MAX_READONLY_PTC_OUTPUT_BYTES` (16 KiB UTF-8 truncation via `truncateUtf8Bytes`).

`installToolCallDiagnostics` (`src/tool-call-diagnostics.ts`) hooks `tools/post-execute` as a pure, stateless 1-hop parameter and malformed-JSON diagnostic layer (zero LLM calls, zero dynamic tool mutation), turning schema validation errors into compact parameter/enum repair hints alongside same-turn widget self-repair (`src/self-repair.ts`, `ExplainWidgetPatchStore`). The package exports `.` (`lib/index.js`) and `./types` (`lib/types/types.js`).

<a id="source-reuse"></a>
## Source reuse

The `presentationMeta` replay pattern and sandboxed card boundary reference [`@nagi-ovo/dsh-visualize`](https://github.com/Nagi-ovo/dsh-visualize) (`0.1.9`, BSD-3-Clause); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Unlike `dsh-visualize`, `avenlo-explain` enforces a strictly offline CSP with zero external CDN origins and writes zero files to disk.

-----

<a id="model-experience"></a>
## Model Experience

### Inline explanation widget tool

#### What the model sees

Root Agents see the `avenlo_explain_widget` schema accepting `title`, optional `summary`, `html`, and optional `preferredHeight`, plus `avenlo_readonly_ptc` accepting `code` and optional `purpose` when `ctx.ptcRuntime` is mounted. The complete interactive widget constraints (offline self-contained HTML, `--avenlo-explain-*` theme variables, no `100vh` scroll trap, no unsolicited quizzes or duplicate feedback buttons, `window.avenloExplain` / `window.avenloMath`) live directly on the `avenlo_explain_widget` tool description rather than dynamically injecting a `systemPrompt` section. Success returns a one-line confirmation for widgets or UTF-8-bounded text output for read-only PTC.

#### Token effect

Only eligible `chat` and `super-agent` roots carry the schemas for these two tools. Widget results carry one confirmation line in model context and store the full markup in `presentationMeta`. `avenlo_readonly_ptc` caps returned text at 16 KiB UTF-8. `tool-call-diagnostics` emits bounded hints on failed calls.

#### KV Cache effect

Because `avenlo_explain_widget` carries its full operational rules in its static Turn-1 tool schema description, never mutates tool definitions mid-session, and never hooks `system-prompt/assemble`, both `systemPrompt` sections and tool schemas remain byte-for-byte invariant across turns and compactions, preserving the initial KV-Cache prefix.

### Read-only workspace batch tools

#### What the model sees

`avenlo_batch_read`, `avenlo_batch_search`, and `avenlo_code_outline` read file slices, search the workspace, and list structural symbols. The tools are available to Agents with the `chat` or `super-agent` preset, including delegated subagents that inherit either preset from a live parent.

#### Token effect

Each call renders combined results as text within its `max_bytes` UTF-8 budget. Truncated output and shortened search excerpts preserve complete Unicode characters.

#### KV Cache effect

The tools register with eligible Agents at creation and append result text after each call. Batch calls leave earlier prompt tokens and tool definitions intact.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Strictly offline inline execution** — external CDN scripts, stylesheets, and remote fonts are rejected at validation time and blocked by the client CSP; widgets must use inline HTML, CSS, SVG, Canvas, or `data:` URIs within the 128 KiB ceiling.
- **Root-Session scope and strict read-only PTC runtime requirement** — delegated subagents receive neither `avenlo_explain_widget` nor `avenlo_readonly_ptc` and must return structured findings to the owning root Session; `avenlo_readonly_ptc` additionally requires a mounted `ctx.ptcRuntime` with `supportsStrictReadOnlyProcess === true`.
- **No `avenlo_readonly_ptc` on partial OS sandboxes (including Windows)** — the Windows ACL backend (`windows-acl`) reports `enforcement: 'partial'`, and older Linux Landlock ABIs may also report `'partial'`; `avenlo_readonly_ptc` is intentionally not mounted unless the host provides a full read-only process sandbox (such as macOS Seatbelt or Linux `bwrap`), logging a one-time diagnostic via `ctx.logger.info`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
