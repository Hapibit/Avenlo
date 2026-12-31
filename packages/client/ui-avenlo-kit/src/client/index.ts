/**
 * Avenlo shared browser UI kit: Cordis-free React controls, Mermaid/KaTeX
 * helpers, anchored/abortable hooks, and dynamic RPC utilities styled through
 * `--dsw-*` and `--avenlo-*` theme tokens.
 */

import type { Context } from '@deepseek-ai/cordis'
import { MermaidFenceLayer } from './MermaidFenceLayer.tsx'

export { MermaidBlock } from './MermaidBlock.tsx'
export type { MermaidBlockProps, MermaidLabels } from './MermaidBlock.tsx'
export { MermaidFenceLayer } from './MermaidFenceLayer.tsx'
export type { MermaidFenceLayerProps } from './MermaidFenceLayer.tsx'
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
  registerAvenloToolViews,
  resolveAvenloToolStatus,
  stripOpaqueIds,
  truncateInline,
} from './tool-cards/tool-card-helpers.ts'
export type {
  AvenloToolStatusBlock,
  AvenloToolStatusInput,
  AvenloToolViewRegistration,
  ToolTextContentBlock,
} from './tool-cards/tool-card-helpers.ts'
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
export {
  AVENLO_EXPLAIN_REACTION_EVENT,
  AVENLO_OPEN_KNOWLEDGE_EVENT,
  AVENLO_OPEN_MEMORY_EVENT,
  AVENLO_STUDY_PANEL_ID,
  AVENLO_STUDY_PROMPT_EVENT,
  CLIENT_STUDY_FIELD_LIMITS,
  isClientStudyPedagogyMode,
  isClientStudyReactionOutcome,
  isSafeClientRelativeStudyPath,
  sanitizeClientStudySourceRef,
  sliceClientUtf16Safe,
  STUDY_PEDAGOGY_MODES,
} from './study-contracts.ts'
export type {
  StudyOpenKnowledgeDetail,
  StudyOpenMemoryDetail,
  StudyPedagogyMode,
  StudyPromptEventDetail,
  StudyReactionAckCallback,
  StudyReactionAckResult,
  StudyReactionOutcome,
  StudySourceRef,
} from './study-contracts.ts'

/** Client services required before the Mermaid Markdown fence layer can register. */
export const inject = ['slots']

/** Minimal surface of the renderer-owned SlotRegistry used for the Mermaid fence layer. */
interface FenceSlotsService {
  inject(name: string, callback: () => () => void): void
  register(options: { name: string; key: string; id: string; locale: string }, component: unknown): () => void
}

/** Runtime guard for the renderer-owned slot registry surface used below. */
function isFenceSlotsService(value: unknown): value is FenceSlotsService {
  return typeof value === 'object' && value !== null
    && typeof Reflect.get(value, 'inject') === 'function'
    && typeof Reflect.get(value, 'register') === 'function'
}

/**
 * Browser plugin body of the `immediately` row: register the Mermaid fence layer
 * into Chat's language-keyed fence slot once the slot exists. Consumer bundles
 * still require the kit's exported values.
 * @param ctx - plugin context providing the renderer-owned slot registry.
 */
export function apply(ctx: Context): void {
  const slots: unknown = Reflect.get(ctx, 'slots')
  if (!isFenceSlotsService(slots)) throw new Error('ui-avenlo-kit: the slots service is unavailable')
  slots.inject('conversation.chat.markdown.fence', () => slots.register({
    name: 'conversation.chat.markdown.fence',
    key: 'mermaid',
    id: '@deepseek-ai/dsh-client-ui-avenlo-kit/fence/mermaid',
    locale: 'chat',
  }, MermaidFenceLayer))
}
