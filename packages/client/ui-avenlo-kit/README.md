---
description: "Shared Avenlo browser UI kit providing Mermaid preview, SelectMenu, ActionMenu, RangeField, KaTeX helper, kit primitives, and client hooks."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-kit

English | [中文](README.zh.md)

## Summary

This package isolates Avenlo-owned browser UI components, hooks, and runtime helpers so upstream `@deepseek-ai/dsh-client-ui-primitives` remains untouched. It ships `MermaidBlock`, `SelectMenu`, `ActionMenu`, `RangeField`, `kit-primitives` (`DisclosurePanel`, `EmptyState`, `InlineConfirmBar`, `MetricStrip`, `StatusPill`), `renderTexToReact`, `useAnchoredPosition`, `useAbortableResource`, `isImeComposing`, `observeComposition`, and `dynamic-rpc` helpers on `./client` as an `immediately: true` Web plugin row. It contributes browser UI utilities only and adds no model requests.

## Table of Contents

- [Exports and styling](#exports-and-styling)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="exports-and-styling"></a>
## Exports and styling

All runtime primitives are exported from `@deepseek-ai/dsh-client-ui-avenlo-kit/client`, while the package root exports an inert Host `apply()` entry so source-launched Node Hosts never evaluate browser CSS Modules. `MermaidBlock` lazily loads `mermaid` into a split chunk (`lib/client.*.js`) and renders sanitized SVG diagrams as object-URL images using its own standalone `MermaidBlock.module.css`. `renderTexToReact` intentionally omits importing `katex/dist/katex.min.css`, reusing the single KaTeX stylesheet already loaded by `@deepseek-ai/dsh-client-ui-primitives`.

Shared controls and kit primitives style their surfaces and elevation using `--dsw-*` and `--avenlo-*` theme tokens without editing upstream primitives.

-----

<a id="model-experience"></a>
## Model Experience

None, as this package is a browser-side UI kit that registers no tools, prompt sections, or Session events.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **KaTeX stylesheet dependency** — `renderTexToReact` relies on `@deepseek-ai/dsh-client-ui-primitives` providing the global KaTeX stylesheet and font assets rather than shipping a duplicate copy.
- **Strict static Mermaid preview** — `MermaidBlock` renders sanitized static `<img>` object URLs with external URLs, HTML labels, and click bindings disabled by design.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
