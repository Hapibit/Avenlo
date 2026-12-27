/**
 * Disjoint provider contracts for dual-layer local OCR, CDP browser lane,
 * vision grounding sidecar, and L1 OS/office connectors in `@deepseek-ai/dsh-avenlo-observation`.
 * @module @deepseek-ai/dsh-avenlo-observation/src/types-extensions
 */

/** Local OCR engine backend identifiers. */
export type OcrEngineKind = 'windows_media_ocr' | 'paddle_ocr_v5_onnx'

/** Single recognized OCR text line with bounding box in screenshot/window coordinates. */
export interface OcrTextLine {
  /** Synthetic OCR node identifier (`'ocr_1'`, `'ocr_2'`, ...). */
  readonly id: string
  /** Sanitized recognized text string. */
  readonly text: string
  /** Bounding box in pixels. */
  readonly bounds: {
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
  }
  /** Center point in pixels. */
  readonly center: {
    readonly x: number
    readonly y: number
  }
  /** Optional recognizer confidence score in `[0..1]`. */
  readonly confidence?: number
  /** OCR engine that produced this line. */
  readonly engine: OcrEngineKind
}

/** Result returned by {@link OcrProvider.recognizePng}. */
export type DualLayerOcrResult =
  | {
    /** `true` when an OCR layer ran and produced valid output. */
    readonly ok: true
    /** Engine that satisfied the recognition request. */
    readonly engine: OcrEngineKind
    /** Elapsed recognition wall-clock time in milliseconds. */
    readonly elapsedMs: number
    /** Full recognized text joined across lines. */
    readonly fullText: string
    /** Individual recognized lines with bounding geometry. */
    readonly lines: readonly OcrTextLine[]
  }
  | {
    /** `false` when no OCR layer produced valid output. */
    readonly ok: false
    /** Elapsed recognition wall-clock time in milliseconds. */
    readonly elapsedMs: number
    /** Empty recognized text on failure. */
    readonly fullText: string
    /** Empty recognized line list on failure. */
    readonly lines: readonly OcrTextLine[]
    /** Diagnostic reason when `ok` is `false`. */
    readonly reason: string
  }

/** Pluggable dual-layer local OCR provider mounted via {@link ObservationExtensionRegistry}. */
export interface OcrProvider {
  readonly id: string
  recognizePng(pngBytes: Uint8Array, signal: AbortSignal): Promise<DualLayerOcrResult>
  dispose?(): void
}

/** Request dispatched to the CDP browser lane. */
export interface BrowserLaneRequest {
  readonly toolName:
    | 'page'
    | 'get_browser_state'
    | 'browser_prepare'
    | 'browser_navigate'
    | 'browser_click'
    | 'browser_type'
    | 'browser_dialog'
    | 'browser_set_input_files'
    | 'browser_download'
    | 'browser_pointer'
  readonly args: Readonly<Record<string, unknown>>
  readonly sessionId?: string
  readonly profileAttachConfirmed?: boolean
}

/** Structured response emitted by {@link BrowserLaneProvider.execute}. */
export type BrowserLaneResult =
  | {
    readonly ok: true
    readonly text?: string
    readonly data?: Readonly<Record<string, unknown>>
  }
  | {
    readonly ok: false
    readonly error: string
    readonly text?: string
    readonly data?: Readonly<Record<string, unknown>>
    readonly requiresProfileConsent?: boolean
  }

/** Pluggable CDP browser-lane provider mounted via {@link ObservationExtensionRegistry}. */
export interface BrowserLaneProvider {
  readonly id: string
  execute(request: BrowserLaneRequest, signal: AbortSignal): Promise<BrowserLaneResult>
  /**
   * Pure synchronous zero-modal check returning `true` when `sessionId` already holds
   * an R2-confirmed CDP profile attachment for the current `controlGeneration`.
   */
  isProfileConfirmed?(sessionId?: string): boolean
  dispose?(): void
}

/** Request sent to a Vision Grounder sidecar to locate an element inside a cropped RAM PNG. */
export interface VisionGrounderRequest {
  readonly pngBytes: Uint8Array
  readonly instruction: string
  readonly fromZoom?: {
    readonly x: number
    readonly y: number
    readonly w: number
    readonly h: number
  }
}

/** Coordinate localization result returned by {@link VisionGrounderProvider.locate}. */
export type VisionGrounderResult =
  | {
    readonly ok: true
    readonly x: number
    readonly y: number
    readonly confidence?: number
    readonly fromZoom?: {
      readonly x: number
      readonly y: number
      readonly w: number
      readonly h: number
    }
  }
  | {
    readonly ok: false
    readonly reason: string
  }

/** Pluggable Vision Grounder sidecar mounted via {@link ObservationExtensionRegistry}. */
export interface VisionGrounderProvider {
  readonly id: string
  isConfigured(): boolean
  locate(request: VisionGrounderRequest, signal: AbortSignal): Promise<VisionGrounderResult>
}

/** Structured L1 connector operation targeting WinCOM or Windows 11 MCP before GUI fallback. */
export interface L1ConnectorAction {
  readonly connector: 'wincom' | 'win11_mcp'
  readonly operation: string
  readonly target?: string
  readonly params: Readonly<Record<string, unknown>>
}

/** Result returned by {@link L1ConnectorProvider.execute}. */
export type L1ConnectorResult =
  | {
    readonly ok: true
    readonly handled: true
    readonly data?: Readonly<Record<string, unknown>>
  }
  | {
    readonly ok: false
    readonly handled: boolean
    readonly data?: Readonly<Record<string, unknown>>
    readonly error: string
  }

/** Pluggable L1 OS/office connector mounted via {@link ObservationExtensionRegistry}. */
export interface L1ConnectorProvider {
  readonly id: string
  supports(action: L1ConnectorAction): boolean
  execute(action: L1ConnectorAction, signal: AbortSignal): Promise<L1ConnectorResult>
  dispose?(): void
}
