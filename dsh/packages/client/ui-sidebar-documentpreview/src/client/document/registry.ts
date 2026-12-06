/** File-extension preview registrations; component dispatch belongs to the keyed document slot. */
import { notifySubscribers } from '@deepseek-ai/dsh-client-store'
import type { DocumentPreviewDefinition, RenderPdfOriginalPage } from '../contract/document.ts'
import { matchingDocumentPreviews, normalizeSuffix } from '../contract/selection.ts'

export type { DocumentLoadMode, DocumentPreviewDefinition } from '../contract/document.ts'
export { binaryDocumentPath, matchingDocumentPreviews } from '../contract/selection.ts'

/** Observable registry of all live implementations, including lower-priority alternatives. */
export class DocumentPreviewRegistry {
  /** Render a verified PDF's physical page without registering a filesystem tab. */
  readonly renderPdfOriginalPage?: RenderPdfOriginalPage

  /** @param renderPdf - optional renderer for callers supplying complete PDF bytes. */
  constructor(renderPdf?: RenderPdfOriginalPage) {
    if (renderPdf !== undefined) this.renderPdfOriginalPage = renderPdf
  }

  private readonly registered = new Map<string, DocumentPreviewDefinition>()
  private readonly listeners = new Set<() => void>()
  private snapshot: readonly DocumentPreviewDefinition[] = []

  /**
   * Read the current registrations.
   * @returns the same snapshot until a registration changes.
   */
  readonly getSnapshot = (): readonly DocumentPreviewDefinition[] => this.snapshot

  /**
   * Observe registration changes.
   * @param listener - registration-change observer.
   * @returns its disposer.
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Register metadata separately from the matching keyed slot component.
   * @param definition - unique implementation and recognized suffixes; every
   * `binaryExtensions` entry must appear in `extensions`.
   * @returns an idempotent disposer; duplicate live implementation names and
   * binary suffixes outside `extensions` throw.
   */
  register(definition: DocumentPreviewDefinition): () => void {
    if (this.registered.has(definition.id)) {
      throw new Error(`documentPreviews: duplicate implementation "${definition.id}"`)
    }
    const declared = new Set(definition.extensions.map(normalizeSuffix))
    for (const extension of definition.binaryExtensions ?? []) {
      if (!declared.has(normalizeSuffix(extension))) {
        throw new Error(`documentPreviews: "${definition.id}" declares binary suffix "${extension}" outside its extensions`)
      }
    }
    this.registered.set(definition.id, definition)
    this.publish()
    let active = true
    return () => {
      if (!active) return
      active = false
      this.registered.delete(definition.id)
      this.publish()
    }
  }

  /**
   * List every matching implementation in automatic-selection order.
   * @param path - decoded file path; matching never resolves filesystem access.
   * @returns extension band first, then longest suffix, then registration order.
   */
  candidates(path: string): readonly DocumentPreviewDefinition[] {
    return matchingDocumentPreviews(this.snapshot, path)
  }

  private publish(): void {
    this.snapshot = [...this.registered.values()]
    notifySubscribers(this.listeners, '[document-previews] registry')
  }
}
