---
description: "Official Avenlo brand occupants for the sidebar, registered unconditionally whenever the plugin is mounted; for users and maintainers choosing or replacing brand presentation."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-brand-official

English | [中文](README.zh.md)

## Summary

This package gives the sidebar the Avenlo geometric mark (`FishLogo`) and `'Avenlo'` wordmark unconditionally whenever the plugin is mounted, replacing the sidebar shell's fallback mark and local-build label. The conversation hero stays on `dsh-client-ui-conversation`'s fallback. Choose it for deployments branded as Avenlo; deployments with another identity should provide a replacement brand package. It has no runtime state and does not affect model requests.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this plugin in the browser roster of an Avenlo deployment; both sidebar brand occupants register unconditionally with no build-profile gating.

### Unconditional registration

[`src/client/index.ts`](src/client/index.ts) registers both occupants whenever the sidebar brand slots are declared, with no `DSH_CLIENT_BUILD_PROFILE` gate. [`src/client/Brand.tsx`](src/client/Brand.tsx) renders `OfficialBrandMark` via `FishLogo` (from `@deepseek-ai/dsh-client-ui-primitives`, respecting the host-supplied `size`) into `sidebar.brand.mark`, and renders `OfficialBrandName` with the `'Avenlo'` wordmark from [`src/client/locales.ts`](src/client/locales.ts) (both `en` and `zh` map `'brand.name'` to `'Avenlo'`) into `sidebar.brand.name`. The conversation hero (`conversation.hero.brand.mark`) stays on its declaring package's fallback in `dsh-client-ui-conversation`, so this package registers nothing there.

### Replacing the brand

A deployment with its own identity leaves this package out and composes another package that occupies the sidebar slots — and the hero slot, which this package leaves on its fallback. Occupying a slot is the only composition route; there is no brand configuration surface here.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The two occupants install as one declaration-aware registration set: nested `ctx.slots.inject()` calls wait on `sidebar.brand.mark` and `sidebar.brand.name`, so the set works whether this row activates before or after the declarer, withdraws both occupants when the declaration collapses, and leaves no partial brand mix during HMR. The browser half is [`src/client/index.ts`](src/client/index.ts) (composing [`src/client/Brand.tsx`](src/client/Brand.tsx) and [`src/client/locales.ts`](src/client/locales.ts)); the node half is an empty Loader seat. The browser title is a build-environment concern (`DSH_CLIENT_TITLE`), outside the slot system.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the brand surface is not enough. They move from the slots this package occupies to the shell that renders them.

- [ui-sidebar](../ui-sidebar/README.md) — declares `sidebar.brand.mark` and `sidebar.brand.name` and renders their fallbacks.
- [ui-conversation](../ui-conversation/README.md) — declares `conversation.hero.brand.mark` in the hero.
- [Web client architecture](../../../docs/subsystems/web-client.md) — how browser plugin rows load and register slots.

-----

<a id="model-experience"></a>
## Model Experience

None, as the package contributes browser presentation only; nothing here reaches a model request.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define how brand presentation is supplied. They are current package constraints, not a brand-design comparison or a task backlog.

- **One occupant set** — alternative presentation belongs in another Cordis package occupying the same slots.
- **The browser title is independent** — `DSH_CLIENT_TITLE` selects title text at build time rather than through a UI slot.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
