/** Pending todo-completion bubble action registry for the desktop pet bridge. */
import type { PetDesktopApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetBubbleAction } from '@deepseek-ai/dsh-avenlo-pet/types'
import { zh } from './locales.ts'
import type { PetBridgeRemote, PetCopyTranslate } from './desktop-bridge-types.ts'

export interface PetBridgeTodoActionsDeps {
  readonly desktop: Pick<PetDesktopApi, 'notice'>
  readonly remote: Pick<PetBridgeRemote, 'updateTodo'>
  readonly t?: PetCopyTranslate | undefined
  readonly lifetimeSignal: AbortSignal
  readonly cancelled: () => boolean
  readonly onError: (error: unknown) => void
}

export interface PetBridgeTodoActionsController {
  registerTodoOptions(
    options: readonly { readonly id: string; readonly text: string; readonly updatedAt: number }[],
  ): readonly PetBubbleAction[]
  handleCompleteTodoAction(actionId: string, generation: number): Promise<void>
  clear(): void
}

/**
 * Create a TTL-bounded registry mapping `complete-todo:*` bubble action IDs to todo updates.
 * @param deps Bridge transport, cancellation, and localization hooks.
 * @returns Controller for registering and settling todo completion bubble actions.
 */
export function createPetBridgeTodoActionsController(
  deps: PetBridgeTodoActionsDeps,
): PetBridgeTodoActionsController {
  const { desktop, remote, t, lifetimeSignal, cancelled, onError } = deps
  const pendingTodoActions = new Map<string, {
    readonly id: string
    readonly text: string
    readonly updatedAt: number
    readonly expiresAt: number
  }>()
  let pendingTodoSeq = 0

  return {
    registerTodoOptions(options) {
      const now = Date.now()
      for (const [key, item] of pendingTodoActions.entries()) {
        if (item.expiresAt <= now) pendingTodoActions.delete(key)
      }
      return options.slice(0, 3).map((opt, idx) => {
        pendingTodoSeq += 1
        const id = `complete-todo:${String(pendingTodoSeq)}`
        pendingTodoActions.set(id, {
          id: opt.id,
          text: opt.text,
          updatedAt: opt.updatedAt,
          expiresAt: now + 90_000,
        })
        const clipped = opt.text.length > 14 ? `${opt.text.slice(0, 12)}…` : opt.text
        const label = t?.('bubbleCompleteTodo', { text: clipped })
          ?? zh.bubbleCompleteTodo.replace('{text}', clipped)
        return { id, label, primary: idx === 0 }
      })
    },

    async handleCompleteTodoAction(actionId, generation) {
      const option = pendingTodoActions.get(actionId)
      pendingTodoActions.delete(actionId)
      if (option === undefined || option.expiresAt <= Date.now()) {
        await desktop.notice({ generation, text: '这条待办确认已过期，可以直接跟我说要完成哪条～' }).catch(onError)
        return
      }
      if (remote.updateTodo === undefined) {
        await desktop.notice({ generation, text: '当前待办更新通道暂不可用。' }).catch(onError)
        return
      }
      try {
        const updated = await remote.updateTodo(option.id, { done: true }, option.updatedAt, lifetimeSignal)
        const msg = updated !== null
          ? `好耶！「${option.text}」已经帮你勾掉标成已完成啦～`
          : `待办「${option.text}」刚刚被改过，刷新后再确认试试～`
        await desktop.notice({ generation, text: msg, actionHint: 'celebrate' }).catch(onError)
      } catch (err) {
        if (!cancelled()) {
          await desktop.notice({ generation, text: '勾选待办时出了点小状况，请稍后再试～' }).catch(onError)
          onError(err)
        }
      }
    },

    clear() {
      pendingTodoActions.clear()
    },
  }
}
