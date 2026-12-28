/**
 * Shared type contracts and constants for `@deepseek-ai/dsh-avenlo-explain`.
 * @module @deepseek-ai/dsh-avenlo-explain/types
 */

/** Wire tool name registered on root Agents and matched by `tool.call.toolview`. */
export const EXPLAIN_TOOL_NAME = 'avenlo_explain_widget'

/** Discriminant written into `tool/result` `meta.kind` for deterministic replay. */
export const EXPLAIN_META_KIND = 'avenlo-explain'

/** Default maximum UTF-8 byte budget for one widget's inline HTML payload (128 KiB). */
export const DEFAULT_MAX_WIDGET_BYTES = 128 * 1024

/** Minimum preferred height in CSS pixels accepted for an explanation widget. */
export const MIN_PREFERRED_HEIGHT = 120

/** Maximum preferred height in CSS pixels accepted for an explanation widget. */
export const MAX_PREFERRED_HEIGHT = 960

/** Supported actions accepted by the `avenlo_explain_widget` tool. */
export const EXPLAIN_WIDGET_ACTIONS = ['create', 'update'] as const

/** Action union for `avenlo_explain_widget` (`'create'` renders new card, `'update'` patches in place). */
export type ExplainWidgetAction = (typeof EXPLAIN_WIDGET_ACTIONS)[number]

/** Parameters accepted by the `avenlo_explain_widget` tool sanitizer. */
export interface ExplainWidgetInput {
  /** Optional stable per-session widget identifier (`w_<8 hex>`) carried into persisted metadata. */
  readonly widgetId?: string
  /** Concise widget card title displayed in the conversation header. */
  readonly title: string
  /** Optional one-line summary describing what the interactive widget demonstrates. */
  readonly summary?: string
  /** Self-contained offline inline HTML/CSS/SVG/Canvas/JS fragment (no external CDN URLs). */
  readonly html: string
  /** Optional initial viewport height hint in pixels (clamped to 120..960). */
  readonly preferredHeight?: number
}

/** Durable JSON payload persisted inside `tool/result` `meta` for deterministic session replay. */
export interface ExplainWidgetMeta {
  /** Discriminant identifying Avenlo explanation widget metadata. */
  readonly kind: typeof EXPLAIN_META_KIND
  /** Stable per-session widget identifier (`w_<8 hex>`) used by `action: "update"` in-place patches. */
  readonly widgetId?: string
  /** Normalized card title. */
  readonly title: string
  /** Optional normalized one-line summary. */
  readonly summary?: string
  /** Sanitized offline inline HTML fragment. */
  readonly html: string
  /** Clamped preferred initial height in pixels, when supplied. */
  readonly preferredHeight?: number
  /** UTF-8 byte length of the sanitized `html` fragment. */
  readonly sizeBytes: number
}

/** Deployment-configurable limits for `@deepseek-ai/dsh-avenlo-explain`. */
export interface ExplainLimits {
  /** Maximum UTF-8 byte length allowed for one `html` argument (4096..524288, default 131072 / 128 KiB). */
  readonly maxWidgetBytes?: number
}
