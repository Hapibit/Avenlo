/** Send a browser file through the official carrier to the selected workspace. */
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { KnowledgeUploadReceipt } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import type { FileUploadProgress, FileUploadService } from '@deepseek-ai/dsh-client-file-upload/client'
import { isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'

/** Raw HTTP POST request shape supported by `FileUploadRuntime.post` and test doubles. */
export interface KnowledgeUploadRequest {
  readonly path: string
  readonly body: Blob
  readonly headers?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: FileUploadProgress) => void
}

/** Raw HTTP response shape returned by `FileUploadRuntime.post`. */
export interface KnowledgeUploadResponse {
  readonly status: number
  readonly body: string
}

/** Upload carrier exposing raw HTTP POST (satisfied at runtime by `FileUploadRuntime` and unit test mocks). */
export interface KnowledgeUploadCarrier {
  post(request: KnowledgeUploadRequest): Promise<KnowledgeUploadResponse>
}

type UploadFileStatus = NonNullable<KnowledgeUploadReceipt['file']>['status']
type RagflowReceiptState = NonNullable<KnowledgeUploadReceipt['ragflow']>['state']

/** Client-visible outcome from an authenticated upload. */
export type WorkspaceUploadResult =
  | { readonly kind: 'saved'; readonly path: string; readonly fileStatus: UploadFileStatus | null; readonly partialOcr?: boolean; readonly bailianEmbeddingFailed?: true; readonly ragflowState?: RagflowReceiptState }
  | { readonly kind: 'rejected'; readonly code: string }

/** Workspace-scoped or standalone library upload action backing the file picker. */
export type UploadWorkspaceFile = (
  workspaceId: WorkspaceView['workspaceId'] | '',
  file: File,
  signal: AbortSignal,
  onProgress?: (progress: FileUploadProgress) => void,
  expected?: { readonly sha256: string; readonly revisionId: string },
  libraryId?: string,
) => Promise<WorkspaceUploadResult>

function isFileStatus(value: unknown): value is UploadFileStatus {
  return value === 'indexed' || value === 'ocr_required' || value === 'unsupported' || value === 'oversize' || value === 'error'
    || value === 'pending' || value === 'processing' || value === 'cancelled'
}

function isRagflowReceiptState(value: unknown): value is RagflowReceiptState {
  return value === 'submitted' || value === 'upload_failed' || value === 'parse_not_started' || value === 'name_conflict'
}

function parseReceipt(body: string, expectedSize: number): WorkspaceUploadResult {
  const reply: unknown = JSON.parse(body)
  if (isPlainRecord(reply)) {
    if (reply.ok === false && isPlainRecord(reply.error) && typeof reply.error.code === 'string') {
      return { kind: 'rejected', code: reply.error.code }
    }
    if (reply.ok === true && isPlainRecord(reply.value)) {
      const { path, size, file, bailianEmbeddingFailed, ragflow } = reply.value
      if (typeof path === 'string' && path !== '' && size === expectedSize && size > 0) {
        if (ragflow !== undefined) {
          if (!isPlainRecord(ragflow) || !isRagflowReceiptState(ragflow.state)) {
            throw new Error('Invalid RAGFlow upload state')
          }
          const ragflowState = ragflow.state
          if (file === null) return { kind: 'saved', path, fileStatus: null, ragflowState }
          if (isPlainRecord(file) && (file.path === path || file.path === path.split('/').at(-1)) && isFileStatus(file.status)) {
            return { kind: 'saved', path, fileStatus: file.status, ragflowState }
          }
          throw new Error('Invalid workspace knowledge upload response')
        }
        if (file === null) return { kind: 'saved', path, fileStatus: null }
        if (isPlainRecord(file) && file.path === path && isFileStatus(file.status)) {
          return {
            kind: 'saved', path, fileStatus: file.status,
            ...(Array.isArray(file.blankPages) && file.blankPages.length > 0 ? { partialOcr: true } : {}),
            ...(bailianEmbeddingFailed === true ? { bailianEmbeddingFailed: true } : {}),
          }
        }
      }
    }
  }
  throw new Error('Invalid workspace knowledge upload response')
}

/**
 * Bind the workspace upload action to the current Client's authenticated binary carrier.
 * @param carrier - Client file upload service.
 * @returns Workspace-scoped action. Throws if the Host did not confirm the outcome.
 */
export function createWorkspaceUpload(carrier: FileUploadService | KnowledgeUploadCarrier): UploadWorkspaceFile {
  return async (workspaceId, file, signal, onProgress, expected, libraryId) => {
    const params = new URLSearchParams()
    if (workspaceId !== '') params.set('workspaceId', workspaceId)
    if (libraryId !== undefined && libraryId !== '') params.set('libraryId', libraryId)
    params.set('name', file.name)
    if (expected !== undefined) {
      params.set('expectedSha256', expected.sha256)
      params.set('expectedRevisionId', expected.revisionId)
    }
    const path = `api/avenlo/knowledge/upload?${params.toString()}`
    const headers = { 'content-type': 'application/octet-stream' }
    let response: KnowledgeUploadResponse
    if ('post' in carrier && typeof carrier.post === 'function') {
      response = await carrier.post({
        path,
        body: file,
        headers,
        signal,
        ...(onProgress === undefined ? {} : { onProgress }),
      })
    } else {
      const fetched = await fetch(path, {
        method: 'POST',
        body: file,
        headers,
        credentials: 'same-origin',
        redirect: 'error',
        signal,
      })
      response = { status: fetched.status, body: await fetched.text() }
    }
    switch (response.status) {
      case 200: return parseReceipt(response.body, file.size)
      case 400:
      case 415: return { kind: 'rejected', code: 'knowledge/request-rejected' }
      case 401:
      case 403: return { kind: 'rejected', code: 'knowledge/access-denied' }
      case 409: return { kind: 'rejected', code: 'knowledge/version-conflict' }
      case 413: return { kind: 'rejected', code: 'knowledge/file-too-large' }
      default: throw new Error(`Workspace knowledge upload returned HTTP ${response.status}`)
    }
  }
}
