/** Extension registration hub holding optional OCR, CDP browser, grounder, L1, platform, and skill providers. */
import type {
  BrowserLaneProvider,
  DesktopSkillStoreLike,
  L1ConnectorProvider,
  ObservationExtensionRegistry,
  OcrProvider,
  PlatformBackendFactory,
  VisionGrounderProvider,
} from './types.ts'

/** Read-only view and extension registration hub implementing {@link ObservationExtensionRegistry}. */
export class ObservationExtensionHub implements ObservationExtensionRegistry {
  private ocrProvider: OcrProvider | undefined
  private browserLaneProvider: BrowserLaneProvider | undefined
  private visionGrounderProvider: VisionGrounderProvider | undefined
  private readonly l1Connectors: L1ConnectorProvider[] = []
  private readonly platformAdapters = new Map<NodeJS.Platform, PlatformBackendFactory>()
  private skillStore: DesktopSkillStoreLike | undefined

  /**
   * Register the active OCR provider and return an idempotent disposer.
   * @param provider - RAM-only dual-layer OCR provider.
   * @returns Idempotent disposer clearing the provider if still current.
   */
  registerOcrProvider(provider: OcrProvider): () => void {
    this.ocrProvider = provider
    return () => {
      if (this.ocrProvider === provider) this.ocrProvider = undefined
    }
  }

  /**
   * Register the active CDP browser lane provider and return an idempotent disposer.
   * @param provider - CDP browser automation provider.
   * @returns Idempotent disposer clearing the provider if still current.
   */
  registerBrowserLane(provider: BrowserLaneProvider): () => void {
    this.browserLaneProvider = provider
    return () => {
      if (this.browserLaneProvider === provider) this.browserLaneProvider = undefined
    }
  }

  /**
   * Register the active Vision Grounder sidecar provider and return an idempotent disposer.
   * @param provider - Visual grounding provider.
   * @returns Idempotent disposer clearing the provider if still current.
   */
  registerVisionGrounder(provider: VisionGrounderProvider): () => void {
    this.visionGrounderProvider = provider
    return () => {
      if (this.visionGrounderProvider === provider) this.visionGrounderProvider = undefined
    }
  }

  /**
   * Append an L1 structured connector (`wincom` / `win11_mcp`) and return an idempotent disposer.
   * @param connector - Structured connector implementation.
   * @returns Idempotent disposer removing `connector` from the active list.
   */
  registerL1Connector(connector: L1ConnectorProvider): () => void {
    if (!this.l1Connectors.includes(connector)) {
      this.l1Connectors.push(connector)
    }
    return () => {
      const idx = this.l1Connectors.indexOf(connector)
      if (idx >= 0) this.l1Connectors.splice(idx, 1)
    }
  }

  /**
   * Register a platform-specific observation backend factory and return an idempotent disposer.
   * @param platform - Target Node platform identifier.
   * @param factory - Backend factory for `platform`.
   * @returns Idempotent disposer removing `factory` if still active.
   */
  registerPlatformAdapter(platform: NodeJS.Platform, factory: PlatformBackendFactory): () => void {
    this.platformAdapters.set(platform, factory)
    return () => {
      if (this.platformAdapters.get(platform) === factory) {
        this.platformAdapters.delete(platform)
      }
    }
  }

  /**
   * Register the desktop skill recipe store and return an idempotent disposer.
   * @param store - Skill store instance.
   * @returns Idempotent disposer clearing `store` if still active.
   */
  registerSkillStore(store: DesktopSkillStoreLike): () => void {
    this.skillStore = store
    return () => {
      if (this.skillStore === store) this.skillStore = undefined
    }
  }

  /**
   * Return the mounted OCR provider, if any.
   * @returns Active {@link OcrProvider} or `undefined`.
   */
  getOcrProvider(): OcrProvider | undefined {
    return this.ocrProvider
  }

  /**
   * Return the mounted CDP browser lane provider, if any.
   * @returns Active {@link BrowserLaneProvider} or `undefined`.
   */
  getBrowserLane(): BrowserLaneProvider | undefined {
    return this.browserLaneProvider
  }

  /**
   * Return the mounted Vision Grounder provider, if any.
   * @returns Active {@link VisionGrounderProvider} or `undefined`.
   */
  getVisionGrounder(): VisionGrounderProvider | undefined {
    return this.visionGrounderProvider
  }

  /**
   * Return all mounted L1 structured connectors.
   * @returns Read-only array of {@link L1ConnectorProvider} instances.
   */
  getL1Connectors(): readonly L1ConnectorProvider[] {
    return this.l1Connectors
  }

  /**
   * Look up a registered platform backend factory by Node platform identifier.
   * @param platform - Target Node platform.
   * @returns Registered {@link PlatformBackendFactory} or `undefined`.
   */
  getPlatformAdapter(platform: NodeJS.Platform): PlatformBackendFactory | undefined {
    return this.platformAdapters.get(platform)
  }

  /**
   * Return the mounted desktop skill store, if any.
   * @returns Active {@link DesktopSkillStoreLike} or `undefined`.
   */
  getSkillStore(): DesktopSkillStoreLike | undefined {
    return this.skillStore
  }
}
