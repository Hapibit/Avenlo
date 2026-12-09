# Avenlo Global UI Design System & Workspace Specification (`DESIGN.md`)

> Unified design-system contract governing the entire Avenlo client (`ui-theme`, `ui-primitives`, `ui-sidebar`, `ui-conversation`, `ui-chat`, `ui-settings-general`, and `ui-avenlo-memory`) across Light, True Dark, Desktop (`1440×900`), and Mobile (`390×844`).

## 0. Global Design System Foundation (`ui-theme` & `ui-primitives`)

### 0.1 Color Palette & Surface Elevation Ladder (**Luminous Cool-Pearl Diffuse** Light / **Midnight Sapphire Aurora** Dark + 60-30-10 Diffuse Gradient Accents)
- **Disciplined 60-30-10 Diffuse-Gradient Luxury (Apple macOS Sequoia HIG)**:
  - **60% Pure Reading Ground & Focused Hero Aurora**: Active conversation canvas stays **100% pure snow-white `#FFFFFF`** (Light) / **deep midnight sapphire `#0F1422`** (Dark) for sharp reading & bubble contrast; only the empty `"探索未至之境"` hero (`[data-content-phase='hero']`) paints a restrained single-family cool sky→iris top curtain (`--avenlo-bg-hero-aurora`, fading seamlessly into `#ffffff` by `34%` in Light and `#0f1422` by `38%` in Dark — zero multi-hue screen tint); sidebar uses a uniform, seam-free cool-pearl `#F4F7FC` Light / `#0B0F1A` Dark (`--dsw-specific-sidebar-fill`), while Studio workspaces pair `#F4F7FC` (Light) / `#0F1422` (Dark) L0 canvas with frosted L1 reading sheets (`--companion-sheet-bg`).
  - **30% Clear L0/L1/L2 Surface Hierarchy & Calibrated AAA/AA Ink**:
    - **Primary (`--dsw-alias-label-primary`)**: Light `#0F172A` · Dark `#F8FAFC`
    - **Secondary (`--dsw-alias-label-secondary`)**: Light `#334155` · Dark `#CBD5E1`
    - **Tertiary (`--dsw-alias-label-tertiary`) / Caption (`--dsw-alias-label-caption`)**: Light `#475569` / `#526076` · Dark `#94A3B8`
    - **Dimmed (`--dsw-alias-label-dimmed`)**: Light `#64748B` · Dark `#7C8CA6`
  - **10% Curated Diffuse-Gradient Focal Controls (`--avenlo-gradient-*`, Light / Dark in `design-platform.css`)**:
    - Primary CTA / ON Switches / Send Button: `--avenlo-gradient-primary` (Light `135deg, #4F6EF7 0%, #7C5CFA 55%, #DC4E98 100%` · Dark `135deg, #637BFF 0%, #8E6BFF 55%, #EC5FA8 100%`), `--avenlo-gradient-primary-hover` (Light `#3E5CE8 → #6A48EA → #C83B84` · Dark `#748AFF → #9D7DFF → #F472B6`), `--avenlo-gradient-primary-soft` (Light `rgba(89,139,253,0.11) → rgba(148,95,250,0.10) → rgba(246,152,184,0.11)` · Dark `rgba(99,123,255,0.18) → rgba(142,107,255,0.17) → rgba(236,95,168,0.16)`), `--avenlo-gradient-bubble` (Light `135deg, #E8F0FF → #EDE9FE` · Dark `135deg, rgba(79,110,247,0.28) → rgba(124,92,250,0.24)`), `--avenlo-gradient-effort` (Light `90deg, #38BDF8 → #598BFD → #945FFA` · Dark `90deg, #38BDF8 → #6D9AFF → #A78BFA`), and `--avenlo-gradient-effort-max` (Light `90deg, #4361EE → #8B5CF6 → #F72585` · Dark `90deg, #637BFF → #A78BFA → #F472B6`).
    - Semantic Multi-Hue Diffuse Meters & Spotlight Stage: `--avenlo-gradient-mint` (Light `90deg, #06C694 → #38BDF8` · Dark `#10E0A8 → #38BDF8`, vitality/healthy), `--avenlo-gradient-sunset` (Light `90deg, #FF7AA2 → #FF9E7A → #F7B955` · Dark `#FF7AA2 → #FFA686 → #FCD34D`, warmth/valence), `--avenlo-gradient-berry` (Light `90deg, #F45D94 → #C084FC` · Dark `#F472B6 → #C084FC`, closeness), `--avenlo-gradient-nebula` (Light `90deg, #4361EE → #7C3AED` · Dark `#637BFF → #A78BFA`, control/focus), `--avenlo-gradient-ocean` (Light `90deg, #0EA5E9 → #38BDF8 → #06D6A0` · Dark `#38BDF8 → #67E8F9 → #2DD4BF`, hydration), and `--avenlo-mesh-stage` (3-lobe radial aurora over Light `155deg, #f3fbff → #f7f4ff → #fff5f9` · Dark `155deg, #121a2e → #171c34 → #1c1830`, desktop pet spotlight).
- **Apple HIG Honest Affordance (Zero Fake-Button Status Pills)**:
  - Read-only statuses (`桌宠已就绪`, `语音连接待配置`, `纯本地生效中`, `状态良好`, `2026-12-08 · 醒着`, `体温 36.6°C`) MUST render as fill-free inline `semantic dot + crisp text` readouts — NEVER chunky `999px` pastel oval pills that mimic clickable buttons.
  - Inline navigation links (`前往配置 ›`, `完整日程 ›`, `恢复默认大小`) render as clean tinted Apple-style inline text links; composite inputs (such as `FontSizeRow` `14 px ▾`) render as unified `36px` `0.5px`-bordered controls.
- **Dual-Layer Sapphire-Tinted Elevation Shadows (`gradient-shadow-text.css`)**:
  - Preserves `0.5px` shadow-embedded hairline stroke (`--dsw-elevation-stroke`) paired with contact + ambient diffuse layers (`--dsw-elevation-panel`, `--dsw-elevation-prominent`, `--dsw-elevation-soft`), while preserving strict CSS gate invariants (`--dsw-menu-surface-fill` exact opacity and Dark `bg-layer-2/3` scrollbar rungs).

### 0.2 Typography & CJK/Latin Optical Craft (`base.css` & `MarkdownText`)
- **Rendering**: Global `-webkit-font-smoothing: antialiased`, `-moz-osx-font-smoothing: grayscale`, `text-rendering: optimizeLegibility`, `font-synthesis-weight: none`, and `font-feature-settings: 'cv02', 'cv03', 'cv04', 'cv11'`.
- **Stacks**: `'Inter', -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI Variable Text', 'PingFang SC', 'HarmonyOS Sans SC', 'MiSans', 'Noto Sans SC', 'Microsoft YaHei UI', ...` (code stack explicitly omits bare `monospace` to prevent Windows CJK SimSun fallback).
- **Optical Tracking**: `--dsw-tracking-display: -0.025em` (Hero / H1; Companion Studio `h1` tightens to `-0.03em`), `--dsw-tracking-heading: -0.015em` (H2 / H3 / Modal titles), `--dsw-tracking-ui: -0.006em`, `text-wrap: balance` on display & section headings, mandatory `font-variant-numeric: tabular-nums` on telemetry & counts.

### 0.3 Tactile Interactive Motion Physics (`base.css` & `ui-primitives`)
- **Curves & Timing**:
  - `--dsw-ease-out: cubic-bezier(0.22, 1, 0.36, 1)` (`150–210ms` entrances, sliding indicators, tabs)
  - `--dsw-ease-sheet: cubic-bezier(0.32, 0.72, 0, 1)` (`250ms` modals, settings dialog — zero sloppy bounce)
  - `--dsw-ease-spring: cubic-bezier(0.34, 1.38, 0.64, 1)` (`210ms` tactile switch thumb travel)
  - `--dsw-ease-tactile: cubic-bezier(0.2, 0, 0, 1)` (`110–150ms` pointer-gated hover & active press `scale(0.97)` / `0.93` on icon circles)
- **Anchored Overlays, GPU Slider Physics & Reduced Motion**: Dropdown `Menu` sets trigger-aware `transform-origin` (`top left` / `bottom left` / `top right` / `bottom right`) scaling `0.97 -> 1`; Reasoning Effort Slider (`ModelSelect`) drives `.effortThumb` / `.effortFill` exclusively via GPU-composited `translate3d(calc((100cqw - 30px) * var(--r)), 0, 0)` + imperative `rAF` + gentle magnetic detents + critically-damped `230ms cubic-bezier(0.22, 1, 0.36, 1)` snap (zero DOM remounts, zero rubber bounce); `@media (prefers-reduced-motion: reduce)` strips spatial travel while preserving `120–130ms` opacity/color feedback.

---

## 1. Companion & Memory Workspace Visual Invariants

- **Single Unified Mental Model**: **Editorial Hairline Studio** (Winning Base **Variant A**, scored `35/40`), designed specifically to live seamlessly inside Avenlo's existing outer left navigation rail.
- **Hard Guardrails (Zero Regression)**:
  1. **No internal sidebars & no fixed bottom docks**: Never compete with Avenlo's outer navigation rail or occlude memory/todo content at `1440×900` or `390×844`.
  2. **Zero nested rounded card cages**: Flatten nested boxes into flush `0.5px` architectural hairline dividers (`--dsw-alias-border-l1` / `--dsw-alias-border-l2`).
  3. **Zero AI-slop & zero decorative English cosplay**: No dot-grid gimmicks, no neon purple gradients, no redundant dual progress indicators, no badge/pill soup, no decorative English status codes.
  4. **100% `--dsw-*` semantic token purity**: Never hardcode hex/rgba colors inside token-gated CSS Modules (`MemoryHealthPanel.module.css`); derive calm tints with `color-mix(in srgb, <token> <pct>, <surface>)`.

## 2. Three Grafted Craft Decisions (from Arena Defeated Variants)

| Source | Adopted Local Craft | Rejected Elements |
| :--- | :--- | :--- |
| **Graft from B** | Search input inline `<kbd>⌘K</kbd>` shortcut hint (with live `Cmd/Ctrl+K` focus) + **Personal Todos** borderless single-line top inline quick-capture (`回车快速添一条待办…`). | Eliminated dotted canvas, floating occluding health popover, and fixed bottom dock. |
| **Graft from C** | **Shell-free 4-column horizontal hairline telemetry strip** (`核心覆盖 / 潜在重复 / 冲突线索 / 待复核与闲置`) in crisp `tabular-nums`, paired with ONE **42×42px circular `conic-gradient` native `<progress>` ring** (`--ring-size: 42px; --ring-thickness: 3.5px`). | Eliminated hardware stone chassis, mechanical bevels, and English cosplay labels. |
| **Graft from D** | **In-place conflict resolution workflow** inside the `较早记录` vs `较新记录` diff (`定位查看` + two-step human-confirmed `以较新为准` → `确认忘记较早记录` / `取消`), backed by full-phrase conflict keywords (`冰美式, 拿铁`) instead of broken 2-char CJK fragments. | Eliminated internal sticky left spine (collided with Avenlo's outer sidebar). |

## 3. Surface Depth (L0 / L1 / L2) & 4-Step Calibrated Ink Hierarchy

Building on the calibrated surface and ink tokens in `design-platform.css`, the Companion & Memory Workspace (`MemoryEntry.module.css`) defines explicit figure-ground elevation across L0/L1/L2 layers and a 4-step ink hierarchy mapped directly to `--dsw-alias-label-*`:

- **3-Tier Surface Elevation**:
  - **L0 Airy Studio Canvas (`.pageHost`, `.homeNavBar`)**: Light = cool-pearl ground `#F4F7FC` (`--dsw-specific-sidebar-fill`) with a subtle single-family top blue mist (`radial-gradient(64% 28% at 50% -4%, rgba(89, 139, 253, 0.075) 0%, transparent 72%)`); Dark = deep midnight sapphire `#0F1422` (`--dsw-alias-bg-base`) with a subtle sapphire mist (`rgba(99, 123, 255, 0.11)`). Sticky `.homeNavBar` floats over L0 with frosted `color-mix(in srgb, var(--dsw-alias-bg-base) 74%, transparent)` (Dark `76%`), `backdrop-filter: blur(18px) saturate(145%)`, and a `0.5px` bottom hairline.
  - **L1 Crisp Elevated Reading Sheets (`HealthPanel`, `.homeCard`, `Memory Ledger`, `PersonalTodos`)**: Frosted translucent `--companion-sheet-bg` (`rgba(255, 255, 255, 0.90)` Light · `rgba(26, 30, 45, 0.88)` Dark) with `backdrop-filter: blur(18px)`, `0.5px` `--companion-sheet-stroke` (`rgba(15, 23, 42, 0.085)` Light · `rgba(255, 255, 255, 0.11)` Dark), and `--companion-sheet-shadow` (top inner specular highlight + soft ambient shadow). Search/Filter sits cleanly on L0 between L1 sheets to preserve breathing rhythm without monotonous stacked boxes.
  - **L2 Recessed Telemetry & Diff Wells**: Soft tinted band (`--companion-sheet-well`, mixed from `--dsw-alias-settings-well-fill` / `--dsw-alias-bg-layer-2`) separating merged previews and `较早记录` from L1 primary content (`较新记录` rises on soft jade-tinted L1 with a `2px` jade left rail).
- **4-Step Calibrated Ink Contrast** (mapped on `.pageHost`):
  - `--avenlo-ink-1` (`var(--dsw-alias-label-primary)`): Page `h1` (`24px / 650`, `letter-spacing: -0.03em`), `.ringCenter` (`13.5px / 650`, `letter-spacing: -0.03em`), `.kpiValue` (`16px / 600`, `letter-spacing: -0.02em`), Memory prose, Todo titles.
  - `--avenlo-ink-2` (`var(--dsw-alias-label-secondary)`): `.scoreValue` (`12px / 500`), primary row actions (`更正 / 置顶 / 忘记`), category micro-badge, `较早记录` text.
  - `--avenlo-ink-3` (`var(--dsw-alias-label-tertiary)`): `.kpiLabel` (`12px / 450`), subtitles, timestamps, usage counts, filter unselected chips.
  - `--avenlo-ink-4` (`var(--dsw-alias-label-dimmed)`): quiet disclosure toggle (`来源与设置`) until hover/expand.
- **Numeric Precision**: Mandatory `font-variant-numeric: tabular-nums` on health ring readout, `.scoreValue` (`{score} / 100`), KPI readouts, record counts, usage counts, and dates.

## 4. Component Baselines & Interactive States

### 4.1 Memory Health Telemetry (`MemoryHealthPanel`)
- **Single-Row Editorial Hero Bar**: A **42×42px circular `conic-gradient` ring** (`38×38px` in `data-compact="true"`) built on a semantic native `<progress>` element (`--ring-size: 42px; --ring-thickness: 3.5px`, `border-radius: 50%`, `background-clip: border-area` with radial-mask fallback and forced-colors support; native `::-webkit-progress-bar` / `::-webkit-progress-value` / `::-moz-progress-bar` hidden), centered `.ringCenter` score (`13.5px / 650`, `letter-spacing: -0.03em`, `tabular-nums`), paired with `.title` (`13.5px / 600`), Apple-clean inline `● 状态良好` (`5px` dot + `12px / 500` text, zero pill fill), and `.scoreValue` (`12px / 500`, `tabular-nums`, `{score} / 100`).
- **Borderless Hairline KPI Strip & Localized Topic Directory**: 4-column `<dl>` ledger divided by `1px` vertical hairlines (`.kpiLabel` `12px / 450`, `.kpiValue` `16px / 600`, `tabular-nums`) with soft iris/coral/amber active cushions; `主题目录` localizes raw slugs (`daily/user_fact` → `日常 · 用户事实`, `project/general` → `项目 · 通用`) with domain color dots inside crisp `8px` clickable tags while preserving full `aria-label` test accessibility.
- **Luminous Conflict Diff**: Recessed L2 well (`较早记录` muted `--health-ink-2` vs `较新记录` soft jade highlight surface + `2px` jade left rail), full-phrase shared keywords (`冰美式, 拿铁`), `定位查看` filter jump, and iris-accented `以较新为准` → two-step inline confirmation (`确认忘记较早记录` / `取消`).
- **Low-Reliability Skill Hygiene (`flakyProcedures`)**: Read-only hairline `<details>` disclosure (`低可靠经验`, omitted when 0) surfacing repeatedly dismissed or corrected procedural skills with deprioritized badge, domain, utility score, and one-click locate action—reachable directly from the `待复核与闲置` KPI trigger and strictly non-destructive.

### 4.2 Search & Segmented Filter Bar (`MemoryEntry`)
- **Search Row**: Input with inline `<kbd>⌘K</kbd>` hint (desktop) + source menu + inline result count / `清空筛选` + mobile-only `筛选` toggle (`<= 600px`, collapsed by default so `已记住的现状` appears on Screen 1).
- **Segmented Ribbon**: Three distinct pill groups (`全部域` / `全部类型` / `全部范围`) separated solely by clean flex `gap` (**zero orphan `|` vertical dividers**).
- **Portability Controls**: Export/Import live in a quiet bottom `.portabilityBar` beneath the list.
- **Mobile Tabs (`<= 520px`)**: `.homeTabs` MUST set `box-sizing: border-box` so `width: 100%` aligns symmetrically with content margins.
- **Feedback Toast**: Fixed bottom-center Zero-CLS frosted pill (`0px` layout shift) with `3.5s` auto-dismiss.

### 4.3 Living Memory Ledger (`MemoryRecordRow`)
- **Layout Grid**:
  - Desktop (`> 520px` container): 2-column CSS Grid — Row 1 (`recordText` | `recordActions`), Row 2 (`recordMeta` | `inlineDetailsToggle`).
  - Mobile (`<= 520px` container): Row 1 (`recordText`), Row 2 (`recordMeta`, zero dangling `·`), Row 3 (bottom hairline action footer: `recordActions` with `min-height: 32px` touch targets | `inlineDetailsToggle`).
- **Pinned Signal**: Crisp `2px` left vertical accent bar (`data-pinned="true"`).
- **Details Drawer**: CSS-Grid `0fr -> 1fr` smooth reveal (`prefers-reduced-motion` respected).

### 4.4 Personal Todos (`PersonalTodos`)
- **Surface**: Clean editorial sheet with flush hairline dividers — **zero bulky bordered form box, zero giant dashed empty-state cage**.
- **Top Single-Line Quick-Capture** (Graft B): Borderless top input row (`待办内容` / `回车快速添一条待办…`) paired inline with a compact optional due-time trigger/input and crisp `添加待办` action.
- **Rows**: Hairline-divided checklist rows (`min-height: 44px`), crisp checkbox + strike-through completed typography + semantic overdue tint + compact `编辑` / `删除` (with 2-step delete confirmation).
- **States**: Explicit `loading`, `ready`, `empty` (quiet editorial line), `unavailable`, and `error` (non-blocking inline alert with retry) states.

### 4.5 Memory Retrieval Settings (`MemorySettingsPage`)
- **Zero Nested Box-in-Box Clutter**: Unboxed mode description matching recall strategy text; clean recessed `当前记忆目录` strip with copy-path action and a collapsed-by-default disclosure containing a **3-category `<ul>`** (`记忆与笔记卡片` / `本地检索缓存` / `搭子设定数据`) rather than an 8-filename internal developer table; relationship notes rendered as borderless hairline-divided sections with high-contrast ink hierarchy.

### 4.6 Mind & Body Vitals Bento (`BodyPane`)
- **Apple Health Inspired Balance**: Clean inline header telemetry (`● 2026-12-08 · 醒着` + `体温 36.6°C`, zero fake-button pills) paired with subtle `8px` semantic emotion tags (`平静 / 安心 / 满足`).
- **Balanced 2-Column Vitals Bento**: Left warm porcelain zone houses `心情与互动` (6 multi-hue gradient meters); right column stacks `身体感受` (3 multi-hue meters) cleanly above the 2×2 `调整当前状态` interactive tile grid (`哄一哄 / 惹一惹 / 平静一下 / 重新感觉一次` with per-action indicator dots) — eliminating empty right-column voids.
