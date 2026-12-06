/**
 * Drag-and-drop file ingestion, ask/kb mode selection, and local media frame
 * extraction controller extracted from `pet-document.ts`.
 */
import type { PetDroppedInlineImage } from '@deepseek-ai/dsh-avenlo-pet/desktop'

const DROP_VIDEO_EXT_RE = /\.(?:mp4|webm|mov|mkv)$/iu
const DROP_MEDIA_GIFT_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|avif|mp4|webm|mov|mkv)$/iu
const MAX_INLINE_IMAGE_BUDGET_BYTES = 580 * 1024
const MAX_INLINE_IMAGES = 6
const VIDEO_EXTRACT_TIMEOUT_MS = 3000

export function isVideoDropFile(file: File): boolean {
  return file.type.toLowerCase().startsWith('video/') || DROP_VIDEO_EXT_RE.test(file.name)
}

export function isGiftMediaFile(file: File): boolean {
  const mime = file.type.toLowerCase()
  return mime.startsWith('image/') || mime.startsWith('video/') || DROP_MEDIA_GIFT_EXT_RE.test(file.name)
}

export function stripControlChars(raw: string, preserveNewlinesAndTabs: boolean): string {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i)
    const code = raw.charCodeAt(i)
    const isWhitespaceControl = code === 9 || code === 10 || code === 13
    const isControl = (code >= 0 && code <= 31) || code === 127
    if (isControl && !(preserveNewlinesAndTabs && isWhitespaceControl)) {
      out += ' '
    } else {
      out += ch
    }
  }
  return out
}

function sanitizeInlineName(raw: string, fallback: string): string {
  const cleaned = stripControlChars(raw, false).trim().slice(0, 200)
  return cleaned.length > 0 ? cleaned : fallback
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
    } catch (_encodeErr) {
      // Canvas 在无后端测试环境不可导出时优雅跳过。
      return undefined
    }
  }
  return undefined
}

async function extractVideoKeyframesLocally(
  file: File,
  doc: Document,
  _view: Window,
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
  } catch (_urlErr) {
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
    } catch (_ctxErr) {
      // 测试替身无 2D 上下文时跳过抽帧。
      ctx2d = null
    }
    if (ctx2d === null) {
      return { frames: [], usedBytes: 0 }
    }

    const frames: PetDroppedInlineImage[] = []
    let usedBytes = 0
    const extractAbort = new AbortController()
    const isExtractAborted = (sig: AbortSignal): boolean => sig.aborted
    const timeoutPromise = new Promise<void>((resolve) => {
      timeoutId = setTimeout(() => {
        extractAbort.abort()
        resolve()
      }, VIDEO_EXTRACT_TIMEOUT_MS)
    })

    const activeVideo = video
    const extraction = (async (): Promise<void> => {
      await new Promise<void>((resolve, reject) => {
        const onLoaded = (): void => { cleanup(); resolve() }
        const onError = (): void => { cleanup(); reject(new Error('video metadata failed')) }
        const onAbort = (): void => { cleanup(); resolve() }
        const cleanup = (): void => {
          activeVideo.removeEventListener('loadedmetadata', onLoaded)
          activeVideo.removeEventListener('error', onError)
          extractAbort.signal.removeEventListener('abort', onAbort)
        }
        if (isExtractAborted(extractAbort.signal)) { resolve(); return }
        activeVideo.addEventListener('loadedmetadata', onLoaded, { once: true })
        activeVideo.addEventListener('error', onError, { once: true })
        extractAbort.signal.addEventListener('abort', onAbort, { once: true })
        activeVideo.src = objectUrl
      })
      if (isExtractAborted(extractAbort.signal)) return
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
        if (isExtractAborted(extractAbort.signal)) break
        const budgetLeft = remainingBudgetBytes - usedBytes
        if (budgetLeft < 18 * 1024) break
        const targetTime = samplePoints[idx] ?? 0
        await new Promise<void>((resolve) => {
          const done = (): void => {
            activeVideo.removeEventListener('seeked', done)
            activeVideo.removeEventListener('error', done)
            extractAbort.signal.removeEventListener('abort', done)
            resolve()
          }
          if (isExtractAborted(extractAbort.signal)) { resolve(); return }
          activeVideo.addEventListener('seeked', done, { once: true })
          activeVideo.addEventListener('error', done, { once: true })
          extractAbort.signal.addEventListener('abort', done, { once: true })
          try {
            activeVideo.currentTime = targetTime
          } catch (_seekErr) {
            done()
          }
        })
        if (isExtractAborted(extractAbort.signal)) break
        try {
          ctx2d.drawImage(activeVideo, 0, 0, targetW, targetH)
        } catch (_drawErr) {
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
    })().catch(() => {})

    await Promise.race([extraction, timeoutPromise])
    return { frames, usedBytes }
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
    if (video !== undefined) {
      try {
        video.pause()
        video.removeAttribute('src')
        video.load()
      } catch (_cleanErr) { /* Ignore media element teardown error in headless DOM. */ }
    }
    try { globalThis.URL.revokeObjectURL(objectUrl) } catch (_revErr) { /* Ignore revoke error. */ }
  }
}

async function readDroppedFileAsBase64Image(
  file: File,
  remainingBudgetBytes: number,
): Promise<{ image: PetDroppedInlineImage; bytes: number } | undefined> {
  const rawMime = file.type.toLowerCase()
  const mime: PetDroppedInlineImage['mime'] | undefined = rawMime === 'image/png'
    ? 'image/png'
    : rawMime === 'image/webp'
      ? 'image/webp'
      : rawMime === 'image/jpeg' || rawMime === 'image/jpg'
        ? 'image/jpeg'
        : undefined
  if (mime === undefined || file.size <= 0 || file.size > remainingBudgetBytes) return undefined
  try {
    const buffer = await file.arrayBuffer()
    if (buffer.byteLength === 0 || buffer.byteLength > remainingBudgetBytes) return undefined
    const bytes = new Uint8Array(buffer)
    let binary = ''
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i] ?? 0)
    const base64 = btoa(binary)
    return {
      image: {
        name: sanitizeInlineName(file.name, 'dropped-image.jpg'),
        mime,
        dataBase64: base64,
      },
      bytes: buffer.byteLength,
    }
  } catch (_readErr) {
    // 读取内存图片失败时跳过。
    return undefined
  }
}

export interface PetExtractedFilesPayload {
  readonly paths: string[]
  readonly inlineImages: PetDroppedInlineImage[]
  readonly inlineText?: string
}

/**
 * Extract safe local paths, inline images/video keyframes, and bounded text excerpts
 * for dropped or composer-picked files within the shared byte budget.
 */
export async function extractPetFilesPayload(
  files: readonly File[],
  document: Document,
  view: Window & typeof globalThis,
  getPathForFile?: (file: File) => string,
  mode: PetDropMode = 'ask',
): Promise<PetExtractedFilesPayload> {
  const paths: string[] = []
  const seenPaths = new Set<string>()
  const inlineImages: PetDroppedInlineImage[] = []
  let usedInlineBytes = 0
  const inlineTextParts: string[] = []
  let inlineTextChars = 0

  for (const file of files.slice(0, 8)) {
    let resolvedPath = ''
    if (getPathForFile !== undefined) {
      try { resolvedPath = getPathForFile(file).trim() } catch (_pathErr) { resolvedPath = '' }
    }
    if (mode === 'organize') {
      if (resolvedPath.length > 0 && !seenPaths.has(resolvedPath) && paths.length < 8) {
        seenPaths.add(resolvedPath)
        paths.push(resolvedPath)
        continue
      }
      if (resolvedPath.length > 0) continue
    }
    const isVideo = isVideoDropFile(file)
    let extractedVideoFrames = 0
    if (mode !== 'organize' && isVideo && inlineImages.length < MAX_INLINE_IMAGES && usedInlineBytes < MAX_INLINE_IMAGE_BUDGET_BYTES) {
      const budgetLeft = MAX_INLINE_IMAGE_BUDGET_BYTES - usedInlineBytes
      const extracted = await extractVideoKeyframesLocally(file, document, view, budgetLeft)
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
          const rawText = stripControlChars(await file.text(), true).trim()
          if (rawText.length > 0) {
            const sepLen = inlineTextParts.length > 0 ? 2 : 0
            const remaining = 8000 - inlineTextChars - sepLen
            if (remaining > 0) {
              const chunk = rawText.slice(0, remaining)
              inlineTextParts.push(chunk)
              inlineTextChars += sepLen + chunk.length
            }
          }
        } catch (_txtErr) { /* Ignore unreadable binary blob without path. */ }
      }
    }
  }

  const inlineText = inlineTextParts.length > 0 ? inlineTextParts.join('\n\n') : undefined
  return {
    paths,
    inlineImages,
    ...(inlineText !== undefined ? { inlineText } : {}),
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
    onDragEnterPreview, onDragAbandoned, onDropStarted, onDropPayload, onEmptyDrop, syncInput, getPetName,
  } = host

  let externalFileDragging = false
  let dropMode: PetDropMode = 'ask'
  let dropPreviewPlayed = false
  let dropWatchdogTimer: ReturnType<typeof setTimeout> | undefined
  let paperFlyTimer: ReturnType<typeof setTimeout> | undefined
  let activePaperEl: HTMLElement | undefined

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
    if (isDisposed()) return
    if (typeof view.matchMedia === 'function' && view.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    clearPaperFly()
    const bodyEl = container.querySelector<HTMLElement>('[data-pet-body]')
    const containerRect = container.getBoundingClientRect()
    const bodyRect = bodyEl?.getBoundingClientRect()
    const targetX = bodyRect !== undefined && bodyRect.width > 0
      ? bodyRect.left + bodyRect.width / 2
      : containerRect.left + containerRect.width / 2
    const targetY = bodyRect !== undefined && bodyRect.height > 0
      ? bodyRect.top + bodyRect.height / 2
      : containerRect.top + containerRect.height / 2
    const startX = event.clientX !== 0 || event.clientY !== 0 ? event.clientX : targetX
    const startY = event.clientX !== 0 || event.clientY !== 0 ? event.clientY : Math.max(8, targetY - 64)
    const paper = document.createElement('div')
    paper.className = 'pet-drop-paper-fly'
    paper.dataset.petPaperFly = ''
    paper.setAttribute('aria-hidden', 'true')
    paper.style.left = `${String(Math.round(startX))}px`
    paper.style.top = `${String(Math.round(startY))}px`
    paper.textContent = '📄'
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
          }).catch(() => {})
        }
      } catch {
        // Fallback cleanup timer handles removal if WAAPI throws in synthetic DOM.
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
    if (dropWatchdogTimer !== undefined) {
      clearTimeout(dropWatchdogTimer)
      dropWatchdogTimer = undefined
    }
    clearPaperFly()
    externalFileDragging = false
    dropPreviewPlayed = false
    dropMode = 'ask'
    dropOverlay.hidden = true
    syncSelectedPills()
  }

  const hasDraggedFiles = (dt: DataTransfer | null | undefined): boolean => {
    if (!dt) return false
    const types = Array.from(dt.types)
    return types.includes('Files') || dt.files.length > 0
  }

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
    const pill = targetEl?.closest<HTMLElement>('[data-pet-drop-mode]')
    const pillMode = pill?.dataset.petDropMode
    let nextMode: PetDropMode = dropMode
    if (pillMode === 'organize' || pillMode === 'kb' || pillMode === 'ask') {
      nextMode = pillMode
    } else {
      const hitRect = (rect: DOMRect | undefined): boolean => (
        rect !== undefined
        && rect.width > 0
        && event.clientX >= rect.left
        && event.clientX <= rect.right
        && event.clientY >= rect.top
        && event.clientY <= rect.bottom
      )
      if (hitRect(dropOrganizePill?.getBoundingClientRect())) {
        nextMode = 'organize'
      } else if (hitRect(dropKbPill.getBoundingClientRect())) {
        nextMode = 'kb'
      } else {
        nextMode = 'ask'
      }
    }
    if (nextMode !== dropMode) {
      dropMode = nextMode
      syncSelectedPills()
    }
  }

  const bind = (on: (target: EventTarget, name: string, listener: EventListener, capture?: boolean) => void): void => {
    on(container, 'dragenter', (rawEvent) => {
      const event = rawEvent as DragEvent
      if (!valid() || !hasDraggedFiles(event.dataTransfer)) return
      event.preventDefault()
      externalFileDragging = true
      dropOverlay.hidden = false
      refreshDropWatchdog()
      updateDropModeFromTarget(event)
      if (!dropPreviewPlayed) {
        dropPreviewPlayed = true
        const items = Array.from(event.dataTransfer?.items ?? [])
        const isMedia = items.some(item => item.kind === 'file' && (item.type.startsWith('image/') || item.type.startsWith('video/')))
        const petName = getPetName?.().trim() || '大肥鱼'
        dropBadge.textContent = isMedia ? '哇！松手拆开图片/视频礼物' : `松手喂给${petName}阅读`
        onDragEnterPreview(isMedia)
      }
      syncInput()
    })

    on(container, 'dragover', (rawEvent) => {
      const event = rawEvent as DragEvent
      if (!valid() || !hasDraggedFiles(event.dataTransfer)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      if (!externalFileDragging) {
        externalFileDragging = true
        dropOverlay.hidden = false
      }
      refreshDropWatchdog()
      updateDropModeFromTarget(event)
      syncInput()
    })

    on(container, 'dragleave', (rawEvent) => {
      const event = rawEvent as DragEvent
      if (!valid() || !externalFileDragging) return
      const related = event.relatedTarget
      if (related instanceof view.Node && container.contains(related)) return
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
      const files = Array.from(event.dataTransfer?.files ?? []).slice(0, 8)
      clearDropOverlay()
      syncInput()
      if (files.length === 0) return

      triggerPaperFlyIn(event)
      onDropStarted(files, selectedMode)
      const dropGeneration = getBoundGeneration()
      void (async () => {
        const extracted = await extractPetFilesPayload(files, document, view, getPathForFile, selectedMode)
        if (isDisposed() || getGeneration() !== dropGeneration) return
        if (extracted.paths.length === 0 && extracted.inlineImages.length === 0 && extracted.inlineText === undefined) {
          onEmptyDrop()
          return
        }
        onDropPayload({
          generation: dropGeneration,
          paths: extracted.paths,
          ...(extracted.inlineImages.length > 0 ? { inlineImages: extracted.inlineImages } : {}),
          ...(extracted.inlineText !== undefined ? { inlineText: extracted.inlineText } : {}),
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
