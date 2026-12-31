/**
 * Wave 0 smoke verification: pure API-key DeepSeek official route succeeds with
 * zero DeepSeek account sign-in and zero outbound telemetry/account requests,
 * and merged base + web-app patches enforce all privacy hard locks.
 */

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { applyEntryPatches, parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import DeepSeekAuth from '@deepseek-ai/dsh-deepseek-auth'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import { createUserMessage, LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as deepseekApiKey from '@deepseek-ai/dsh-llm-deepseek-api-key'

const webAppRoot = fileURLToPath(new URL('..', import.meta.url))
const baseRoot = resolve(webAppRoot, '../base')
const sdkMinimalRoot = resolve(webAppRoot, '../sdk-minimal')
const desktopHostRoot = resolve(webAppRoot, '../../../apps/desktop-host')

function isLoopbackUrl(href: string): boolean {
  const { hostname } = new URL(href)
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]'
}

function indexEntriesById<T extends { readonly id?: string }>(entries: readonly T[]): Map<string, T> {
  return new Map(entries.flatMap(e => typeof e.id === 'string' ? [[e.id, e] as const] : []))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getEntryList(value: unknown): ReadonlyArray<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function findEntryById(
  entries: ReadonlyArray<Record<string, unknown>>,
  id: string,
): Record<string, unknown> | undefined {
  return entries.find(entry => entry['id'] === id)
}

describe('avenlo wave 0 API-key-only & zero-telemetry smoke', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('merges base + web-app patches with deepseek-auth active, auxiliary-model empty, and telemetry/account/CUA disabled', () => {
    const basePatches = parseEntryYaml(readFileSync(resolve(baseRoot, 'cordis.patch.yml'), 'utf8')) as PatchOptions[]
    const webManifest = JSON.parse(readFileSync(resolve(webAppRoot, 'package.json'), 'utf8')) as {
      readonly dsh?: { readonly bundle?: { readonly patch?: readonly string[] } }
    }
    const webPatchFiles = webManifest.dsh?.bundle?.patch ?? []
    expect(webPatchFiles.at(-1)).toBe('./avenlo.patch.yml')

    const allPatches: PatchOptions[] = [...basePatches]
    for (const rel of webPatchFiles) {
      allPatches.push(...(parseEntryYaml(readFileSync(resolve(webAppRoot, rel), 'utf8')) as PatchOptions[]))
    }
    const { data: entries } = applyEntryPatches([], allPatches)
    const byId = indexEntriesById(entries)

    expect(byId.get('deepseek-auth')?.disabled).not.toBe(true)
    expect(byId.get('auxiliary-model')?.config).toEqual({
      candidates: [],
      sameProviderSiblings: {
        'aliyun-bailian': ['qwen-flash', 'qwen-turbo'],
        'qwen-token-plan-cn': ['qwen3.8-flash', 'qwen3.6-flash', 'deepseek-v4.1-flash'],
        'qwen-token-plan': ['qwen3.8-flash', 'qwen3.6-flash', 'deepseek-v4.1-flash'],
        'qwen-token-plan-individual-cn': ['qwen3.8-flash', 'qwen3.6-flash', 'deepseek-v4.1-flash'],
        'deepseek-official': ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-chat'],
        'deepseek-account': ['deepseek-flash', 'deepseek-v4-flash'],
        deepseek: ['deepseek-flash', 'deepseek-chat'],
        openai: ['gpt-5.4-nano', 'gpt-5.4-mini', 'gpt-4o-mini', 'gpt-4.1-mini'],
        anthropic: ['claude-haiku-4-5', 'claude-haiku-5-5'],
        google: ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-flash-lite-latest', 'gemini-flash-latest'],
        'zai-coding-cn': ['glm-5.3-flash', 'glm-4.5-air', 'glm-4-flash'],
        zai: ['glm-5.3-flash', 'glm-4.5-air', 'glm-4-flash'],
        moonshotai: ['kimi-k2.6', 'kimi-k2.7-code-highspeed'],
        'moonshotai-cn': ['kimi-k2.6', 'kimi-k2.7-code-highspeed'],
        'kimi-coding': ['kimi-for-coding-highspeed', 'k3'],
        minimax: ['MiniMax-M3.1-Flash', 'MiniMax-M2.7-highspeed', 'DeepSeek-Flash'],
        'minimax-cn': ['MiniMax-M3.1-Flash', 'MiniMax-M2.7-highspeed', 'DeepSeek-Flash'],
        openrouter: ['~deepseek/deepseek-flash-latest', '~anthropic/claude-haiku-latest', 'anthropic/claude-haiku-4.5'],
        ollama: ['*'],
        custom: ['*'],
      },
    })
    for (const id of [
      'session-log-deepseek',
      'deepseek-account',
      'session-telemetry-otel',
      'llm-deepseek-account',
      'plugin-package-inventory-deepseek',
      'cli-account',
      'deepseek-llm-api-extensions',
      'web-search-deepseek',
      'web-deepseek-api',
      'command-feedback',
      'desktop-product-telemetry',
      'product-analytics',
      'ui-settings-account',
      'ui-account-notifications',
      'ui-settings-session-log',
      'deepseek-chat-import',
      'mcp-account',
      'ui-connector-account',
      'ui-cua',
      'cua-runtime',
      'message-quotes',
      'ui-agent-team',
      'ui-brand-official',
      'message-feedback',
      'ui-message-feedback',
      'plugin-recommendations',
      'client-ui-plugin-recommendations',
      'creation-recommendations',
      'client-ui-creation-recommendations',
      'action-cards',
      'client-ui-action-cards',
    ]) {
      expect(byId.get(id)?.disabled, `row "${id}" must be disabled`).toBe(true)
    }
    expect(byId.get('cua-runtime')?.config, 'cua-runtime group must clear config: []').toEqual([])

    for (const id of [
      'plugin-state',
      'avenlo-memory',
      'avenlo-graph',
      'avenlo-knowledge',
      'avenlo-companion',
      'avenlo-voice',
      'avenlo-pet',
      'avenlo-observation',
      'avenlo-explain',
      'avenlo-qq',
      'ui-avenlo-kit',
      'ui-avenlo-brand',
      'ui-avenlo-support',
      'ui-avenlo-memory',
      'ui-avenlo-pet',
      'ui-avenlo-graph',
      'ui-avenlo-knowledge',
      'ui-avenlo-observation',
      'ui-avenlo-explain',
    ]) {
      expect(byId.get(id), `row "${id}" must be inserted`).toBeDefined()
      expect(byId.get(id)?.disabled).not.toBe(true)
    }

    const presetChatConfig: unknown = byId.get('preset-chat')?.config
    expect(isRecord(presetChatConfig), 'preset-chat must have object config').toBe(true)
    const presetChatPlugins = getEntryList(isRecord(presetChatConfig) ? presetChatConfig['plugins'] : undefined)

    const persona = findEntryById(presetChatPlugins, 'persona')
    const personaConfig = isRecord(persona?.['config']) ? persona['config'] : undefined
    expect(personaConfig?.['includeRuntimeContext']).toBe(true)
    expect(personaConfig?.['complete']).not.toBe(true)

    const nativeTools = findEntryById(presetChatPlugins, 'tool-registry-native')
    const nativeToolsConfig = isRecord(nativeTools?.['config']) ? nativeTools['config'] : undefined
    expect(nativeToolsConfig?.['allow']).toBeUndefined()

    const compaction = findEntryById(presetChatPlugins, 'compaction')
    const compactionChildren = getEntryList(compaction?.['config'])
    const pruner = findEntryById(compactionChildren, 'tool-result-pruner')
    expect(pruner, 'preset-chat compaction must include tool-result-pruner').toBeDefined()
    expect(pruner?.['name']).toBe('@deepseek-ai/dsh-compaction-tool-result-pruner')
  })

  it('locks remote-config off in desktop-host and telemetry extensions off in sdk-minimal while keeping deepseek-auth active', () => {
    const desktopPatches = parseEntryYaml(
      readFileSync(resolve(desktopHostRoot, 'cordis.patch.yml'), 'utf8'),
    ) as PatchOptions[]
    const { data: desktopEntries } = applyEntryPatches([], desktopPatches)
    const desktopById = indexEntriesById(desktopEntries)
    expect(desktopById.get('remote-config')?.disabled, 'desktop-host remote-config must be disabled').toBe(true)

    const sdkPatches = parseEntryYaml(
      readFileSync(resolve(sdkMinimalRoot, 'cordis.patch.yml'), 'utf8'),
    ) as PatchOptions[]
    const { data: sdkEntries } = applyEntryPatches([], sdkPatches)
    const sdkById = indexEntriesById(sdkEntries)
    expect(sdkById.get('deepseek-auth')?.disabled, 'sdk-minimal deepseek-auth must stay enabled').not.toBe(true)
    for (const id of ['session-log-deepseek', 'plugin-package-inventory-deepseek', 'deepseek-llm-api-extensions']) {
      expect(sdkById.get(id)?.disabled, `sdk-minimal row "${id}" must be disabled`).toBe(true)
    }
  })

  it('calls deepseek-official with pure DEEPSEEK_API_KEY and zero account/telemetry outbound requests', async () => {
    const receivedAuthHeaders: string[] = []
    const requestedUrls: string[] = []

    const server = createServer((req, res) => {
      receivedAuthHeaders.push(String(req.headers['x-api-key'] ?? ''))
      const body = [
        'event: message_start',
        'data: {"type":"message_start","message":{"id":"msg_w0","type":"message","role":"assistant","content":[],"model":"deepseek-chat","stop_reason":null,"usage":{"input_tokens":8,"output_tokens":1}}}',
        '',
        'event: content_block_start',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"wave0-ok"}}',
        '',
        'event: content_block_stop',
        'data: {"type":"content_block_stop","index":0}',
        '',
        'event: message_delta',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
      ].join('\n')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(body)
    })

    await new Promise<void>((resolveListen) => { server.listen(0, '127.0.0.1', resolveListen) })
    const addr = server.address()
    if (addr === null || typeof addr === 'string') throw new Error('failed to bind loopback smoke server')
    const baseURL = `http://127.0.0.1:${String(addr.port)}`

    const ctx = new Context()
    try {
      globalThis.fetch = (input, init) => {
        const href = input instanceof Request ? input.url : String(input)
        requestedUrls.push(href)
        if (!isLoopbackUrl(href) || new URL(href).origin !== baseURL) {
          return Promise.reject(new Error(`unexpected outbound URL during pure API-key smoke: ${href}`))
        }
        return originalFetch(input, init)
      }

      ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([
        { source: 'process', values: { DEEPSEEK_API_KEY: 'sk-wave0-smoke-key' } },
      ]))
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(DeepSeekAuth)
      await ctx.plugin(deepseekApiKey, {
        baseURL,
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        models: [
          {
            id: 'deepseek-chat',
            name: 'DeepSeek Chat',
            contextWindow: 128000,
            maxTokens: 8192,
          },
        ],
      })

      let reply = ''
      for await (const chunk of ctx.llm.stream({
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        messages: [createUserMessage({ content: [{ type: 'text', text: 'ping' }], source: { kind: 'user' } })],
      })) {
        if (chunk.type === 'text-delta') reply += chunk.text
      }

      expect(reply).toBe('wave0-ok')
      expect(receivedAuthHeaders).toEqual(['sk-wave0-smoke-key'])
      expect(requestedUrls.length).toBeGreaterThan(0)
      expect(requestedUrls.every(url => isLoopbackUrl(url) && new URL(url).origin === baseURL)).toBe(true)
    } finally {
      await ctx.fiber.dispose()
      await new Promise<void>((resolveClose) => { server.close(() => { resolveClose() }) })
    }
  })
})
