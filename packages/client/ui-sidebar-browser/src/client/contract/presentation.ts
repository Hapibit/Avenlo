import type { BrowserTarget } from './navigation.ts'

/** The presentation face is separate from page navigation and terminal disposal. */
export interface BrowserPresentation {
  /**
   * Attach the page inside a committed content container.
   * @param viewportId - content element id; its DOM ancestors must remain connected for page retention.
   * @returns ends physical attachment, without disposing the navigation model; a later mount may reload the page.
   */
  mount(viewportId: string): () => void
}

/** Prepared iframe address and its event generation. */
export interface IframeDocument {
  readonly target: BrowserTarget
  readonly revision: number
  readonly sandboxed: boolean
}

/** Iframe presentation operations used by the navigation provider. */
export interface IframeSurface {
  /** @param value - prepared document retained before or after attachment. */
  show(value: IframeDocument): void
  /** Release the presentation owned by this provider. */
  dispose(): void
}
