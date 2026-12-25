---
description: "Avenlo interactive explanation widget and on-demand read-only PTC Host tools for root Agents."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-explain

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-avenlo-explain` provides two root-Session Host tools (`avenlo_explain_widget` for AV-12 offline interactive explanation cards and `avenlo_readonly_ptc` for on-demand read-only programmatic tool calling when `ctx.ptcRuntime` is mounted) plus the `./tool-deferral` service (`AvenloToolDeferralService` and `avenlo_tools_search`) that defers non-core Avenlo schemas until searched. Validated inline HTML fragments are stored directly inside durable `tool/result` `meta` without writing workspace files, guaranteeing deterministic session replay across restarts.

## Table of Contents

- [Validation and durability](#validation-and-durability)
- [Source reuse](#source-reuse)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="validation-and-durability"></a>
## Validation and durability

Only live non-subagent root Agents (`ctx.agents.roots()` with `session.header.origin !== 'subagent'`) receive `avenlo_explain_widget` and, when `peekPtcRuntime(ctx)?.supportsStrictReadOnlyProcess === true`, `avenlo_readonly_ptc`; delegated subagents never see or execute either tool. Both tools declare `planAccess: 'read'` so interactive explanations and read-only aggregation scripts remain available during Plan Mode without mutating workspace files; `avenlo_explain_widget` declares `isConcurrencySafe: () => true`, whereas `avenlo_readonly_ptc` declares `isConcurrencySafe: () => false` to serialize top-level script runs.

`prepareExplainWidgetMeta` enforces a configurable UTF-8 size ceiling (`maxWidgetBytes`, default 128 KiB), strips outer `<!doctype>`, `<html>`, `<head>`, `<body>`, `<base>`, and `<meta http-equiv="content-security-policy" | "refresh">` wrappers while preserving inline `<style>` and `<script>` blocks, and rejects external `http(s)` script/link/media URLs as well as nested `<iframe>`, `<object>`, and `<embed>` elements.

`registerReadonlyPtcTool` (`src/readonly-ptc.ts`) runs an async JavaScript body (`code`, up to `MAX_READONLY_PTC_CODE_BYTES` = 32 KiB UTF-8, optional `purpose`) inside a strict read-only process sandbox (`strictReadOnly: true`, `sandboxPolicy.mode = 'read-only'`, requiring `runtime.supportsStrictReadOnlyProcess === true`). `collectReadonlyTools` exposes only static `planAccess === 'read'` tools visible to the root Agent under the global `tools` namespace while excluding all `mcp__*` external MCP tools and `READONLY_PTC_EXCLUDED_TOOLS` (`avenlo_readonly_ptc`, `run_code`, `workflow`, `web_fetch`, `web_search`, `avenlo_observe_act`, `avenlo_browser_act`, `avenlo_observe_ptc`, `avenlo_observe_save_skill`, `avenlo_observe_replay_skill`, `avenlo_observe_l1`, `avenlo_explain_widget`, `avenlo_tools_search`, `avenlo_voice_hangup`). Every nested `tools.<name>(args)` invocation routes through `agent.ctx.tools.execute` so full guards and sandboxes apply, throttled to `MAX_READONLY_PTC_CONCURRENCY` (4 concurrent in-script sub-calls) and capped at `MAX_READONLY_PTC_TOOL_CALLS` (40), `READONLY_PTC_TIMEOUT_MS` (60 s), and `MAX_READONLY_PTC_OUTPUT_BYTES` (16 KiB UTF-8 truncation via `truncateUtf8Bytes`).

`AvenloToolDeferralService` (`./tool-deferral`, `src/tool-deferral.ts`) registers optional deferred Avenlo tools per root Agent behind the bilingual BM25 discovery tool `avenlo_tools_search` (under default `strictEagerAllowlist: true`, only `avenlo_tools_search`, `avenlo_memory_search`, `avenlo_memory_remember`, `avenlo_memory_correct`, and `avenlo_voice_hangup`—mounted only during active voice calls—from `DEFAULT_EAGER_AVENLO_TOOLS` stay eager on Turn 1 unless `eagerTools` or `strictEagerAllowlist: false` overrides it; all other Avenlo tools activate live into `agent.ctx.tools` on demand or via plain-language prewarm so both DeepSeek native and `llm-pi-ai` adapters receive promoted schemas without `deferLoading` stripping). Both `avenlo_explain_widget` and `avenlo_readonly_ptc` register through optional `ctx.avenloToolDeferral` when mounted.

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

When `AvenloToolDeferralService` is mounted, root Agents pay only the compact `avenlo_tools_search` schema on Turn 1 instead of all deferred auxiliary Avenlo tool schemas (cutting Turn-1 schema bytes by ~79% across the 40-tool catalog) and promote `avenlo_explain_widget` or `avenlo_readonly_ptc` on demand; subagents receive zero schemas. Because `output.render` for widgets returns only a short confirmation line while the full markup resides in `presentationMeta`, multi-kilobyte interactive widgets never double their prompt token footprint on subsequent steps; `avenlo_readonly_ptc` keeps returned output within 16 KiB UTF-8.

#### KV Cache effect

Because `avenlo_explain_widget` carries its full operational rules in its tool schema description and never hooks `system-prompt/assemble`, promoting it mid-session via `avenlo_tools_search` leaves `systemPrompt` sections byte-for-byte invariant and preserves the initial KV-Cache prefix across turns and compactions.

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
