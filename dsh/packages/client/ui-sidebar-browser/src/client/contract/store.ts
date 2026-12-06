/** Persisted Browser snapshots and their writer, shared by the Controller and slots. */
import type { EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { BrowserTabState } from './navigation.ts'

/** All Browser tabs in one Session-scoped store. */
export interface BrowserState {
  byTab: Record<TabId, BrowserTabState>
}

/** Mutation signatures supplied by the Browser store registration. */
export type BrowserActions = {
  replace: (draft: BrowserState, tabId: TabId, state: BrowserTabState) => void
  forget: (draft: BrowserState, tabId: TabId) => void
}

/** Browser store handle shared by body and title registrations. */
export type BrowserStore = EngineStoreHandle<BrowserState, BrowserActions>
