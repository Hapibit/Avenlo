/** 客户端只依赖生成的图 Remote 面；所有失败统一还原为异常。 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-avenlo-graph/remote'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'

type GeneratedGraphRemote = Context['remote']['avenloGraph']
type OriginalAssetActions =
  | 'storeAttachment'
  | 'readAttachment'
  | 'prepareEdit'
  | 'listGraphs'
  | 'createChildGraph'
  | 'listGraphSummaries'
  | 'renameGraph'

/** 图工作台可选使用的选区通道；Remote 未挂载时功能退化为本地编辑。 */
export type GraphSelectionRemote = Omit<GeneratedGraphRemote, OriginalAssetActions>
  & Partial<Pick<GeneratedGraphRemote, Extract<OriginalAssetActions, keyof GeneratedGraphRemote>>>
  & {
    listFiles?(sessionId: string, signal?: AbortSignal): Promise<string[]>
    protectPractice?(
      sessionId: string,
      protectedGlobs: string[],
      allowGlobs?: string[],
      signal?: AbortSignal,
    ): Promise<unknown>
  }

/**
 * 解开官方 RemoteResult；失败时抛出原错误，由界面决定是否忽略。
 * @param result Outcome reported by the owning operation.
 * @returns The successful result returned by the graph Remote.
 */
export async function selectionResult<T>(result: Promise<RemoteResult<T>>): Promise<T> {
  const reply = await result
  if (!reply.ok) throw reply.error
  return reply.value
}

/**
 * Wait until a remote operation may retry, or return false when its owner is disposed.
 * @param delay Requested delay in milliseconds.
 * @param signal Cancellation signal for the owning request or subscription.
 * @returns Whether the retry delay elapsed before cancellation.
 */
export function waitForRetry(delay: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve(!signal.aborted)
    }
    const timer = setTimeout(finish, delay)
    signal.addEventListener('abort', finish, { once: true })
  })
}
