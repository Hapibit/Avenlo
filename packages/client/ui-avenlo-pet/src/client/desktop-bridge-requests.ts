/**
 * Todo, balance, drop-files, and legacy quick-input request controller
 * extracted from `desktop-bridge.ts`.
 */
import type {
  PetBubbleAction,
  PetDesktopApi,
  PetDesktopEvent,
  PetTodoItem,
  PetTodoRequest,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetOrganizedEntry, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh } from './locales.ts'
import { randomUUID } from './uuid.ts'
import {
  formatPetLocaleCopy,
  reportOptionalBridgeFailure,
  sanitizeNoticeText,
  type BridgeProjection,
  type PetBridgeRemote,
  type PetCopyTranslate,
} from './desktop-bridge-types.ts'

/** Host dependencies supplied to the desktop pet request controller. */
export interface PetBridgeRequestHost {
  readonly petId?: string | undefined
  readonly ownerToken?: string | undefined
  readonly desktop: PetDesktopApi
  readonly remote: PetBridgeRemote
  readonly t?: PetCopyTranslate | undefined
  readonly lifetimeSignal: AbortSignal
  readonly focusSessionOnQuickChat?: boolean | undefined
  readonly cancelled: () => boolean
  readonly getView: () => PetView | undefined
  readonly getProjection: () => BridgeProjection | undefined
  readonly isCurrentProjection: (item: BridgeProjection) => boolean
  readonly currentSession?: (() => SessionId | undefined) | undefined
  readonly watchSession?: ((listener: () => void) => () => void) | undefined
  readonly newSession: () => Promise<SessionId>
  readonly startChat: (text: string, requestId: string, signal: AbortSignal) => Promise<SessionId>
  readonly openSession?: ((sessionId: SessionId) => void) | undefined
  readonly queryBalance: (signal: AbortSignal) => Promise<string | null>
  readonly onError: (error: unknown) => void
}

/** Controller handling todo, balance, file-organization, drop-file, and legacy input requests from the pet window. */
export interface PetBridgeRequestController {
  readonly cancelAll: () => void
  readonly cancelBalance: () => void
  readonly handleTodoCancel: (event: Extract<PetDesktopEvent, { type: 'todo-cancel' }>) => void
  readonly handleTodoRequest: (event: Extract<PetDesktopEvent, { type: 'todo-request' }>) => Promise<void>
  readonly handleBalanceRequest: (event: Extract<PetDesktopEvent, { type: 'balance-request' }>) => Promise<void>
  readonly handleOrganizeFiles: (generation: number, paths: readonly string[]) => Promise<void>
  readonly buildOrganizedSummaryNotice: (
    entry: PetOrganizedEntry,
    category: string,
    summaryText: string,
  ) => {
    readonly text: string
    readonly capsule: { readonly tone: 'dark'; readonly label: string }
    readonly priority: 'interactive'
    readonly actions: readonly PetBubbleAction[]
  }
  readonly handleDropFiles: (event: Extract<PetDesktopEvent, { type: 'drop-files' }>) => Promise<void>
  readonly handleLegacyInputRequest: (event: Extract<PetDesktopEvent, { type: 'input-request' }>) => Promise<void>
}

/**
 * Create a request controller bound to one desktop pet bridge lifetime.
 * @param host - Bridge callbacks, remote APIs, and lifecycle guards.
 * @returns Request handlers and cancellation controls.
 */
export function createPetBridgeRequestController(host: PetBridgeRequestHost): PetBridgeRequestController {
  const {
    petId, ownerToken, desktop, remote, t, lifetimeSignal, focusSessionOnQuickChat,
    cancelled, getView, getProjection, isCurrentProjection,
    currentSession, watchSession, newSession, startChat, openSession, queryBalance, onError,
  } = host

  let balanceRequest: AbortController | undefined
  let balanceSequence = 0
  const todoRequests = new Map<string, AbortController>()

  const cancelBalance = (): void => {
    balanceSequence++
    balanceRequest?.abort()
    balanceRequest = undefined
  }

  const cancelTodos = (): void => {
    for (const controller of todoRequests.values()) controller.abort()
    todoRequests.clear()
  }

  const cancelAll = (): void => {
    cancelTodos()
    cancelBalance()
  }

  const handleTodoCancel = (event: Extract<PetDesktopEvent, { type: 'todo-cancel' }>): void => {
    todoRequests.get(event.requestId)?.abort()
    todoRequests.delete(event.requestId)
  }

  const handleTodoRequest = async (event: Extract<PetDesktopEvent, { type: 'todo-request' }>): Promise<void> => {
    const item = getProjection()
    if (item === undefined || !isCurrentProjection(item) || ownerToken === undefined || todoRequests.has(event.requestId)) return
    const controller = new AbortController()
    todoRequests.set(event.requestId, controller)
    const validTodo = (): boolean => !cancelled() && !controller.signal.aborted && todoRequests.get(event.requestId) === controller
      && getProjection() === item && isCurrentProjection(item) && getView()?.renderer.generation === event.generation
    try {
      const request: PetTodoRequest = event.request
      let items: readonly PetTodoItem[] | undefined
      if (request.action === 'list') {
        if (!remote.listTodos) throw new Error('待办不可用')
        items = (await remote.listTodos(controller.signal))
          .map(({ id, text, done, dueAt, updatedAt }) => ({ id, text, done, dueAt, updatedAt }))
      } else if (request.action === 'add') {
        if (!remote.addTodo) throw new Error('待办不可用')
        await remote.addTodo({ text: request.text, dueAt: request.dueAt }, controller.signal)
      } else if (request.action === 'update') {
        if (!remote.updateTodo) throw new Error('待办不可用')
        if (await remote.updateTodo(request.id, request.patch, request.expectedUpdatedAt, controller.signal) === null) throw new Error('待办不存在')
      } else {
        if (!remote.removeTodo) throw new Error('待办不可用')
        if (await remote.removeTodo(request.id, request.expectedUpdatedAt, controller.signal) === 0) throw new Error('待办不存在')
      }
      if (validTodo()) {
        await desktop.notice({
          generation: event.generation,
          text: '待办',
          todo: { requestId: event.requestId, ok: true, ...(items === undefined ? {} : { items }) },
        })
      }
    } catch {
      if (validTodo()) {
        await desktop.notice({
          generation: event.generation,
          text: '待办',
          todo: { requestId: event.requestId, ok: false, error: '待办操作失败或已变化，请刷新后重试。' },
        }).catch(onError)
      }
    } finally {
      if (todoRequests.get(event.requestId) === controller) todoRequests.delete(event.requestId)
    }
  }

  const handleBalanceRequest = async (event: Extract<PetDesktopEvent, { type: 'balance-request' }>): Promise<void> => {
    const item = getProjection()
    if (item === undefined || !isCurrentProjection(item)) return
    cancelBalance()
    const sequence = balanceSequence
    const controller = new AbortController()
    balanceRequest = controller
    const isCurrent = (): boolean => !cancelled() && !controller.signal.aborted && balanceSequence === sequence
      && getProjection() === item && getView()?.renderer.generation === event.generation
    try {
      const balance = await queryBalance(controller.signal)
      if (!isCurrent()) return
      await desktop.notice({
        generation: event.generation,
        text: balance === null ? '余额不可用：账号未登录或查询失败。' : (sanitizeNoticeText(balance) || '...'),
      })
    } catch {
      if (isCurrent()) await desktop.notice({ generation: event.generation, text: '余额查询失败，请稍后重试。' }).catch(onError)
    } finally {
      if (balanceRequest === controller) balanceRequest = undefined
    }
  }

  const buildOrganizedSummaryNotice = (
    entry: PetOrganizedEntry,
    category: string,
    summaryText: string,
  ): {
    readonly text: string
    readonly capsule: { readonly tone: 'dark'; readonly label: string }
    readonly priority: 'interactive'
    readonly actions: readonly PetBubbleAction[]
  } => {
    const cleanCategory = sanitizeNoticeText(category, 64) || '待分类'
    const cleanText = sanitizeNoticeText(summaryText)
      || formatPetLocaleCopy(t, 'organizeSummaryFallback', { category: cleanCategory })
    return {
      text: cleanText,
      capsule: { tone: 'dark', label: cleanCategory },
      priority: 'interactive',
      actions: [
        { id: 'open-organized', label: '打开', primary: true, draft: entry.entryId },
        { id: 'refile-organized', label: '改放位置', draft: entry.entryId },
        { id: 'undo-organized', label: '撤销', draft: entry.entryId },
      ],
    }
  }

  const handleOrganizeFiles = async (generation: number, rawPaths: readonly string[]): Promise<void> => {
    const paths = rawPaths.map(item => item.trim()).filter(item => item.length > 0)
    if (paths.length === 0) {
      await desktop.notice({
        generation,
        noticeId: `organize-reply-${randomUUID()}`,
        text: '请拖入本地文件后再让我帮你收纳整理哦~',
      }).catch(onError)
      return
    }
    if (remote.organizeFiles === undefined) {
      await desktop.notice({
        generation,
        noticeId: `organize-reply-${randomUUID()}`,
        text: '文件收纳功能暂不可用，请稍后再试~',
      }).catch(onError)
      return
    }
    const countingText = paths.length === 1
      ? formatPetLocaleCopy(t, 'organizeCountingSingle')
      : formatPetLocaleCopy(t, 'organizeCountingMany', { count: paths.length })
    await desktop.notice({
      generation,
      noticeId: `organize-progress-${randomUUID()}`,
      text: countingText,
      capsule: { tone: 'green', label: '整理中' },
    }).catch(onError)
    try {
      const result = await remote.organizeFiles({
        ...(petId === undefined ? {} : { petId }),
        paths,
      }, lifetimeSignal)
      if (cancelled() || getView()?.renderer.generation !== generation) return
      const primaryEntry = result.primaryEntry ?? result.entries[0]
      if (!result.ok || primaryEntry === undefined) {
        const firstReason = result.failed[0]?.reason ?? result.reason ?? '这些文件暂时无法归档，请检查路径或权限后再试~'
        const cleanError = sanitizeNoticeText(
          result.failed.length > 1
            ? `${firstReason.replace(/^pet:\s*/u, '')}（共 ${String(result.failed.length)} 个文件未整理）`
            : firstReason.replace(/^pet:\s*/u, ''),
        ) || '这些文件暂时无法归档~'
        await desktop.notice({
          generation,
          noticeId: `organize-reply-${randomUUID()}`,
          text: cleanError,
          capsule: { tone: 'dark', label: '未归档' },
        }).catch(onError)
        return
      }
      const primaryCategory = (result.primaryCategory ?? primaryEntry.category).trim() || '待分类'
      const reasonText = (result.reason ?? primaryEntry.reason).trim()
      const baseSummary = result.entries.length === 1
        ? (reasonText.length > 0
          ? formatPetLocaleCopy(t, 'organizeSingleWithReason', {
            fileName: primaryEntry.fileName,
            category: primaryCategory,
            reason: reasonText,
          })
          : formatPetLocaleCopy(t, 'organizeSinglePlain', {
            fileName: primaryEntry.fileName,
            category: primaryCategory,
          }))
        : (reasonText.length > 0
          ? formatPetLocaleCopy(t, 'organizeBatchWithReason', {
            count: result.entries.length,
            category: primaryCategory,
            reason: reasonText,
          })
          : formatPetLocaleCopy(t, 'organizeBatchPlain', {
            count: result.entries.length,
            category: primaryCategory,
          }))
      const partialNote = result.failed.length > 0
        ? `（另有 ${String(result.failed.length)} 个未整理${result.failed[0]?.reason ? `：${result.failed[0].reason}` : ''}）`
        : ''
      const noticePayload = buildOrganizedSummaryNotice(primaryEntry, primaryCategory, `${baseSummary}${partialNote}`)
      await desktop.notice({
        generation,
        noticeId: `organize-reply-${randomUUID()}`,
        ...noticePayload,
      }).catch(onError)
    } catch (error) {
      if (!cancelled() && getView()?.renderer.generation === generation) {
        const msg = error instanceof Error ? sanitizeNoticeText(error.message.replace(/^pet:\s*/u, '')) : ''
        await desktop.notice({
          generation,
          noticeId: `organize-reply-${randomUUID()}`,
          text: msg || '文件整理未完成，请稍后重试~',
        }).catch(onError)
      }
    }
  }

  const handleDropFiles = async (event: Extract<PetDesktopEvent, { type: 'drop-files' }>): Promise<void> => {
    if (event.mode === 'organize') {
      await handleOrganizeFiles(event.generation, event.paths)
      return
    }
    let targetSession = currentSession?.()
    if (targetSession === undefined) {
      try {
        targetSession = await newSession()
      } catch {
        await desktop.notice({
          generation: event.generation,
          noticeId: `drop-reply-${randomUUID()}`,
          text: event.mode === 'kb' ? '请先选择一个对话，再把资料存入知识库哦~' : '请先选择一个对话，再把文件喂给我看哦~',
        }).catch(onError)
        return
      }
    }
    const mode = event.mode ?? 'ask'
    if (remote.sendRichInput !== undefined) {
      try {
        const outcome = await remote.sendRichInput({
          ...(petId === undefined ? {} : { petId }),
          sessionId: String(targetSession),
          ...(event.paths.length > 0 ? { paths: event.paths } : {}),
          ...(event.inlineImages !== undefined && event.inlineImages.length > 0 ? { inlineImages: event.inlineImages } : {}),
          ...(event.inlineText !== undefined ? { inlineText: event.inlineText } : {}),
          mode,
        }, lifetimeSignal)
        if (!cancelled() && getView()?.renderer.generation === event.generation) {
          if (outcome.ok) {
            const cleanWarning = typeof outcome.warning === 'string'
              ? sanitizeNoticeText(outcome.warning.replace(/^pet:\s*/u, ''))
              : ''
            const okBody = cleanWarning.length > 0
              ? cleanWarning
              : sanitizeNoticeText(
                outcome.mode === 'kb'
                  ? (t?.('dropKbSuccess') ?? zh.dropKbSuccess)
                  : (t?.('dropAskSuccess') ?? zh.dropAskSuccess),
              ) || '...'
            await desktop.notice({
              generation: event.generation,
              noticeId: `drop-reply-${randomUUID()}`,
              text: okBody,
              priority: 'interactive',
              sessionId: String(targetSession),
              actions: [{ id: 'open-session', label: t?.('bubbleOpenChat') ?? zh.bubbleOpenChat, primary: true, sessionId: String(targetSession) }],
            }).catch(onError)
          } else {
            const cleanError = sanitizeNoticeText((outcome.error ?? '').replace(/^pet:\s*/u, '')) || '这份文件暂时处理不了，请稍后再试~'
            await desktop.notice({ generation: event.generation, noticeId: `drop-reply-${randomUUID()}`, text: cleanError }).catch(onError)
          }
        }
      } catch {
        if (!cancelled()) {
          await desktop.notice({
            generation: event.generation,
            noticeId: `drop-reply-${randomUUID()}`,
            text: '投喂文件未完成，请检查对话状态后重试~',
          }).catch(onError)
        }
      }
      return
    }
    const cleanInlineText = event.inlineText?.trim() ?? ''
    if (event.paths.length > 0 || cleanInlineText.length > 0) {
      const refs = event.paths.map(p => `@${p}`).join(' ')
      const fallbackPrompt = cleanInlineText.length > 0
        ? (refs.length > 0 ? `${cleanInlineText}\n\n${refs}` : cleanInlineText)
        : `请帮我看看这些文件：${refs}`
      try {
        await startChat(fallbackPrompt, randomUUID(), lifetimeSignal)
        await desktop.notice({
          generation: event.generation,
          noticeId: `drop-reply-${randomUUID()}`,
          text: '已将附带文件发送到对话~',
        }).catch(onError)
      } catch {
        await desktop.notice({
          generation: event.generation,
          noticeId: `drop-reply-${randomUUID()}`,
          text: '发送附带文件失败，请稍后重试。',
        }).catch(onError)
      }
      return
    }
    await desktop.notice({
      generation: event.generation,
      noticeId: `drop-reply-${randomUUID()}`,
      text: '当前对话暂不支持直接读取内联媒体，请拖拽本地文件再试~',
    }).catch(onError)
  }

  const handleLegacyInputRequest = async (event: Extract<PetDesktopEvent, { type: 'input-request' }>): Promise<void> => {
    const expectedSession = currentSession?.()
    const chatController = new AbortController()
    const abortChat = () => { chatController.abort() }
    lifetimeSignal.addEventListener('abort', abortChat, { once: true })
    let stopChatWatch: (() => void) | undefined
    let acknowledgedSession: SessionId | undefined
    let sentNoticeStarted = false
    const sendAcknowledged = (sessionId: SessionId): Promise<void> => {
      sentNoticeStarted = true
      return desktop.notice({
        generation: event.generation,
        text: '已发送到对话。',
        chat: 'sent',
        requestId: event.requestId,
        attemptId: event.attemptId,
        sessionId: String(sessionId),
      }).catch(onError)
    }
    stopChatWatch = watchSession?.(() => {
      if (currentSession?.() === expectedSession || chatController.signal.aborted) return
      abortChat()
      stopChatWatch?.()
      stopChatWatch = undefined
      lifetimeSignal.removeEventListener('abort', abortChat)
      if (!cancelled()) {
        if (acknowledgedSession !== undefined) {
          if (!sentNoticeStarted) void sendAcknowledged(acknowledgedSession)
        } else {
          void desktop.notice({
            generation: event.generation,
            text: '已切换会话，发送结果未确认。',
            chat: 'unconfirmed',
            requestId: event.requestId,
            attemptId: event.attemptId,
          }).catch(onError)
        }
      }
    })
    const delivering = () => !cancelled() && !chatController.signal.aborted
    const sending = startChat(event.text, event.requestId, chatController.signal)
      .then((sessionId) => { acknowledgedSession = sessionId; return { sessionId } }, (error: unknown) => ({ error }))
    await desktop.notice({
      generation: event.generation,
      text: '正在发送…',
      chat: 'sending',
      requestId: event.requestId,
      attemptId: event.attemptId,
    }).catch(onError)
    try {
      const outcome = await sending
      if ('error' in outcome) throw outcome.error
      const sessionId = outcome.sessionId
      if (delivering() && (currentSession === undefined || (expectedSession === sessionId && currentSession() === sessionId))) {
        await sendAcknowledged(sessionId)
        const focusOnSend = focusSessionOnQuickChat ?? (remote.watchChatReplies === undefined)
        if (focusOnSend && delivering() && (currentSession === undefined || currentSession() === sessionId)) {
          try {
            openSession?.(sessionId)
          } catch (error) {
            reportOptionalBridgeFailure('openSession navigation degraded after message enqueue', error)
          }
        }
      }
    } catch {
      if (delivering()) {
        await desktop.notice({
          generation: event.generation,
          text: currentSession !== undefined && currentSession() === undefined ? '请先选择一个对话。' : '发送失败，可重试。',
          chat: 'failed',
          requestId: event.requestId,
          attemptId: event.attemptId,
        }).catch(onError)
      }
    } finally {
      stopChatWatch?.()
      lifetimeSignal.removeEventListener('abort', abortChat)
    }
  }

  return {
    cancelAll,
    cancelBalance,
    handleTodoCancel,
    handleTodoRequest,
    handleBalanceRequest,
    handleOrganizeFiles,
    buildOrganizedSummaryNotice,
    handleDropFiles,
    handleLegacyInputRequest,
  }
}
