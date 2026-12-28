# Avenlo Global UI Design System & Workspace Specification (`DESIGN.md`)

> Unified design-system contract governing the Avenlo client shell (`ui-theme`, `ui-primitives`, `ui-layout`, `ui-sidebar`, `ui-conversation`, `ui-chat`, `ui-settings-general`) and all 7 Avenlo UI plugins (`ui-avenlo-memory`, `ui-avenlo-observation`, `ui-avenlo-knowledge`, `ui-avenlo-pet`, `ui-avenlo-graph`, `ui-avenlo-explain`, `ui-avenlo-support`) across Light, Dark Graphite, Desktop (`1440×900`), Rail Drawer (`< 768px`), and Mobile Settings Sheet (`<= 688px`, e.g. `390×844`).

## 0. Global Design System Foundation (`ui-theme`, `ui-primitives`, & Shell)

### 0.1 Color Palette, Neutral Surfaces & Scoped Blur (`design-platform.css` & `gradient-shadow-text.css`)
- **Scheme A · Porcelain White (light) and Graphite (dark)**
  - **Canvas and navigation**. Light / dark pairs apply throughout. Conversations use `#FFFFFF` / `#252629`. Document previews, the companion, graph, plugins and settings use `#FAFBFD` / `#252629`. The sidebar and settings navigation use `#F8F9FB` / `#1C1D20`, selected rows use `#ECEFF4` / `#2E3036` and hover uses `rgba(25, 37, 54, 0.035)` / `rgba(255, 255, 255, 0.06)`. Only the empty hero fades into the conversation canvas.
  - **30% L0/L1/L2 Elevation Hierarchy & Calibrated Neutral Ink**:
    - **Surfaces**. Cards and graph nodes use `#FFFFFF` / `#303135`. Segmented wells use `#F0F2F5` / `#202124`, active pills use `#FFFFFF` / `#414348` and editable fields use `#FFFFFF` / `#28292D` with 0.5px strokes in `rgba(20, 30, 45, 0.13)` / `rgba(255, 255, 255, 0.14)`. Graph dots use `rgba(41, 60, 82, 0.15)` / `rgba(255, 255, 255, 0.10)`. Modal masks use `rgba(20, 30, 45, 0.22)` / `rgba(0, 0, 0, 0.38)`.
    - **Primary (`--dsw-alias-label-primary`)**: Light `#1D1D1F` (`rgb(29, 29, 31)`) · Dark `#F5F5F7` (`rgb(245, 245, 247)`)
    - **Secondary (`--dsw-alias-label-secondary`)**: Light `#48484C` (`rgb(72, 72, 76)`) · Dark `#C7C7CC` (`rgb(199, 199, 204)`)
    - **Tertiary / Caption (`--dsw-alias-label-tertiary` / `--dsw-alias-label-caption`)**: Light `#66666C` / `#68686E` · Dark `#98989D`
    - **Dimmed (`--dsw-alias-label-dimmed`)**: Light `#7C7C82` · Dark `#7C7C82`
  - **10% Restrained Apple System Blue & Neutral Bubbles/Chrome (`<= 5%` strong accent)**:
    - **Primary actions**. Buttons and send controls use `#0071E3` / `#0070E0` with white labels. Hover uses `#005FC4` / `#0074E6`. Focus and active switches use `#0071E3` / `#3094FF`. Bubbles use `#F0F2F5` / `#35363A`, while the composer uses `#FFFFFF` / `#35363A`. Dark bubbles, tooltips and the composer share `--dsw-alias-bg-layer-2`.
- **Scoped `backdrop-filter` Policy (Zero Scrolling-Card Blur)**:
  - Standard workspace reading cards and scrolling lists (`.homeCard`, `Memory Ledger`, `PersonalTodos`, `PetPage`, `GraphTab` lists, `MemoryHealthPanel`) and modal backdrops (`--dsw-mask-blur: none`) disable `backdrop-filter` to avoid Electron compositor/GPU overhead.
  - Translucent blur is restricted exclusively to floating control surfaces backed by `--dsw-menu-backdrop-filter: blur(40px) saturate(150%)` (e.g., `MenuSurface`, popovers, floating tool chrome).
- **Apple HIG Honest Affordance & Hairline Elevation Shadows**:
  - Read-only statuses (`桌宠已就绪`, `语音连接待配置`, `纯本地生效中`) use fill-free inline text. Companion status, schedule and milestone labels omit decorative dots. Inline links (`前往配置 ›`, `完整日程 ›`, `恢复默认大小`) render as clean tinted text links; composite steppers (`FontSizeRow`) use unified `0.5px`-bordered controls.
  - `gradient-shadow-text.css` pairs `0.5px` shadow-embedded hairline strokes (`--dsw-elevation-stroke`) with contact + ambient layers (`--dsw-elevation-panel`, `--dsw-elevation-prominent`, `--dsw-elevation-soft`), preserving `--dsw-menu-surface-fill` exact opacity and scrollbar rung invariants.

### 0.2 Typography & CJK/Latin Optical Craft (`base.css` & `MarkdownText`)
- **Rendering & Stacks (`ui-theme/src/styles/base.css`)**: UI stack (`--dsh-font-family-text-default` / `--dsw-font-family`) is `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Helvetica, Arial, sans-serif` (brand: `'Montserrat', var(--dsh-font-family-text-default)`). Code stack (`--dsh-font-family-code-default` / `--ds-font-family-code`) is `'SF Mono', 'JetBrains Mono', 'Fira Code', Consolas, 'Liberation Mono', Menlo, Courier, 'PingFang SC', 'Microsoft YaHei'`, deliberately omitting a bare `monospace` tail to prevent Windows CJK SimSun fallback.
- **Optical Tracking**: No global `--dsw-tracking-*` tokens are defined in `ui-theme`; display/heading `letter-spacing` is applied locally per component, paired with `text-wrap: balance` on headings and mandatory `font-variant-numeric: tabular-nums` on telemetry and counts.

### 0.3 Tactile Interactive Motion Physics (`base.css` & `ui-primitives`)
- **Theme Motion Tokens**: `ui-theme/src/styles/base.css` defines `--ds-ease-in-out: cubic-bezier(0.4, 0, 0.2, 1)`, `--ds-transition-duration: 0.2s`, `--ds-transition-duration-fast: 0.1s`, and `--ds-transition-duration-slow: 0.3s` (no global `--dsw-ease-*` tokens exist in `ui-theme`). Dropdown `Menu` sets trigger-aware `transform-origin`; Reasoning Effort Slider drives `.effortThumb`/`.effortFill` via GPU `translate3d` + `rAF`; `@media (prefers-reduced-motion: reduce)` strips spatial travel while keeping opacity/color feedback.

### 0.4 Responsive Shell & Mobile Contracts (Rail `< 768px`, Settings Sheet `<= 688px`)
- **Rail-free Drawer (`ui-layout/src/client/columns.ts`, `AppFrame.tsx`, `AppFrame.module.css`)**: On Web / non-Windows-titlebar viewports `< 768px` (`SIDEBAR_DRAWER_BREAKPOINT = 768`), `AppFrame` sets `data-sidebar-drawer` (`collapsedWidth = 0`), hiding the `56px` `.sidebarCol` rail so main content fills `100%` viewport width and anchoring `.leadingSeat` top-left (`top: 11px; left: 12px` in drawer mode).
- **Full-Screen Mobile Settings Sheet (`SettingsRoot.module.css`, `@media (max-width: 688px)`)**: Transitions the `824×800px` desktop modal into a `100vw × 100dvh` (`border-radius: 0`) sheet with a top nav rail (`border-bottom: 0.5px`), a single-row horizontally scrollable `.navList` (`min-height: 40px` nowrap pills alongside `40px` `.actions` and `40×40px` `.close` in a `minmax(0, 1fr) auto` header row), and a `28px` bottom scroll fade (`mask-image: linear-gradient(to bottom, #000 0%, #000 calc(100% - 28px), transparent 100%)`) on `.options`.

---

## 1. Companion & Memory Workspace Visual Invariants

- **Single Unified Mental Model**: **Editorial Hairline Studio** (Winning Base **Variant A**, `35/40`), living inside Avenlo's outer navigation shell.
- **Hard Guardrails**: (1) No internal sidebars or fixed bottom docks occluding content at `1440×900` or `390×844`; (2) zero nested rounded card cages (flatten to flush `0.5px` `--dsw-alias-border-l1`/`l2` hairlines); (3) zero AI-slop dot grids, neon purple gradients, badge soup, or decorative English status codes; (4) `100%` `--dsw-*` semantic token purity in token-gated modules (`MemoryHealthPanel.module.css`) via `color-mix(in srgb, <token> <pct>, <surface>)`.

## 2. Three Grafted Craft Decisions (from Arena Defeated Variants)

| Source | Adopted Local Craft | Rejected Elements |
| :--- | :--- | :--- |
| **Graft from B** | Search input inline `<kbd>⌘K</kbd>` shortcut hint (with `Cmd/Ctrl+K` focus) + **Personal Todos** borderless single-line top inline quick-capture (`回车快速添一条待办…`). | Dotted canvas, occluding health popover, fixed bottom dock. |
| **Graft from C** | **Shell-free 4-column hairline telemetry strip** (`核心覆盖 / 潜在重复 / 冲突线索 / 待复核与闲置`) in `tabular-nums`, paired with ONE **42×42px circular `conic-gradient` native `<progress>` ring** (`--ring-size: 42px; --ring-thickness: 3.5px`). | Stone hardware chassis, mechanical bevels, English cosplay labels. |
| **Graft from D** | **In-place conflict diff** (`较早记录` vs `较新记录`, `定位查看`, two-step `以较新为准` -> `确认忘记较早记录` / `取消`) using full-phrase conflict keywords (`冰美式, 拿铁`). | Internal sticky left spine colliding with outer sidebar. |

## 3. Surface Depth (L0 / L1 / L2) & 4-Step Calibrated Ink Hierarchy

Building on `design-platform.css`, `MemoryEntry.module.css` defines explicit L0/L1/L2 figure-ground layers on `.pageHost` and maps a 4-step ink hierarchy directly to `--dsw-alias-label-*`:

- **3-Tier Surface Elevation**:
  - **L0 Studio Canvas** uses `--dsw-alias-bg-document-preview` (`#FAFBFD` Light / `#252629` Dark) on both `.pageHost` and the sticky `.homeNavBar`.
  - **L1 reading sheets**. Use `--dsw-alias-bg-layer-1` with a 0.5px `--dsw-alias-settings-card-stroke` hairline (`rgba(20, 30, 45, 0.07)` / `rgba(255, 255, 255, 0.07)`) and `--avenlo-card-shadow` (`0 2px 8px rgba(20, 30, 45, 0.045)` / `0 1px 2px rgba(0, 0, 0, 0.18)`). Use dividers inside a sheet. Floating panels draw their stroke within the elevation shadow and keep `border: 0`.
  - **Wells and meters**. `--dsw-alias-settings-well-fill` recesses the segment track. `--avenlo-meter-track` uses `#E8EBF0` (`rgb(232, 235, 240)`) / `#3E3F43` (`rgb(62, 63, 67)`) so all 12 meter colors maintain at least 3:1 contrast. See the [theme table](packages/client/ui-theme/README.md#stylesheets) for the complete mapping.
- **4-Step Ink Contrast & Numeric Precision**. `--avenlo-ink-1..4` map to `--dsw-alias-label-{primary,secondary,tertiary,dimmed}`. Use `font-variant-numeric: tabular-nums` for the health percentage, KPI readouts, counts, and dates.

## 4. Component Baselines & Interactive States

- **Memory Health (`MemoryHealthPanel`)**. A segmented `conic-gradient` `<progress>` ring (42×42px, 38×38px compact) displays the percentage once. Show a status label only if action is needed. Preserve radial-mask and forced-color fallbacks. Details include the four metrics, topics, conflict resolution and low-reliability procedures.
- **Search & Segmented Filter Bar (`MemoryEntry`)**: `<kbd>⌘K</kbd>` search row + source menu + inline count/`清空筛选` + mobile-only `筛选` toggle (`<= 600px`); gap-separated 3-group segmented ribbon (zero orphan `|` dividers); bottom `.portabilityBar`; `box-sizing: border-box` on mobile `.homeTabs` (`<= 520px`); Zero-CLS bottom-center `.feedback` toast (`3.5s` auto-dismiss).
- **Living Memory Ledger (`MemoryRecordRow`)**: 2-column desktop grid (`> 520px`) collapsing cleanly to a 3-row mobile card (`<= 520px`, `min-height: 32px` touch footer), `2px` left pinned bar (`data-pinned="true"`), and CSS-Grid `0fr -> 1fr` details drawer.
- **Personal Todos (`PersonalTodos`)**: Editorial hairline list (`min-height: 44px` rows, no bulky form cage), inline top quick-capture (`回车快速添一条待办…`), overdue semantic tint, 2-step delete, and explicit `loading`/`ready`/`empty`/`unavailable`/`error` states.
- **Settings & Vitals (`MemorySettingsPage`, `BodyPane`)**: Unboxed retrieval strategy copy, recessed `当前记忆目录` strip, collapsed 3-category storage `<ul>`, dot-free inline vitals header (`2026-12-08 醒着` + `体温 36.6°C`), shared color-coded meters with numeric values and amber/red reserve warnings, and balanced 2-column `心情与互动` / `身体感受` + 2×2 `调整当前状态` grid.

---

## 5. Avenlo UI Plugin & Companion HCI Baselines (All 7 UI Plugins)

- **Multi-Nickname Pool & Live Tone Preview (`ui-avenlo-memory` + `packages/avenlo/companion`)**:
  - 1–8 user nicknames (`<= 32` UTF-8 bytes, optional scene tag `default`/`casual`/`focus`/`late_night`/`hype`), empty opt-in default (zero prompt/KV-cache overhead when empty), duplicate blocking, IME `Enter` guard, `checkNoCredentialRetention`, diff preview, and portable `.avenlo-companion.json` round-trip.
  - **`live-tone-preview.ts` (`buildLiveTonePreview`)**: Deterministic, zero-latency, zero-token client synthesizer powering `CompanionSettings`'s Live Reactive Preview card—maps all 11 expression controls (`companionName`, `playfulness`, `proactivity`, `length`, `cute`, `action`, `filler`, `selfMock`, `swearLevel`, `swearWords`, `custom`) and active `addresses`/`previewScene` into a localized utterance, `moodWordKey`, 3-bar `waveBars` telemetry, and pipe-delimited `fingerprint`.
- **Ephemeral Session Memory Lens & Recall Chip (`ui-avenlo-memory` + `packages/avenlo/memory`)**:
  - **Session Memory Lens (`懂我 / 仅本项目 / 无痕`)**: In-memory per root session inside `CompanionCapsuleDeck` (cleaned up on `session/dispose`, zero mutation to durable SQLite/Markdown, enforced consistently across recall, health, and search tools).
  - **Collapsed Recall Chip (`MemoryToolChip`)**: Registered for `avenlo_memory_search` using native `<details>`/`<summary>` (`interpolate-size: allow-keywords`), stripping `[CODE_DRIFTED]`, offering one-click `[这次不算]` and `[去改掉]`.
- **7-Plugin Apple HIG, Modern Web Guidance & Electron GPU Hygiene**:
  - **`ui-avenlo-observation`**: Official `ui-primitives` `Modal` (strict base64 PNG check) and `Input`, plain localized copy (no `WM_INPUT` / `< 10ms` / `groundingEndpoint` jargon), and native `<details>` for optional grounding/window details.
  - **`ui-avenlo-knowledge` & `ui-avenlo-explain`**: Native `<dialog>:modal` + `::backdrop` scroll containment (`overscroll-behavior: contain`), `min-block-size: 26px` citation targets, and `prefers-reduced-motion: reduce`.
  - **`ui-avenlo-memory`, `ui-avenlo-graph`, `ui-avenlo-pet`, `ui-avenlo-support`**: Zero scrolling-card `backdrop-filter`, zero animated `box-shadow` transitions, `@media (hover: hover)` hover gating, `:focus-visible` rings (no bare `outline: none`), `--dsw-*` token purity in `PetPage.module.css`, and flattened `0.5px` modal hairlines in `SupportMenu.module.css`.
