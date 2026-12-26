/** Stage optional cross-encoder rerank choices over the official revisioned profile configuration. */
import type { BailianRerankSettings, KnowledgeRerankMode } from '@deepseek-ai/dsh-avenlo-knowledge/types'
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
import type { KnowledgeProfileConfig } from './embedding-settings.ts'

const MODEL_OPTIONS: Record<BailianRerankSettings['model'], true> = {
  'qwen3-rerank': true,
  'gte-rerank-v2': true,
}

const REGION_OPTIONS: Record<BailianRerankSettings['region'], true> = {
  beijing: true,
  singapore: true,
}

/** Client-side Bailian rerank model choices aligned with the Host settings schema. */
export const bailianRerankModels = Object.keys(MODEL_OPTIONS)

interface RerankFields {
  readonly endpoint?: string
  readonly model?: string
  readonly mode?: string
  readonly region?: string
  readonly bailianModel?: string
  readonly workspaceIds?: string
}

/** Projected state of the optional cross-encoder rerank settings form. */
export interface RerankSettingsState extends SettingsFormShell {
  /** Loopback HTTP(S) `/v1/rerank` endpoint field state. */
  readonly endpoint: SettingsFieldState
  /** Local reranker model identifier field state. */
  readonly model: SettingsFieldState
  /** True when local reranking is selected without both endpoint and model. */
  readonly incomplete: boolean
  /** True when the saved profile configuration actively enables local or Bailian reranking. */
  readonly configured: boolean
  /** True when the local reranker fields are visible. */
  readonly showLocal: boolean
  /** Current draft rerank mode (`'off'`, `'local'`, or `'bailian'`). */
  readonly mode: KnowledgeRerankMode
  /** Selected Model Studio region for Bailian reranking. */
  readonly region: string
  /** Selected Model Studio reranker model identifier. */
  readonly bailianModel: string
  /** Workspace IDs independently authorized for Bailian reranking. */
  readonly workspaceIds: readonly string[]
}

/** Reactive store, staged form actions, and disposer for optional rerank settings. */
export interface RerankSettingsBinding {
  /** Projected snapshot store consumed by {@link KnowledgeRerankSettings}. */
  readonly store: SnapshotStore<RerankSettingsState>
  /** Edit, reset, save, and discard actions scoped to rerank keys. */
  readonly actions: SettingsFormActions
  /** Release the underlying profile snapshot subscription. */
  readonly dispose: () => void
}

function parseWorkspaceIds(text: string): readonly string[] {
  try {
    const ids: unknown = JSON.parse(text)
    if (Array.isArray(ids) && ids.every((id: unknown): id is string => typeof id === 'string' && id.trim() !== '')) {
      return ids
    }
  } catch (error) {
    // An unset or malformed JSON field falls back to empty authorizations; log unexpected non-SyntaxError faults.
    if (!(error instanceof SyntaxError)) {
      console.warn('[ui-avenlo-knowledge] failed to parse saved rerank workspaceIds:', error)
    }
  }
  return []
}

function rerankSection(layer: unknown): RerankFields {
  if (typeof layer !== 'object' || layer === null) return {}
  const local = 'localRerank' in layer ? layer.localRerank : undefined
  const bailian = 'bailianRerank' in layer ? layer.bailianRerank : undefined
  return {
    ...(typeof local === 'object' && local !== null
      ? {
        ...('endpoint' in local && typeof local.endpoint === 'string' ? { endpoint: local.endpoint } : {}),
        ...('model' in local && typeof local.model === 'string' ? { model: local.model } : {}),
      }
      : {}),
    ...('rerankMode' in layer && typeof layer.rerankMode === 'string' ? { mode: layer.rerankMode } : {}),
    ...(typeof bailian === 'object' && bailian !== null
      ? {
        ...('region' in bailian && typeof bailian.region === 'string' ? { region: bailian.region } : {}),
        ...('model' in bailian && typeof bailian.model === 'string' ? { bailianModel: bailian.model } : {}),
        ...('workspaceIds' in bailian && Array.isArray(bailian.workspaceIds)
          ? { workspaceIds: JSON.stringify(bailian.workspaceIds) }
          : {}),
      }
      : {}),
  }
}

function loopbackRerankEndpoint(): SettingsFieldSpec {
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

function normalizeRerankMode(raw: string): KnowledgeRerankMode {
  if (raw === 'local' || raw === 'bailian') return raw
  return 'off'
}

/**
 * Bind the rerank form to `rerankMode`, `localRerank`, and `bailianRerank` without touching embedding or OCR settings.
 * @param profile - Shared `'avenlo-knowledge'` revisioned profile configuration form.
 * @returns Store, staged actions, and disposer for the rerank settings card.
 */
export function createRerankSettings(profile: ConfigForm<KnowledgeProfileConfig>): RerankSettingsBinding {
  const form: SettingsFormModel<RerankFields> = new SettingsFormModel<RerankFields>({
    getSnapshot() {
      const snapshot = profile.getSnapshot()
      return {
        ...snapshot,
        value: {
          mode: 'off' satisfies KnowledgeRerankMode,
          region: 'beijing' satisfies BailianRerankSettings['region'],
          bailianModel: 'qwen3-rerank' satisfies BailianRerankSettings['model'],
          workspaceIds: '[]',
          ...rerankSection(snapshot.value),
        },
        base: rerankSection(snapshot.base),
        user: rerankSection(snapshot.user),
      }
    },
    subscribe: listener => profile.subscribe(listener),
    mutate: (ops, revision) => {
      const activeMode = normalizeRerankMode(form.field('mode').text)
      const localChanged = ops.some(op => op.path[0] === 'endpoint' || op.path[0] === 'model')
      const modeOp = ops.find(op => op.path[0] === 'mode')
      const cloudChanged = ops.some(op => ['region', 'bailianModel', 'workspaceIds'].includes(op.path[0] ?? ''))
      const changes: Array<Parameters<typeof profile.mutate>[0][number]> = []
      if (activeMode === 'local' && localChanged) {
        const endpoint = form.field('endpoint').text.trim()
        const model = form.field('model').text.trim()
        if (endpoint === '' && model === '') {
          changes.push({ op: 'unset', path: ['localRerank'] })
        } else if (endpoint !== '' && model !== '') {
          changes.push({ op: 'set', path: ['localRerank'], value: { endpoint, model } })
        }
      }
      if (cloudChanged || (modeOp?.op === 'set' && modeOp.value === 'bailian')) {
        changes.push({
          op: 'set',
          path: ['bailianRerank'],
          value: {
            region: form.field('region').text,
            model: form.field('bailianModel').text,
            workspaceIds: [...parseWorkspaceIds(form.field('workspaceIds').text)],
          },
        })
      }
      if (modeOp !== undefined) {
        changes.push(
          modeOp.op === 'unset' || modeOp.value === 'off'
            ? { op: 'set', path: ['rerankMode'], value: 'off' }
            : { op: 'set', path: ['rerankMode'], value: String(modeOp.value) },
        )
      }
      return profile.mutate(changes, revision)
    },
  }, [loopbackRerankEndpoint(), ...['model', 'mode', 'region', 'bailianModel', 'workspaceIds'].map(settingsTextField)])

  const store = form.bind((): RerankSettingsState => {
    const shell = form.shell()
    const endpoint = form.field('endpoint')
    const model = form.field('model')
    const mode = normalizeRerankMode(form.field('mode').text)
    const region = form.field('region').text
    const bailianModel = form.field('bailianModel').text
    const workspaceIds = parseWorkspaceIds(form.field('workspaceIds').text)
    const saved = profile.getSnapshot().value
    const configured = saved?.rerankMode === 'bailian'
      ? (saved.bailianRerank?.workspaceIds.length ?? 0) > 0
      : saved?.rerankMode === 'local' && Boolean(saved.localRerank?.endpoint && saved.localRerank.model)
    const hasEndpoint = endpoint.text.trim() !== ''
    const hasModel = model.text.trim() !== ''
    const showLocal = mode === 'local'
    const incomplete = showLocal && (!hasEndpoint || !hasModel)
    const invalidBailian = !Object.hasOwn(MODEL_OPTIONS, bailianModel) || !Object.hasOwn(REGION_OPTIONS, region)
    const invalidLocal = showLocal && (endpoint.invalid || model.invalid)
    return {
      ...shell,
      endpoint,
      model,
      incomplete,
      configured,
      showLocal,
      mode,
      region,
      bailianModel,
      workspaceIds,
      invalid: shell.invalid || invalidLocal || incomplete || (mode === 'bailian' && invalidBailian),
    }
  })

  const actions = form.actions()
  return {
    store,
    actions: {
      ...actions,
      edit: (field: string, text: string) => {
        if (field === 'mode' && normalizeRerankMode(text) !== 'local') {
          const saved = rerankSection(profile.getSnapshot().value)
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
