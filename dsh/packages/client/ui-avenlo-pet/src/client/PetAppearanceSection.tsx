/** Pet appearance summary, video preview, built-in fallback, Stage-2/custom import, and growth stage controls. */
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type Dispatch,
  type SetStateAction,
} from 'react'
import { Button, Input, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PetCustomAppearance, PetImportFile, PetUpdate, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { NS, PetKey } from './locales.ts'
import { formatPetFailureDetail } from './pet-error.ts'
import {
  PetAvatarPreview,
  PetBuiltinBox,
  PetCustomAppearanceRow,
  PetGrowthStageRow,
} from './PetAppearanceRows.tsx'
import type { PetPageInjected } from './types.ts'
import css from './PetPage.module.css'

export { PetAvatarPreview, PetBuiltinBox }

/** Per-pet draft state persisted in a map across pet switches while `PetPage` remains mounted. */
export function usePetDraft<T>(petId: string, initial: T): readonly [T, (value: T) => void] {
  const [values, setValues] = useState(() => new Map<string, T>())
  const setValue = useCallback((value: T) => {
    setValues(previous => new Map(previous).set(petId, value))
  }, [petId])
  return [values.get(petId) ?? initial, setValue]
}

interface BuiltinRequestDraft {
  requestId: string
  id: string
  version: string
  revision: number
  seen: boolean
}

interface QuickImportVideo {
  readonly fileName: string
  readonly relativePath: string
}

function resolveQuickImportPaths(
  files: readonly { readonly name: string; readonly webkitRelativePath?: string }[],
): QuickImportVideo[] {
  const videos = files.filter(file => /\.(?:webm|mov)$/iu.test(file.name))
  if (videos.length === 0) return []
  const rawPaths = videos.map(file => (file.webkitRelativePath || file.name).replaceAll('\\', '/').replace(/^\/+/u, ''))
  const firstPath = rawPaths[0] ?? ''
  const firstSlash = firstPath.indexOf('/')
  const commonRoot = firstSlash > 0 ? firstPath.slice(0, firstSlash + 1) : ''
  const stripRoot = commonRoot.length > 0 && rawPaths.every(item => item.startsWith(commonRoot))
  return videos.map((file, index) => {
    const raw = rawPaths[index] ?? file.name
    const rel = stripRoot ? raw.slice(commonRoot.length) : file.name
    return { fileName: file.name, relativePath: rel || file.name }
  })
}

function classifyStage2Clip(stem: string): {
  role: 'idle' | 'speaking' | 'action'
  pool: 'idle' | 'event' | 'sleep' | 'drag' | 'click' | 'move' | 'turn' | 'category'
  category?: string
} {
  if (/(?:idle|stand|breath|待机)/iu.test(stem)) return { role: 'idle', pool: 'idle' }
  if (/(?:speak|talk|say|voice|说话|开口)/iu.test(stem)) return { role: 'speaking', pool: 'event', category: '默认' }
  if (/(?:sleep|nap|rest|睡|休息)/iu.test(stem)) return { role: 'action', pool: 'sleep' }
  if (/(?:drag|拎|拖)/iu.test(stem)) return { role: 'action', pool: 'drag' }
  if (/(?:click|tap|poke|点|戳)/iu.test(stem)) return { role: 'action', pool: 'click' }
  if (/(?:move|walk|run|走|跑|移)/iu.test(stem)) return { role: 'action', pool: 'move' }
  if (/(?:turn|flip|转)/iu.test(stem)) return { role: 'action', pool: 'turn' }
  return { role: 'action', pool: 'category', category: '默认' }
}

/**
 * Synthesize a Stage-2 custom pet appearance manifest from selected `.webm`/`.mov` files
 * without overwriting the built-in Stage-1 appearance (`dsh-pet-original`).
 * @param files Selected folder entries with file names and optional relative paths.
 * @returns Validated manifest JSON string and count of recognized video clips.
 */
export function synthesizeStage2Manifest(
  files: readonly { readonly name: string; readonly webkitRelativePath?: string }[],
): { readonly manifestJson: string; readonly videoFiles: number } {
  const resolved = resolveQuickImportPaths(files)
  if (resolved.length === 0) {
    return {
      manifestJson: JSON.stringify({ id: 'custom-stage-2', version: '1.0.0', actions: [] }, null, 2),
      videoFiles: 0,
    }
  }
  const usedNames = new Set<string>()
  const draftActions = resolved.map((entry, index) => {
    const baseStem = entry.fileName.replace(/\.(?:webm|mov)$/iu, '').trim() || `action_${String(index + 1)}`
    let uniqueName = baseStem
    let suffix = 2
    while (usedNames.has(uniqueName)) {
      uniqueName = `${baseStem}_${String(suffix)}`
      suffix += 1
    }
    usedNames.add(uniqueName)
    return {
      name: uniqueName,
      file: entry.relativePath,
      ...classifyStage2Clip(baseStem),
    }
  })

  // resolveAppearance requires exactly one action with role === 'idle' (and pool === 'idle').
  const firstIdleIndex = draftActions.findIndex(action => action.role === 'idle')
  const chosenIdleIndex = Math.max(firstIdleIndex, 0)
  const actions = draftActions.map((action, index) => {
    if (index === chosenIdleIndex) {
      return { name: action.name, file: action.file, role: 'idle', pool: 'idle' }
    }
    if (action.role === 'idle') {
      return { name: action.name, file: action.file, role: 'action', pool: 'category', category: '默认' }
    }
    return action
  })

  return {
    manifestJson: JSON.stringify({ id: 'custom-stage-2', version: '1.0.0', actions }, null, 2),
    videoFiles: resolved.length,
  }
}

function readBrowserFile(file: File, mode: 'text' | 'base64', signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    const cleanup = () => {
      signal.removeEventListener('abort', abort)
      reader.onload = null
      reader.onerror = null
      reader.onabort = null
    }
    const abortReason = (): Error => {
      const reason: unknown = signal.reason
      return reason instanceof Error ? reason : new Error('Pet file read cancelled', { cause: reason })
    }
    const abort = () => { reader.abort(); cleanup(); reject(abortReason()) }
    signal.addEventListener('abort', abort, { once: true })
    reader.onload = () => {
      const result = reader.result
      cleanup()
      if (typeof result !== 'string') { reject(new Error('Selected pet file could not be read')); return }
      resolve(mode === 'text' ? result : result.slice(result.indexOf(',') + 1))
    }
    reader.onerror = () => {
      const error = reader.error
      cleanup()
      reject(error ?? new Error('Selected pet file could not be read'))
    }
    reader.onabort = () => { cleanup(); reject(abortReason()) }
    if (mode === 'text') reader.readAsText(file)
    else reader.readAsDataURL(file)
  })
}

const MAX_APPEARANCE_MANIFEST_BYTES = 256 * 1024
const MAX_APPEARANCE_ACTION_FILES = 128
const MAX_APPEARANCE_ASSET_BYTES = 32 * 1024 * 1024
const MAX_APPEARANCE_TOTAL_ASSET_BYTES = 128 * 1024 * 1024

function validateAppearanceManifestFile(file: File): PetKey | null {
  if (file.size <= 0 || file.size > MAX_APPEARANCE_MANIFEST_BYTES) {
    return 'appearanceManifestTooLarge'
  }
  return null
}

function validateAppearanceVideoFiles(files: readonly File[]): PetKey | null {
  if (files.length > MAX_APPEARANCE_ACTION_FILES) {
    return 'appearanceTooManyFiles'
  }
  let totalBytes = 0
  for (const file of files) {
    if (file.size <= 0 || file.size > MAX_APPEARANCE_ASSET_BYTES) {
      return 'appearanceFileTooLarge'
    }
    totalBytes += file.size
    if (totalBytes > MAX_APPEARANCE_TOTAL_ASSET_BYTES) {
      return 'appearanceTotalTooLarge'
    }
  }
  return null
}

/** Dependencies consumed by `usePetAppearanceController`. */
export interface PetAppearanceControllerParams {
  readonly petId: string
  readonly data: PetView | undefined
  readonly hasCollection: boolean
  readonly t?: TranslateNS<typeof NS> | undefined
  readonly previewAsset: PetPageInjected['previewAsset']
  readonly importBuiltinPetAppearance: PetPageInjected['importBuiltinPetAppearance']
  readonly importAppearance: PetPageInjected['importAppearance']
  readonly importPetAppearance: PetPageInjected['importPetAppearance']
  readonly listCustomAppearances?: PetPageInjected['listCustomAppearances']
  readonly removeCustomAppearance?: PetPageInjected['removeCustomAppearance']
  readonly update: (
    value: PetUpdate,
    success?: PetKey,
    scope?: 'page' | 'growth',
    expectedRevision?: number,
  ) => Promise<boolean>
  readonly run: (
    action: (signal: AbortSignal) => Promise<unknown>,
    success: PetKey,
    scope?: 'page' | 'growth',
  ) => Promise<boolean>
  readonly setFeedback: (value: PetKey | null) => void
  readonly setFeedbackScope: (value: 'page' | 'growth' | 'whisper' | 'proactive') => void
  readonly setFailed: (value: boolean) => void
  readonly setFailureDetail: (value: string | null) => void
}

/** Appearance preview, import, custom library, and growth stage controller state. */
export interface PetAppearanceController {
  readonly isBuiltinAppearance: boolean
  readonly previewKey: string
  readonly preview: { readonly key: string; readonly url: string } | null
  readonly previewFailed: string | null
  readonly setPreviewFailed: Dispatch<SetStateAction<string | null>>
  readonly importBuiltin: () => void
  readonly manifest: File | null
  readonly setManifest: (value: File | null) => void
  readonly videos: File[]
  readonly setVideos: (value: File[]) => void
  readonly customAppearances: PetCustomAppearance[] | null
  readonly libraryFailed: boolean
  readonly removeAppearance: PetCustomAppearance | null
  readonly setRemoveAppearance: (value: PetCustomAppearance | null) => void
  readonly appearanceId: string
  readonly setAppearanceId: (value: string) => void
  readonly appearanceVersion: string
  readonly setAppearanceVersion: (value: string) => void
  readonly bindingStage: { readonly id: string; readonly revision: number } | null
  readonly setBindingStage: (value: { id: string; revision: number } | null) => void
  readonly stageLabel: string
  readonly setStageLabel: (value: string) => void
  readonly editingStageId: string | null
  readonly setEditingStageId: (value: string | null) => void
  readonly removingStageId: string | null
  readonly setRemovingStageId: (value: string | null) => void
  readonly selectAppearanceFolder: (files: readonly File[]) => void
  readonly importSelected: () => void
  readonly quickImportStage2Folder: (selectedFiles: readonly File[]) => void
  readonly refreshAppearanceLibrary: () => Promise<boolean>
  readonly confirmAppearanceRemoval: (entry: PetCustomAppearance) => void
  readonly saveStage: () => Promise<void>
  readonly removeStage: (stageId: string) => Promise<void>
}

/**
 * Unconditionally mount per-pet appearance, preview, import, and growth draft state at `PetPage` level
 * so switching pets never loses drafts or pending appearance tracking while `data === undefined`.
 * @param params Appearance callbacks, active pet id, and feedback setters.
 * @returns Controller state and handlers for appearance and growth sections.
 */
export function usePetAppearanceController({
  petId,
  data,
  hasCollection,
  t,
  previewAsset,
  importBuiltinPetAppearance,
  importAppearance,
  importPetAppearance,
  listCustomAppearances,
  removeCustomAppearance,
  update,
  run,
  setFeedback,
  setFeedbackScope,
  setFailed,
  setFailureDetail,
}: PetAppearanceControllerParams): PetAppearanceController {
  const idleName = data?.appearance?.actions.find(action => action.role === 'idle')?.name
  const isBuiltinAppearance = data?.appearance?.id === 'dsh-pet-original' && data.appearance.version === 'c253868-1'
  const previewId = data?.appearance?.id
  const previewVersion = data?.appearance?.version
  const previewRevision = data?.appearance?.revision
  const previewKey = JSON.stringify([petId, previewId, previewVersion, previewRevision, idleName])
  const [preview, setPreview] = useState<{ key: string; url: string } | null>(null)
  const [previewFailed, setPreviewFailed] = useState<string | null>(null)

  useEffect(() => {
    if (previewId === undefined || previewVersion === undefined || idleName === undefined) return
    const controller = new AbortController()
    let url: string | undefined
    setPreviewFailed(null)
    void previewAsset(petId, previewId, previewVersion, idleName, controller.signal).then((asset) => {
      if (controller.signal.aborted) return
      const mime: string = asset.mime
      if (mime !== 'video/webm' && mime !== 'video/quicktime') throw new Error('Unsupported preview format')
      const bytes = Uint8Array.from(atob(asset.dataBase64), character => character.charCodeAt(0))
      url = URL.createObjectURL(new Blob([bytes], { type: asset.mime }))
      setPreview({ key: previewKey, url })
    }).catch(() => { if (!controller.signal.aborted) setPreviewFailed(previewKey) })
    return () => { controller.abort(); if (url !== undefined) URL.revokeObjectURL(url) }
  }, [petId, previewId, previewVersion, idleName, previewKey, previewAsset])

  const activePetIdRef = useRef(petId)
  activePetIdRef.current = petId
  const customByPetRef = useRef(new Map<string, PetCustomAppearance[] | null>())
  const [builtinRequest, setBuiltinRequest] = usePetDraft<BuiltinRequestDraft | null>(petId, null)
  const [manifest, setManifest] = usePetDraft<File | null>(petId, null)
  const [videos, setVideos] = usePetDraft<File[]>(petId, [])
  const [customAppearances, setCustomAppearances] = usePetDraft<PetCustomAppearance[] | null>(petId, null)
  const [libraryFailed, setLibraryFailed] = usePetDraft(petId, false)
  const [removeAppearance, setRemoveAppearance] = usePetDraft<PetCustomAppearance | null>(petId, null)
  customByPetRef.current.set(petId, customAppearances)
  const [appearanceId, setAppearanceId] = usePetDraft(petId, '')
  const [appearanceVersion, setAppearanceVersion] = usePetDraft(petId, '')
  const [bindingStage, setBindingStage] = usePetDraft<{ id: string; revision: number } | null>(petId, null)
  const [stageLabel, setStageLabel] = usePetDraft(petId, '')
  const [editingStageId, setEditingStageId] = usePetDraft<string | null>(petId, null)
  const [removingStageId, setRemovingStageId] = usePetDraft<string | null>(petId, null)

  const appearanceIdCurrent = data?.appearance?.id
  const appearanceVersionCurrent = data?.appearance?.version
  const appearanceRevisionCurrent = data?.appearance?.revision
  const pendingRequestId = data?.pendingAppearance?.requestId
  const hasData = data !== undefined
  const hasPendingAppearance = data?.pendingAppearance !== null

  useEffect(() => {
    if (builtinRequest === null || !hasData) return
    if (
      appearanceIdCurrent === builtinRequest.id
      && appearanceVersionCurrent === builtinRequest.version
      && appearanceRevisionCurrent === builtinRequest.revision
    ) {
      setBuiltinRequest(null); setFeedbackScope('page'); setFailureDetail(null); setFeedback('builtinConfirmed'); setFailed(false)
    } else if (pendingRequestId === builtinRequest.requestId) {
      if (!builtinRequest.seen) setBuiltinRequest({ ...builtinRequest, seen: true })
    } else if (builtinRequest.seen && !hasPendingAppearance) {
      setBuiltinRequest(null); setFeedbackScope('page'); setFailureDetail(null); setFeedback('builtinUnconfirmed'); setFailed(true)
    }
  }, [
    hasData, hasPendingAppearance, appearanceIdCurrent, appearanceVersionCurrent, appearanceRevisionCurrent,
    pendingRequestId, builtinRequest, setBuiltinRequest, setFeedbackScope, setFailureDetail, setFeedback, setFailed,
  ])

  useEffect(() => {
    if (builtinRequest === null || builtinRequest.seen || !hasData || pendingRequestId === builtinRequest.requestId) return
    const timer = setTimeout(() => {
      setBuiltinRequest(null); setFeedbackScope('page'); setFailureDetail(null); setFeedback('builtinNoResult'); setFailed(false)
    }, 6000)
    return () => { clearTimeout(timer) }
  }, [hasData, builtinRequest, pendingRequestId, setBuiltinRequest, setFeedbackScope, setFailureDetail, setFeedback, setFailed])

  const reportPageValidationError = (key: PetKey): void => {
    setFeedbackScope('page')
    setFailureDetail(null)
    setFeedback(key)
    setFailed(true)
  }

  const importBuiltin = (): void => {
    if (data === undefined) return
    if (data.appearance?.id === 'dsh-pet-original' && data.appearance.version === 'c253868-1') {
      setFeedbackScope('page'); setFailed(false); setFailureDetail(null); setFeedback('builtinAlready'); return
    }
    void run(async (signal) => {
      const result = await importBuiltinPetAppearance(petId, data.revision, signal)
      if (signal.aborted) return
      const pending = result.pendingAppearance
      if (pending !== null) {
        setBuiltinRequest({
          requestId: pending.requestId,
          id: pending.id,
          version: pending.version,
          revision: pending.revision,
          seen: false,
        })
      }
    }, 'prepared')
  }

  const selectManifestFile = (file: File | null): void => {
    if (file !== null) {
      const manifestError = validateAppearanceManifestFile(file)
      if (manifestError !== null) {
        setManifest(null)
        reportPageValidationError(manifestError)
        return
      }
    }
    setManifest(file)
  }

  const selectVideoFiles = (files: File[]): void => {
    if (files.length > 0) {
      const videoError = validateAppearanceVideoFiles(files)
      if (videoError !== null) {
        setVideos([])
        reportPageValidationError(videoError)
        return
      }
    }
    setVideos(files)
  }

  const selectAppearanceFolder = (files: readonly File[]): void => {
    const json = files.filter(file => /\.json$/iu.test(file.name))
    const preferred = json.filter(file => file.name.toLowerCase() === 'manifest.json')
    const candidates = preferred.length > 0 ? preferred : json
    const selectedManifest = candidates.length === 1 ? candidates[0] : undefined
    if (selectedManifest === undefined) {
      reportPageValidationError('appearanceFolderManifest')
      return
    }
    const manifestError = validateAppearanceManifestFile(selectedManifest)
    if (manifestError !== null) {
      reportPageValidationError(manifestError)
      return
    }
    const manifestPath = selectedManifest.webkitRelativePath || ''
    const root = manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1)
    const matchedVideos = files.filter(
      file => /\.(webm|mov)$/iu.test(file.name) && (file.webkitRelativePath || '').startsWith(root),
    )
    const videoError = validateAppearanceVideoFiles(matchedVideos)
    if (videoError !== null) {
      reportPageValidationError(videoError)
      return
    }
    setManifest(selectedManifest)
    setVideos(matchedVideos)
  }

  const libraryRequestRef = useRef<AbortController | null>(null)
  useEffect(() => () => { libraryRequestRef.current?.abort(); libraryRequestRef.current = null }, [])

  const refreshAppearanceLibrary = (): Promise<boolean> => {
    if (listCustomAppearances === undefined) return Promise.resolve(false)
    const targetPetId = petId
    setRemoveAppearance(null)
    setLibraryFailed(false)
    libraryRequestRef.current?.abort()
    const controller = new AbortController()
    libraryRequestRef.current = controller
    return listCustomAppearances(controller.signal).then((entries) => {
      if (controller.signal.aborted || activePetIdRef.current !== targetPetId) return false
      customByPetRef.current.set(targetPetId, entries)
      setCustomAppearances(entries)
      return true
    }).catch((error: unknown) => {
      if (controller.signal.aborted || activePetIdRef.current !== targetPetId) return false
      setLibraryFailed(true)
      setFeedbackScope('page')
      setFailed(true)
      setFeedback('writeFailed')
      setFailureDetail(formatPetFailureDetail(error, t?.('writeFailed') ?? 'writeFailed'))
      return false
    }).finally(() => {
      if (libraryRequestRef.current === controller) libraryRequestRef.current = null
    })
  }

  const importSelected = (): void => {
    if (manifest === null || videos.length === 0 || data === undefined) {
      reportPageValidationError('importMissing')
      return
    }
    const manifestError = validateAppearanceManifestFile(manifest)
    if (manifestError !== null) {
      reportPageValidationError(manifestError)
      return
    }
    const videoError = validateAppearanceVideoFiles(videos)
    if (videoError !== null) {
      reportPageValidationError(videoError)
      return
    }
    const targetPetId = petId
    void run(async (signal) => {
      const manifestJson = await readBrowserFile(manifest, 'text', signal)
      let parsedManifest: unknown
      try {
        parsedManifest = JSON.parse(manifestJson)
      } catch {
        throw new Error(t?.('appearanceManifestInvalidJson') ?? 'appearanceManifestInvalidJson')
      }
      if (typeof parsedManifest !== 'object' || parsedManifest === null || Array.isArray(parsedManifest)) {
        throw new Error(t?.('appearanceManifestInvalidJson') ?? 'appearanceManifestInvalidJson')
      }
      const files: PetImportFile[] = []
      const manifestPath = manifest.webkitRelativePath || ''
      const root = manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1)
      for (const file of videos) {
        const encoded = await readBrowserFile(file, 'base64', signal)
        const relative = file.webkitRelativePath || ''
        const path = relative.startsWith(root) ? relative.slice(root.length) : relative
        files.push({ path: path || file.name, dataBase64: encoded })
      }
      signal.throwIfAborted()
      if (!hasCollection) await importAppearance(manifestJson, files, data.revision, signal)
      else await importPetAppearance(petId, manifestJson, files, data.revision, signal)
    }, 'submitted').then((ok) => {
      if (ok && activePetIdRef.current === targetPetId) void refreshAppearanceLibrary()
    })
  }

  const quickImportStage2Folder = (selectedFiles: readonly File[]): void => {
    const videoEntries = selectedFiles.filter(file => /\.(?:webm|mov)$/iu.test(file.name))
    if (videoEntries.length === 0) {
      reportPageValidationError('quickImportNoVideos')
      return
    }
    const videoError = validateAppearanceVideoFiles(videoEntries)
    if (videoError !== null) {
      reportPageValidationError(videoError)
      return
    }
    const synthesized = synthesizeStage2Manifest(videoEntries)
    const resolved = resolveQuickImportPaths(videoEntries)
    if (data === undefined) return
    const targetPetId = petId
    void run(async (signal) => {
      const files: PetImportFile[] = []
      for (const [index, file] of videoEntries.entries()) {
        const encoded = await readBrowserFile(file, 'base64', signal)
        files.push({ path: resolved[index]?.relativePath || file.name, dataBase64: encoded })
      }
      signal.throwIfAborted()
      if (!hasCollection) await importAppearance(synthesized.manifestJson, files, data.revision, signal)
      else await importPetAppearance(petId, synthesized.manifestJson, files, data.revision, signal)
    }, 'submitted').then((ok) => {
      if (ok && activePetIdRef.current === targetPetId) void refreshAppearanceLibrary()
    })
  }

  const confirmAppearanceRemoval = (entry: PetCustomAppearance): void => {
    if (removeCustomAppearance === undefined || entry.used) return
    const targetPetId = petId
    void run(async (signal) => {
      await removeCustomAppearance(entry.id, entry.version, signal)
      signal.throwIfAborted()
      const current = customByPetRef.current.get(targetPetId) ?? null
      const next = current?.filter(item => item.id !== entry.id || item.version !== entry.version) ?? null
      customByPetRef.current.set(targetPetId, next)
      if (activePetIdRef.current !== targetPetId) return
      setCustomAppearances(next)
      setRemoveAppearance(null)
    }, 'customAppearanceRemoved')
  }

  const saveStage = async (): Promise<void> => {
    if (data === undefined || !stageLabel.trim()) return
    let stages = data.growth.stages
    if (editingStageId !== null) {
      if (!stages.some(stage => stage.id === editingStageId)) return
      stages = stages.map(stage => stage.id === editingStageId ? { ...stage, label: stageLabel.trim() } : stage)
    } else {
      if (data.appearance === null) return
      let number = 1
      while (stages.some(stage => stage.id === `stage-${String(number)}`)) number++
      stages = [
        ...stages,
        {
          id: `stage-${String(number)}`,
          label: stageLabel.trim(),
          appearanceId: data.appearance.id,
          appearanceVersion: data.appearance.version,
        },
      ]
    }
    if (await update({ growth: { stages } }, 'saved', 'growth')) { setStageLabel(''); setEditingStageId(null) }
  }

  const removeStage = async (stageId: string): Promise<void> => {
    if (data === undefined || !data.growth.stages.some(stage => stage.id === stageId)) return
    const stages = data.growth.stages.filter(stage => stage.id !== stageId)
    const growth = data.growth.currentStageId === stageId ? { stages, currentStageId: null } : { stages }
    if (await update({ growth }, 'saved', 'growth')) {
      setRemovingStageId(null)
      if (editingStageId === stageId) { setEditingStageId(null); setStageLabel('') }
    }
  }

  return {
    isBuiltinAppearance, previewKey, preview, previewFailed, setPreviewFailed, importBuiltin,
    manifest, setManifest: selectManifestFile, videos, setVideos: selectVideoFiles,
    customAppearances, libraryFailed, removeAppearance, setRemoveAppearance,
    appearanceId, setAppearanceId, appearanceVersion, setAppearanceVersion,
    bindingStage, setBindingStage, stageLabel, setStageLabel,
    editingStageId, setEditingStageId, removingStageId, setRemovingStageId,
    selectAppearanceFolder, importSelected, quickImportStage2Folder,
    refreshAppearanceLibrary, confirmAppearanceRemoval, saveStage, removeStage,
  }
}

/**
 * Growth stage bindings, Stage-2 folder quick import, manual manifest import, and custom appearance library cards.
 * @param props Active pet identity, view, appearance controller, feedback state, and owner callbacks.
 * @returns Growth and appearance import cards.
 */
export const PetAppearanceSection = memo(function PetAppearanceSection({
  petId,
  fieldId,
  data,
  ready,
  desktopAvailable,
  t,
  controller,
  feedbackScope,
  feedback,
  failed,
  failureDetail,
  update,
  listCustomAppearances,
  removeCustomAppearance,
}: {
  readonly petId: string
  readonly fieldId: string
  readonly data: PetView
  readonly ready: boolean
  readonly desktopAvailable: boolean
  readonly t: TranslateNS<typeof NS>
  readonly controller: PetAppearanceController
  readonly feedbackScope: 'page' | 'growth' | 'whisper' | 'proactive'
  readonly feedback: PetKey | null
  readonly failed: boolean
  readonly failureDetail: string | null
  readonly update: PetAppearanceControllerParams['update']
  readonly listCustomAppearances?: PetPageInjected['listCustomAppearances']
  readonly removeCustomAppearance?: PetPageInjected['removeCustomAppearance']
}): React.JSX.Element {
  const {
    manifest, setManifest, videos, setVideos, customAppearances, libraryFailed, removeAppearance, setRemoveAppearance,
    appearanceId, setAppearanceId, appearanceVersion, setAppearanceVersion, bindingStage, setBindingStage,
    stageLabel, setStageLabel, editingStageId, setEditingStageId, removingStageId, setRemovingStageId,
    selectAppearanceFolder, importSelected, quickImportStage2Folder, refreshAppearanceLibrary,
    confirmAppearanceRemoval, saveStage, removeStage,
  } = controller

  const autoLoadedPetsRef = useRef(new Set<string>())
  const actionsRef = useRef({
    data, t, update, appearanceId, appearanceVersion, setBindingStage, setStageLabel,
    setEditingStageId, setRemovingStageId, setAppearanceId, setAppearanceVersion,
    setRemoveAppearance, confirmAppearanceRemoval, removeStage, refreshAppearanceLibrary,
  })
  actionsRef.current = {
    data, t, update, appearanceId, appearanceVersion, setBindingStage, setStageLabel,
    setEditingStageId, setRemovingStageId, setAppearanceId, setAppearanceVersion,
    setRemoveAppearance, confirmAppearanceRemoval, removeStage, refreshAppearanceLibrary,
  }
  useEffect(() => {
    if (!ready || listCustomAppearances === undefined || removeCustomAppearance === undefined) return
    if (customAppearances !== null || libraryFailed || autoLoadedPetsRef.current.has(petId)) return
    const targetPetId = petId
    void actionsRef.current.refreshAppearanceLibrary().then((ok) => {
      if (ok) autoLoadedPetsRef.current.add(targetPetId)
    })
  }, [ready, listCustomAppearances, removeCustomAppearance, customAppearances, libraryFailed, petId])

  const handlers = useMemo(() => ({
    onGrowthEnabledChange: (enabled: boolean) => {
      void actionsRef.current.update({ growth: { enabled } }, 'saved', 'growth')
    },
    onUseCurrentAsFirstStage: () => {
      const a = actionsRef.current
      const appearance = a.data.appearance
      if (appearance === null) return
      void a.update({
        growth: {
          stages: [{ id: 'stage-1', label: a.t('firstStageName'), appearanceId: appearance.id, appearanceVersion: appearance.version }],
          currentStageId: 'stage-1',
        },
      }, 'saved', 'growth')
    },
    onApplyStage: (stageId: string) => {
      void actionsRef.current.update({ growth: { currentStageId: stageId } }, 'prepared', 'growth')
    },
    onStartBindStage: (stageId: string) => {
      const a = actionsRef.current
      a.setBindingStage({ id: stageId, revision: a.data.revision })
    },
    onEditStage: (stageId: string, label: string) => {
      const a = actionsRef.current
      a.setEditingStageId(stageId)
      a.setStageLabel(label)
      a.setRemovingStageId(null)
    },
    onStartRemoveStage: (stageId: string) => {
      actionsRef.current.setRemovingStageId(stageId)
    },
    onConfirmBindStage: (stageId: string, revision: number) => {
      const a = actionsRef.current
      const currentAppearance = a.data.appearance
      if (currentAppearance === null) return
      const stages = a.data.growth.stages.map(row => (
        row.id === stageId
          ? { ...row, appearanceId: currentAppearance.id, appearanceVersion: currentAppearance.version }
          : row
      ))
      void a.update({ growth: { stages } }, 'saved', 'growth', revision).then((ok) => {
        if (ok) actionsRef.current.setBindingStage(null)
      })
    },
    onCancelBindStage: () => { actionsRef.current.setBindingStage(null) },
    onConfirmRemoveStage: (stageId: string) => { void actionsRef.current.removeStage(stageId) },
    onCancelRemoveStage: () => { actionsRef.current.setRemovingStageId(null) },
    onStageLabelChange: (event: ChangeEvent<HTMLInputElement>) => {
      actionsRef.current.setStageLabel(event.target.value)
    },
    onCancelEditStage: () => {
      actionsRef.current.setEditingStageId(null)
      actionsRef.current.setStageLabel('')
    },
    onAppearanceIdChange: (event: ChangeEvent<HTMLInputElement>) => {
      actionsRef.current.setAppearanceId(event.target.value)
    },
    onAppearanceVersionChange: (event: ChangeEvent<HTMLInputElement>) => {
      actionsRef.current.setAppearanceVersion(event.target.value)
    },
    onApplyManualAppearance: () => {
      const a = actionsRef.current
      void a.update({ appearance: { id: a.appearanceId.trim(), version: a.appearanceVersion.trim() } }, 'prepared')
    },
    onUseCustomAppearance: (id: string, version: string) => {
      void actionsRef.current.update({ appearance: { id, version } }, 'prepared')
    },
    onStartRemoveCustomAppearance: (entry: PetCustomAppearance) => {
      actionsRef.current.setRemoveAppearance(entry)
    },
    onConfirmRemoveCustomAppearance: (entry: PetCustomAppearance) => {
      actionsRef.current.confirmAppearanceRemoval(entry)
    },
    onCancelRemoveCustomAppearance: () => {
      actionsRef.current.setRemoveAppearance(null)
    },
    onRefreshCustomAppearances: () => {
      void actionsRef.current.refreshAppearanceLibrary()
    },
  }), [])

  return <>
    <section className={css.flatSection} aria-label={t('growth')}>
      <div className={css.cardHead}>
        <div className={css.cardTitleGroup}>
          <h3 className={css.sectionTitle}>{t('growth')}</h3>
          <span className={css.hint}>{t('growthHint')}</span>
        </div>
        <div className={css.cardActions}>
          <Switch
            label={t('growthEnabled')}
            checked={data.growth.enabled}
            disabled={!ready}
            onChange={handlers.onGrowthEnabledChange}
          />
        </div>
      </div>
      <div className={css.sectionBody}>
        {feedbackScope === 'growth' && feedback !== null && <p role={failed ? 'alert' : 'status'} className={css.feedback}>
          {t(feedback)}{failureDetail !== null && formatPetFailureDetail(failureDetail, t(feedback)) !== null && <span data-pet-failure-detail=""> {formatPetFailureDetail(failureDetail, t(feedback))}</span>}
        </p>}
        {data.growth.stages.length === 0 ? <div className={css.stageConfirm}>
          <p className={css.hint}>{t('noStages')}</p>
          {data.appearance !== null && <Button
            size="sm"
            variant="outline"
            disabled={!ready || data.pendingAppearance !== null}
            onClick={handlers.onUseCurrentAsFirstStage}
          >{t('useCurrentAsFirstStage')}</Button>}
        </div> : <ul className={css.stages}>
          {data.growth.stages.map(stage => (
            <PetGrowthStageRow
              key={stage.id}
              stage={stage}
              isCurrentStage={stage.id === data.growth.currentStageId}
              isBinding={bindingStage?.id === stage.id}
              bindingRevision={bindingStage?.id === stage.id ? bindingStage.revision : null}
              isRemoving={removingStageId === stage.id}
              ready={ready}
              desktopAvailable={desktopAvailable}
              hasPendingAppearance={data.pendingAppearance !== null}
              currentAppearance={data.appearance}
              currentRevision={data.revision}
              t={t}
              onApplyStage={handlers.onApplyStage}
              onStartBindStage={handlers.onStartBindStage}
              onEditStage={handlers.onEditStage}
              onStartRemoveStage={handlers.onStartRemoveStage}
              onConfirmBindStage={handlers.onConfirmBindStage}
              onCancelBindStage={handlers.onCancelBindStage}
              onConfirmRemoveStage={handlers.onConfirmRemoveStage}
              onCancelRemoveStage={handlers.onCancelRemoveStage}
            />
          ))}
        </ul>}
        <form className={css.stageForm} onSubmit={(event) => { event.preventDefault(); void saveStage() }}>
          <p className={css.hint}>
            {editingStageId !== null
              ? t('editStageHint')
              : data.appearance === null
                ? t('stageNeedsAppearance')
                : t('stageUsesCurrent')}
          </p>
          <label htmlFor={`${fieldId}-stage-label`}>
            {t('stageLabel')}
            <Input
              id={`${fieldId}-stage-label`}
              value={stageLabel}
              disabled={!ready}
              onChange={handlers.onStageLabelChange}
            />
          </label>
          <div className={css.toolbar}>
            <Button
              size="sm"
              variant={editingStageId === null ? 'outline' : 'primary'}
              type="submit"
              disabled={!ready || !stageLabel.trim() || (editingStageId === null && data.appearance === null)}
              title={
                !stageLabel.trim()
                  ? t('disabledHintEnterStageName')
                  : (editingStageId === null && data.appearance === null)
                    ? t('disabledHintNeedsAppearance')
                    : undefined
              }
            >
              {t(editingStageId === null ? 'addStage' : 'saveStage')}
            </Button>
            {editingStageId !== null && (
              <Button size="sm" variant="outline" disabled={!ready} onClick={handlers.onCancelEditStage}>
                {t('cancel')}
              </Button>
            )}
          </div>
        </form>
      </div>
    </section>

    <section className={css.flatSection} aria-label={t('importTitle')}>
      <div className={css.sectionHeader}>
        <h3 className={css.sectionTitle}>{t('importTitle')}</h3>
      </div>
      <div className={css.sectionBody}>
        <div className={css.form}>
          <div className={css.fileField}>
            <label>
              {t('quickImportStage2')}
              <input
                key={`${petId}-quick-stage2`}
                type="file"
                {...{ webkitdirectory: '' }}
                disabled={!ready || !desktopAvailable}
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files ?? [])
                  event.currentTarget.value = ''
                  quickImportStage2Folder(files)
                }}
              />
            </label>
            <small>{t('quickImportStage2Hint')}</small>
          </div>
          <div className={css.fileField}>
            <label>
              {t('appearanceFolder')}
              <input
                key={petId}
                type="file"
                {...{ webkitdirectory: '' }}
                disabled={!ready}
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files ?? [])
                  event.currentTarget.value = ''
                  selectAppearanceFolder(files)
                }}
              />
            </label>
            <small>{t('appearanceFolderHint')}</small>
          </div>
          <div className={css.fileField}>
            <label>
              {t('manifest')}
              <input
                key={petId}
                type="file"
                accept=".json,application/json"
                disabled={!ready}
                onChange={(event) => {
                  const picked = event.currentTarget.files?.[0] ?? null
                  event.currentTarget.value = ''
                  setManifest(picked)
                }}
              />
            </label>
            {manifest !== null && <small>{t('selectedFiles')} {manifest.name}</small>}
          </div>
          <div className={css.fileField}>
            <label>
              {t('videos')}
              <input
                key={petId}
                type="file"
                accept=".webm,.mov,video/webm,video/quicktime"
                multiple
                disabled={!ready}
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files ?? [])
                  event.currentTarget.value = ''
                  setVideos(files)
                }}
              />
            </label>
            {videos.length > 0 && <small>{t('selectedFiles')} {videos.map(file => file.webkitRelativePath || file.name).join(', ')}</small>}
          </div>
        </div>
        <div className={css.toolbar}>
          <Button
            size="sm"
            variant="primary"
            disabled={!ready || !desktopAvailable || manifest === null || videos.length === 0}
            title={
              !desktopAvailable
                ? t('disabledHintDesktopOnly')
                : (manifest === null || videos.length === 0)
                  ? t('disabledHintSelectFilesToImport')
                  : undefined
            }
            onClick={importSelected}
          >
            {t('import')}
          </Button>
        </div>
        <div className={css.form}>
          <label htmlFor={`${fieldId}-appearance-id`}>
            {t('appearanceId')}
            <Input
              id={`${fieldId}-appearance-id`}
              value={appearanceId}
              disabled={!ready}
              onChange={handlers.onAppearanceIdChange}
            />
          </label>
          <label htmlFor={`${fieldId}-appearance-version`}>
            {t('appearanceVersion')}
            <Input
              id={`${fieldId}-appearance-version`}
              value={appearanceVersion}
              disabled={!ready}
              onChange={handlers.onAppearanceVersionChange}
            />
          </label>
        </div>
        <div className={css.toolbar}>
          <Button
            size="sm"
            variant="outline"
            disabled={!ready || !desktopAvailable || !appearanceId.trim() || !appearanceVersion.trim()}
            title={
              !desktopAvailable
                ? t('disabledHintDesktopOnly')
                : (!appearanceId.trim() || !appearanceVersion.trim())
                  ? t('disabledHintEnterAppearanceInfo')
                  : undefined
            }
            onClick={handlers.onApplyManualAppearance}
          >
            {t('applyAppearance')}
          </Button>
        </div>
        {listCustomAppearances !== undefined && removeCustomAppearance !== undefined && <>
          {(customAppearances !== null || libraryFailed) && (
            <div className={css.toolbar}>
              <Button size="sm" variant="outline" disabled={!ready} onClick={handlers.onRefreshCustomAppearances}>
                {t(customAppearances === null ? 'retry' : 'refreshCustomAppearances')}
              </Button>
            </div>
          )}
          {customAppearances !== null && (customAppearances.length === 0 ? <p className={css.hint}>{t('noCustomAppearances')}</p>
            : <ul className={css.stages}>
              {customAppearances.map(entry => (
                <PetCustomAppearanceRow
                  key={JSON.stringify([entry.id, entry.version])}
                  entry={entry}
                  isConfirmingRemove={removeAppearance?.id === entry.id && removeAppearance.version === entry.version}
                  ready={ready} desktopAvailable={desktopAvailable} hasPendingAppearance={data.pendingAppearance !== null}
                  t={t}
                  onUseEntry={handlers.onUseCustomAppearance}
                  onStartRemove={handlers.onStartRemoveCustomAppearance}
                  onConfirmRemove={handlers.onConfirmRemoveCustomAppearance}
                  onCancelRemove={handlers.onCancelRemoveCustomAppearance}
                />
              ))}
            </ul>)}
        </>}
      </div>
    </section>
  </>
})
