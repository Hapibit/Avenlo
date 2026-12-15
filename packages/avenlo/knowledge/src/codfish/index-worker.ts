/** Resident Node worker for unified `node:sqlite` Codfish and RAGLite index operations. */

import { type MessagePort, parentPort, workerData } from 'node:worker_threads'
import {
  closeRagliteDatabases,
  executeRagliteCheckRevision,
  executeRagliteNeighbors,
  executeRagliteReadChunks,
  executeRagliteReadSlice,
  executeRagliteRemove,
  executeRagliteReplace,
  executeRagliteSearch,
} from '../raglite/sqlite-index.ts'
import {
  closeCodfishDatabases,
  CodfishIndexIdentityError,
  pathsMissingEmbeddings,
  PUBLICATION_WORKER_PURPOSE,
  readCommittedSnapshotWorker,
  searchCodfishIndex,
  type SqliteWorkerReplyMessage,
  type SqliteWorkerTaskPayload,
  WorkerTaskAbortedError,
  writeWorkspaceSnapshot,
} from './index.ts'

function isWorkerBoot(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'purpose' in value && value.purpose === PUBLICATION_WORKER_PURPOSE
}

type TaskEnvelope = { readonly id: number } & SqliteWorkerTaskPayload

function isTaskEnvelope(value: unknown): value is TaskEnvelope {
  if (typeof value !== 'object' || value === null || !('id' in value) || typeof value.id !== 'number' || !('kind' in value)) {
    return false
  }
  return value.kind === 'codfish-publish'
    || value.kind === 'codfish-search'
    || value.kind === 'codfish-read-snapshot'
    || value.kind === 'codfish-missing-embeddings'
    || value.kind === 'raglite-replace'
    || value.kind === 'raglite-search'
    || value.kind === 'raglite-neighbors'
    || value.kind === 'raglite-remove'
    || value.kind === 'raglite-check-revision'
    || value.kind === 'raglite-read-chunks'
    || value.kind === 'raglite-read-slice'
}

function isCloseMessage(value: unknown): value is { readonly type: 'close' } {
  return typeof value === 'object' && value !== null && 'type' in value && value.type === 'close'
}

function isDecisionMessage(
  value: unknown,
  expectedId: number,
): value is { readonly type: 'decision'; readonly id: number; readonly allow: boolean } {
  return typeof value === 'object' && value !== null
    && 'type' in value && value.type === 'decision'
    && 'id' in value && value.id === expectedId
    && 'allow' in value && typeof value.allow === 'boolean'
}

function askHostToCommit(port: MessagePort, id: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const onClose = (): void => {
      port.off('message', onMessage)
      resolve(false)
    }
    const onMessage = (message: unknown): void => {
      if (!isDecisionMessage(message, id)) return
      port.off('message', onMessage)
      port.off('close', onClose)
      resolve(message.allow)
    }
    port.once('close', onClose)
    port.on('message', onMessage)
    port.postMessage({ type: 'validate', id } satisfies SqliteWorkerReplyMessage)
  })
}

function readNumericErrcode(value: unknown): number | undefined {
  return typeof value === 'object' && value !== null && 'errcode' in value && typeof value.errcode === 'number'
    ? value.errcode
    : undefined
}

function readStringCode(value: unknown): string | undefined {
  return typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string'
    ? value.code
    : undefined
}

async function handleTask(port: MessagePort, task: TaskEnvelope): Promise<void> {
  try {
    let value: unknown
    switch (task.kind) {
      case 'codfish-publish': {
        const committed = await writeWorkspaceSnapshot(task.request, () => askHostToCommit(port, task.id))
        value = { status: committed ? 'committed' : 'denied' }
        break
      }
      case 'codfish-search':
        value = searchCodfishIndex(
          task.request.indexPath,
          task.request.query,
          task.request.generation,
          task.request.limit,
          task.request.pathPrefix,
          task.request.queryVector,
          task.request.expectedWorkspaceHash,
          task.request.cancelBuffer,
        )
        break
      case 'codfish-read-snapshot':
        value = readCommittedSnapshotWorker(task.request)
        break
      case 'codfish-missing-embeddings':
        value = pathsMissingEmbeddings(
          task.request.indexPath,
          task.request.workspaceHash,
          task.request.generation,
          task.request.modelKey,
          task.request.cancelBuffer,
        )
        break
      case 'raglite-replace':
        value = executeRagliteReplace(task.request)
        break
      case 'raglite-search':
        value = executeRagliteSearch(task.request)
        break
      case 'raglite-neighbors':
        value = executeRagliteNeighbors(task.request)
        break
      case 'raglite-remove':
        value = executeRagliteRemove(task.request)
        break
      case 'raglite-check-revision':
        value = executeRagliteCheckRevision(task.request)
        break
      case 'raglite-read-chunks':
        value = executeRagliteReadChunks(task.request)
        break
      case 'raglite-read-slice':
        value = executeRagliteReadSlice(task.request)
        break
    }
    port.postMessage({ type: 'result', id: task.id, ok: true, value } satisfies SqliteWorkerReplyMessage)
  } catch (error) {
    const aborted = error instanceof WorkerTaskAbortedError
      || (error instanceof Error && error.name === 'WorkerTaskAbortedError')
    const identity = error instanceof CodfishIndexIdentityError
    const errcode = readNumericErrcode(error)
    const causeErrcode = error instanceof Error ? readNumericErrcode(error.cause) : undefined
    const code = readStringCode(error)
    port.postMessage({
      type: 'result',
      id: task.id,
      ok: false,
      error: error instanceof Error ? error : new Error('knowledge: SQLite 索引工作线程操作失败。'),
      identity,
      ...(aborted ? { aborted: true } : {}),
      ...(errcode === undefined ? {} : { errcode }),
      ...(causeErrcode === undefined ? {} : { causeErrcode }),
      ...(code === undefined ? {} : { code }),
    } satisfies SqliteWorkerReplyMessage)
  }
}

if (parentPort === null || !isWorkerBoot(workerData)) {
  throw new Error('knowledge: 无效的 Codfish 索引工作线程请求。')
}

const port = parentPort
let chain: Promise<void> = Promise.resolve()
port.on('message', (message: unknown) => {
  if (isCloseMessage(message)) {
    chain = chain.then(() => {
      closeCodfishDatabases()
      closeRagliteDatabases()
      port.close()
      process.exit(0)
    }).catch(() => {
      closeCodfishDatabases()
      closeRagliteDatabases()
      port.close()
      process.exit(1)
    })
    return
  }
  if (!isTaskEnvelope(message)) return
  chain = chain.then(() => handleTask(port, message)).catch(() => {
    process.exitCode = 1
  })
})
