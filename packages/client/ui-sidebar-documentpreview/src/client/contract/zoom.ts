import type { ComponentType, ReactNode, RefCallback } from 'react'
import type { EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'

/** Automatic fit or an explicit actual-size scale selected by the reader. */
export type ZoomPreference =
  | { readonly kind: 'fit-width' }
  | { readonly kind: 'fixed'; readonly scale: number }

/** Localized copy consumed by the framework-free zoom controls. */
export interface ZoomLabels {
  readonly controls: string
  readonly menu: string
  readonly out: string
  readonly into: string
  readonly fitWidth: string
  readonly value: (percent: number) => string
}

/** Shared viewport inputs for renderer-owned content and tab state. */
export interface ZoomViewportProps {
  readonly preference: ZoomPreference
  readonly intrinsicWidth: number | undefined
  readonly horizontalInset?: number
  readonly labels: ZoomLabels
  readonly signal: AbortSignal
  readonly scrollportRef: RefCallback<HTMLElement>
  readonly onPreference: (preference: ZoomPreference) => void
  /** Resolved scale after a gesture settles or fit-width measurement changes. */
  readonly onRenderZoom?: (zoom: number) => void
  readonly children: ReactNode
}

/** Main-bundle viewport and its surface class, supplied to zoomable renderers. */
export interface ZoomPresentation {
  readonly ZoomViewport: ComponentType<ZoomViewportProps>
  readonly zoomSurfaceClass: string
}

/** Tab-lifetime callback supplied by a zoomable renderer registration. */
export interface ZoomInjected {
  /**
   * Retain viewing preferences until the tab record ends.
   * @param tabId - owning tab.
   * @param signal - tab-record lifetime, independent of body visibility.
   */
  readonly retainTab: (tabId: TabId, signal: AbortSignal) => void
}

/** Zoom state isolated by the owning tab record. */
export interface ZoomState {
  byTab: Record<TabId, ZoomPreference>
}

type ZoomActions = {
  zoom: (draft: ZoomState, tabId: TabId, preference: ZoomPreference) => void
  forget: (draft: ZoomState, tabId: TabId) => void
}

/** Zoom-only store supplied to image preview registrations. */
export type ZoomStore = EngineStoreHandle<ZoomState, ZoomActions>
