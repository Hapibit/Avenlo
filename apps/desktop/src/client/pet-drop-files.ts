/**
 * Drag-and-drop file ingestion, ask/kb mode selection, and local media frame
 * extraction controller extracted from `pet-document.ts`.
 */
import type { PetDroppedInlineImage } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import {
  el,
  pickDefined,
  prefersReducedMotion,
  reportPetClientFallback,
  runPetClientBestEffort,
} from './pet-document-types.ts'

const DROP_VIDEO_EXT_RE = /\.(?:mp4|webm|mov|mkv)$/iu
const DROP_MEDIA_GIFT_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|avif|mp4|webm|mov|mkv)$/iu
const MAX_INLINE_IMAGE_BUDGET_BYTES = 580 * 1024
const MAX_INLINE_IMAGES = 6
const VIDEO_EXTRACT_TIMEOUT_MS = 3000
const IMAGE_MIME_MAP: Readonly<Record<string, PetDroppedInlineImage['mime']>> = {
  'image/png': 'image/png',
  'image/webp': 'image/webp',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
}

export function isVideoDropFile(file: File): boolean {
  return file.type.toLowerCase().startsWith('video/') || DROP_VIDEO_EXT_RE.test(file.name)
}

export function isGiftMediaFile(file: File): boolean {
  const mime = file.type.toLowerCase()
  return mime.startsWith('image/') || mime.startsWith('video/') || DROP_MEDIA_GIFT_EXT_RE.test(file.name)
}

export function petFileDedupKey(file: File, getPathForFile?: (file: File) => string): string {
  let resolved = ''
  if (getPathForFile !== undefined) {
    try { resolved = getPathForFile(file).trim() } catch { resolved = '' }
  }
  const meta = `${file.name}:${String(file.size)}:${String(file.lastModified)}`
  return resolved.length > 0 ? `${resolved}|${meta}` : meta
}

export function stripControlChars(raw: string, preserveNewlinesAndTabs: boolean): string {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const isWhitespaceControl = code === 9 || code === 10 || code === 13
    const isControl = (code >= 0 && code <= 31) || code === 127
    out += isControl && !(preserveNewlinesAndTabs && isWhitespaceControl) ? ' ' : raw.charAt(i)
  }
  return out
}

const sanitizeInlineName = (raw: string, fallback: string): string =>
  stripControlChars(raw, false).trim().slice(0, 200).trim() || fallback

const UNSAFE_CLIENT_DROP_PATH_RE = /^(?:[\\/]{1,2}\?\?(?:[\\/]|$)|[\\/]{2})/u

function isDirectoryDataTransferItem(item: DataTransferItem | undefined): boolean {
  if (item === undefined || typeof item.webkitGetAsEntry !== 'function') return false
  try {
    return item.webkitGetAsEntry()?.isDirectory === true
  } catch {
    return false
  }
}

function base64DecodedByteLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
}

function encodeCanvasJpegWithinBudget(
  canvas: HTMLCanvasElement,
  maxBytes: number,
): { base64: string; bytes: number } | undefined {
  for (const quality of [0.72, 0.56, 0.42]) {
    try {
      const dataUrl = canvas.toDataURL('image/jpeg', quality)
      const prefix = 'data:image/jpeg;base64,'
      if (!dataUrl.startsWith(prefix)) continue
      const base64 = dataUrl.slice(prefix.length)
      if (base64.length === 0) continue
      const bytes = base64DecodedByteLength(base64)
      if (bytes > 0 && bytes <= maxBytes) return { base64, bytes }
    } catch {
      // Canvas 在无后端测试环境不可导出时优雅跳过。
      return undefined
    }
  }
  return undefined
}

function awaitVideoStep(
  video: HTMLVideoElement,
  eventName: 'loadedmetadata' | 'seeked',
  signal: AbortSignal,
  rejectOnError: boolean,
  trigger?: () => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      video.removeEventListener(eventName, onOk)
      video.removeEventListener('error', onErr)
      signal.removeEventListener('abort', onAbort)
    }
    const onOk = (): void => { cleanup(); resolve() }
    const onErr = (): void => {
      cleanup()
      if (rejectOnError) reject(new Error('video metadata failed'))
      else resolve()
    }
    const onAbort = (): void => { cleanup(); resolve() }
    if (signal.aborted) { resolve(); return }
    video.addEventListener(eventName, onOk, { once: true })
    video.addEventListener('error', onErr, { once: true })
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      trigger?.()
    } catch {
      cleanup()
      resolve()
    }
  })
}

async function extractVideoKeyframesLocally(
  file: File,
  doc: Document,
  remainingBudgetBytes: number,
): Promise<{ frames: PetDroppedInlineImage[]; usedBytes: number }> {
  if (
    remainingBudgetBytes < 16 * 1024
    || typeof globalThis.URL.createObjectURL !== 'function'
    || typeof globalThis.URL.revokeObjectURL !== 'function'
  ) {
    return { frames: [], usedBytes: 0 }
  }
  let objectUrl = ''
  try {
    objectUrl = globalThis.URL.createObjectURL(file)
  } catch {
    // 非法 Blob 对象无法创建本地 URL 时直接返回空帧。
    return { frames: [], usedBytes: 0 }
  }
  if (!objectUrl) return { frames: [], usedBytes: 0 }

  let video: HTMLVideoElement | undefined
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  try {
    video = doc.createElement('video')
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'

    const canvas = doc.createElement('canvas')
    let ctx2d: CanvasRenderingContext2D | null = null
    try {
      ctx2d = canvas.getContext('2d')
    } catch {
      // 测试替身无 2D 上下文时跳过抽帧。
      ctx2d = null
    }
    if (ctx2d === null) return { frames: [], usedBytes: 0 }

    const frames: PetDroppedInlineImage[] = []
    let usedBytes = 0
    const extractAbort = new AbortController()
    const isAborted = (): boolean => extractAbort.signal.aborted
    const timeoutPromise = new Promise<void>((resolve) => {
      timeoutId = setTimeout(() => {
        extractAbort.abort()
        resolve()
      }, VIDEO_EXTRACT_TIMEOUT_MS)
    })

    const activeVideo = video
    const extraction = (async (): Promise<void> => {
      await awaitVideoStep(activeVideo, 'loadedmetadata', extractAbort.signal, true, () => {
        activeVideo.src = objectUrl
      })
      if (isAborted()) return
      const rawW = activeVideo.videoWidth || 640
      const rawH = activeVideo.videoHeight || 360
      const scale = Math.min(1, 1280 / Math.max(1, rawW), 720 / Math.max(1, rawH))
      const targetW = Math.max(2, Math.round(rawW * scale))
      const targetH = Math.max(2, Math.round(rawH * scale))
      canvas.width = targetW
      canvas.height = targetH

      const duration = Number.isFinite(activeVideo.duration) && activeVideo.duration > 0 ? activeVideo.duration : 0
      const samplePoints = duration > 0.4
        ? [0.1, 0.36, 0.62, 0.88].map(ratio => Math.min(Math.max(0, duration - 0.05), duration * ratio))
        : [0]
      const baseLabel = sanitizeInlineName(file.name.replace(/\.[^.]+$/u, ''), 'video')

      for (let idx = 0; idx < samplePoints.length; idx++) {
        if (isAborted()) break
        const budgetLeft = remainingBudgetBytes - usedBytes
        if (budgetLeft < 18 * 1024) break
        const targetTime = samplePoints[idx] ?? 0
        await awaitVideoStep(activeVideo, 'seeked', extractAbort.signal, false, () => {
          activeVideo.currentTime = targetTime
        })
        if (isAborted()) break
        try {
          ctx2d.drawImage(activeVideo, 0, 0, targetW, targetH)
        } catch {
          break
        }
        const perFrameCap = Math.min(budgetLeft, Math.floor(remainingBudgetBytes / Math.max(1, samplePoints.length - idx)))
        const encoded = encodeCanvasJpegWithinBudget(canvas, Math.max(24 * 1024, perFrameCap))
        if (encoded !== undefined && usedBytes + encoded.bytes <= remainingBudgetBytes) {
          usedBytes += encoded.bytes
          frames.push({
            name: `${baseLabel}-frame-${String(idx + 1)}.jpg`,
            mime: 'image/jpeg',
            dataBase64: encoded.base64,
          })
        }
      }
    })().catch((error: unknown) => {
      reportPetClientFallback('video-frame-extract', error)
    })

    await Promise.race([extraction, timeoutPromise])
    return { frames, usedBytes }
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
    if (video !== undefined) {
      const targetVideo = video
      runPetClientBestEffort('video-element-teardown', () => {
        targetVideo.pause()
        targetVideo.removeAttribute('src')
        targetVideo.load()
      })
    }
    runPetClientBestEffort('object-url-revoke', () => {
      globalThis.URL.revokeObjectURL(objectUrl)
    })
  }
}

async function readDroppedFileAsBase64Image(
  file: File,
  remainingBudgetBytes: number,
): Promise<{ image: PetDroppedInlineImage; bytes: number } | undefined> {
  const mime = IMAGE_MIME_MAP[file.type.toLowerCase()]
  if (mime === undefined || file.size <= 0 || file.size > remainingBudgetBytes) return undefined
  try {
    const buffer = await file.arrayBuffer()
    if (buffer.byteLength === 0 || buffer.byteLength > remainingBudgetBytes) return undefined
    const bytes = new Uint8Array(buffer)
    let binary = ''
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i] ?? 0)
    return {
      image: { name: sanitizeInlineName(file.name, 'dropped-image.jpg'), mime, dataBase64: btoa(binary) },
      bytes: buffer.byteLength,
    }
  } catch {
    // 读取内存图片失败时跳过。
    return undefined
  }
}

export interface PetExtractedFilesPayload {
  readonly paths: string[]
  readonly inlineImages: PetDroppedInlineImage[]
  readonly inlineText?: string
  readonly skippedNetworkPath?: boolean
}

/**
 * Extract safe local paths, inline images/video keyframes, and bounded text excerpts
 * for dropped or composer-picked files within the shared byte budget.
 */
export async function extractPetFilesPayload(
  files: readonly File[],
  document: Document,
  _view: Window & typeof globalThis,
  getPathForFile?: (file: File) => string,
  mode: PetDropMode = 'ask',
): Promise<PetExtractedFilesPayload> {
  const paths: string[] = []
  const seenPaths = new Set<string>()
  const inlineImages: PetDroppedInlineImage[] = []
  let usedInlineBytes = 0
  const inlineTextParts: string[] = []
  let inlineTextChars = 0
  let skippedNetworkPath = false
  const boundedFiles = files.slice(0, 8)
  const preResolvedPaths = boundedFiles.map((file) => {
    if (getPathForFile === undefined) return ''
    try { return getPathForFile(file).trim() } catch { return '' }
  })

  for (let fileIdx = 0; fileIdx < boundedFiles.length; fileIdx += 1) {
    const file = boundedFiles[fileIdx]
    if (file === undefined) continue
    let resolvedPath = preResolvedPaths[fileIdx] ?? ''
    if (resolvedPath.length > 0 && UNSAFE_CLIENT_DROP_PATH_RE.test(resolvedPath)) {
      skippedNetworkPath = true
      resolvedPath = ''
      continue
    }
    if (mode === 'organize') {
      if (resolvedPath.length > 0 && !seenPaths.has(resolvedPath) && paths.length < 8) {
        seenPaths.add(resolvedPath)
        paths.push(resolvedPath)
      }
      continue
    }
    const isVideo = isVideoDropFile(file)
    let extractedVideoFrames = 0
    if (mode === 'ask' && isVideo && inlineImages.length < MAX_INLINE_IMAGES && usedInlineBytes < MAX_INLINE_IMAGE_BUDGET_BYTES) {
      const extracted = await extractVideoKeyframesLocally(file, document, MAX_INLINE_IMAGE_BUDGET_BYTES - usedInlineBytes)
      for (const frame of extracted.frames) {
        if (inlineImages.length >= MAX_INLINE_IMAGES) break
        inlineImages.push(frame)
        extractedVideoFrames += 1
      }
      usedInlineBytes += extracted.usedBytes
    }
    if (resolvedPath.length > 0 && !seenPaths.has(resolvedPath) && paths.length < 8 && !(isVideo && extractedVideoFrames > 0)) {
      seenPaths.add(resolvedPath)
      paths.push(resolvedPath)
    } else if (resolvedPath.length === 0 && !isVideo) {
      if (file.type.toLowerCase().startsWith('image/') && inlineImages.length < MAX_INLINE_IMAGES) {
        const imgLoaded = await readDroppedFileAsBase64Image(file, MAX_INLINE_IMAGE_BUDGET_BYTES - usedInlineBytes)
        if (imgLoaded !== undefined) {
          inlineImages.push(imgLoaded.image)
          usedInlineBytes += imgLoaded.bytes
        }
      } else if (inlineTextChars < 8000 && file.size > 0 && file.size <= 256 * 1024) {
        try {
          const decodedText = await file.text()
          if (decodedText.includes('\0')) continue
          const rawText = stripControlChars(decodedText, true).trim()
          if (rawText.length > 0) {
            const sepLen = inlineTextParts.length > 0 ? 2 : 0
            const remaining = 8000 - inlineTextChars - sepLen
            if (remaining > 0) {
              const chunk = rawText.slice(0, remaining)
              inlineTextParts.push(chunk)
              inlineTextChars += sepLen + chunk.length
            }
          }
        } catch (txtErr: unknown) {
          reportPetClientFallback('dropped-blob-text', txtErr)
        }
      }
    }
  }

  return {
    paths,
    inlineImages,
    ...pickDefined({
      inlineText: inlineTextParts.length > 0 ? inlineTextParts.join('\n\n') : undefined,
      skippedNetworkPath: skippedNetworkPath ? true : undefined,
    }),
  }
}

export type PetDropMode = 'ask' | 'kb' | 'organize'

export interface PetDropFilesHost {
  readonly document: Document
  readonly view: Window & typeof globalThis
  readonly container: HTMLElement
  readonly dropOverlay: HTMLElement
  readonly dropBadge: HTMLElement
  readonly dropAskPill: HTMLElement
  readonly dropKbPill: HTMLElement
  readonly dropOrganizePill?: HTMLElement
  readonly valid: () => boolean
  readonly isDisposed: () => boolean
  readonly getGeneration: () => number
  readonly getBoundGeneration: () => number
  readonly getPathForFile?: ((file: File) => string) | undefined
  readonly onDragEnterPreview: (isMedia: boolean) => void
  readonly onDragAbandoned: () => void
  readonly onDropStarted: (files: readonly File[], mode?: PetDropMode) => void
  readonly onDropPayload: (payload: {
    generation: number
    paths: string[]
    inlineImages?: PetDroppedInlineImage[]
    inlineText?: string
    mode: PetDropMode
  }) => void
  readonly onEmptyDrop: () => void
  readonly onDropRejected?: (message: string) => void
  readonly syncInput: () => void
  readonly getPetName?: () => string
}

export interface PetDropFilesController {
  readonly isExternalDragging: () => boolean
  readonly clearDropOverlay: () => void
  readonly bind: (on: (target: EventTarget, name: string, listener: EventListener, capture?: boolean) => void) => void
}

export function createPetDropFilesController(host: PetDropFilesHost): PetDropFilesController {
  const {
    document, view, container, dropOverlay, dropBadge, dropAskPill, dropKbPill, dropOrganizePill,
    valid, isDisposed, getGeneration, getBoundGeneration, getPathForFile,
    onDragEnterPreview, onDragAbandoned, onDropStarted, onDropPayload, onEmptyDrop, onDropRejected, syncInput, getPetName,
  } = host

  let externalFileDragging = false
  let dropMode: PetDropMode = 'ask'
  let dropPreviewPlayed = false
  let dropWatchdogTimer: ReturnType<typeof setTimeout> | undefined
  let dragLeaveTimer: ReturnType<typeof setTimeout> | undefined
  let paperFlyTimer: ReturnType<typeof setTimeout> | undefined
  let activePaperEl: HTMLElement | undefined

  const cancelDragLeaveTimer = (): void => {
    if (dragLeaveTimer !== undefined) {
      clearTimeout(dragLeaveTimer)
      dragLeaveTimer = undefined
    }
  }

  const clearPaperFly = (): void => {
    if (paperFlyTimer !== undefined) {
      clearTimeout(paperFlyTimer)
      paperFlyTimer = undefined
    }
    if (activePaperEl !== undefined) {
      activePaperEl.remove()
      activePaperEl = undefined
    }
  }

  const triggerPaperFlyIn = (event: DragEvent): void => {
    if (isDisposed() || prefersReducedMotion(view)) return
    clearPaperFly()
    const bodyRect = container.querySelector<HTMLElement>('[data-pet-body]')?.getBoundingClientRect()
    const refRect = bodyRect !== undefined && bodyRect.width > 0 && bodyRect.height > 0
      ? bodyRect
      : container.getBoundingClientRect()
    const targetX = refRect.left + refRect.width / 2
    const targetY = refRect.top + refRect.height / 2
    const hasCoords = event.clientX !== 0 || event.clientY !== 0
    const startX = hasCoords ? event.clientX : targetX
    const startY = hasCoords ? event.clientY : Math.max(8, targetY - 64)
    const paper = el(document, 'div', {
      className: 'pet-drop-paper-fly',
      text: '📄',
      attrs: { 'aria-hidden': 'true' },
      dataset: { petPaperFly: '' },
    })
    paper.style.left = `${String(Math.round(startX))}px`
    paper.style.top = `${String(Math.round(startY))}px`
    container.append(paper)
    activePaperEl = paper
    const dx = Math.round(targetX - startX)
    const dy = Math.round(targetY - startY)
    if (typeof paper.animate === 'function') {
      try {
        const anim = paper.animate(
          [
            { transform: 'translate3d(-50%, -50%, 0) scale(1) rotate(-8deg)', opacity: 0.96 },
            { transform: `translate3d(calc(-50% + ${String(dx)}px), calc(-50% + ${String(dy)}px), 0) scale(0.28) rotate(12deg)`, opacity: 0 },
          ],
          { duration: 360, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' },
        )
        const finished: unknown = Reflect.get(anim, 'finished')
        if (finished instanceof Promise) {
          void finished.then(() => {
            if (activePaperEl === paper) clearPaperFly()
          }).catch((error: unknown) => {
            reportPetClientFallback('paper-fly-waapi-finish', error)
          })
        }
      } catch (error: unknown) {
        reportPetClientFallback('paper-fly-waapi-start', error)
      }
    }
    paperFlyTimer = setTimeout(() => {
      if (activePaperEl === paper) clearPaperFly()
    }, 420)
  }

  const syncSelectedPills = (): void => {
    dropAskPill.classList.toggle('is-selected', dropMode === 'ask')
    dropKbPill.classList.toggle('is-selected', dropMode === 'kb')
    dropOrganizePill?.classList.toggle('is-selected', dropMode === 'organize')
  }

  const clearDropOverlay = (): void => {
    cancelDragLeaveTimer()
    if (dropWatchdogTimer !== undefined) {
      clearTimeout(dropWatchdogTimer)
      dropWatchdogTimer = undefined
    }
    clearPaperFly()
    externalFileDragging = false
    dropPreviewPlayed = false
    dropMode = 'ask'
    dropOverlay.hidden = true
    delete container.dataset.dropActive
    syncSelectedPills()
  }

  const hasDraggedFiles = (dt: DataTransfer | null | undefined): boolean =>
    Boolean(dt && (Array.from(dt.types).includes('Files') || dt.files.length > 0))

  const refreshDropWatchdog = (): void => {
    if (dropWatchdogTimer !== undefined) clearTimeout(dropWatchdogTimer)
    dropWatchdogTimer = setTimeout(() => {
      dropWatchdogTimer = undefined
      if (!valid() || !externalFileDragging) return
      clearDropOverlay()
      syncInput()
      onDragAbandoned()
    }, 2800)
  }

  const updateDropModeFromTarget = (event: DragEvent): void => {
    const targetEl = event.target instanceof view.Element ? event.target : null
    const pillMode = targetEl?.closest<HTMLElement>('[data-pet-drop-mode]')?.dataset.petDropMode
    let nextMode: PetDropMode = dropMode
    if (pillMode === 'organize' || pillMode === 'kb' || pillMode === 'ask') {
      nextMode = pillMode
    } else {
      const hitRect = (rect: DOMRect | undefined): boolean => (
        rect !== undefined && rect.width > 0
        && event.clientX >= rect.left && event.clientX <= rect.right
        && event.clientY >= rect.top && event.clientY <= rect.bottom
      )
      nextMode = hitRect(dropOrganizePill?.getBoundingClientRect())
        ? 'organize'
        : hitRect(dropKbPill.getBoundingClientRect()) ? 'kb' : 'ask'
    }
    if (nextMode !== dropMode) {
      dropMode = nextMode
      syncSelectedPills()
    }
  }

  const bind = (on: (target: EventTarget, name: string, listener: EventListener, capture?: boolean) => void): void => {
    const beginDrag = (event: DragEvent): boolean => {
      if (!valid() || !hasDraggedFiles(event.dataTransfer)) return false
      event.preventDefault()
      cancelDragLeaveTimer()
      externalFileDragging = true
      dropOverlay.hidden = false
      container.dataset.dropActive = 'true'
      refreshDropWatchdog()
      updateDropModeFromTarget(event)
      return true
    }

    on(container, 'dragenter', (rawEvent) => {
      const event = rawEvent as DragEvent
      if (!beginDrag(event)) return
      if (!dropPreviewPlayed) {
        dropPreviewPlayed = true
        const items = Array.from(event.dataTransfer?.items ?? [])
        const isMedia = items.some(item => item.kind === 'file' && (item.type.startsWith('image/') || item.type.startsWith('video/')))
        dropBadge.textContent = isMedia ? '哇！松手拆开图片/视频礼物' : `松手喂给${getPetName?.().trim() || '大肥鱼'}阅读`
        onDragEnterPreview(isMedia)
      }
      syncInput()
    })

    on(container, 'dragover', (rawEvent) => {
      const event = rawEvent as DragEvent
      if (!beginDrag(event)) return
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      syncInput()
    })

    on(container, 'dragleave', (rawEvent) => {
      const event = rawEvent as DragEvent
      if (!valid() || !externalFileDragging) return
      if (event.relatedTarget instanceof view.Node && container.contains(event.relatedTarget)) return
      if (event.relatedTarget === null) {
        cancelDragLeaveTimer()
        dragLeaveTimer = setTimeout(() => {
          dragLeaveTimer = undefined
          if (!valid() || !externalFileDragging) return
          clearDropOverlay()
          syncInput()
          onDragAbandoned()
        }, 60)
        return
      }
      cancelDragLeaveTimer()
      clearDropOverlay()
      syncInput()
      onDragAbandoned()
    })

    on(container, 'drop', (rawEvent) => {
      const event = rawEvent as DragEvent
      if (!valid() || !hasDraggedFiles(event.dataTransfer)) return
      event.preventDefault()
      updateDropModeFromTarget(event)
      const selectedMode = dropMode
      const rawFiles = Array.from(event.dataTransfer?.files ?? []).slice(0, 8)
      const rawItems = Array.from(event.dataTransfer?.items ?? [])
      const files: File[] = []
      let skippedDirectory = false
      for (let i = 0; i < rawFiles.length; i += 1) {
        const file = rawFiles[i]
        if (file === undefined) continue
        if (selectedMode !== 'ask' && isDirectoryDataTransferItem(rawItems[i])) {
          skippedDirectory = true
          continue
        }
        files.push(file)
      }
      clearDropOverlay()
      syncInput()
      if (files.length === 0) {
        if (skippedDirectory) {
          const msg = selectedMode === 'kb'
            ? '存入知识库仅支持具体文件，切到「即问聊聊」可直接分析文件夹哦~'
            : '整理到仓库仅支持具体文件，暂不支持直接整理整个文件夹哦~'
          if (onDropRejected !== undefined) onDropRejected(msg)
          else onEmptyDrop()
        }
        return
      }

      triggerPaperFlyIn(event)
      onDropStarted(files, selectedMode)
      const dropGeneration = getBoundGeneration()
      void (async () => {
        const extracted = await extractPetFilesPayload(files, document, view, getPathForFile, selectedMode)
        if (isDisposed() || getGeneration() !== dropGeneration) return
        if (extracted.paths.length === 0 && extracted.inlineImages.length === 0 && extracted.inlineText === undefined) {
          if (extracted.skippedNetworkPath && onDropRejected !== undefined) {
            onDropRejected('暂不支持直接拖入网络共享或虚拟路径，请先复制到本地磁盘再试~')
          } else if (selectedMode === 'organize' && onDropRejected !== undefined) {
            onDropRejected('请拖入本地文件后再让我帮你收纳整理哦~')
          } else {
            onEmptyDrop()
          }
          return
        }
        onDropPayload({
          generation: dropGeneration,
          paths: extracted.paths,
          ...pickDefined({
            inlineImages: extracted.inlineImages.length > 0 ? extracted.inlineImages : undefined,
            inlineText: extracted.inlineText,
          }),
          mode: selectedMode,
        })
      })()
    })
  }

  return {
    isExternalDragging: () => externalFileDragging,
    clearDropOverlay,
    bind,
  }
}
