---
description: "Avenlo geometric star-mark and wordmark brand plugin for the sidebar and blank conversation hero."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-avenlo-brand

English | [中文](README.zh.md)

## Summary

This package supplies the self-drawn Avenlo geometric star-mark and wordmark SVGs for the Web and Desktop clients. It registers occupants for `sidebar.brand.mark`, `sidebar.brand.name`, and `conversation.hero.brand.mark` without importing artwork from `ui-primitives` or injecting `ui-theme`. It contributes browser presentation only and adds no model context or network requests.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The Avenlo web-app overlay disables `@deepseek-ai/dsh-client-ui-brand-official` and mounts this package instead so the Avenlo star-mark and wordmark own the sidebar header and blank conversation hero without `kind: 'single'` slot collisions.

`apply(ctx)` waits on the sidebar and conversation slot declarations through `ctx.slots.inject()` and registers `AvenloBrandMark` for `sidebar.brand.mark` and `conversation.hero.brand.mark`, plus `AvenloBrandName` for `sidebar.brand.name`. All SVGs paint via `currentColor` and inherit light and dark palette tokens automatically.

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
