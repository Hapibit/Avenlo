---
description: "Avenlo geometric star-mark and wordmark brand plugin with the pre-0.4 sidebar mark and wordmark."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-brand

English | [中文](README.zh.md)

## Summary

This package supplies the self-drawn Avenlo geometric star-mark and wordmark SVGs for the Web and Desktop clients. In the browser it registers the pre-0.4 fish-silhouette mark and `Avenlo` text wordmark for `sidebar.brand.mark` and `sidebar.brand.name` without importing artwork from `ui-primitives` or injecting `ui-theme`, and it leaves the conversation hero on the `ui-conversation` fish mark and tagline fallback. It contributes browser presentation only and adds no model context or network requests.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The Avenlo web-app overlay disables `@deepseek-ai/dsh-client-ui-brand-official` and mounts this package instead so the pre-0.4 Avenlo mark and wordmark own the sidebar header without `kind: 'single'` slot collisions, while the blank conversation hero keeps its fish mark and tagline fallback.

`apply(ctx)` waits on the sidebar slot declarations through `ctx.slots.inject()` and registers `LegacySidebarBrandMark` for `sidebar.brand.mark` plus `LegacySidebarBrandName` for `sidebar.brand.name`. All SVGs paint via `currentColor` and inherit light and dark palette tokens automatically; `AvenloBrandMark` and `AvenloBrandName` remain exported for desktop artwork.

-----

<a id="model-experience"></a>
## Model Experience

None, as the package contributes browser brand presentation only; nothing here reaches a model request.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Single brand occupant** — deployments enabling this package must disable `@deepseek-ai/dsh-client-ui-brand-official` to avoid conflicting `kind: 'single'` sidebar brand registrations.
- **Browser document title is separate** — the HTML `<title>` is controlled by the build environment (`DSH_CLIENT_TITLE`), outside the UI slot system.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
