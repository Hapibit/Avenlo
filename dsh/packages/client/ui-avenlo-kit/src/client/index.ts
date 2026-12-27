/**
 * Avenlo shared browser UI kit: Cordis-free React controls, Mermaid/KaTeX
 * helpers, anchored/abortable hooks, and dynamic RPC utilities styled through
 * `--dsw-*` and `--avenlo-*` theme tokens.
 */

export { MermaidBlock } from './MermaidBlock.tsx'
export type { MermaidBlockProps, MermaidLabels } from './MermaidBlock.tsx'
export { SelectMenu } from './SelectMenu.tsx'
export type { SelectMenuOption, SelectMenuProps, SelectMenuSize } from './SelectMenu.tsx'
export { ActionMenu } from './ActionMenu.tsx'
export type { ActionMenuItem, ActionMenuProps } from './ActionMenu.tsx'
export { RangeField } from './RangeField.tsx'
export type { RangeFieldProps } from './RangeField.tsx'
export { useAnchoredPosition } from './useAnchoredPosition.ts'
export type { AnchoredPositionOptions } from './useAnchoredPosition.ts'
export { useAbortableResource } from './useAbortableResource.ts'
export type { AbortableResourceResult, UseAbortableResourceOptions } from './useAbortableResource.ts'
export { isImeComposing, observeComposition } from './keyboard-composition.ts'
export type { ImeComposingEvent } from './keyboard-composition.ts'
export {
  callOptionalMethod,
  getOptionalMethod,
  isPlainRecord,
  normalizeUnknownError,
  pickDefined,
  unwrapDynamicReply,
} from './dynamic-rpc.ts'
export type { DefinedProperties, DynamicReply, OptionalMethod } from './dynamic-rpc.ts'
export {
  TexMath,
  preloadTexRenderer,
  renderTexToReact,
  useTexRendererReady,
} from './katex.tsx'
export type { TexMathProps } from './katex.tsx'
export { MathInlineText, splitMathSegments } from './MathInlineText.tsx'
export type { MathInlineTextProps, MathSegment } from './MathInlineText.tsx'
export { AvenloButton } from './AvenloButton.tsx'
export type { AvenloButtonProps, AvenloButtonVariant } from './AvenloButton.tsx'
export { AvenloSwitch } from './AvenloSwitch.tsx'
export type { AvenloSwitchProps } from './AvenloSwitch.tsx'
export { AvenloToolRow } from './tool-cards/AvenloToolRow.tsx'
export type { AvenloToolRowProps, AvenloToolStatus } from './tool-cards/AvenloToolRow.tsx'
export { AvenloKeyValueCard } from './tool-cards/AvenloKeyValueCard.tsx'
export type {
  AvenloKeyValueCardProps,
  AvenloKeyValueField,
  AvenloKeyValueListItem,
} from './tool-cards/AvenloKeyValueCard.tsx'
export { AvenloActionChip } from './tool-cards/AvenloActionChip.tsx'
export type { AvenloActionChipProps } from './tool-cards/AvenloActionChip.tsx'
export { AvenloVisualCaptureCard } from './tool-cards/AvenloVisualCaptureCard.tsx'
export type {
  AvenloVisualBadge,
  AvenloVisualCaptureCardProps,
  AvenloVisualImageSource,
} from './tool-cards/AvenloVisualCaptureCard.tsx'
export { AvenloScriptCard } from './tool-cards/AvenloScriptCard.tsx'
export type { AvenloScriptCardProps } from './tool-cards/AvenloScriptCard.tsx'
export {
  extractFirstTextContent,
  extractImageAttachments,
  formatCompactTime,
  isSafeVisualImageUrl,
  parseToolJsonObject,
  truncateInline,
} from './tool-cards/tool-card-helpers.ts'
export type { ToolTextContentBlock } from './tool-cards/tool-card-helpers.ts'
export { useAvenloVirtualizer } from './useAvenloVirtualizer.ts'
export type {
  AvenloVirtualizerResult,
  UseAvenloVirtualizerOptions,
} from './useAvenloVirtualizer.ts'
export {
  DisclosurePanel,
  EmptyState,
  InlineConfirmBar,
  MetricStrip,
  StatusPill,
} from './kit-primitives.tsx'
export type {
  DisclosurePanelProps,
  EmptyStateProps,
  InlineConfirmBarProps,
  InlineConfirmTone,
  MetricStripItem,
  MetricStripProps,
  MetricStripTone,
  StatusPillProps,
  StatusPillTone,
} from './kit-primitives.tsx'

/** Browser plugin body of the `immediately` row, which registers nothing; consumer bundles require its exports. */
export function apply(): void {}
