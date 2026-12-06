import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * 将用户主动点击的口吻试说交给拥有者入口并保留点击时的会话身份。
 * @param preview - 接收指定会话和取消信号的拥有者预览回调。
 * @param sessionId - 点击时捕获的mainView根会话身份，不改投最近或父会话。
 * @param signal - 本次试说取消信号。
 * @returns 当前会话模型返回的临时试说正文。
 */
export async function requestStyleTrial(
  preview: (sessionId: SessionId, signal: AbortSignal) => Promise<string>, sessionId: SessionId, signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted()
  const text = await preview(sessionId, signal)
  signal.throwIfAborted()
  return text
}
