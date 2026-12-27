/** Browser entry registering the read-only workspace knowledge status capsule in the Session header. */
import type { Context } from '@deepseek-ai/cordis'
import knowledgeRemote from '@deepseek-ai/dsh-avenlo-knowledge/remote'
import { mountKnowledgeUi } from './mount.ts'

export { inject, mountKnowledgeUi } from './mount.ts'
export { KnowledgeEntry, summarizeWorkspacePath } from './KnowledgeEntry.tsx'
export type { KnowledgeEntryProps } from './KnowledgeEntry.tsx'
export { KnowledgeFileRows } from './KnowledgeFileRows.tsx'
export type { KnowledgeFileRowsProps } from './KnowledgeFileRows.tsx'
export {
  KNOWLEDGE_TOOLVIEW_ENTRIES,
  KnowledgeOutlineToolView,
  KnowledgeReadToolView,
  KnowledgeSearchToolView,
  KnowledgeStatusToolView,
  KnowledgeSyncToolView,
} from './knowledge-toolviews.tsx'
export type { KnowledgeToolViewProps } from './knowledge-toolviews.tsx'
export {
  KNOWLEDGE_TOOLVIEW_NS,
  knowledgeToolviewEn,
  knowledgeToolviewZh,
} from './knowledge-toolview-locales.ts'
export type { KnowledgeToolviewKey } from './knowledge-toolview-locales.ts'
export { KnowledgeSettings } from './KnowledgeSettingsLazy.tsx'
export type { KnowledgeSettingsProps } from './KnowledgeSettingsLazy.tsx'
export { NS, en, zh } from './locales.ts'
export type { KnowledgeUiKey } from './locales.ts'
export {
  extractSearchHighlightTokens,
  formatRelevanceBadge,
  formatSearchHitCitation,
  MAX_HIGHLIGHT_TOKENS,
  MAX_RECENT_SEARCH_QUERIES,
  recordRecentSearchQuery,
  tokenizeSearchHighlight,
} from './search-highlight.ts'
export type { SearchHighlightSegment } from './search-highlight.ts'
export { unwrapKnowledgeRemote } from './remote.ts'
export type { KnowledgeEntryInjected, KnowledgeRemoteNamespace, KnowledgeSettingsInjected } from './remote.ts'

/**
 * Mount the `avenloKnowledge` Remote contribution and header status capsule for the lifetime of this plugin fiber.
 * @param ctx - Client application context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => mountKnowledgeUi(ctx, knowledgeRemote), 'avenlo-knowledge: mount remote and UI')
}
