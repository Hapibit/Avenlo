# AGENTS.md — Web client stack

Rules for `packages/client/*` (`@deepseek-ai/dsh-client-<name>`) and `apps/web`, supplementing [conventions](../../AGENTS.md#conventions) and [package rules](../README.md). Read [Web Client](../../docs/subsystems/web-client.md), [Slots](../../docs/subsystems/slots.md), and [Conversation](../../docs/subsystems/conversation.md) before changing those layers.

## Slot, props, and reactive discipline

- **Slots & props**: register via `ctx.slots.register({ name, children?, store?, inject? }, Component)` or `registerFactory()` ([applicability](ui-slots/README.md#reusable-component-factories)); only the shell renders `'root'` and every rendered child must match declared `children` keys (`<domain>.<entry>.<hole>`). Derive props from `PropsRuntime<K>`, `PropsRenderSlots<S>`, `PropsRenderFactories`, `PropsStore<H>`, and `Factory*PropsOf`—never hand-type derived members.
- **Standing hooks & data channels**: read external state only via standing hooks (`useSession`, `useSessions`, `useWorkspaces`, `useStore`, `renderSlot`, `renderFactorySlot`, `useFactorySlot`), inject-bound `use<Name>`, or `useResource` ([client resources](../../docs/subsystems/client-resources.md)); never pass hooks as props, call `useSyncExternalStore` in components, or mirror snapshots into secondary stores. Channel order: props → local state → declared store (`createXXXStore()`, never module-level handles; tests call `.create()`) → inject callbacks.
- **`inject`, `hooks`, & effects**: `inject` returns plain JSON data and callbacks from `apply`'s own `ctx` (no hand-made hooks, whole services, or new `ReactNode` props—route UI via slots; transient `Uint8Array` previews stay read-only/unpersisted). Private observables live in `hooks` with stable snapshot identity. Pass module-level components to `renderFactorySlot`; effects never sync state or push render-derivable data up.

## Export, `ctx`, and layering red lines

- **Closed `/client` & zero cross-feature imports**: export only Cordis symbols (`apply`, `inject`, `Config`), `createXXXStore` factories, and shared types; same-package tests import `../src/client/*`. Feature plugins never runtime-import each other—share types via `import type`, behavior via Cordis services, and UI via slots or `ui-primitives`.
- **One-way layers & no `ctx` in `.tsx`**: `ctx` stays inside `apply`/`inject` closures; business components never touch `ctx`, service classes, or React contexts. Layer order: React-free data (`client/connection`, `api/*-controller/client`, `client/store`) → `ui-renderer` → pure-props `src/client/`. Never log draw-only state to sessions; fall back to generic forms on malformed tool payloads while still logging model-visible input.

## Dependency declaration

Enforced by [`verify-package-dependencies`](../../scripts/verify-package-dependencies.ts), [`verify-client-packages`](../../scripts/verify-client-packages.ts), and `publint` across `packages/client/*` and `dsh.client`-marked packages (rules live in those scripts and [`tsdown.client.ts`](tsdown.client.ts)):

- Declare matching `@deepseek-ai/cordis` in `peerDependencies` + `devDependencies`; keep browser/3P imports, `import type`, augmentations, TS references, and `dsh.client.inject` in `devDependencies` (browser 3P libs license-disclosed).
- Put workspace Host value imports in `dependencies` only if allowed by `safeHostDependencyExports` (or `peerDependencies` + `devDependencies` for `peerRequiredHostExports`). Keep `@types/react*` in root `devDependencies` only.
- Ensure `files` covers every relative runtime import and emitted asset; read `process.env.DSH_CLIENT_*` statically only (use runtime config for post-build toggles).

## Shared modules and the module graph

Implicit externals live in [`web/src/platform.ts`](web/src/platform.ts) (`PLATFORM_MODULES`, `PRELOADED_CLIENT_EXTERNALS`). Never repeat baseline modules in `dsh.client.external`; only infra/transport/generated assemblies declare exact non-baseline requests, and dynamic `import()` chunks must contain zero sync `require("./client*.js")`. Module-graph externals materialize synchronously via `loader.internal` before Cordis fiber `inject` runs (`dsh.client.inject` is preflight/HMR metadata only; `packages/client/web` is not a Loader entry).

## Nodes, styling, i18n, and testing

- **Conversation Nodes & layout**: register one `ConversationNodeDefinition` + keyed `conversation.chat.node` renderer; never add feature switches to `Session` or scan full events on append/render. Multi-domain packages isolate `contract/`, sibling domain dirs, and `apply.ts` (`verify-client-domain-graph`).
- **Styling & i18n**: follow [web-styling.md](../../docs/web-styling.md) (`--dsw-*` tokens, CSS Modules + `clsx`, `Menu`/`MenuSurface`, no literal colors/Tailwind/UI libs) and [dsh-client-ui-ux](../../.agents/skills/dsh-client-ui-ux/SKILL.md). Keep every visible string, a11y label, tooltip, and formatter in typed locale dicts (`verify-client-ui-i18n`); match internally by IDs, never localized text.
- **Testing & new plugins**: put `// @vitest-environment jsdom` on spec line 1, assert user-visible behavior (never class names or render counts), and meet per-file coverage ([testing.md](../../docs/testing.md)). Run `pnpm run test:gui` on GUI edits and `DSH_SNAPSHOT=replay pnpm run test:web` when assembled UI changes. Check [ui-primitives catalog](ui-primitives/README.md#component-catalog) before adding components; register new `packages/client/<name>` in `tsconfig.client.json`, `packages/bundle/web-app/cordis.patch.yml`, and `packages/bundle/web-app/package.json`, then bundle before probing live `dsh web`.
