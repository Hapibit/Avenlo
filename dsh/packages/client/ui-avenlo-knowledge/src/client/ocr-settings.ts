/** Stage local scanned PDF OCR directories over the official revisioned profile configuration. */
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  SettingsFormModel, settingsTextField,
  type SettingsFieldSpec, type SettingsFieldState, type SettingsFormActions, type SettingsFormShell,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { KnowledgeProfileConfig } from './embedding-settings.ts'

const ABSOLUTE_DIRECTORY_PATH = /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/u
const FORBIDDEN_PATH_CHARS = /[\r\n\t\0]/u

interface OcrFields {
  readonly runtimeDirectory?: string
  readonly modelDirectory?: string
}

/** Projected state of the local scanned PDF OCR settings form. */
export interface OcrSettingsState extends SettingsFormShell {
  /** Staged external OCR runtime directory field state. */
  readonly runtimeDirectory: SettingsFieldState
  /** Staged PP-OCRv5 model directory field state. */
  readonly modelDirectory: SettingsFieldState
  /** True when only one of the two required directory paths is populated. */
  readonly incomplete: boolean
  /** True when the committed profile configuration holds both OCR directories. */
  readonly configured: boolean
}

/** Reactive store, staged form actions, and subscription teardown for local PDF OCR settings. */
export interface OcrSettingsBinding {
  /** Projected snapshot store consumed by the OCR settings card. */
  readonly store: SnapshotStore<OcrSettingsState>
  /** Edit, reset, save, and discard actions scoped to `localPdfOcr`. */
  readonly actions: SettingsFormActions
  /** Release the underlying profile snapshot subscription. */
  readonly dispose: () => void
}

function ocrSection(layer: unknown): OcrFields {
  if (typeof layer !== 'object' || layer === null || !('localPdfOcr' in layer)) return {}
  const ocr = layer.localPdfOcr
  if (typeof ocr !== 'object' || ocr === null) return {}
  return {
    ...('runtimeDirectory' in ocr && typeof ocr.runtimeDirectory === 'string'
      ? { runtimeDirectory: ocr.runtimeDirectory }
      : {}),
    ...('modelDirectory' in ocr && typeof ocr.modelDirectory === 'string'
      ? { modelDirectory: ocr.modelDirectory }
      : {}),
  }
}

/**
 * Validate a browser-entered local directory path without Node path helpers.
 * @param name - Field name inside the staged OCR form.
 * @returns Field specification accepting an empty clear or trimmed absolute path.
 */
export function directoryPathField(name: string): SettingsFieldSpec {
  const field = settingsTextField(name)
  return {
    ...field,
    parse(text) {
      if (FORBIDDEN_PATH_CHARS.test(text)) return undefined
      const value = field.parse(text)
      if (value?.kind !== 'set') return value
      const trimmed = text.trim()
      return ABSOLUTE_DIRECTORY_PATH.test(trimmed) ? { kind: 'set', value: trimmed } : undefined
    },
  }
}

/**
 * Bind the local scanned PDF OCR form to `localPdfOcr` without mutating sibling profile keys.
 * @param profile - Shared `'avenlo-knowledge'` revisioned profile configuration form.
 * @returns Store, staged actions, and disposer for the OCR settings card.
 */
export function createOcrSettings(profile: ConfigForm<KnowledgeProfileConfig>): OcrSettingsBinding {
  const form: SettingsFormModel<OcrFields> = new SettingsFormModel<OcrFields>({
    getSnapshot() {
      const snapshot = profile.getSnapshot()
      return {
        ...snapshot,
        value: ocrSection(snapshot.value),
        base: ocrSection(snapshot.base),
        user: ocrSection(snapshot.user),
      }
    },
    subscribe: listener => profile.subscribe(listener),
    mutate: (ops, revision) => {
      const nextUser = new Map(Object.entries(ocrSection(profile.getSnapshot().user)))
      for (const op of ops) {
        const key = op.path[0]
        if (key !== 'runtimeDirectory' && key !== 'modelDirectory') continue
        if (op.op === 'unset') nextUser.delete(key)
        else nextUser.set(key, String(op.value))
      }
      const runtimeDirectory = form.field('runtimeDirectory').text.trim()
      const modelDirectory = form.field('modelDirectory').text.trim()
      if (nextUser.size === 0 || (runtimeDirectory === '' && modelDirectory === '')) {
        return profile.mutate([{ op: 'unset', path: ['localPdfOcr'] }], revision)
      }
      if (runtimeDirectory === '' || modelDirectory === '') return Promise.resolve(false)
      return profile.mutate([{
        op: 'set',
        path: ['localPdfOcr'],
        value: { runtimeDirectory, modelDirectory },
      }], revision)
    },
  }, [directoryPathField('runtimeDirectory'), directoryPathField('modelDirectory')])

  const store = form.bind((): OcrSettingsState => {
    const shell = form.shell()
    const runtimeDirectory = form.field('runtimeDirectory')
    const modelDirectory = form.field('modelDirectory')
    const saved = profile.getSnapshot().value?.localPdfOcr
    const configured = Boolean(saved?.runtimeDirectory?.trim() && saved.modelDirectory?.trim())
    const hasRuntime = runtimeDirectory.text.trim() !== ''
    const hasModel = modelDirectory.text.trim() !== ''
    const incomplete = hasRuntime !== hasModel
    return {
      ...shell,
      runtimeDirectory,
      modelDirectory,
      incomplete,
      configured,
      invalid: shell.invalid || incomplete,
    }
  })
  const actions = form.actions()
  return {
    store,
    actions: {
      ...actions,
      edit: (field: string, text: string) => {
        if (text.trim() === '' && !FORBIDDEN_PATH_CHARS.test(text)) {
          const snapshot = profile.getSnapshot()
          const userFields = ocrSection(snapshot.user)
          const valueFields = ocrSection(snapshot.value)
          if (Object.hasOwn(userFields, field) || !Object.hasOwn(valueFields, field)) actions.resetField(field)
          else actions.edit(field, '')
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
