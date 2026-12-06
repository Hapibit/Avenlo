import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { FileUploadValue } from '../types.ts'

/** Browser request body accepted by the background file-upload service. */
export type FileUploadBody = Blob | ReadableStream<Uint8Array>

/** Monotone byte progress reported while a browser body is consumed. */
export interface FileUploadProgress {
  readonly loaded: number
  readonly total?: number
}

/** Binary request for a document-relative, application-owned Host route. */
export interface FileUploadRequest {
  readonly path: string
  readonly body: FileUploadBody
  readonly headers?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: FileUploadProgress) => void
}

/** HTTP result returned by the Host route that owns the uploaded body. */
export interface FileUploadResponse {
  readonly status: number
  readonly body: string
}

/** Browser service for background uploads to the current Host. */
export interface FileUploadService {
  /**
   * Send a body to an application-owned route using the current page transport.
   * @param request - Document-relative route, bytes and optional progress or cancellation.
   * @returns HTTP status and body from that route.
   */
  post(request: FileUploadRequest): Promise<FileUploadResponse>

  /**
   * Store one file for a Session. Blob and stream bodies use
   * the background carrier; exact bytes use Remote.
   * @param sessionId - Session that owns the staged receipt.
   * @param data - browser Blob, exact bytes, or a one-shot byte stream.
   * @param name - optional display name.
   * @param signal - optional cancellation for the active upload.
   * @param onProgress - optional byte-progress observer for background bodies.
   * @returns the staged receipt and durable file reference, or a business error.
   */
  upload(
    sessionId: SessionId,
    data: Blob | Uint8Array | ReadableStream<Uint8Array>,
    name?: string,
    signal?: AbortSignal,
    onProgress?: (progress: FileUploadProgress) => void,
  ): Promise<RemoteResult<FileUploadValue>>
}
