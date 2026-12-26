/**
 * Resident Node worker entry for `node:sqlite` RAGLite index operations.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/shared/index-worker
 */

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
  RagliteSchemaError,
} from '../raglite/sqlite-index.ts'
import { WorkerTaskAbortedError } from './abort.ts'
import {
  isSqliteWorkerCloseMessage,
  isSqliteWorkerTaskEnvelope,
  SQLITE_WORKER_PURPOSE,
  type SqliteWorkerReplyMessage,
  type SqliteWorkerTaskPayload,
} from './sqlite-worker.ts'
import { isPlainRecord, pickDefined } from './utils.ts'

function readField<T>(value: unknown, key: string, check: (field: unknown) => field is T): T | undefined {
  if (!isPlainRecord(value) || !(key in value)) return undefined
  const field = value[key]
  return check(field) ? field : undefined
}

const isNumber = (value: unknown): value is number => typeof value === 'number'
const isString = (value: unknown): value is string => typeof value === 'string'

function dispatchRagliteTask(task: SqliteWorkerTaskPayload): unknown {
  switch (task.kind) {
    case 'raglite-replace':
      return executeRagliteReplace(task.request)
    case 'raglite-search':
      return executeRagliteSearch(task.request)
    case 'raglite-neighbors':
      return executeRagliteNeighbors(task.request)
    case 'raglite-remove':
      return executeRagliteRemove(task.request)
    case 'raglite-check-revision':
      return executeRagliteCheckRevision(task.request)
    case 'raglite-read-chunks':
      return executeRagliteReadChunks(task.request)
    case 'raglite-read-slice':
      return executeRagliteReadSlice(task.request)
  }
}

function handleTask(port: MessagePort, task: { readonly id: number } & SqliteWorkerTaskPayload): void {
  try {
    const value = dispatchRagliteTask(task)
    port.postMessage({ type: 'result', id: task.id, ok: true, value } satisfies SqliteWorkerReplyMessage)
  } catch (error) {
    const aborted = error instanceof WorkerTaskAbortedError
      || (error instanceof Error && error.name === 'WorkerTaskAbortedError')
    const schema = error instanceof RagliteSchemaError
      || (error instanceof Error && error.name === 'RagliteSchemaError')
    const errcode = readField(error, 'errcode', isNumber)
    const causeErrcode = error instanceof Error ? readField(error.cause, 'errcode', isNumber) : undefined
    const code = readField(error, 'code', isString)
    port.postMessage({
      type: 'result',
      id: task.id,
      ok: false,
      error: error instanceof Error ? error : new Error('knowledge: SQLite 索引工作线程操作失败。'),
      ...pickDefined({
        aborted: aborted ? true : undefined,
        schema: schema ? true : undefined,
        errcode,
        causeErrcode,
        code,
      }),
    } satisfies SqliteWorkerReplyMessage)
  }
}

const validBoot = isPlainRecord(workerData) && workerData['purpose'] === SQLITE_WORKER_PURPOSE
if (parentPort === null || !validBoot) {
  throw new Error('knowledge: 无效的 SQLite 索引工作线程请求。')
}

const port = parentPort
let chain: Promise<void> = Promise.resolve()
port.on('message', (message: unknown) => {
  if (isSqliteWorkerCloseMessage(message)) {
    chain = chain.then(
      () => {
        closeRagliteDatabases()
        port.close()
        process.exit(0)
      },
      () => {
        closeRagliteDatabases()
        port.close()
        process.exit(1)
      },
    )
    return
  }
  if (!isSqliteWorkerTaskEnvelope(message)) return
  chain = chain.then(() => { handleTask(port, message) }).catch((error: unknown) => {
    port.postMessage({
      type: 'result',
      id: message.id,
      ok: false,
      error: error instanceof Error ? error : new Error('knowledge: SQLite 索引工作线程操作失败。'),
    } satisfies SqliteWorkerReplyMessage)
  })
})
