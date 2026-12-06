---
description: "Avenlo interactive explanation widget Host tool projecting validated offline HTML fragments into durable tool/result metadata."
kind: "package-reference"
---

# @deepseek-ai/dsh-avenlo-explain

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-avenlo-explain` provides the root-Session `avenlo_explain_widget` tool for AV-12 interactive explanation cards (algorithm steppers, parameter sliders, protocol diagrams, and interactive concept checks). Validated inline HTML fragments are stored directly inside durable `tool/result` `meta` without writing any files into the user's workspace directory, guaranteeing byte-identical session replay across restarts.

## Table of Contents

- [Validation and durability](#validation-and-durability)
- [Source reuse](#source-reuse)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="validation-and-durability"></a>
## Validation and durability

Only live root Agents (`ctx.agents.roots()`) receive `avenlo_explain_widget`; delegated subagents never see or execute the tool. The tool declares `planAccess: 'read'` and `isConcurrencySafe: () => true` so interactive explanations remain available during Plan Mode without mutating workspace files.

`prepareExplainWidgetMeta` enforces a configurable UTF-8 size ceiling (`maxWidgetBytes`, default 128 KiB), strips outer `<!doctype>`, `<html>`, `<head>`, `<body>`, `<base>`, and `<meta http-equiv="content-security-policy" | "refresh">` wrappers while preserving inline `<style>` and `<script>` blocks, and rejects external `http(s)` script/link/media URLs as well as nested `<iframe>`, `<object>`, and `<embed>` elements.

<a id="source-reuse"></a>
## Source reuse

The `presentationMeta` replay pattern and sandboxed card boundary reference [`@nagi-ovo/dsh-visualize`](https://github.com/Nagi-ovo/dsh-visualize) (`0.1.9`, BSD-3-Clause); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Unlike `dsh-visualize`, `avenlo-explain` enforces a strictly offline CSP with zero external CDN origins and writes zero files to disk.

-----

<a id="model-experience"></a>
## Model Experience

### Inline explanation widget tool

#### What the model sees

Root Agents see the `avenlo_explain_widget` schema accepting `title`, optional `summary`, `html`, and optional `preferredHeight`. When the schema is visible, the prompt guide directs interactive explanations, demonstrations, and experiments to offline inline HTML with inline CSS and JavaScript. Success returns a one-line confirmation.

#### Token effect

The tool adds one compact schema on root Agents only and zero schemas on subagents. Because `output.render` returns only a short confirmation line while the full markup resides in `presentationMeta`, multi-kilobyte interactive widgets never double their prompt token footprint on subsequent steps.

#### KV Cache effect

The package registers no dynamic system-prompt sections and mutates no historical messages, keeping request prefixes stable across steps and compactions.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Strictly offline inline execution** — external CDN scripts, stylesheets, and remote fonts are rejected at validation time and blocked by the client CSP; widgets must use inline HTML, CSS, SVG, Canvas, or `data:` URIs within the 128 KiB ceiling.
- **Root-Session scope only** — delegated subagents do not receive `avenlo_explain_widget` and must return structured findings to the owning root Session for user-facing interactive rendering.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
