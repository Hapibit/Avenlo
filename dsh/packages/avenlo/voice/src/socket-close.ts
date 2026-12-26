import WebSocket from 'ws'

const CLOSE_TIMEOUT_MS = 1_500

/**
 * 等待 WebSocket 的关闭事件；发起 close 本身不代表传输已经关闭。
 * 超过 1500 ms 仍未收到关闭事件时强制终止半开传输并完成，防止永久挂起。
 * @param socket - 需要关闭的当前传输。
 * @returns 收到关闭事件或超时强杀兜底后完成；发送 close 或传输失败时拒绝。
 */
export function closeWebSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const state: { settled: boolean } = { settled: false }
    let timer: ReturnType<typeof setTimeout> | undefined
    let lateErrorAbsorber: (() => void) | undefined
    const ensureLateErrorAbsorber = (): void => {
      if (lateErrorAbsorber !== undefined) return
      const ignoreLateError = (): void => {
        if (lateErrorAbsorber === ignoreLateError) lateErrorAbsorber = undefined
      }
      lateErrorAbsorber = ignoreLateError
      socket.once('error', ignoreLateError)
      socket.once('close', () => {
        socket.off('error', ignoreLateError)
        if (lateErrorAbsorber === ignoreLateError) lateErrorAbsorber = undefined
      })
    }
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      socket.off('close', onClose)
      socket.off('error', onError)
    }
    const onClose = (): void => {
      if (state.settled) return
      state.settled = true
      cleanup()
      resolve()
    }
    const onError = (error: Error): void => {
      if (state.settled) return
      state.settled = true
      cleanup()
      reject(error)
    }
    socket.once('close', onClose)
    socket.once('error', onError)
    timer = setTimeout(() => {
      if (state.settled) return
      state.settled = true
      cleanup()
      ensureLateErrorAbsorber()
      try {
        const maybeTerminate = (socket as Partial<Pick<WebSocket, 'terminate'>>).terminate
        maybeTerminate?.call(socket)
      } catch (error) {
        // Best-effort forced teardown for half-open WebSocket handles.
        if (error instanceof TypeError || error instanceof ReferenceError) {
          console.warn('[avenlo-voice] half-open WebSocket terminate failed:', error)
        }
      }
      resolve()
    }, CLOSE_TIMEOUT_MS)
    try {
      if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'done')
      else if (socket.readyState === WebSocket.CONNECTING) {
        socket.off('error', onError)
        ensureLateErrorAbsorber()
        const maybeTerminate = (socket as Partial<Pick<WebSocket, 'terminate'>>).terminate
        maybeTerminate?.call(socket)
      } else if (socket.readyState === WebSocket.CLOSED) onClose()
    } catch (error) {
      if (state.settled) return
      state.settled = true
      cleanup()
      reject(error instanceof Error ? error : new Error('WebSocket close failed', { cause: error }))
    }
  })
}
