import { createHash } from 'node:crypto'
import { lstat, unlink } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { WorkspaceKnowledgeAccess } from '../access.ts'
import type { KnowledgeSearchOptions, KnowledgeSyncOptions } from '../store.ts'
import type {
  KnowledgeFileDetail, KnowledgeFileFormat, KnowledgeFilePage, KnowledgeSearchResponse, KnowledgeStatus,
  KnowledgeSyncSummary, KnowledgeUploadReceipt, RagflowKnowledgeReadResult, RagflowKnowledgeStatus, RagflowSource,
} from '../types.ts'
import {
  assertKnowledgeUploadName,
  KNOWLEDGE_ORIGINAL_DIRECTORY,
  KnowledgeUploadError,
  publishKnowledgeOriginal,
} from '../upload.ts'
import type { WorkspaceKnowledgeUpload } from '../upload.ts'
import type { RagflowApi, RagflowChunk, RagflowDataset, RagflowDocument } from './api.ts'
import { withRagflowLock } from './connection.ts'

const SNAPSHOT_PAGE_SIZE = 100
const STATUS_POLL_MS = 5_000
const EXCERPT_CHARS = 800

const formats = new Map<string, KnowledgeFileFormat>([
  ['.pdf', 'pdf'], ['.docx', 'docx'], ['.doc', 'docx'], ['.pptx', 'pptx'], ['.ppt', 'pptx'],
  ['.xlsx', 'xlsx'], ['.xls', 'xlsx'], ['.csv', 'csv'], ['.tsv', 'tsv'],
  ['.txt', 'text'], ['.md', 'text'], ['.markdown', 'text'], ['.html', 'text'], ['.htm', 'text'],
  ['.json', 'text'], ['.xml', 'text'], ['.eml', 'text'], ['.epub', 'text'],
  ['.png', 'text'], ['.jpg', 'text'], ['.jpeg', 'text'], ['.tiff', 'text'], ['.webp', 'text'],
])

/** Raised when a workspace's RAGFlow dataset is unconfigured, unbound, or unreachable. */
export class RagflowWorkspaceUnavailable extends Error {
  /** Diagnostic RAGFlow status attached to this unavailability error. */
  readonly status: RagflowKnowledgeStatus

  constructor(status: RagflowKnowledgeStatus) {
    super(status.message)
    this.status = status
  }
}

/** Verified external RAGFlow client and private dataset bound to one workspace. */
export interface RagflowWorkspaceConnection {
  readonly endpoint: string
  readonly api: RagflowApi
  readonly dataset: RagflowDataset
  readonly validate: () => void
}

function fileDetail(document: RagflowDocument): KnowledgeFileDetail {
  const status: KnowledgeFileDetail['status'] = ({
    unstarted: 'pending',
    queued: 'processing',
    running: 'processing',
    done: document.chunkCount > 0 ? 'indexed' : 'error',
    cancelled: 'cancelled',
    failed: 'error',
  } as const)[document.status]
  const diagnostic = document.status === 'done' && document.chunkCount === 0
    ? 'RAGFlow 已结束解析，未生成可检索的分块。'
    : document.status === 'failed' ? 'RAGFlow 解析失败。请在 RAGFlow 检查文件和解析配置。' : undefined
  return {
    path: document.name, ragflowDocumentId: document.id, format: formats.get(extname(document.name).toLowerCase()) ?? 'text',
    size: document.size ?? 0, status, chunkCount: document.chunkCount,
    ...(diagnostic === undefined ? {} : { diagnostic }),
  }
}

function embeddingProvider(model: string | undefined): NonNullable<RagflowKnowledgeStatus['embeddingProvider']> {
  if (model === undefined) return 'unknown'
  const provider = model.split('@').at(-1)?.toLowerCase()
  if (provider === 'tongyi-qianwen') return 'bailian'
  return model.includes('@') ? 'other' : 'unknown'
}

function sourceId(chunk: RagflowChunk): RagflowSource {
  return { provider: 'ragflow', documentId: chunk.documentId, chunkId: chunk.id }
}

function pdfLocation(format: KnowledgeFileFormat, positions: RagflowChunk['positions']): { page?: number; endPage?: number } {
  if (format !== 'pdf' || positions === undefined || positions.length === 0) return {}
  let firstPage = Infinity
  let lastPage = 0
  for (const [page, ...coordinates] of positions) {
    if (page === undefined || page < 1 || !Number.isSafeInteger(page) || coordinates.length !== 4) return {}
    firstPage = Math.min(firstPage, page)
    lastPage = Math.max(lastPage, page)
  }
  return { page: firstPage, ...(lastPage === firstPage ? {} : { endPage: lastPage }) }
}

async function depthLimitedSnapshot(connection: RagflowWorkspaceConnection, signal?: AbortSignal) {
  const { api, dataset } = connection
  const [listed, parsed] = await Promise.all([
    api.pageDocuments(dataset.id, 1, SNAPSHOT_PAGE_SIZE, signal),
    api.pageDocuments(dataset.id, 1, 1, signal, { status: 'done' }),
  ])
  return { listed, parsedCount: parsed.total }
}

/** Workspace projection over a single private dataset. It never crawls the workspace folder. */
export class RagflowWorkspaceStore implements WorkspaceKnowledgeAccess {
  private lastSyncedAt: string | null = null
  private readonly storeLifetime = new AbortController()

  constructor(
    private readonly workspaceRoot: string,
    private readonly workspaceHash: string,
    private readonly connect: (signal?: AbortSignal) => Promise<RagflowWorkspaceConnection>,
    private readonly maxFileBytes: number,
  ) {}

  async status(signal?: AbortSignal): Promise<KnowledgeStatus> {
    const { workspaceRoot, workspaceHash, lastSyncedAt } = this
    const base = { workspaceRoot, workspaceHash, lastSyncedAt, ocrRequiredFiles: [], skippedLargeFiles: 0 }
    let datasetId: string | undefined
    try {
      const connection = await this.connect(signal)
      const { dataset } = connection
      datasetId = dataset.id
      const { listed, parsedCount } = await depthLimitedSnapshot(connection, signal)
      connection.validate()
      signal?.throwIfAborted()
      const files = listed.items.map(fileDetail)
      const embeddingModel = dataset.embeddingModel
      const fileRevision = createHash('sha256')
        .update(JSON.stringify(listed.items.map(item => [item.id, item.name, item.status, item.chunkCount])))
        .digest('hex')
      return {
        ...base,
        ragflow: {
          state: 'ready', datasetId, documentCount: listed.total, parsedDocumentCount: parsedCount,
          inspectedFileCount: files.length, fileRevision, embeddingProvider: embeddingProvider(embeddingModel),
          ...(embeddingModel === undefined ? {} : { embeddingModel }),
        },
        indexedFileCount: files.filter(file => file.status === 'indexed').length,
        indexedFiles: files.filter(file => file.status === 'indexed').slice(0, 12),
        errorFiles: files.flatMap(file => file.status === 'error' && file.diagnostic !== undefined
          ? [{ path: file.path, diagnostic: file.diagnostic }] : []),
        totalChunks: dataset.chunkCount ?? files.reduce((total, file) => total + file.chunkCount, 0),
      }
    } catch (error) {
      signal?.throwIfAborted()
      return {
        ...base, indexedFileCount: 0, totalChunks: 0, errorFiles: [],
        ragflow: error instanceof RagflowWorkspaceUnavailable ? error.status : {
          state: 'unavailable', message: '无法获取 RAGFlow 资料状态，请检查服务与数据集。',
          ...(datasetId === undefined ? {} : { datasetId }),
        },
      }
    }
  }

  async * watchStatus(signal: AbortSignal): AsyncIterable<KnowledgeStatus> {
    const combined = AbortSignal.any([signal, this.storeLifetime.signal])
    const isAborted = (): boolean => combined.aborted
    let previous: string | undefined
    while (!isAborted()) {
      let status: KnowledgeStatus
      try {
        status = await this.status(combined)
      } catch (error: unknown) {
        if (isAborted()) return
        throw error
      }
      if (isAborted()) return
      const current = JSON.stringify(status)
      if (current !== previous) {
        previous = current
        yield status
      }
      await wait(STATUS_POLL_MS, undefined, { signal: combined }).catch((error: unknown) => {
        if (!isAborted()) throw error
      })
    }
  }

  async sync(options: KnowledgeSyncOptions = {}): Promise<KnowledgeSyncSummary> {
    const { paths, signal, validateWorkspace } = options
    if (paths?.length) throw new Error('knowledge: RAGFlow 同步仅刷新已入库资料，请在设置中逐个上传文件。')
    await validateWorkspace?.()
    const current = await this.status(signal)
    await validateWorkspace?.()
    const syncedAt = new Date().toISOString()
    if (current.ragflow?.state === 'ready') this.lastSyncedAt = syncedAt
    return {
      workspaceRoot: this.workspaceRoot, workspaceHash: this.workspaceHash, syncedAt,
      ...(current.ragflow === undefined ? {} : { ragflow: current.ragflow }),
      added: [], updated: [], removed: [], unchangedCount: 0, ocrRequired: [], errors: current.errorFiles,
      skippedLargeFiles: 0, indexedFileCount: current.indexedFileCount, totalChunks: current.totalChunks,
    }
  }

  async files(offset: number, limit: number, signal?: AbortSignal): Promise<KnowledgeFilePage> {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('knowledge: 文件分页范围无效。')
    }
    const { dataset, api, validate } = await this.connect(signal)
    const page = Math.floor(offset / limit) + 1
    const withinPage = offset % limit
    const first = await api.pageDocuments(dataset.id, page, limit, signal)
    validate()
    const items = first.items.slice(withinPage)
    if (withinPage > 0 && offset + items.length < first.total) {
      const second = await api.pageDocuments(dataset.id, page + 1, limit, signal)
      validate()
      items.push(...second.items.slice(0, limit - items.length))
    }
    return { offset, total: first.total, undocumentedOversizedCount: 0, items: items.map(fileDetail) }
  }

  async search(query: string, options: KnowledgeSearchOptions = {}): Promise<KnowledgeSearchResponse> {
    if (options.pathPrefix !== undefined) throw new Error('knowledge: RAGFlow 检索范围由当前工作区数据集决定。')
    const text = query.trim()
    if (text.length === 0 || text.length > 256) throw new Error('knowledge: 检索词须为 1–256 个字符。')
    const topK = options.topK ?? 6
    if (!Number.isSafeInteger(topK) || topK < 1 || topK > 20) throw new Error('knowledge: top_k 须为 1–20 的整数。')
    let formatSet: ReadonlySet<KnowledgeFileFormat> | undefined
    if (options.formats !== undefined) {
      const validFormats = new Set<KnowledgeFileFormat>(['pdf', 'docx', 'pptx', 'xlsx', 'csv', 'tsv', 'text'])
      for (const fmt of options.formats) {
        if (!validFormats.has(fmt)) throw new Error('knowledge: 文档格式过滤包含不支持的类型。')
      }
      formatSet = new Set(options.formats)
    }
    const { signal, validateWorkspace } = options
    await validateWorkspace?.()
    const { dataset, api, validate } = await this.connect(signal)
    await validateWorkspace?.()
    validate()
    if (formatSet?.size === 0) {
      return { workspaceRoot: this.workspaceRoot, autoSynced: false, totalHits: 0, hits: [] }
    }
    const retrieveSize = formatSet === undefined ? topK : Math.min(30, topK * 4)
    const chunks = await api.retrieve(dataset.id, text, retrieveSize, undefined, signal)
    await validateWorkspace?.()
    validate()
    const matched = chunks.flatMap((chunk) => {
      if (chunk.datasetId !== dataset.id || !chunk.content.trim() || !chunk.documentName) return []
      const name = chunk.documentName
      const format = formats.get(extname(name).toLowerCase()) ?? 'text'
      if (formatSet !== undefined && !formatSet.has(format)) return []
      return [{
        path: name, format, ...pdfLocation(format, chunk.positions),
        source: sourceId(chunk), snippet: chunk.content.slice(0, EXCERPT_CHARS), score: chunk.similarity ?? 0,
      }]
    })
    const hits = formatSet === undefined ? matched : matched.slice(0, topK)
    return { workspaceRoot: this.workspaceRoot, autoSynced: false, totalHits: matched.length, hits }
  }

  async readCitation(
    source: RagflowSource, signal: AbortSignal, validate: () => Promise<void>,
  ): Promise<RagflowKnowledgeReadResult> {
    await validate()
    const { dataset, api, validate: validateBinding } = await this.connect(signal)
    await validate()
    validateBinding()
    const result = await api.pageDocuments(dataset.id, 1, 1, signal, { id: source.documentId })
    const document = result.items.find(item => item.id === source.documentId && item.datasetId === dataset.id)
    if (document?.status !== 'done') throw new Error('knowledge: 引用文件已移除或还未解析，请重新检索。')
    await validate()
    validateBinding()
    const chunk = await api.getChunk(dataset.id, document.id, source.chunkId, signal)
    await validate()
    validateBinding()
    if (chunk.id !== source.chunkId || chunk.datasetId !== dataset.id || chunk.documentId !== document.id) {
      throw new Error('knowledge: RAGFlow 返回的分块与引用不一致。')
    }
    const format = formats.get(extname(document.name).toLowerCase()) ?? 'text'
    return { path: document.name, source, format, ...pdfLocation(format, chunk.positions), content: chunk.content }
  }

  async importOriginal(upload: WorkspaceKnowledgeUpload): Promise<KnowledgeUploadReceipt> {
    const { name, signal, validateWorkspace } = upload
    assertKnowledgeUploadName(name)
    if (!formats.has(extname(name).toLowerCase())) {
      throw new KnowledgeUploadError('knowledge/unsupported-format', '请选择可由工作区 RAGFlow 解析的文件。')
    }
    await validateWorkspace()
    let connection: RagflowWorkspaceConnection
    try {
      connection = await this.connect(signal)
    } catch (error) {
      if (!(error instanceof RagflowWorkspaceUnavailable)) throw error
      throw new KnowledgeUploadError('knowledge/ragflow-unavailable', error.message)
    }
    const { endpoint, dataset: { id: datasetId } } = connection
    return withRagflowLock(endpoint, `upload:\n${datasetId}\n${name.toLowerCase()}`, signal, async () => {
      connection.validate()
      const buffers: Uint8Array[] = []
      let totalBytes = 0
      const body = upload.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, stream) => {
          totalBytes += chunk.byteLength
          if (totalBytes <= this.maxFileBytes) buffers.push(Buffer.from(chunk))
          stream.enqueue(chunk)
        },
      }), { signal }) ?? null
      const localTarget = join(this.workspaceRoot, KNOWLEDGE_ORIGINAL_DIRECTORY, name)
      const existedBefore = await lstat(localTarget).then(() => true, () => false)
      const { path, size, sha256 } = await publishKnowledgeOriginal(this.workspaceRoot, this.maxFileBytes, { ...upload, body })
        .finally(() => {
          if (body !== null && !body.locked) void body.cancel().catch(() => undefined)
        })
      const rollbackCreatedOriginal = async (): Promise<void> => {
        if (existedBefore) return
        await unlink(join(this.workspaceRoot, path)).catch((unlinkError: unknown) => {
          if ((unlinkError as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return
          upload.reportIncomplete(unlinkError)
        })
      }
      const receipt = { path, size }
      let document: RagflowDocument | undefined
      try {
        await validateWorkspace()
        connection.validate()
        const { api, validate: validateBinding } = await this.connect(signal)
        await validateWorkspace()
        validateBinding()
        connection.validate()
        const sameName = await api.pageDocuments(datasetId, 1, 2, signal, { name })
        validateBinding()
        if (sameName.total > 1) {
          await rollbackCreatedOriginal()
          return { ...receipt, file: null, ragflow: { state: 'name_conflict', message: '数据集中存在多个同名文件，请处理后重试。' } }
        }
        const existing = sameName.items[0]
        if (existing !== undefined) {
          const sameSize = existing.size === undefined || existing.size === size
          const original = sameSize ? await api.downloadDocument(datasetId, existing.id, this.maxFileBytes, signal) : undefined
          if (original === undefined || createHash('sha256').update(original).digest('hex') !== sha256) {
            await rollbackCreatedOriginal()
            return { ...receipt, file: null, ragflow: { state: 'name_conflict', message: 'RAGFlow 已有内容不同的同名文件，请改名上传。' } }
          }
          document = existing
        } else {
          await validateWorkspace()
          validateBinding()
          document = await api.uploadDocument(datasetId, name, Buffer.concat(buffers, size), signal)
        }
        if (document.datasetId !== datasetId || document.name !== name) throw new Error('knowledge: 文件与提交目标不一致。')
        await validateWorkspace()
        validateBinding()
        const retry = existing !== undefined && (document.status === 'failed' || document.status === 'cancelled')
        if (document.status === 'unstarted' || retry) {
          await api.parseDocuments(datasetId, [document.id], signal)
          validateBinding()
          return {
            ...receipt, file: fileDetail({ ...document, status: 'queued' }),
            ragflow: { state: 'submitted', documentId: document.id },
          }
        }
        return { ...receipt, file: fileDetail(document), ragflow: { state: 'submitted', documentId: document.id } }
      } catch (error) {
        signal.throwIfAborted()
        upload.reportIncomplete(error)
        return document === undefined
          ? { ...receipt, file: null, ragflow: { state: 'upload_failed', message: '原件已保存。RAGFlow 上传未获确认，可重试同一个文件。' } }
          : {
            ...receipt,
            file: fileDetail(document),
            ragflow: {
              state: 'parse_not_started',
              documentId: document.id,
              message: '原件已上传。RAGFlow 解析未获确认，可重试同一个文件。',
            },
          }
      }
    })
  }

  close(): void {
    this.storeLifetime.abort()
  }
}
