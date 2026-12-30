/** Stage memory retrieval embedding choices and 3-scope Bailian privacy consents over the profile configuration. */
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  SettingsFormModel,
  settingsTextField,
  type SettingsFieldSpec,
  type SettingsFieldState,
  type SettingsFormActions,
  type SettingsFormShell,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'

/** Supported memory retrieval modes saved in the `'avenlo-memory'` profile. */
export type MemoryEmbeddingMode = 'lexical' | 'builtin-local' | 'local' | 'bailian' | 'remote'
/** Supported recall strategy when no dedicated embedding model is configured. */
export type MemoryRecallStrategy = 'model-first' | 'embedding-only' | 'lexical'
/** Supported Alibaba Cloud Bailian regions for memory embeddings. */
export type MemoryBailianRegion = 'beijing' | 'singapore'
/** Supported Alibaba Cloud Bailian embedding models. */
export type MemoryBailianModel = 'text-embedding-v4' | 'qwen3.7-text-embedding'

/** Loopback-only local OpenAI-compatible embeddings configuration. */
export interface MemoryLocalEmbeddingSettings {
  readonly endpoint: string
  readonly model: string
  readonly dimensions?: number
}

/** Alibaba Cloud Bailian embeddings configuration and 3-scope privacy consents. */
export interface MemoryBailianEmbeddingSettings {
  readonly region: MemoryBailianRegion
  readonly model: MemoryBailianModel
  readonly authorizeGlobal: boolean
  readonly authorizeSession: boolean
  readonly workspaceIds: readonly string[]
}

/** General OpenAI-compatible remote embeddings configuration and 3-scope consents. */
export interface MemoryRemoteEmbeddingSettings {
  readonly endpoint: string
  readonly model: string
  readonly apiKeyEnv?: string
  readonly dimensions?: number
  readonly authorizeGlobal: boolean
  readonly authorizeSession: boolean
  readonly workspaceIds: readonly string[]
}

const MODEL_OPTIONS: Record<MemoryBailianModel, true> = {
  'text-embedding-v4': true,
  'qwen3.7-text-embedding': true,
}
const REGION_OPTIONS: Record<MemoryBailianRegion, true> = {
  beijing: true,
  singapore: true,
}
const MODE_OPTIONS: Record<MemoryEmbeddingMode, true> = {
  lexical: true,
  'builtin-local': true,
  local: true,
  bailian: true,
  remote: true,
}
const STRATEGY_OPTIONS: Record<MemoryRecallStrategy, true> = {
  'model-first': true,
  'embedding-only': true,
  lexical: true,
}

/** Client-side Bailian embedding model options aligned with Host settings. */
export const memoryBailianModels: readonly MemoryBailianModel[] = ['text-embedding-v4', 'qwen3.7-text-embedding']

interface MemoryEmbeddingFields {
  readonly mode?: string
  readonly recallStrategy?: string
  readonly endpoint?: string
  readonly model?: string
  readonly dimensions?: string
  readonly region?: string
  readonly bailianModel?: string
  readonly authorizeGlobal?: string
  readonly authorizeSession?: string
  readonly workspaceIds?: string
  readonly remoteEndpoint?: string
  readonly remoteModel?: string
  readonly remoteApiKeyEnv?: string
  readonly remoteDimensions?: string
  readonly remoteAuthorizeGlobal?: string
  readonly remoteAuthorizeSession?: string
  readonly remoteWorkspaceIds?: string
}

/** Profile configuration slice managed for `'avenlo-memory'`. */
export interface MemoryProfileConfig {
  /** Active retrieval mode (`'lexical'` | `'local'` | `'bailian'` | `'remote'`). */
  readonly embeddingMode?: MemoryEmbeddingMode
  /** Model-first recall strategy (`'model-first'` | `'embedding-only'` | `'lexical'`). */
  readonly recallStrategy?: MemoryRecallStrategy
  /** Loopback-only local OpenAI-compatible embeddings configuration. */
  readonly localEmbedding?: Partial<MemoryLocalEmbeddingSettings>
  /** Alibaba Cloud Bailian embeddings and explicit 3-scope consents. */
  readonly bailianEmbedding?: Partial<MemoryBailianEmbeddingSettings>
  /** General OpenAI-compatible remote embeddings and explicit 3-scope consents. */
  readonly remoteEmbedding?: Partial<MemoryRemoteEmbeddingSettings>
}

/** Projected state of the memory embedding settings form. */
export interface MemoryEmbeddingSettingsState extends SettingsFormShell {
  /** Underlying config form sync status (`loading`, `ready`, or `unavailable`). */
  readonly formStatus?: 'loading' | 'ready' | 'unavailable' | undefined
  /** Selected retrieval mode (`'lexical'` | `'local'` | `'bailian'` | `'remote'`). */
  readonly mode: MemoryEmbeddingMode
  /** Committed retrieval mode from the saved profile (`'lexical'` when unset). */
  readonly savedMode: MemoryEmbeddingMode
  /** Selected smart recall strategy. */
  readonly recallStrategy: MemoryRecallStrategy
  /** Staged loopback endpoint field state. */
  readonly endpoint: SettingsFieldState
  /** Staged local model field state. */
  readonly model: SettingsFieldState
  /** Staged optional vector dimensions field state (`1–8192`). */
  readonly dimensions: SettingsFieldState
  /** True when `mode === 'local'` and required endpoint/model fields are incomplete. */
  readonly incomplete: boolean
  /** True when the saved profile actively routes semantic embeddings. */
  readonly configured: boolean
  /** Whether local loopback fields should be displayed. */
  readonly showLocal: boolean
  /** Whether remote OpenAI-compatible fields should be displayed. */
  readonly showRemote: boolean
  /** Staged remote endpoint field state. */
  readonly remoteEndpoint: SettingsFieldState
  /** Staged remote model field state. */
  readonly remoteModel: SettingsFieldState
  /** Staged remote API key env var field state. */
  readonly remoteApiKeyEnv: SettingsFieldState
  /** Staged optional remote dimensions field state. */
  readonly remoteDimensions: SettingsFieldState
  /** True when `mode === 'remote'` and required remote endpoint/model fields are incomplete. */
  readonly remoteIncomplete: boolean
  /** Staged consent to embed `global` memories via remote endpoint. */
  readonly remoteAuthorizeGlobal: boolean
  /** Staged consent to embed `session` memories via remote endpoint. */
  readonly remoteAuthorizeSession: boolean
  /** Staged registered workspace IDs authorized for remote endpoint. */
  readonly remoteWorkspaceIds: readonly string[]
  /** Saved remote authorization flags. */
  readonly savedRemoteAuthorizeGlobal: boolean
  readonly savedRemoteAuthorizeSession: boolean
  readonly savedRemoteWorkspaceIds: readonly string[]
  readonly savedRemoteAuthorized: boolean
  /** Selected Bailian region (`'beijing'` | `'singapore'`). */
  readonly region: MemoryBailianRegion
  /** Selected Bailian embedding model. */
  readonly bailianModel: MemoryBailianModel
  /** Staged consent to embed `global` memories via Bailian. */
  readonly authorizeGlobal: boolean
  /** Staged consent to embed `session` memories via Bailian. */
  readonly authorizeSession: boolean
  /** Staged registered workspace IDs authorized for Bailian embeddings. */
  readonly workspaceIds: readonly string[]
  /** True when at least one Bailian scope consent is enabled in the staged state. */
  readonly hasAnyBailianScope: boolean
  /** Saved global Bailian authorization flag from the committed profile. */
  readonly savedAuthorizeGlobal: boolean
  /** Saved session Bailian authorization flag from the committed profile. */
  readonly savedAuthorizeSession: boolean
  /** Saved workspace IDs from the committed Bailian configuration. */
  readonly savedWorkspaceIds: readonly string[]
  /** True when the committed profile has Bailian selected with at least one authorized scope. */
  readonly savedBailianAuthorized: boolean
}

/**
 * Determine whether a Bailian embedding scope configuration authorizes at least one active scope.
 * When `activeWorkspaceIds` is provided, deleted workspace IDs are excluded from authorization.
 * @param bailian - Scope flags and workspace IDs from saved or staged Bailian settings.
 * @param activeWorkspaceIds - Optional set or list of registered workspace IDs to filter against.
 * @returns True when global, session, or at least one registered workspace scope is authorized.
 */
export function isBailianScopeAuthorized(
  bailian: {
    readonly authorizeGlobal?: boolean | undefined
    readonly authorizeSession?: boolean | undefined
    readonly workspaceIds?: readonly string[] | undefined
  } | undefined,
  activeWorkspaceIds?: ReadonlySet<string> | readonly string[],
): boolean {
  if (bailian?.authorizeGlobal === true || bailian?.authorizeSession === true) {
    return true
  }
  const workspaceIds = bailian?.workspaceIds ?? []
  if (activeWorkspaceIds === undefined) {
    return workspaceIds.length > 0
  }
  const registered = activeWorkspaceIds instanceof Set ? activeWorkspaceIds : new Set(activeWorkspaceIds)
  return workspaceIds.some(id => registered.has(id))
}

/** Reactive store, staged form actions, and subscription teardown for memory embedding settings. */
export interface MemoryEmbeddingSettingsBinding {
  /** Projected snapshot store consumed by `MemorySettingsPage`. */
  readonly store: SnapshotStore<MemoryEmbeddingSettingsState>
  /** Edit, reset, save, and discard actions scoped to `'avenlo-memory'` embedding keys. */
  readonly actions: SettingsFormActions
  /** Release the underlying profile snapshot subscription. */
  readonly dispose: () => void
}

function parseWorkspaceIds(text: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(text)
    if (Array.isArray(parsed) && parsed.every((id): id is string => typeof id === 'string' && id.trim() !== '')) {
      return [...new Set(parsed.map(id => id.trim()))]
    }
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      console.warn('[avenlo-memory] unexpected workspaceIds parse error:', error instanceof Error ? error.name : typeof error)
    }
  }
  return []
}

function parseOptionalDimensions(text: string): number | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  if (!/^\d+$/u.test(trimmed)) return NaN
  const value = Number(trimmed)
  return Number.isInteger(value) && value >= 1 && value <= 8192 ? value : NaN
}

function embeddingSection(layer: unknown): MemoryEmbeddingFields {
  if (typeof layer !== 'object' || layer === null) return {}
  const local = 'localEmbedding' in layer ? layer.localEmbedding : undefined
  const bailian = 'bailianEmbedding' in layer ? layer.bailianEmbedding : undefined
  const remote = 'remoteEmbedding' in layer ? layer.remoteEmbedding : undefined
  return {
    ...('embeddingMode' in layer && typeof layer.embeddingMode === 'string' ? { mode: layer.embeddingMode } : {}),
    ...('recallStrategy' in layer && typeof layer.recallStrategy === 'string' ? { recallStrategy: layer.recallStrategy } : {}),
    ...(typeof local === 'object' && local !== null ? {
      ...('endpoint' in local && typeof local.endpoint === 'string' ? { endpoint: local.endpoint } : {}),
      ...('model' in local && typeof local.model === 'string' ? { model: local.model } : {}),
      ...('dimensions' in local && typeof local.dimensions === 'number' ? { dimensions: String(local.dimensions) } : {}),
    } : {}),
    ...(typeof bailian === 'object' && bailian !== null ? {
      ...('region' in bailian && typeof bailian.region === 'string' ? { region: bailian.region } : {}),
      ...('model' in bailian && typeof bailian.model === 'string' ? { bailianModel: bailian.model } : {}),
      ...('authorizeGlobal' in bailian && typeof bailian.authorizeGlobal === 'boolean'
        ? { authorizeGlobal: String(bailian.authorizeGlobal) }
        : {}),
      ...('authorizeSession' in bailian && typeof bailian.authorizeSession === 'boolean'
        ? { authorizeSession: String(bailian.authorizeSession) }
        : {}),
      ...('workspaceIds' in bailian && Array.isArray(bailian.workspaceIds)
        ? { workspaceIds: JSON.stringify(bailian.workspaceIds) }
        : {}),
    } : {}),
    ...(typeof remote === 'object' && remote !== null ? {
      ...('endpoint' in remote && typeof remote.endpoint === 'string' ? { remoteEndpoint: remote.endpoint } : {}),
      ...('model' in remote && typeof remote.model === 'string' ? { remoteModel: remote.model } : {}),
      ...('apiKeyEnv' in remote && typeof remote.apiKeyEnv === 'string' ? { remoteApiKeyEnv: remote.apiKeyEnv } : {}),
      ...('dimensions' in remote && typeof remote.dimensions === 'number' ? { remoteDimensions: String(remote.dimensions) } : {}),
      ...('authorizeGlobal' in remote && typeof remote.authorizeGlobal === 'boolean'
        ? { remoteAuthorizeGlobal: String(remote.authorizeGlobal) }
        : {}),
      ...('authorizeSession' in remote && typeof remote.authorizeSession === 'boolean'
        ? { remoteAuthorizeSession: String(remote.authorizeSession) }
        : {}),
      ...('workspaceIds' in remote && Array.isArray(remote.workspaceIds)
        ? { remoteWorkspaceIds: JSON.stringify(remote.workspaceIds) }
        : {}),
    } : {}),
  }
}

function remoteEndpointField(): SettingsFieldSpec {
  const field = settingsTextField('remoteEndpoint')
  return {
    ...field,
    parse(text) {
      const value = field.parse(text)
      if (value?.kind !== 'set') return value
      try {
        const input = text.trim()
        const authority = /^https?:\/\/([^/\\\s?#]+)(?:\/|$)/iu.exec(input)?.[1]
        if (authority === undefined || authority.includes('@') || /[?#\\\t\r\n\0]/u.test(input)) return undefined
        const parsed = new URL(input)
        return ['http:', 'https:'].includes(parsed.protocol) && parsed.username === '' && parsed.password === ''
          ? { kind: 'set', value: input }
          : undefined
      } catch {
        return undefined
      }
    },
  }
}

function remoteApiKeyEnvField(): SettingsFieldSpec {
  const field = settingsTextField('remoteApiKeyEnv')
  return {
    ...field,
    parse(text) {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(trimmed) ? { kind: 'set', value: trimmed } : undefined
    },
  }
}

function remoteDimensionsField(): SettingsFieldSpec {
  const field = settingsTextField('remoteDimensions')
  return {
    ...field,
    parse(text) {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      const parsed = parseOptionalDimensions(trimmed)
      return Number.isNaN(parsed) || parsed === undefined ? undefined : { kind: 'set', value: String(parsed) }
    },
  }
}

function loopbackEndpointField(): SettingsFieldSpec {
  const field = settingsTextField('endpoint')
  return {
    ...field,
    parse(text) {
      const value = field.parse(text)
      if (value?.kind !== 'set') return value
      try {
        const input = text.trim()
        const authority = /^https?:\/\/([^/\\\s?#]+)(?:\/|$)/iu.exec(input)?.[1]
        if (authority === undefined || authority.includes('@') || /[?#\\\t\r\n\0]/u.test(input)) return undefined
        const parsed = new URL(input)
        return ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname.toLowerCase())
          ? { kind: 'set', value: input }
          : undefined
      } catch {
        return undefined
      }
    },
  }
}

function dimensionsField(): SettingsFieldSpec {
  const field = settingsTextField('dimensions')
  return {
    ...field,
    parse(text) {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      const parsed = parseOptionalDimensions(trimmed)
      return Number.isNaN(parsed) || parsed === undefined ? undefined : { kind: 'set', value: String(parsed) }
    },
  }
}

function normalizeMode(raw: string | undefined): MemoryEmbeddingMode {
  return raw !== undefined && Object.hasOwn(MODE_OPTIONS, raw) ? raw as MemoryEmbeddingMode : 'lexical'
}

function normalizeRecallStrategy(raw: string | undefined): MemoryRecallStrategy {
  return raw !== undefined && Object.hasOwn(STRATEGY_OPTIONS, raw) ? raw as MemoryRecallStrategy : 'model-first'
}

function normalizeRegion(raw: string | undefined): MemoryBailianRegion {
  return raw !== undefined && Object.hasOwn(REGION_OPTIONS, raw) ? raw as MemoryBailianRegion : 'beijing'
}

function normalizeBailianModel(raw: string | undefined): MemoryBailianModel {
  return raw !== undefined && Object.hasOwn(MODEL_OPTIONS, raw) ? raw as MemoryBailianModel : 'text-embedding-v4'
}

/**
 * Bind the memory embedding settings form to `'avenlo-memory'` without mutating sibling profile keys.
 * @param profile - Shared `'avenlo-memory'` revisioned profile configuration form.
 * @returns Reactive store, staged actions, and teardown disposer.
 */
export function createMemoryEmbeddingSettings(
  profile: ConfigForm<MemoryProfileConfig>,
): MemoryEmbeddingSettingsBinding {
  const form: SettingsFormModel<MemoryEmbeddingFields> = new SettingsFormModel<MemoryEmbeddingFields>({
    getSnapshot() {
      const snapshot = profile.getSnapshot()
      return {
        ...snapshot,
        value: {
          mode: 'lexical',
          recallStrategy: 'model-first',
          region: 'beijing',
          bailianModel: 'text-embedding-v4',
          authorizeGlobal: 'false',
          authorizeSession: 'false',
          workspaceIds: '[]',
          remoteAuthorizeGlobal: 'false',
          remoteAuthorizeSession: 'false',
          remoteWorkspaceIds: '[]',
          ...embeddingSection(snapshot.value),
        },
        base: embeddingSection(snapshot.base),
        user: embeddingSection(snapshot.user),
      }
    },
    subscribe: listener => profile.subscribe(listener),
    mutate: (ops, revision) => {
      const currentMode = normalizeMode(form.field('mode').text || 'lexical')
      const modeOp = ops.find(op => op.path[0] === 'mode')
      const strategyOp = ops.find(op => op.path[0] === 'recallStrategy')
      const localChanged = ops.some(op => ['endpoint', 'model', 'dimensions'].includes(op.path[0] ?? ''))
      const cloudChanged = ops.some(op => [
        'region',
        'bailianModel',
        'authorizeGlobal',
        'authorizeSession',
        'workspaceIds',
      ].includes(op.path[0] ?? ''))
      const remoteChanged = ops.some(op => [
        'remoteEndpoint',
        'remoteModel',
        'remoteApiKeyEnv',
        'remoteDimensions',
        'remoteAuthorizeGlobal',
        'remoteAuthorizeSession',
        'remoteWorkspaceIds',
      ].includes(op.path[0] ?? ''))

      const changes: Array<Parameters<typeof profile.mutate>[0][number]> = []

      if (currentMode === 'local' || localChanged) {
        const endpoint = form.field('endpoint').text.trim()
        const model = form.field('model').text.trim()
        const dims = parseOptionalDimensions(form.field('dimensions').text)
        if (endpoint === '' && model === '' && dims === undefined) {
          changes.push({ op: 'unset', path: ['localEmbedding'] })
        } else if (endpoint !== '' && model !== '' && !Number.isNaN(dims)) {
          changes.push({
            op: 'set',
            path: ['localEmbedding'],
            value: {
              endpoint,
              model,
              ...(dims === undefined ? {} : { dimensions: dims }),
            },
          })
        } else {
          return Promise.resolve(false)
        }
      }

      if (currentMode === 'bailian' || cloudChanged) {
        changes.push({
          op: 'set',
          path: ['bailianEmbedding'],
          value: {
            region: normalizeRegion(form.field('region').text),
            model: normalizeBailianModel(form.field('bailianModel').text),
            authorizeGlobal: form.field('authorizeGlobal').text === 'true',
            authorizeSession: form.field('authorizeSession').text === 'true',
            workspaceIds: [...parseWorkspaceIds(form.field('workspaceIds').text)],
          },
        })
      }

      if (currentMode === 'remote' || remoteChanged) {
        const remoteEndpoint = form.field('remoteEndpoint').text.trim()
        const remoteModel = form.field('remoteModel').text.trim()
        const remoteApiKeyEnv = form.field('remoteApiKeyEnv').text.trim()
        const remoteDims = parseOptionalDimensions(form.field('remoteDimensions').text)
        const remoteAuthGlobal = form.field('remoteAuthorizeGlobal').text === 'true'
        const remoteAuthSession = form.field('remoteAuthorizeSession').text === 'true'
        const remoteWsIds = [...parseWorkspaceIds(form.field('remoteWorkspaceIds').text)]
        const remoteEmpty = remoteEndpoint === ''
          && remoteModel === ''
          && remoteApiKeyEnv === ''
          && remoteDims === undefined
          && !remoteAuthGlobal
          && !remoteAuthSession
          && remoteWsIds.length === 0
        if (remoteEmpty) {
          changes.push({ op: 'unset', path: ['remoteEmbedding'] })
        } else if (remoteEndpoint !== '' && remoteModel !== '' && !Number.isNaN(remoteDims)) {
          changes.push({
            op: 'set',
            path: ['remoteEmbedding'],
            value: {
              endpoint: remoteEndpoint,
              model: remoteModel,
              ...(remoteApiKeyEnv === '' ? {} : { apiKeyEnv: remoteApiKeyEnv }),
              ...(remoteDims === undefined ? {} : { dimensions: remoteDims }),
              authorizeGlobal: remoteAuthGlobal,
              authorizeSession: remoteAuthSession,
              workspaceIds: remoteWsIds,
            },
          })
        } else {
          return Promise.resolve(false)
        }
      }

      if (strategyOp !== undefined) {
        changes.push(strategyOp.op === 'unset'
          ? { op: 'unset', path: ['recallStrategy'] }
          : { op: 'set', path: ['recallStrategy'], value: normalizeRecallStrategy(form.field('recallStrategy').text) })
      }

      if (modeOp !== undefined || localChanged || cloudChanged || remoteChanged) {
        changes.push(modeOp?.op === 'unset'
          ? { op: 'unset', path: ['embeddingMode'] }
          : { op: 'set', path: ['embeddingMode'], value: currentMode })
      }
      return profile.mutate(changes, revision)
    },
  }, [
    loopbackEndpointField(),
    dimensionsField(),
    remoteEndpointField(),
    remoteApiKeyEnvField(),
    remoteDimensionsField(),
    ...[
      'mode', 'recallStrategy', 'model', 'region', 'bailianModel',
      'authorizeGlobal', 'authorizeSession', 'workspaceIds',
      'remoteModel', 'remoteAuthorizeGlobal', 'remoteAuthorizeSession', 'remoteWorkspaceIds',
    ].map(settingsTextField),
  ])

  const store = form.bind((): MemoryEmbeddingSettingsState => {
    const shell = form.shell()
    const endpoint = form.field('endpoint')
    const model = form.field('model')
    const dimensions = form.field('dimensions')
    const remoteEndpoint = form.field('remoteEndpoint')
    const remoteModel = form.field('remoteModel')
    const remoteApiKeyEnv = form.field('remoteApiKeyEnv')
    const remoteDimensions = form.field('remoteDimensions')
    const rawMode = form.field('mode').text
    const mode = normalizeMode(rawMode || 'lexical')
    const recallStrategy = normalizeRecallStrategy(form.field('recallStrategy').text)
    const rawRegion = form.field('region').text
    const rawBailianModel = form.field('bailianModel').text
    const region = normalizeRegion(rawRegion)
    const bailianModel = normalizeBailianModel(rawBailianModel)
    const authorizeGlobal = form.field('authorizeGlobal').text === 'true'
    const authorizeSession = form.field('authorizeSession').text === 'true'
    const workspaceIds = parseWorkspaceIds(form.field('workspaceIds').text)
    const hasAnyBailianScope = authorizeGlobal || authorizeSession || workspaceIds.length > 0

    const remoteAuthorizeGlobal = form.field('remoteAuthorizeGlobal').text === 'true'
    const remoteAuthorizeSession = form.field('remoteAuthorizeSession').text === 'true'
    const remoteWorkspaceIds = parseWorkspaceIds(form.field('remoteWorkspaceIds').text)

    const saved = profile.getSnapshot().value
    const savedMode = normalizeMode(saved?.embeddingMode)
    const savedAuthorizeGlobal = saved?.bailianEmbedding?.authorizeGlobal === true
    const savedAuthorizeSession = saved?.bailianEmbedding?.authorizeSession === true
    const savedWorkspaceIds: readonly string[] = Array.isArray(saved?.bailianEmbedding?.workspaceIds)
      ? saved.bailianEmbedding.workspaceIds.filter((id): id is string => typeof id === 'string')
      : []
    const savedBailianAuthorized = isBailianScopeAuthorized({
      authorizeGlobal: savedAuthorizeGlobal,
      authorizeSession: savedAuthorizeSession,
      workspaceIds: savedWorkspaceIds,
    })

    const savedRemoteAuthorizeGlobal = saved?.remoteEmbedding?.authorizeGlobal === true
    const savedRemoteAuthorizeSession = saved?.remoteEmbedding?.authorizeSession === true
    const savedRemoteWorkspaceIds: readonly string[] = Array.isArray(saved?.remoteEmbedding?.workspaceIds)
      ? saved.remoteEmbedding.workspaceIds.filter((id): id is string => typeof id === 'string')
      : []
    const savedRemoteAuthorized = isBailianScopeAuthorized({
      authorizeGlobal: savedRemoteAuthorizeGlobal,
      authorizeSession: savedRemoteAuthorizeSession,
      workspaceIds: savedRemoteWorkspaceIds,
    })

    const configured = savedMode === 'bailian'
      ? savedBailianAuthorized
      : savedMode === 'remote'
        ? savedRemoteAuthorized && Boolean(saved?.remoteEmbedding?.endpoint?.trim() && saved.remoteEmbedding.model?.trim())
        : savedMode === 'local' && Boolean(saved?.localEmbedding?.endpoint?.trim() && saved.localEmbedding.model?.trim())

    const showLocal = mode === 'local'
    const showRemote = mode === 'remote'
    const savedFields = embeddingSection(saved)
    const localEndpointText = endpoint.text.trim()
    const localModelText = model.text.trim()
    const localDimsValue = parseOptionalDimensions(dimensions.text)
    const hasEndpoint = localEndpointText !== ''
    const hasModel = localModelText !== ''
    const incomplete = showLocal && (!hasEndpoint || !hasModel)
    const localDirty = endpoint.text !== (savedFields.endpoint ?? '')
      || model.text !== (savedFields.model ?? '')
      || dimensions.text !== (savedFields.dimensions ?? '')
    const localAllEmpty = !hasEndpoint && !hasModel && localDimsValue === undefined
    const localComplete = hasEndpoint && hasModel && !Number.isNaN(localDimsValue)
    const localPartialDirty = localDirty && !localAllEmpty && !localComplete

    const remoteEndpointText = remoteEndpoint.text.trim()
    const remoteModelText = remoteModel.text.trim()
    const remoteApiKeyEnvText = remoteApiKeyEnv.text.trim()
    const remoteDimsValue = parseOptionalDimensions(remoteDimensions.text)
    const remoteIncomplete = showRemote && (remoteEndpointText === '' || remoteModelText === '')
    const remoteDirty = remoteEndpoint.text !== (savedFields.remoteEndpoint ?? '')
      || remoteModel.text !== (savedFields.remoteModel ?? '')
      || remoteApiKeyEnv.text !== (savedFields.remoteApiKeyEnv ?? '')
      || remoteDimensions.text !== (savedFields.remoteDimensions ?? '')
      || form.field('remoteAuthorizeGlobal').text !== (savedFields.remoteAuthorizeGlobal ?? 'false')
      || form.field('remoteAuthorizeSession').text !== (savedFields.remoteAuthorizeSession ?? 'false')
      || form.field('remoteWorkspaceIds').text !== (savedFields.remoteWorkspaceIds ?? '[]')
    const remoteAllEmpty = remoteEndpointText === ''
      && remoteModelText === ''
      && remoteApiKeyEnvText === ''
      && remoteDimsValue === undefined
      && !remoteAuthorizeGlobal
      && !remoteAuthorizeSession
      && remoteWorkspaceIds.length === 0
    const remoteComplete = remoteEndpointText !== '' && remoteModelText !== '' && !Number.isNaN(remoteDimsValue)
    const remotePartialDirty = remoteDirty && !remoteAllEmpty && !remoteComplete

    const invalidBailian = mode === 'bailian'
      && (!Object.hasOwn(REGION_OPTIONS, rawRegion) || !Object.hasOwn(MODEL_OPTIONS, rawBailianModel))

    return {
      ...shell,
      formStatus: profile.getSnapshot().status,
      mode,
      savedMode,
      recallStrategy,
      endpoint,
      model,
      dimensions,
      incomplete,
      configured,
      showLocal,
      showRemote,
      remoteEndpoint,
      remoteModel,
      remoteApiKeyEnv,
      remoteDimensions,
      remoteIncomplete,
      remoteAuthorizeGlobal,
      remoteAuthorizeSession,
      remoteWorkspaceIds,
      savedRemoteAuthorizeGlobal,
      savedRemoteAuthorizeSession,
      savedRemoteWorkspaceIds,
      savedRemoteAuthorized,
      region,
      bailianModel,
      authorizeGlobal,
      authorizeSession,
      workspaceIds,
      hasAnyBailianScope,
      savedAuthorizeGlobal,
      savedAuthorizeSession,
      savedWorkspaceIds,
      savedBailianAuthorized,
      invalid: shell.invalid
        || incomplete
        || remoteIncomplete
        || localPartialDirty
        || remotePartialDirty
        || invalidBailian
        || (showLocal && dimensions.invalid)
        || (showRemote && (remoteEndpoint.invalid || remoteApiKeyEnv.invalid || remoteDimensions.invalid)),
    }
  })

  const actions = form.actions()
  const clearableTextFields = new Set([
    'endpoint',
    'model',
    'dimensions',
    'remoteEndpoint',
    'remoteModel',
    'remoteApiKeyEnv',
    'remoteDimensions',
  ])
  return {
    store,
    actions: {
      ...actions,
      edit: (field: string, text: string) => {
        if (field === 'mode') {
          const targetMode = normalizeMode(text || 'lexical')
          const saved = embeddingSection(profile.getSnapshot().value)
          if (targetMode !== 'local') {
            const localEp = form.field('endpoint').text.trim()
            const localMo = form.field('model').text.trim()
            const localDm = parseOptionalDimensions(form.field('dimensions').text)
            const localInvalidOrPartial = (['endpoint', 'model', 'dimensions'] as const).some(f => form.field(f).invalid)
              || (!(localEp === '' && localMo === '' && localDm === undefined)
                && !(localEp !== '' && localMo !== '' && !Number.isNaN(localDm)))
            if (localInvalidOrPartial) {
              for (const localField of ['endpoint', 'model', 'dimensions'] as const) {
                actions.edit(localField, saved[localField] ?? '')
                if (form.field(localField).invalid) actions.edit(localField, '')
              }
            }
          }
          if (targetMode !== 'remote') {
            const remoteEp = form.field('remoteEndpoint').text.trim()
            const remoteMo = form.field('remoteModel').text.trim()
            const remoteKey = form.field('remoteApiKeyEnv').text.trim()
            const remoteDm = parseOptionalDimensions(form.field('remoteDimensions').text)
            const remoteAuthG = form.field('remoteAuthorizeGlobal').text === 'true'
            const remoteAuthS = form.field('remoteAuthorizeSession').text === 'true'
            const remoteWs = parseWorkspaceIds(form.field('remoteWorkspaceIds').text)
            const remoteAllEmptyNow = remoteEp === '' && remoteMo === '' && remoteKey === ''
              && remoteDm === undefined && !remoteAuthG && !remoteAuthS && remoteWs.length === 0
            const remoteCompleteNow = remoteEp !== '' && remoteMo !== '' && !Number.isNaN(remoteDm)
            const remoteInvalidOrPartial = (['remoteEndpoint', 'remoteModel', 'remoteApiKeyEnv', 'remoteDimensions'] as const)
              .some(f => form.field(f).invalid)
              || (!remoteAllEmptyNow && !remoteCompleteNow)
            if (remoteInvalidOrPartial) {
              for (const remoteField of ['remoteEndpoint', 'remoteModel', 'remoteApiKeyEnv', 'remoteDimensions'] as const) {
                actions.edit(remoteField, saved[remoteField] ?? '')
                if (form.field(remoteField).invalid) actions.edit(remoteField, '')
              }
              actions.edit('remoteAuthorizeGlobal', saved.remoteAuthorizeGlobal ?? 'false')
              actions.edit('remoteAuthorizeSession', saved.remoteAuthorizeSession ?? 'false')
              actions.edit('remoteWorkspaceIds', saved.remoteWorkspaceIds ?? '[]')
            }
          }
        }
        if (text.trim() === '' && clearableTextFields.has(field)) {
          actions.edit(field, '')
        } else {
          actions.edit(field, text)
        }
      },
      save: () => {
        if (!store.getSnapshot().invalid) actions.save()
      },
    },
    dispose: () => { form.dispose() },
  }
}
