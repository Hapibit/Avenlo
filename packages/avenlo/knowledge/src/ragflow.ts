import type { Context, Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { DEFAULT_MAX_FILE_BYTES, type WorkspaceKnowledgeAccessManager } from './access.ts'
import { ignoreKnowledgeFallbackError } from './events.ts'
import { EMPTY_ISOLATED_KNOWLEDGE_STORE } from './memory-lens.ts'
import { registerWorkspaceKnowledge } from './mount.ts'
import { normalizeRagflowEndpoint, RagflowApi } from './ragflow/api.ts'
import {
  ensurePrivate, provisionRagflowDataset, readRagflowKey, saveRagflowKey, withRagflowLock,
} from './ragflow/connection.ts'
import { RagflowWorkspaceStore, RagflowWorkspaceUnavailable } from './ragflow/store.ts'
import { BoundedWorkspaceStores, isWorkspaceStillRegistered, MAX_WORKSPACE_STORES } from './store-lru.ts'

const ragflowConfig = z.object({
  endpoint: z.string(),
  workspaceDatasets: z.dict(z.string().pattern(/^[\w-]{1,128}$/u).required()),
}).extra('default', undefined).volatile()

interface RagflowSettings {
  readonly endpoint?: string
  readonly workspaceDatasets?: Readonly<Record<string, string>>
}

/** Runtime options for the remote-only RAGFlow knowledge backend. */
export interface Config {
  readonly maxFileBytes?: number
  readonly ragflow?: ReturnType<typeof ragflowConfig> | RagflowSettings
}

export const Config = z.object({
  maxFileBytes: z.number().step(1).min(1_024).max(100 * 1024 * 1024).default(DEFAULT_MAX_FILE_BYTES),
  ragflow: ragflowConfig,
})

export const name = 'avenlo-ragflow-knowledge'
export { MAX_WORKSPACE_STORES }

function readSettings(value: Config['ragflow']): RagflowSettings | undefined {
  return value !== undefined && 'get' in value ? value.get() : value
}

function connectionSettings(value: RagflowSettings | undefined) {
  const raw = value?.endpoint?.trim() || process.env.RAGFLOW_BASE_URL?.trim() || ''
  const bindings = new Map(Object.entries(value?.workspaceDatasets ?? {}))
  if (new Set(bindings.values()).size !== bindings.size) {
    throw new Error('knowledge: 同一个 RAGFlow 数据集只能绑定一个工作区。')
  }
  return { endpoint: raw ? normalizeRagflowEndpoint(raw) : '', bindings }
}

/** Use explicitly bound remote RAGFlow private datasets as the workspace knowledge backend. */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  let saved = readSettings(config.ragflow)
  let current = connectionSettings(saved)
  ctx.on('internal/config', (fiber: Fiber, next) => {
    const raw: unknown = next()
    if (fiber === ctx.fiber) connectionSettings(readSettings(Config(raw as Schemastery.TypeS<typeof Config>).ragflow))
    return raw
  })

  const lifetime = new AbortController()
  const stores = new BoundedWorkspaceStores<RagflowWorkspaceStore>(MAX_WORKSPACE_STORES)
  ctx.effect(() => async () => {
    lifetime.abort(new Error('avenlo-ragflow-knowledge disposed'))
    await stores.closeAll()
  })

  const capture = () => {
    const next = readSettings(config.ragflow)
    if (next !== saved) {
      current = connectionSettings(next)
      saved = next
    }
    return {
      ...current,
      validate: () => {
        lifetime.signal.throwIfAborted()
        if (next !== readSettings(config.ragflow)) throw new Error('knowledge: RAGFlow 连接或数据集已更改，请重试。')
      },
    }
  }
  const open = async (selected: ReturnType<typeof capture>, signal?: AbortSignal) => {
    const { endpoint, validate } = selected
    signal?.throwIfAborted()
    validate()
    if (!endpoint) throw new RagflowWorkspaceUnavailable({ state: 'unconfigured', message: '请先配置 RAGFlow 服务地址。' })
    const key = await readRagflowKey(ctx, endpoint).catch((error: unknown) => {
      ignoreKnowledgeFallbackError('ragflow-read-key', error, signal?.aborted ? signal : lifetime.signal)
      return undefined
    })
    signal?.throwIfAborted()
    validate()
    if (key === undefined) {
      throw new RagflowWorkspaceUnavailable({ state: 'unconfigured', message: '请为此 RAGFlow 服务配置 API 密钥。' })
    }
    return new RagflowApi({ endpoint, apiKey: key })
  }

  const isRegistered = (workspaceId: string | undefined, workspaceRoot: string) =>
    isWorkspaceStillRegistered(ctx, workspaceId, workspaceRoot)

  const manager: WorkspaceKnowledgeAccessManager = {
    forCanonicalWorkspace(root: string, hash: string, workspaceId?: string, _workspaceTitle?: string, options?) {
      if (options?.lens === 'incognito') return EMPTY_ISOLATED_KNOWLEDGE_STORE
      stores.pruneUnregistered(isRegistered)
      const key = `${workspaceId ?? ''}\n${root}`
      return stores.getOrCreate(
        key,
        { workspaceRoot: root, ...(workspaceId === undefined ? {} : { workspaceId }) },
        () => new RagflowWorkspaceStore(root, hash, async (signal) => {
          const selected = capture()
          const { endpoint, validate, bindings } = selected
          const datasetId = workspaceId === undefined ? undefined : bindings.get(workspaceId)
          if (!endpoint) throw new RagflowWorkspaceUnavailable({ state: 'unconfigured', message: '请先配置 RAGFlow 服务地址。' })
          if (datasetId === undefined) {
            throw new RagflowWorkspaceUnavailable({ state: 'unbound', message: '请在知识库设置为当前工作区绑定专属私有数据集。' })
          }
          const api = await open(selected, signal)
          try {
            const dataset = ensurePrivate(await api.getDataset(datasetId, signal))
            validate()
            return { endpoint, dataset, api, validate }
          } catch {
            signal?.throwIfAborted()
            lifetime.signal.throwIfAborted()
            throw new RagflowWorkspaceUnavailable({
              state: 'unavailable',
              datasetId,
              message: '无法访问此工作区的 RAGFlow 私有数据集，请检查服务、API 密钥和数据集 ID。',
            })
          }
        }, config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES),
      )
    },
    evictWorkspace(workspaceId) {
      stores.evict(workspaceId)
    },
    pruneUnregistered() {
      stores.pruneUnregistered(isRegistered)
    },
    async close() {
      await stores.closeAll()
    },
  }

  await registerWorkspaceKnowledge(ctx, manager, lifetime.signal, {
    async connection() {
      const { endpoint, validate } = capture()
      const key = endpoint === ''
        ? undefined
        : await readRagflowKey(ctx, endpoint).catch((error: unknown) => {
          ignoreKnowledgeFallbackError('ragflow-connection-read-key', error, lifetime.signal)
          return undefined
        })
      validate()
      return { active: true, endpoint, keyConfigured: key !== undefined }
    },
    setCredential: (target, key, signal) => saveRagflowKey(ctx, target, key, signal),
    async createPrivateDataset(workspaceId, signal, validate) {
      const selected = capture()
      const { endpoint, bindings } = selected
      const api = await open(selected, signal)
      return withRagflowLock(endpoint, `bind:\n${workspaceId}`, signal, async () => {
        const id = await provisionRagflowDataset(api, workspaceId, signal, async () => {
          await validate()
          selected.validate()
        })
        if ([...bindings].some(([idOfWorkspace, datasetId]) => idOfWorkspace !== workspaceId && datasetId === id)) {
          throw new Error('knowledge: 此 RAGFlow 数据集已绑定其他工作区。')
        }
        return id
      })
    },
  })
}
