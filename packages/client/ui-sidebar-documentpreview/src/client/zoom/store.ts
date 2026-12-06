/** Tab-local zoom preferences for renderers without additional view state. */
import { defineStore } from '@deepseek-ai/dsh-client-store'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { ZoomState, ZoomStore } from '../contract/zoom.ts'
import { FIT_WIDTH, type ZoomPreference } from './types.ts'

export type { ZoomInjected, ZoomState, ZoomStore } from '../contract/zoom.ts'

/**
 * Create tab-local zoom state for a document renderer registration.
 * @returns a store declaration retaining zoom until its tab closes.
 */
export function createZoomStore(): ZoomStore {
  return defineStore({
    init: (): ZoomState => ({ byTab: {} }),
    actions: {
      zoom: (draft, tabId: TabId, preference: ZoomPreference) => { draft.byTab[tabId] = preference },
      forget: (draft, tabId: TabId) => {
        const { [tabId]: _closed, ...remaining } = draft.byTab
        draft.byTab = remaining
      },
    },
  })
}

/** Default zoom value for a tab without retained state. */
export const DEFAULT_ZOOM = FIT_WIDTH
