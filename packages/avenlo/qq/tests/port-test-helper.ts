/**
 * Ephemeral loopback TCP port allocation helpers for parallel QQ test files.
 *
 * @module packages/avenlo/qq/tests/port-test-helper.ts
 */

import { createServer } from 'node:net'

/**
 * Allocate an OS-assigned ephemeral loopback TCP port (`127.0.0.1:0`) and immediately close the
 * listener so tests can pass collision-free port seeds or closed probe ports in parallel runs.
 * @returns Free loopback TCP port number.
 */
export async function allocateClosedEphemeralPort(): Promise<number> {
  const server = createServer()
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to allocate ephemeral loopback port')
    }
    return addr.port
  } finally {
    if (server.listening) {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  }
}

/**
 * Allocate two distinct closed ephemeral loopback TCP ports simultaneously for NapCat WebUI
 * and OneBot configuration tests without risking port reuse between consecutive bindings.
 * @returns Distinct `{ webuiPortStart, onebotPortStart }` port pair.
 */
export async function allocateClosedEphemeralPortPair(): Promise<{
  readonly webuiPortStart: number
  readonly onebotPortStart: number
}> {
  const s1 = createServer()
  const s2 = createServer()
  try {
    const listen = (server: ReturnType<typeof createServer>): Promise<number> =>
      new Promise<number>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject)
          const addr = server.address()
          if (!addr || typeof addr === 'string') {
            reject(new Error('Failed to allocate ephemeral loopback port'))
            return
          }
          resolve(addr.port)
        })
      })
    const webuiPortStart = await listen(s1)
    const onebotPortStart = await listen(s2)
    return { webuiPortStart, onebotPortStart }
  } finally {
    await Promise.all([
      s1.listening ? new Promise<void>((resolve) => { s1.close(() => { resolve() }) }) : Promise.resolve(),
      s2.listening ? new Promise<void>((resolve) => { s2.close(() => { resolve() }) }) : Promise.resolve(),
    ])
  }
}
