import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAliyunAsr } from '../src/aliyun/asr.js'
import { generateOrReadVoicePreview } from '../src/aliyun/preview.js'
import { createAliyunTts } from '../src/aliyun/tts.js'

const fakeSocket = vi.hoisted(() => ({ url: '' }))

vi.mock('ws', async (importOriginal) => {
  const ws = await importOriginal<typeof import('ws')>()
  return {
    ...ws,
    default: class extends ws.default {
      constructor(_providerUrl: string, options?: ConstructorParameters<typeof ws.default>[2]) {
        super(fakeSocket.url, options)
      }
    },
  }
})

const key = 'synthetic-provider-secret'
const workspace = 'ws-audit-test'
const config = {
  apiKey: key,
  baseUrl: `https://${workspace}.cn-beijing.maas.aliyuncs.com`,
  workspaceId: workspace,
  model: 'qwen3.8-omni-flash-realtime',
}

let home: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'avenlo-voice-handshake-'))
  vi.stubEnv('DSH_HOME', home)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

async function withRejectedUpgrade(status: number, test: () => Promise<void>): Promise<void> {
  const server = createServer((_request, response) => {
    response.writeHead(status)
    response.end(`synthetic upstream detail: ${key}`)
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  try {
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Loopback server did not bind')
    fakeSocket.url = `ws://127.0.0.1:${String(address.port)}`
    await test()
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) resolve()
        else reject(error)
      })
    })
    fakeSocket.url = ''
  }
}

it.each([401, 403])('preserves HTTP %i from a real WebSocket upgrade for ASR and TTS', async (status) => {
  await withRejectedUpgrade(status, async () => {
    const result = await Promise.all([
      new Promise<Error>((resolve) => {
        createAliyunAsr({ ...config, onFinal() {}, onError: resolve })
      }),
      new Promise<Error>((resolve) => {
        createAliyunTts({ ...config, voice: 'longanhuan', onAudio() {}, onError: resolve })
      }),
    ])
    for (const error of result) {
      expect(error.message).not.toContain(key)
      expect(error.message).not.toContain('Unexpected server response')
      expect.soft(error).toMatchObject({ kind: 'auth', code: 'API_KEY_INVALID', status: 401, upstreamStatus: status })
    }
  })
})

it.each([
  [401, 'tts', 'longanhuan'],
  [403, 'tts', 'longanhuan'],
  [401, 'omni', 'Tina'],
  [403, 'omni', 'Tina'],
] as const)('keeps HTTP %i actionable in %s WAV preview', async (status, kind, voiceId) => {
  await withRejectedUpgrade(status, async () => {
    const preview = generateOrReadVoicePreview(config, { kind, voiceId })
    await expect(preview).rejects.not.toThrow(key)
    await expect(preview).rejects.not.toThrow('Unexpected server response')
    await expect(preview).rejects.toMatchObject({ code: 'API_KEY_INVALID', supported: true, upstreamStatus: status })
  })
})
