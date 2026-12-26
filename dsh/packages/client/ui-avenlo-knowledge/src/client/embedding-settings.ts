/** Stage knowledge embedding choices over the official revisioned profile configuration. */
import type {
  BailianEmbeddingSettings,
  BailianRerankSettings,
  KnowledgeEmbeddingMode,
  KnowledgeRerankMode,
  LocalRerankSettings,
} from '@deepseek-ai/dsh-avenlo-knowledge/types'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  SettingsFormModel, settingsTextField,
  type SettingsFieldSpec, type SettingsFieldState, type SettingsFormActions, type SettingsFormShell,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'

const MODEL_OPTIONS: Record<BailianEmbeddingSettings['model'], true> = {
  'text-embedding-v4': true,
  'qwen3.7-text-embedding': true,
}
const REGION_OPTIONS: Record<BailianEmbeddingSettings['region'], true> = { beijing: true, singapore: true }

/** Client-side model options checked against the Host settings contract. */
export const bailianEmbeddingModels = Object.keys(MODEL_OPTIONS)

interface EmbeddingFields {
  readonly endpoint?: string
  readonly model?: string
  readonly mode?: string
  readonly region?: string
  readonly bailianModel?: string
  readonly workspaceIds?: string
}

/** Shared revisioned profile settings stored under the `'avenlo-knowledge'` namespace. */
export interface KnowledgeProfileConfig {
  readonly ragflow?: { readonly endpoint?: string; readonly workspaceDatasets?: Readonly<Record<string, string>> }
  readonly localEmbedding?: Pick<EmbeddingFields, 'endpoint' | 'model'>
  readonly embeddingMode?: KnowledgeEmbeddingMode
  readonly bailianEmbedding?: BailianEmbeddingSettings
  readonly rerankMode?: KnowledgeRerankMode
  readonly localRerank?: LocalRerankSettings
  readonly bailianRerank?: BailianRerankSettings
  readonly localPdfOcr?: { readonly runtimeDirectory?: string; readonly modelDirectory?: string }
}

/** Projected state of the workspace knowledge embedding configuration form. */
export interface EmbeddingSettingsState extends SettingsFormShell {
  readonly endpoint: SettingsFieldState
  readonly model: SettingsFieldState
  readonly incomplete: boolean
  readonly configured: boolean
  readonly showLocal: boolean
  readonly mode: string
  readonly region: string
  readonly bailianModel: string
  readonly workspaceIds: readonly string[]
  readonly savedMode?: string | undefined
  readonly savedWorkspaceIds?: readonly string[] | undefined
}

function parseWorkspaceIds(text: string): readonly string[] {
  try {
    const ids: unknown = JSON.parse(text)
    if (Array.isArray(ids) && ids.every((id: unknown): id is string => typeof id === 'string' && id.trim() !== '')) return ids
  } catch (error) {
    // An unset or malformed JSON field falls back to empty authorizations; log unexpected non-SyntaxError faults.
    if (!(error instanceof SyntaxError)) {
      console.warn('[ui-avenlo-knowledge] failed to parse saved embedding workspaceIds:', error)
    }
  }
  return []
}

function embeddingSection(layer: unknown): EmbeddingFields {
  if (typeof layer !== 'object' || layer === null) return {}
  const local = 'localEmbedding' in layer ? layer.localEmbedding : undefined
  const bailian = 'bailianEmbedding' in layer ? layer.bailianEmbedding : undefined
  return {
    ...(typeof local === 'object' && local !== null ? local : {}),
    ...('embeddingMode' in layer && typeof layer.embeddingMode === 'string' ? { mode: layer.embeddingMode } : {}),
    ...(typeof bailian === 'object' && bailian !== null ? {
      ...('region' in bailian && typeof bailian.region === 'string' ? { region: bailian.region } : {}),
      ...('model' in bailian && typeof bailian.model === 'string' ? { bailianModel: bailian.model } : {}),
      ...('workspaceIds' in bailian && Array.isArray(bailian.workspaceIds) ? { workspaceIds: JSON.stringify(bailian.workspaceIds) } : {}),
    } : {}),
  }
}

function loopbackEndpoint(): SettingsFieldSpec {
  const field = settingsTextField('endpoint')
  return {
    ...field,
    parse(text) {
      const value = field.parse(text)
      if (value?.kind !== 'set') return value
      try {
        const input = text.trim()
        const authority = /^https?:\/\/([^/\\\s?#]+)(?:\/|$)/iu.exec(input)?.[1]
        if (authority === undefined || authority.includes('@') || /[?#\\\t\r\n]/u.test(input)) return undefined
        return ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(input).hostname) ? value : undefined
      } catch {
        return undefined
      }
    },
  }
}

/** Reactive store, staged form actions, and disposer for workspace embedding settings. */
export interface EmbeddingSettingsBinding {
  readonly store: SnapshotStore<EmbeddingSettingsState>
  readonly actions: SettingsFormActions
  readonly dispose: () => void
}

/**
 * Bind the embedding form without touching any other path in the namespace.
 * @param profile - Shared `'avenlo-knowledge'` revisioned profile configuration form.
 * @returns Store, staged actions, and disposer for the embedding settings card.
 */
export function createEmbeddingSettings(profile: ConfigForm<KnowledgeProfileConfig>): EmbeddingSettingsBinding {
  const form: SettingsFormModel<EmbeddingFields> = new SettingsFormModel<EmbeddingFields>({
    getSnapshot() {
      const snapshot = profile.getSnapshot()
      return {
        ...snapshot,
        value: {
          region: 'beijing' satisfies BailianEmbeddingSettings['region'],
          bailianModel: 'text-embedding-v4' satisfies BailianEmbeddingSettings['model'],
          workspaceIds: '[]',
          ...embeddingSection(snapshot.value),
        },
        base: embeddingSection(snapshot.base),
        user: embeddingSection(snapshot.user),
      }
    },
    subscribe: listener => profile.subscribe(listener),
    mutate: (ops, revision) => {
      const local = ['bailian', 'lexical'].includes(form.field('mode').text) ? []
        : ops.filter(op => op.path[0] === 'endpoint' || op.path[0] === 'model')
      const mode = ops.find(op => op.path[0] === 'mode')
      const cloudChanged = ops.some(op => ['region', 'bailianModel', 'workspaceIds'].includes(op.path[0] ?? ''))
      const changes: Array<Parameters<typeof profile.mutate>[0][number]> = local.length === 2 && local.every(op => op.op === 'unset')
        ? [{ op: 'unset', path: ['localEmbedding'] }]
        : local.map(op => op.op === 'unset'
          ? { op: 'unset', path: ['localEmbedding', ...op.path] }
          : { op: 'set', path: ['localEmbedding', ...op.path], value: String(op.value) })
      if (cloudChanged || (mode?.op === 'set' && mode.value === 'bailian')) {
        changes.push({ op: 'set', path: ['bailianEmbedding'], value: {
          region: form.field('region').text,
          model: form.field('bailianModel').text,
          workspaceIds: [...parseWorkspaceIds(form.field('workspaceIds').text)],
        } })
      }
      if (mode !== undefined) changes.push(mode.op === 'unset'
        ? { op: 'unset', path: ['embeddingMode'] }
        : { op: 'set', path: ['embeddingMode'], value: String(mode.value) })
      return profile.mutate(changes, revision)
    },
  }, [loopbackEndpoint(), ...['model', 'mode', 'region', 'bailianModel', 'workspaceIds'].map(settingsTextField)])

  const store = form.bind((): EmbeddingSettingsState => {
    const shell = form.shell()
    const endpoint = form.field('endpoint')
    const model = form.field('model')
    const draftMode = form.field('mode').text
    const region = form.field('region').text
    const bailianModel = form.field('bailianModel').text
    const workspaceIds = parseWorkspaceIds(form.field('workspaceIds').text)
    const saved = profile.getSnapshot().value
    const savedHasLocal = Boolean(saved?.localEmbedding?.endpoint && saved.localEmbedding.model)
    const savedMode = saved?.embeddingMode || (savedHasLocal ? 'local' : 'lexical')
    const savedWorkspaceIds = saved?.bailianEmbedding?.workspaceIds ?? []
    const configured = saved?.embeddingMode === 'bailian' ? savedWorkspaceIds.length > 0
      : saved?.embeddingMode !== 'lexical' && savedHasLocal
    const hasEndpoint = endpoint.text.trim() !== ''
    const hasModel = model.text.trim() !== ''
    const incomplete = (hasEndpoint !== hasModel) || (draftMode === 'local' && !hasEndpoint)
    const mode = draftMode || (hasEndpoint || hasModel ? 'local' : 'lexical')
    const invalidBailian = !Object.hasOwn(MODEL_OPTIONS, bailianModel) || !Object.hasOwn(REGION_OPTIONS, region)
    const showLocal = mode === 'local'
    return {
      ...shell, endpoint, model, incomplete: showLocal && incomplete, configured, showLocal, mode, region, bailianModel, workspaceIds,
      savedMode, savedWorkspaceIds,
      invalid: shell.invalid || (showLocal && incomplete) || (draftMode === 'bailian' && invalidBailian),
    }
  })
  const actions = form.actions()
  return {
    store,
    actions: {
      ...actions,
      edit: (field: string, text: string) => {
        if (field === 'mode' && ['bailian', 'lexical'].includes(text)) {
          const saved = embeddingSection(profile.getSnapshot().value)
          for (const localField of ['endpoint', 'model'] as const) {
            if (form.field(localField).invalid) {
              actions.edit(localField, saved[localField] ?? '')
              if (form.field(localField).invalid) actions.edit(localField, '')
            }
          }
        }
        if (text.trim() === '') actions.resetField(field)
        else actions.edit(field, text)
      },
      save: () => {
        if (!store.getSnapshot().invalid) actions.save()
      },
    },
    dispose: () => { form.dispose() },
  }
}
