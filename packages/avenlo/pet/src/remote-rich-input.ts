/**
 * Rich dropped-file, inline-image, and workspace knowledge-base ingestion helper
 * extracted from `remote.ts`.
 */
import { randomUUID } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, normalize } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  asRecord as record,
  debugPetOptionalError,
  readOptionalService,
  stripAsciiControls,
  trimBounded,
} from './ephemeral-chat.ts'
import { classifyRestrictedPath } from './file-organizer.ts'
import { isUncOrDevicePath } from './file-organizer-security.ts'
import type { ProactiveEngine } from './proactive-engine.ts'
import { readKnowledgeUiService } from './service-contracts.ts'
import { isSensitiveCredentialPath } from './shared.ts'
import type { PetStore } from './store.ts'

const MAX_RICH_PATHS = 12
const MAX_RICH_INLINE_IMAGES = 6
const MAX_RICH_FILE_BYTES = 25 * 1024 * 1024
const MAX_RICH_INLINE_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_RICH_TEXT_EXCERPT_BYTES = 16 * 1024

const IMAGE_MIME_BY_EXT: Readonly<Record<string, 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

const TEXT_FILE_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.xml', '.csv', '.tsv',
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go', '.java', '.kt', '.c', '.cpp',
  '.h', '.hpp', '.cs', '.css', '.scss', '.html', '.vue', '.svelte', '.sql', '.sh', '.ps1', '.log',
])

interface DuckAttachmentsService {
  saveImage(input: {
    data: Uint8Array
    mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
    name?: string
  }): Promise<Extract<ContentBlock, { type: 'image' }>['attachment']>
}

function asDuckAttachmentsService(value: unknown): DuckAttachmentsService | undefined {
  if (typeof value !== 'object' || value === null || !('saveImage' in value) || typeof value.saveImage !== 'function') {
    return undefined
  }
  return value as DuckAttachmentsService
}

function isAllowedImageMime(mime: string): mime is 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' {
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp' || mime === 'image/gif'
}

function isSensitiveLocalPath(resolvedPath: string): boolean {
  if (isUncOrDevicePath(resolvedPath)) return true
  const normalized = normalize(resolvedPath)
  if (isSensitiveCredentialPath(normalized) || classifyRestrictedPath(normalized) === 'restricted') return true
  const afterDrive = /^[a-zA-Z]:/u.test(normalized) ? normalized.slice(2) : normalized
  if (afterDrive.includes(':')) return true
  if (process.platform === 'win32' && /\\windows\\system32\\config(?:\\|$)/iu.test(normalized)) return true
  return false
}

function utf8ExpectedLeadLength(leadByte: number): number {
  if (leadByte >= 0xc2 && leadByte <= 0xdf) return 2
  if (leadByte >= 0xe0 && leadByte <= 0xef) return 3
  if (leadByte >= 0xf0 && leadByte <= 0xf4) return 4
  return 1
}

function isInvalidUtf8LeadByte(byte: number): boolean {
  return byte === 0xc0 || byte === 0xc1 || byte >= 0xf5
}

function isValidUtf8SecondByte(lead: number, second: number): boolean {
  if (lead === 0xe0) return second >= 0xa0
  if (lead === 0xed) return second <= 0x9f
  if (lead === 0xf0) return second >= 0x90
  if (lead === 0xf4) return second <= 0x8f
  return true
}

/**
 * Truncate a UTF-8 byte buffer to at most `maxBytes` without splitting a trailing multi-byte character
 * or leaving trailing orphan continuation / invalid UTF-8 lead bytes.
 */
export function sliceCleanUtf8Prefix(buf: Uint8Array, maxBytes: number): Uint8Array {
  if (maxBytes <= 0) return buf.subarray(0, 0)
  let end = Math.min(buf.byteLength, maxBytes)
  while (end > 0) {
    const last = buf[end - 1] ?? 0
    if (isInvalidUtf8LeadByte(last)) {
      end -= 1
      continue
    }
    if ((last & 0xc0) === 0x80) {
      let contCount = 0
      while (contCount < end && ((buf[end - 1 - contCount] ?? 0) & 0xc0) === 0x80) {
        contCount += 1
      }
      const leadIdx = end - 1 - contCount
      if (leadIdx < 0) {
        end = 0
        break
      }
      const lead = buf[leadIdx] ?? 0
      const expectedLen = utf8ExpectedLeadLength(lead)
      const actualLen = contCount + 1
      if (expectedLen === 1) {
        end = leadIdx + (isInvalidUtf8LeadByte(lead) ? 0 : 1)
        continue
      }
      if (actualLen < expectedLen) {
        end = leadIdx
        continue
      }
      if (actualLen > expectedLen) {
        end = leadIdx + expectedLen
        continue
      }
      if (!isValidUtf8SecondByte(lead, buf[leadIdx + 1] ?? 0)) {
        end = leadIdx
        continue
      }
      break
    }
    if (utf8ExpectedLeadLength(last) > 1) {
      end -= 1
      continue
    }
    break
  }
  return buf.subarray(0, end)
}

/** Request payload for dropping local files, inline images, or text onto the desktop pet. */
export interface PetRichInputRequest {
  readonly petId?: string
  readonly sessionId: string
  readonly paths?: readonly string[]
  readonly inlineImages?: readonly { name: string; mime: string; dataBase64: string }[]
  readonly inlineText?: string
  readonly mode?: 'ask' | 'kb'
}

/** Host dependencies injected into {@link executePetRichInput}. */
export interface PetRichInputDeps {
  readonly ctx: Context
  readonly store: PetStore
  readonly proactiveEngine: ProactiveEngine | undefined
  readonly resolveRoot: (sessionId: SessionId, signal: AbortSignal) => Promise<Agent>
  readonly getRoot: (sessionId: SessionId) => Agent | undefined
}

/**
 * Validate dropped paths, inline images, and text, then enqueue a bounded message onto the target root Session.
 * @param deps - Host context, store, proactive engine, and root-session resolvers.
 * @param request - Rich input payload containing paths, inline images, text, and target mode.
 * @param signal - Cancellation signal for the RPC invocation.
 * @returns Execution outcome containing `ok`, normalized `mode`, and optional `error` or `warning` summary.
 */
export async function executePetRichInput(
  deps: PetRichInputDeps,
  request: PetRichInputRequest,
  signal: AbortSignal,
): Promise<{ ok: boolean; mode: 'ask' | 'kb'; error?: string; warning?: string }> {
  const mode: 'ask' | 'kb' = request.mode === 'kb' ? 'kb' : 'ask'
  const rawSessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : ''
  if (!rawSessionId) {
    return { ok: false, mode, error: 'pet: 请先选择一个有效的根会话' }
  }
  const sessionId = brandString<SessionId>(rawSessionId)
  let agent: Agent
  try {
    agent = await deps.resolveRoot(sessionId, signal)
  } catch (error) {
    return { ok: false, mode, error: error instanceof Error ? error.message : 'pet: 目标会话不可用' }
  }
  signal.throwIfAborted()
  if (deps.getRoot(sessionId) !== agent) {
    return { ok: false, mode, error: 'pet: 根会话在解析期间已变更' }
  }

  const rawPaths = request.paths ?? []
  const rawInlineImages = request.inlineImages ?? []
  const inlineText = typeof request.inlineText === 'string' ? stripAsciiControls(request.inlineText).trim() : ''
  if (rawPaths.length > MAX_RICH_PATHS) {
    return { ok: false, mode, error: `pet: 单次最多拖入 ${MAX_RICH_PATHS} 个文件` }
  }
  if (rawInlineImages.length > MAX_RICH_INLINE_IMAGES) {
    return { ok: false, mode, error: `pet: 单次最多附带 ${MAX_RICH_INLINE_IMAGES} 张内联图片` }
  }
  if (rawPaths.length === 0 && rawInlineImages.length === 0 && inlineText.length === 0) {
    return { ok: false, mode, error: 'pet: 富输入内容不能为空' }
  }

  const validatedFiles: Array<{
    readonly canonicalPath: string
    readonly name: string
    readonly ext: string
    readonly size: number
    readonly isDirectory: boolean
  }> = []
  for (const rawPath of rawPaths) {
    const trimmedPath = typeof rawPath === 'string' ? rawPath.trim() : ''
    if (!trimmedPath || trimmedPath.includes('\0') || isUncOrDevicePath(trimmedPath) || !isAbsolute(trimmedPath)) {
      return { ok: false, mode, error: 'pet: 仅允许本地可读绝对路径文件' }
    }
    if (isSensitiveLocalPath(trimmedPath)) {
      return { ok: false, mode, error: `pet: 安全策略拦截敏感凭据或密钥文件 (${basename(trimmedPath)})` }
    }
    let canonicalPath: string
    try {
      canonicalPath = await realpath(trimmedPath)
      const fileStat = await stat(canonicalPath)
      if (isSensitiveLocalPath(canonicalPath)) {
        return { ok: false, mode, error: `pet: 安全策略拦截敏感凭据或密钥文件 (${basename(canonicalPath)})` }
      }
      if (fileStat.isDirectory()) {
        if (mode !== 'ask') {
          return { ok: false, mode, error: `pet: 存入知识库仅支持具体文件，不支持整个文件夹 (${basename(canonicalPath)})` }
        }
        validatedFiles.push({
          canonicalPath,
          name: basename(canonicalPath),
          ext: '',
          size: 0,
          isDirectory: true,
        })
        continue
      }
      if (!fileStat.isFile()) {
        return { ok: false, mode, error: `pet: 不支持特殊设备路径 (${basename(canonicalPath)})` }
      }
      if (fileStat.size > MAX_RICH_FILE_BYTES) {
        return { ok: false, mode, error: `pet: 文件超出 25 MiB 大小限制 (${basename(canonicalPath)})` }
      }
      validatedFiles.push({
        canonicalPath,
        name: basename(canonicalPath),
        ext: extname(canonicalPath).toLowerCase(),
        size: fileStat.size,
        isDirectory: false,
      })
    } catch {
      return { ok: false, mode, error: `pet: 无法读取本地文件 (${basename(rawPath.trim())})` }
    }
  }

  const kbImported: Array<{ readonly name: string; readonly path: string }> = []
  const kbWarnings: Array<{ readonly name: string; readonly path: string; readonly reason: string }> = []
  const kbFailed: Array<{ readonly name: string; readonly reason: string }> = []
  let kbWarning: string | undefined
  if (mode === 'kb') {
    if (validatedFiles.length === 0) {
      return { ok: false, mode, error: 'pet: 存入知识库请拖入本地文件（暂不支持仅内联截图直接入库）' }
    }
    const kbService = readKnowledgeUiService(deps.ctx)
    if (kbService === undefined) {
      return { ok: false, mode, error: 'pet: 当前知识库服务尚未就绪，无法存入文件' }
    }
    let sessionRefusalMessage: string | undefined
    for (const file of validatedFiles) {
      try {
        const outcome = record(await Promise.resolve(
          kbService.importLocalFileForSession(String(sessionId), file.canonicalPath, file.name, signal),
        ))
        if (outcome?.ok === true) {
          const val = record(outcome.value)
          const savedFile = record(val?.file)
          const savedPath = typeof savedFile?.path === 'string' && savedFile.path.length > 0
            ? savedFile.path
            : file.name
          const savedStatus = typeof savedFile?.status === 'string' ? savedFile.status : undefined
          const savedDiagnostic = typeof savedFile?.diagnostic === 'string' && savedFile.diagnostic.trim().length > 0
            ? savedFile.diagnostic.trim()
            : undefined
          if (savedStatus === 'ocr_required') {
            kbWarnings.push({ name: file.name, path: savedPath, reason: savedDiagnostic ?? '扫描件需启用 OCR 后才可检索' })
          } else if (savedStatus === 'processing' || savedStatus === 'pending') {
            kbWarnings.push({ name: file.name, path: savedPath, reason: savedDiagnostic ?? '已收进知识库，正在后台建立索引' })
          } else if (savedStatus === 'error' || savedStatus === 'unsupported' || savedStatus === 'cancelled') {
            kbFailed.push({ name: file.name, reason: savedDiagnostic ?? '该文件格式暂不支持或解析失败' })
          } else if (savedStatus === undefined || savedStatus === 'indexed') {
            kbImported.push({ name: file.name, path: savedPath })
          } else {
            kbFailed.push({ name: file.name, reason: savedDiagnostic ?? `入库状态异常 (${savedStatus})` })
          }
        } else {
          const errObj = record(outcome?.error)
          const errCode = typeof errObj?.code === 'string' ? errObj.code : undefined
          const reason = typeof errObj?.message === 'string' && errObj.message.length > 0
            ? errObj.message
            : '入库失败'
          if (errCode === 'knowledge/workspace-unavailable') {
            if (kbImported.length === 0 && kbWarnings.length === 0) sessionRefusalMessage = reason
            else kbFailed.push({ name: file.name, reason })
            break
          }
          kbFailed.push({ name: file.name, reason })
        }
      } catch (error) {
        if (signal.aborted) throw error
        const errRec = record(error)
        const errCode = typeof errRec?.code === 'string' ? errRec.code : undefined
        const reason = error instanceof Error && error.message.length > 0 ? error.message : '入库失败'
        if (errCode === 'knowledge/workspace-unavailable') {
          if (kbImported.length === 0 && kbWarnings.length === 0) sessionRefusalMessage = reason
          else kbFailed.push({ name: file.name, reason })
          break
        }
        kbFailed.push({ name: file.name, reason })
      }
    }
    if (kbImported.length === 0 && kbWarnings.length === 0) {
      if (sessionRefusalMessage !== undefined && kbFailed.length === 0) {
        return { ok: false, mode, error: `pet: ${sessionRefusalMessage}` }
      }
      const detail = kbFailed.map(entry => `${entry.name}（${entry.reason}）`).join('；')
      return { ok: false, mode, error: `pet: 文件未能存入知识库：${detail}` }
    }
    if (kbWarnings.length > 0 || kbFailed.length > 0) {
      const warningParts: string[] = []
      if (kbImported.length > 0) warningParts.push(`已存入 ${String(kbImported.length)} 个文件`)
      if (kbWarnings.length > 0) {
        const warnDetail = kbWarnings.map(entry => `${entry.name}（${entry.reason}）`).join('；')
        warningParts.push(
          kbImported.length > 0 ? `另有 ${String(kbWarnings.length)} 个待处理：${warnDetail}` : `已保存文件，但尚不可直接检索：${warnDetail}`,
        )
      }
      if (kbFailed.length > 0) {
        const failDetail = kbFailed.map(entry => `${entry.name}（${entry.reason}）`).join('；')
        warningParts.push(`另有 ${String(kbFailed.length)} 个未入库：${failDetail}`)
      }
      kbWarning = warningParts.join('；')
    }
  }

  const attachments = asDuckAttachmentsService(readOptionalService(deps.ctx, 'attachments'))
  const imageBlocks: ContentBlock[] = []
  const textSections: string[] = []
  let remainingExcerptBytes = MAX_RICH_TEXT_EXCERPT_BYTES

  for (const inlineImg of rawInlineImages) {
    if (typeof inlineImg.dataBase64 !== 'string' || !inlineImg.dataBase64.trim()) continue
    const mime = inlineImg.mime.trim().toLowerCase()
    if (!isAllowedImageMime(mime)) {
      return { ok: false, mode, error: `pet: 不支持的内联图片格式 (${inlineImg.mime})` }
    }
    const bytes = Buffer.from(inlineImg.dataBase64, 'base64')
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_RICH_INLINE_IMAGE_BYTES) {
      return { ok: false, mode, error: 'pet: 内联图片大小无效或超出上限' }
    }
    const safeName = trimBounded(inlineImg.name, 64) ?? 'dropped-image.png'
    if (attachments !== undefined) {
      try {
        const ref = await attachments.saveImage({ data: bytes, mediaType: mime, name: safeName })
        imageBlocks.push({ type: 'image', attachment: ref })
        continue
      } catch (error: unknown) {
        // Degrade gracefully to metadata tag if attachment store rejects or is unconfigured
        debugPetOptionalError(deps.ctx, 'rich-input-inline-image', error)
      }
    }
    textSections.push(`[附带图片: ${safeName} (${mime}, ${bytes.byteLength} bytes)]`)
  }

  for (const file of validatedFiles) {
    if (file.isDirectory) {
      textSections.push(`@${file.canonicalPath}`)
      continue
    }
    const imageMime = IMAGE_MIME_BY_EXT[file.ext]
    if (imageMime !== undefined && file.size <= MAX_RICH_INLINE_IMAGE_BYTES) {
      const bytes = await readFile(file.canonicalPath, { signal })
      if (attachments !== undefined) {
        try {
          const ref = await attachments.saveImage({ data: bytes, mediaType: imageMime, name: file.name })
          imageBlocks.push({ type: 'image', attachment: ref })
          textSections.push(`@${file.canonicalPath}`)
          continue
        } catch (error: unknown) {
          // Fall through to @path reference
          debugPetOptionalError(deps.ctx, 'rich-input-file-image', error)
        }
      }
      textSections.push(`@${file.canonicalPath} [图片 ${imageMime}, ${bytes.byteLength} bytes]`)
      continue
    }

    textSections.push(`@${file.canonicalPath}`)
    if (TEXT_FILE_EXTS.has(file.ext) && remainingExcerptBytes > 256) {
      try {
        const rawBuf = await readFile(file.canonicalPath, { signal })
        const cleanSlice = sliceCleanUtf8Prefix(rawBuf, remainingExcerptBytes)
        const snippet = stripAsciiControls(
          Buffer.from(cleanSlice.buffer, cleanSlice.byteOffset, cleanSlice.byteLength).toString('utf8'),
        ).trim()
        if (snippet.length > 0) {
          const truncated = rawBuf.byteLength > cleanSlice.byteLength ? '\n…[已截断]' : ''
          textSections.push(`<file path="${file.name}">\n${snippet}${truncated}\n</file>`)
          remainingExcerptBytes = Math.max(0, remainingExcerptBytes - cleanSlice.byteLength)
        }
      } catch (error: unknown) {
        // Keep @path reference even if UTF-8 decode fails
        debugPetOptionalError(deps.ctx, 'rich-input-text-excerpt', error)
      }
    }
  }

  let headerPrompt: string
  if (mode === 'kb') {
    const noticeParts: string[] = []
    if (kbImported.length > 0) {
      noticeParts.push(`已将以下文件存入知识库（${kbImported.map(entry => `${entry.name} → ${entry.path}`).join('、')}）`)
    }
    if (kbWarnings.length > 0) {
      noticeParts.push(`以下文件尚待处理（${kbWarnings.map(entry => `${entry.name}: ${entry.reason}`).join('；')}）`)
    }
    if (kbFailed.length > 0) {
      noticeParts.push(`另有 ${String(kbFailed.length)} 个未入库：${kbFailed.map(f => `${f.name}: ${f.reason}`).join('；')}`)
    }
    const baseKbNotice = kbWarnings.length === 0 && kbFailed.length === 0
      ? `${noticeParts[0]}，并同步附在本次对话中：`
      : `${noticeParts.join('；')}：`
    headerPrompt = inlineText ? `${inlineText}\n${baseKbNotice}` : `${baseKbNotice}请帮我整理核心要点备查。`
  } else {
    headerPrompt = inlineText || '请帮我看看这些拖入的文件内容：'
  }
  const combinedText = [headerPrompt, ...textSections].filter(part => part.length > 0).join('\n\n').slice(0, 24_000)
  const content: ContentBlock[] = [
    { type: 'text', text: combinedText },
    ...imageBlocks,
  ]

  signal.throwIfAborted()
  if (deps.getRoot(sessionId) !== agent) {
    return { ok: false, mode, error: 'pet: 根会话在入队前已变更' }
  }
  const requestId = `rich-${randomUUID()}`
  deps.store.trackChatInput(sessionId, requestId)
  deps.proactiveEngine?.recordUserActivity()
  const message = createUserMessage({
    source: { kind: 'avenlo-pet', sessionId, requestId },
    content,
  })
  deps.store.recordVerifiedPetMessage(sessionId, message.id, requestId, combinedText)
  agent.followup(message)
  return { ok: true, mode, ...(kbWarning === undefined ? {} : { warning: kbWarning }) }
}
