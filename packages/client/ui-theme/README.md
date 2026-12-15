---
description: "Theme, font-size, and font-family settings for the Avenlo web client: --dsw-* and --avenlo-* token stylesheets, ThemeRuntime state, General settings rows, and the pre-plugin bootstrap."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-theme

English | [中文](README.zh.md)

## Summary

`dsh-client-ui-theme` lets Web GUI users choose `light`, `dark`, or `system` appearance and configure independent fonts and sizes for text, code, and the terminal in Settings. Authenticated browsers persist these values in the `ui-theme` Host settings namespace under the active user profile. It resolves `system` via `prefers-color-scheme`, publishes immutable `ThemeSnapshot`s for ui-layout, and ships `--dsw-*` / `--avenlo-*` stylesheets plus a synchronous bootstrap that applies palette and typography before the shell loads. Third-party themes can register alias-token overrides through `ctx.theme`.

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

Users switch the color scheme, font sizes, and fonts from rows in Settings (General section); the choices persist across restarts in every authenticated browser. Feature plugins consume the current snapshot through `ctx.theme` and read the `--dsw-*` tokens in CSS; they do not manage theme state themselves.

### Appearance and font size

The plugin registers Appearance preference cubes and the text font-size row (`FontSizeRow`) in the General section. Each font-size row renders a unified hairline-framed `− / <value> px / +` pill stepper — minus and plus buttons flanking the centered `<value> px` readout — and the text row appends an integrated trailing chevron expander separated by a hairline. Clicking that expander reveals a region below the row, collapsed on every settings open, with a font row for each of text, code, and the terminal, plus the code and terminal font-size steppers. The text stepper accepts integer values from 10 through 22 px and defaults to 14 px. It changes conversation headings and base text by the same increment, including the user bubble and composer draft; flow-row titles, summaries, and tables follow one step under the body size, while small text keeps a fixed size. The code stepper (10–16 px, default 11) sets the code-block size; inline code stays 1 px larger, and the small tool-output variant uses the same size. The terminal stepper (10–20 px, default 13) sets the sidebar terminal cell font size; changing it keeps the shell and output and refits the grid. Each accepted change writes through the Host settings API. Rapid changes serialize in gesture order with namespace revisions, and a rejected latest write reloads the durable values.

Desktop's fixed `Cmd`/`Ctrl` + `+` (or `=`) and `Cmd`/`Ctrl` + `-` shortcuts change the text, code, and terminal font sizes together by 1 px, each within its own range. Each physical key press saves the changed fields in one settings mutation; holding a key does not repeat the adjustment. The actions appear in the shortcut reference and work in the main document, including dialogs and text inputs, unless a local control consumes the input; terminal input retains its own key handling. Web retains the browser's zoom shortcuts.

### Fonts

Three rows set the text font (interface and conversation text), the code font (code blocks, inline code, and other `--ds-font-family-code` text), and the sidebar terminal font independently. Each field takes comma-separated family names and commits on blur or Enter; an empty field restores the built-in stack. The service normalizes each list by dropping quotes, backslashes, angle brackets, and control characters and double-quoting every name except CSS generic families, then stores it in `textFontFamily`, `codeFontFamily`, or `terminalFontFamily`. The user list precedes the role's built-in stack, so a font missing on the machine falls back to the default. The field accepts any installed font name; it does not enumerate local fonts.

### Registering a theme

A composition can register a third-party theme id with alias-token overrides through `ctx.theme`; the override layer folds into the active snapshot's tokens in registration order. Removing one never overwrites the last durable built-in preference. Third-party theme ids remain an in-process extension and do not cross the built-in settings schema.

### Pre-plugin palette

When the host composition includes an HTTP server, the host half embeds the registered `ui-theme` settings, or schema defaults, into each index response. Head CSS selects the document canvas color scheme before any script runs, including a `prefers-color-scheme` query for the `system` preference. A body script then sets `body[data-ds-dark-theme]`, `--dsh-content-font-size`, `--dsh-code-font-size`, `--dsh-terminal-font-size`, and each non-empty `--dsh-font-family-<role>` list before the loading page and application scripts, so the first paint uses the selected palette and text and code sizes, and `ThemeRuntime` starts from the saved sizes and fonts instead of rendering the defaults first.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

Shared menus use `--dsw-menu-surface-fill` and blur through `MenuSurface`; platform code must preserve those token values. Sticky menu group headings can use `--dsw-alias-menu-group-header-fill`, a 95%-opaque light or dark fill, independently of the menu material. Other overlays consume `--dsw-specific-menu`, which keeps a nearly opaque macOS fill without a menu backing. The enforced source rules are defined in the [styling reference](../../../docs/web-styling.md#component-rules). Modal masks retain their dark translucent fill without background blur.

<details>
<summary>Implementation internals — click to expand</summary>

The service owns theme, font-size, and font-family state and publishes snapshots. The ui-layout presenter applies those snapshots, and the token sheets own the color and conversation text scales.

### Stylesheets

Scheme A pairs Porcelain White with Graphite. Settings use the same navigation and canvas colors as the workspace. In dark mode, the segmented track sits below the canvas. Bubbles, tooltips and the composer share the brighter `--dsw-alias-bg-layer-2` fill.

| Surface | Token | Light | Dark |
| --- | --- | --- | --- |
| Sidebar and settings navigation | `--dsw-specific-sidebar-fill` | `#F8F9FB` | `#1C1D20` |
| Selected navigation row | `--dsw-specific-sidebar-nav-item-active` | `#ECEFF4` | `#2E3036` |
| Conversation | `--dsw-alias-bg-base` | `#FFFFFF` | `#252629` |
| Documents, graph, companion, plugins and settings | `--dsw-alias-bg-document-preview` | `#FAFBFD` | `#252629` |
| Cards and graph nodes | `--dsw-alias-bg-layer-1` | `#FFFFFF` | `#303135` |
| Segmented track | `--dsw-alias-settings-well-fill` | `#F0F2F5` | `#202124` |
| Selected segment | `--dsw-alias-settings-segment-active` | `#FFFFFF` | `#414348` |
| Text field | `--dsw-alias-settings-input-fill` | `#FFFFFF` | `#28292D` |
| Composer | `--dsw-specific-input-major` | `#FFFFFF` | `#35363A` |
| Bubble | `--dsw-specific-bubble` | `#F0F2F5` | `#35363A` |
| Meter track | `--avenlo-meter-track` | `#F0F2F5` | `#3E3F43` |
| Graph dots | `--avenlo-graph-dot` | `rgba(41, 60, 82, 0.15)` | `rgba(255, 255, 255, 0.10)` |
| Card and divider stroke | `--dsw-alias-border-l1` | `rgba(20, 30, 45, 0.07)` | `rgba(255, 255, 255, 0.07)` |
| Card shadow | `--avenlo-card-shadow` | `0 2px 8px rgba(20, 30, 45, 0.045)` | `0 1px 2px rgba(0, 0, 0, 0.18)` |
| Field stroke | `--dsw-alias-settings-input-stroke` | `rgba(20, 30, 45, 0.13)` | `rgba(255, 255, 255, 0.14)` |
| Modal mask | `--dsw-alias-bg-mask-1` | `rgba(20, 30, 45, 0.22)` | `rgba(0, 0, 0, 0.38)` |
| Menu | `--dsw-menu-surface-fill` | `rgba(255, 255, 255, 0.96)` | `rgba(67, 69, 74, 0.45)` |
| Primary button | `--dsw-alias-button-primary-fill` | `#0071E3` | `#0070E0` |
| Primary button hover | `--dsw-alias-button-primary-hover` | `#005FC4` | `#0074E6` |

L1 cards pair a 0.5px `--dsw-alias-settings-card-stroke` hairline with `--avenlo-card-shadow`. Nested sections use a divider only. Floating surfaces with `--dsw-elevation-*` draw the hairline inside the shadow and keep `border: 0`. Fields use a 0.5px stroke. Primary button labels stay white in both modes.

`base.css` owns the shared radius scale, the font tokens, letter-spacing tracking tokens (`--dsw-tracking-display: -0.025em`, `--dsw-tracking-heading: -0.015em`, `--dsw-tracking-ui: -0.006em`), motion easing and duration scales (`--dsw-ease-*`, `--dsw-duration-*`), and settings-card and switch material aliases. `--dsh-font-family-text-default` (starting with `'Inter'`) and `--dsh-font-family-code-default` hold the built-in stacks on `:root`; on `body`, `--dsw-font-family` and `--ds-font-family-code` place `--dsh-font-family-text` and `--dsh-font-family-code` ahead of those stacks, and an unset list resolves to the built-in stack (repeated once, which font matching ignores). The material aliases resolve on `body`, alongside the active palette. Follow [Web styling](../../../docs/web-styling.md#corner-radii-and-settings-cards) when choosing component radii.

`src/styles/` holds eight sheets imported in order by ui-theme's dynamic client entry: `base.css`, `corner-shape.css`, `design-platform.css`, `focus.css`, `onboarding.css`, `scrollbar.css`, `gradient-shadow-text.css`, and `shiki.css`. The client bundle compiles and injects them as plugin-owned global styles, so unload and HMR remove them with ui-theme. `scrollbar.css` consumes the `--dsw-alias-scrollbar-*` tokens and must follow `design-platform.css`, which declares them. Status marks use their own semantic state tokens. `--dsw-alias-bg-document-selection` uses system blue at 20% opacity in light mode and 32% in dark mode. `design-platform.css` also declares the `--avenlo-*` curated accent hues (`--avenlo-hue-iris`/`jade`/`coral`/`amber`/`sky`/`violet`/`mint`/`sage`/`blush`/`copper`/`slate`/`tangerine`), canvas/aurora surface tokens (`--avenlo-bg-canvas-gradient`, `--avenlo-bg-hero-aurora`, `--avenlo-bg-sidebar-gradient`, `--avenlo-mesh-stage`), and named fills and gradients (`--avenlo-gradient-primary`/`primary-hover`/`primary-soft`/`bubble`/`effort`/`effort-max`/`mint`/`sunset`/`berry`/`nebula`/`ocean`) for both light and dark themes, along with the code-diff fill aliases, their static alpha palette entries, and the `--dsw-alias-file-diff-*` code, gutter, and marker palette for file comparisons; `shiki.css` owns syntax colors.

[`focus.css`](src/styles/focus.css) provides a `:focus-visible` fallback that names the ring colour through `var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))` and the standard width through `--dsw-focus-ring-width`, never the outline style — so a control that disables its outline stays paintless, and one that declares no ring keeps the standard geometry instead of Chromium's `auto 1px`. The theme resolves `--dsw-alias-state-business-primary` to system blue (`#0071E3` in light mode and `#3094FF` in dark mode). Component outlines and focus-ring shadows use the same colour expression, including rings on descendants and pseudo-elements. `--dsw-focus-ring-width` (2px) is the standard width; dense tables and toolbars may keep 1px, and offsets remain component-owned.

In pointer modality, `html[data-input-modality='pointer'] body :focus-visible:not(:read-write)` makes the ring colour transparent. Descendants and pseudo-elements inherit that value; the rule does not clear `box-shadow`, so elevation and selected-state borders remain independent of ring visibility. Editable text controls matching `:read-write` retain their own focus feedback on click. [Input modality](../ui-primitives/README.md#input-modality) determines when keyboard focus styling resumes; it does not move DOM focus.

Menu icons use `--dsw-alias-menu-icon`: `rgb(71, 85, 105)` in light mode and `rgb(180, 192, 212)` in dark mode.

`base.css` suppresses only the outline of focused elements marked `data-dsh-automatic-focus` by the [primitive focus helper](../ui-primitives/README.md); ordinary keyboard focus styling, borders, shadows, and error states remain intact.

System toasts use `--dsw-alias-toast-bg` and `--dsw-alias-toast-label` for a shared background and text color across callers. Document previews pair `--dsw-alias-bg-document-preview` with `--dsw-alias-label-document-preview` so the backdrop and status text follow the same theme. Tooltip keycaps use `--dsw-alias-tooltip-key-bg`, a lighter fill derived from the tooltip background in each palette. Switch thumbs read `--dsw-alias-switch-thumb`: white in light mode and neutral-bluish 400 in dark mode, so an off switch stays lighter than its track without the glare of pure white.

`--dsw-alias-label-shimmer` supplies an overlay for the shared text shimmer: black at 28% alpha in the light palette and white at 42% alpha in the dark palette. `--dsw-alias-label-deep-diving` and `--dsw-alias-label-deep-diving-shimmer` supply the blue running-status label and sweep.

The `--dsw-alias-turn-trigger-*` tokens provide separate resting and hover backgrounds for Turn-trigger notices in each palette. Dark notices use brighter interactive layers so the resting card remains distinct from the transcript background.

`brand-font.css` exports the local Montserrat Light, Regular and Medium faces (normal style, weights 300, 400 and 500), with `montserrat-light.woff2`, `montserrat-regular.woff2`, `montserrat-medium.woff2` and its SIL Open Font License in `lib/styles/`. Desktop bundles the same stylesheet, font and license for offline welcome brand text; ordinary UI keeps its system font stack.

`corner-shape.css` smooths every rounded corner: inside `@supports (corner-shape: superellipse(1.5))` it defines `--dsw-corner-shape` and applies it to all elements and their `::before`/`::after` through the universal selector, so engines without `corner-shape` keep circular corners. Full-round shapes — `border-radius: 50%` circles and pill radii — pair `corner-shape: round` with their radius in the owning component sheet because a superellipse deforms them; the corner-shape stylesheet spec enforces that pairing across every package stylesheet.

`gradient-shadow-text.css` derives `--dsh-content-font-delta` from `--dsh-content-font-size` and shifts the Markdown heading and base-text ladder by that increment. It also derives the secondary tier `--dsh-content-font-size-secondary` (setting −1 at ≤14, setting −2 above; 13px at the default) with its own `--dsh-content-font-delta-secondary` for the table variants and the flow rows one step under the body. Dense small variants stay fixed. The code variants (`--dsw-font-markdown-code`, `-code-block`, `-code-block-small`) shift size and line height by `--dsh-code-font-delta`, the difference between `--dsh-code-font-size` and 11 px. Outside the ladder, the user bubble and composer draft read the body pair directly, and flow-row titles and summaries read the secondary pair. The sheet also owns the shadow scale (`--dsw-shadow-lv1`, `--dsw-shadow-lv1-blur`, `--dsw-shadow-lv2`, `--dsw-shadow-lv3`) in both light mode (neutral contact and ambient shadows) and `body[data-ds-dark-theme]` dark mode (neutral black shadows at 34–64% opacity plus a faint `rgba(255, 255, 255, 0.08)` rim on `lv3`), the light/dark `--dsw-linear-gradient-think` and `--dsw-linear-think-select` fades, the translucent-menu `--dsw-menu-backdrop-filter`, and the elevation tokens: `--dsw-elevation-stroke` draws a 0.5px hairline through the rebindable `--dsw-elevation-stroke-color`, and `--dsw-elevation-panel`/`--dsw-elevation-prominent`/`--dsw-elevation-soft` (the composer's larger-blur, lower-alpha tier) layer two faint soft shadows over that stroke, so elevated surfaces set `border: 0` and carry no layout-consuming outline; the derived tokens are re-declared per element so a surface's stroke-color rebind takes effect. An elevated surface that paints `--dsw-specific-menu` also applies `backdrop-filter: var(--dsw-menu-backdrop-filter)` ([styling reference](../../../docs/web-styling.md#component-rules)). Dark menus use a 45%-opaque gray fill and the `border-l3` stroke; light menus retain their `border-l1` stroke.

`brand-font.css` references the bundled `montserrat-regular.woff2` / `montserrat-light.woff2` / `montserrat-medium.woff2`, Montserrat Regular, Light, and Medium under the SIL Open Font License shipped with the stylesheet and WOFF2 under `lib/styles/`. `--dsw-font-family-brand` selects this face for brand text; ordinary UI keeps the system font stack. The source is Google Fonts' Montserrat distribution. The Web entry imports the package's `./brand-font.css` export so Vite emits and resolves the font asset; the Web build also includes its license. The Web application, including Desktop onboarding, loads the font offline. The native credential welcome retains its system font.

`onboarding.css` owns the onboarding accent, blue and cyan gradients (the legacy violet token aliases blue), and light/dark card, checkbox, and secondary-action colors. The feature owns card shadow offsets and blur sizes.

### Scrollbar rebinding

`scrollbar.css` binds `--dsh-scrollbar-thumb` and `--dsh-scrollbar-thumb-hover` on `body` to the l1 base-surface tokens; an elevated surface (menu, popover, dialog) rebinds them to the l2 tokens on its own container, and the pair's other legal target is `transparent` (ui-sidebar rebinds its column that way while the pointer is elsewhere). WebKit-based browsers use a 5px default `--dsh-scrollbar-width` and also read `--dsh-scrollbar-thumb-border` and `--dsh-scrollbar-track-margin`; a scroll surface may rebind them to keep a wide draggable rail around a narrower visible thumb or to inset the track from rounded ends. The two rendering paths are mutually exclusive by construction: Firefox takes the standard thin scrollbar inside `@supports not selector(::-webkit-scrollbar)`, and WebKit-based engines take the pseudo-elements, so geometry and hover customization apply only through the pseudo-element path.

### Preference persistence

The service provides itself immediately with the schema defaults, then loads the `ui-theme` namespace and writes each accepted theme, font-size, or font-family change through the Host settings API. Pushed settings changes and reconnects refetch the namespace. While its own writes are pending, the service ignores refetched sections, so an echo of an earlier write cannot revert a later change; it adopts the durable section once the writes settle. The persistence boundary is owned by the [Host-backed preferences reference](../ui-settings/README.md).

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

These pages cover the layout presenter, the token consumers, and the styling rules.

- [ui-layout](../ui-layout/README.md) — the presenter that applies the resolved theme snapshot.
- [ui-sidebar](../ui-sidebar/README.md) — a consumer of the scrollbar rebinding contract.
- [ui-conversation](../ui-conversation/README.md) — a consumer of `--dsh-scrollbar-width` for the composer seat.
- [Web styling](../../../docs/web-styling.md) — the authoritative styling rules for web client components.
- Authenticated-browser Host preferences — the persistence policy decision.

-----

<a id="model-experience"></a>
## Model Experience

None, as the package is a browser-side UI plugin layer that registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define the theme extension surface and the color authority; they are current package constraints.

- **Third-party themes are an extension point, not a product** — registering one means overriding same-named alias variables; no validation exists that an override set is complete.
- **The token sheets are the sole color authority** — values absent from the design system are deliberately not appended; the nearest semantic token wins, and design-owner-approved additions enter as a static step plus a semantic alias in the same change.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
