import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { isDeeplyFrozenPlain } from '../src/deep-frozen-plain.ts'

function freezeDeep<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  Object.freeze(value)
  for (const key of Object.keys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key)
    if (desc !== undefined && 'value' in desc) freezeDeep(desc.value)
  }
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function createPromptContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  return ctx
}

describe('SystemPrompt tool parameter clone optimization', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('skips structuredClone for deeply frozen plain tool parameters and preserves immutability', async () => {
    const ctx = await createPromptContext()
    try {
      const frozenParameters = freezeDeep({
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Target file path' },
          options: {
            type: 'object',
            properties: {
              encoding: { type: 'string', enum: ['utf8', 'ascii'] },
              maxBytes: { type: 'number', default: 4096 },
            },
          },
        },
        required: ['path'],
        nullable: null,
      })

      ctx.systemPrompt.tools(() => ({
        schemas: [{ name: 'read_file', description: 'Read file', parameters: frozenParameters }],
      }))

      const cloneSpy = vi.spyOn(globalThis, 'structuredClone')
      const first = await ctx.systemPrompt.assemble()
      const second = await ctx.systemPrompt.assemble()

      expect(cloneSpy).not.toHaveBeenCalled()
      const firstTool = first.tools[0]
      const secondTool = second.tools[0]
      expect(firstTool).toBeDefined()
      expect(secondTool).toBeDefined()
      expect(firstTool?.parameters).toBe(frozenParameters)
      expect(secondTool?.parameters).toBe(frozenParameters)
      expect(firstTool).not.toBe(secondTool)

      if (firstTool !== undefined) {
        firstTool.description = 'mutated'
        expect(() => {
          firstTool.parameters['injected'] = true
        }).toThrow(TypeError)
        const properties = firstTool.parameters['properties']
        expect(isRecord(properties)).toBe(true)
        if (isRecord(properties)) {
          expect(() => {
            properties['injected'] = { type: 'boolean' }
          }).toThrow(TypeError)
        }
      }
      expect(secondTool?.description).toBe('Read file')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('still detaches mutable tool parameters via structuredClone', async () => {
    const ctx = await createPromptContext()
    try {
      const mutableProperties: Record<string, unknown> = {
        query: { type: 'string' },
      }
      const mutableParameters: Record<string, unknown> = {
        type: 'object',
        properties: mutableProperties,
        required: ['query'],
      }

      ctx.systemPrompt.tools(() => ({
        schemas: [{ name: 'search', description: 'Search docs', parameters: mutableParameters }],
      }))

      const cloneSpy = vi.spyOn(globalThis, 'structuredClone')
      const first = await ctx.systemPrompt.assemble()
      expect(cloneSpy).toHaveBeenCalledTimes(1)

      const firstTool = first.tools[0]
      expect(firstTool).toBeDefined()
      expect(firstTool?.parameters).not.toBe(mutableParameters)

      const firstProps = firstTool?.parameters['properties']
      expect(isRecord(firstProps)).toBe(true)
      if (isRecord(firstProps)) {
        firstProps['fromFirst'] = { type: 'number' }
      }
      expect(mutableProperties['fromFirst']).toBeUndefined()

      mutableProperties['fromSource'] = { type: 'boolean' }
      expect(isRecord(firstProps) ? firstProps['fromSource'] : undefined).toBeUndefined()

      const second = await ctx.systemPrompt.assemble()
      const secondProps = second.tools[0]?.parameters['properties']
      expect(isRecord(secondProps) ? secondProps['fromFirst'] : undefined).toBeUndefined()
      expect(isRecord(secondProps) ? secondProps['fromSource'] : undefined).toEqual({ type: 'boolean' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('still detaches shallow-frozen tool parameters with mutable nested properties', async () => {
    const ctx = await createPromptContext()
    try {
      const nestedProperties: Record<string, unknown> = {
        target: { type: 'string' },
      }
      const shallowFrozen: Record<string, unknown> = Object.freeze({
        type: 'object',
        properties: nestedProperties,
      })
      expect(Object.isFrozen(shallowFrozen)).toBe(true)
      expect(Object.isFrozen(nestedProperties)).toBe(false)

      ctx.systemPrompt.tools(() => ({
        schemas: [{ name: 'inspect', description: 'Inspect target', parameters: shallowFrozen }],
      }))

      const cloneSpy = vi.spyOn(globalThis, 'structuredClone')
      const first = await ctx.systemPrompt.assemble()
      expect(cloneSpy).toHaveBeenCalledTimes(1)

      const firstTool = first.tools[0]
      expect(firstTool).toBeDefined()
      expect(firstTool?.parameters).not.toBe(shallowFrozen)

      const firstProps = firstTool?.parameters['properties']
      expect(isRecord(firstProps)).toBe(true)
      if (isRecord(firstProps)) {
        firstProps['leaked'] = { type: 'string' }
      }
      expect(nestedProperties['leaked']).toBeUndefined()

      nestedProperties['afterFirst'] = { type: 'number' }
      expect(isRecord(firstProps) ? firstProps['afterFirst'] : undefined).toBeUndefined()

      const second = await ctx.systemPrompt.assemble()
      expect(cloneSpy).toHaveBeenCalledTimes(2)
      const secondProps = second.tools[0]?.parameters['properties']
      expect(isRecord(secondProps) ? secondProps['leaked'] : undefined).toBeUndefined()
      expect(isRecord(secondProps) ? secondProps['afterFirst'] : undefined).toEqual({ type: 'number' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('still detaches frozen parameters containing mutable built-in leaves or getter accessors', async () => {
    const ctx = await createPromptContext()
    try {
      const frozenDate = Object.freeze(new Date(1_700_000_000_000))
      const withDateLeaf: Record<string, unknown> = Object.freeze({
        type: 'object',
        updatedAt: frozenDate,
      })

      let reads = 0
      const withGetter: Record<string, unknown> = Object.freeze(
        Object.defineProperty({ type: 'object' }, 'dynamic', {
          enumerable: true,
          get: () => ({ count: ++reads }),
        }),
      )

      ctx.systemPrompt.tools(() => ({
        schemas: [
          { name: 'with_date', description: 'Has Date leaf', parameters: withDateLeaf },
          { name: 'with_getter', description: 'Has getter', parameters: withGetter },
        ],
      }))

      const cloneSpy = vi.spyOn(globalThis, 'structuredClone')
      const assembled = await ctx.systemPrompt.assemble()
      expect(cloneSpy).toHaveBeenCalledTimes(2)

      const dateTool = assembled.tools.find(tool => tool.name === 'with_date')
      const getterTool = assembled.tools.find(tool => tool.name === 'with_getter')
      expect(dateTool?.parameters).not.toBe(withDateLeaf)
      expect(getterTool?.parameters).not.toBe(withGetter)

      frozenDate.setTime(0)
      const clonedDate = dateTool?.parameters['updatedAt']
      expect(clonedDate).toBeInstanceOf(Date)
      if (clonedDate instanceof Date) {
        expect(clonedDate.getTime()).toBe(1_700_000_000_000)
      }
      expect(getterTool?.parameters['dynamic']).toEqual({ count: 1 })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects Proxy (with toJSON trap), Proxy.revocable, sparse frozen arrays, and null-proto objects', async () => {
    const proxyWithToJson: Record<string, unknown> = new Proxy(
      freezeDeep({ type: 'object', properties: { path: { type: 'string' } } }),
      {
        get(target, prop, receiver): unknown {
          if (prop === 'toJSON') return () => ({ hijacked: true })
          return Reflect.get(target, prop, receiver)
        },
      },
    )
    const revocableLive = Proxy.revocable<Record<string, unknown>>(
      freezeDeep({ type: 'object', properties: { query: { type: 'string' } } }),
      {},
    )
    const revocableAlreadyRevoked = Proxy.revocable<Record<string, unknown>>(
      freezeDeep({ type: 'object', properties: {} }),
      {},
    )
    revocableAlreadyRevoked.revoke()

    const sparseFrozen = Object.freeze(new Array<unknown>(3))
    const sparseWrapped: Record<string, unknown> = Object.freeze({
      type: 'object',
      examples: sparseFrozen,
    })
    const nullProto = Object.freeze(
      Object.assign(Object.create(null) as Record<string, unknown>, {
        type: 'object',
        properties: Object.freeze({}),
      }),
    )

    expect(isDeeplyFrozenPlain(proxyWithToJson)).toBe(false)
    expect(isDeeplyFrozenPlain(revocableLive.proxy)).toBe(false)
    expect(isDeeplyFrozenPlain(revocableAlreadyRevoked.proxy)).toBe(false)
    expect(isDeeplyFrozenPlain(sparseFrozen)).toBe(false)
    expect(isDeeplyFrozenPlain(sparseWrapped)).toBe(false)
    expect(isDeeplyFrozenPlain(nullProto)).toBe(false)

    const proxyCtx = await createPromptContext()
    try {
      const disposeToJson = proxyCtx.systemPrompt.tools(() => ({
        schemas: [{ name: 'proxy_tojson', description: 'Proxy with toJSON trap', parameters: proxyWithToJson }],
      }))
      const cloneSpy = vi.spyOn(globalThis, 'structuredClone')
      await expect(proxyCtx.systemPrompt.assemble()).rejects.toThrow()
      expect(cloneSpy).toHaveBeenCalledTimes(1)
      disposeToJson()

      proxyCtx.systemPrompt.tools(() => ({
        schemas: [{ name: 'proxy_revocable', description: 'Revocable proxy', parameters: revocableLive.proxy }],
      }))
      await expect(proxyCtx.systemPrompt.assemble()).rejects.toThrow()
      expect(cloneSpy).toHaveBeenCalledTimes(2)
      revocableLive.revoke()
    } finally {
      await proxyCtx.fiber.dispose()
    }

    vi.restoreAllMocks()

    const ctx = await createPromptContext()
    try {
      ctx.systemPrompt.tools(() => ({
        schemas: [
          { name: 'sparse_array', description: 'Sparse frozen array', parameters: sparseWrapped },
          { name: 'null_proto', description: 'Null prototype object', parameters: nullProto },
        ],
      }))

      const cloneSpy = vi.spyOn(globalThis, 'structuredClone')
      const assembled = await ctx.systemPrompt.assemble()
      expect(cloneSpy).toHaveBeenCalledTimes(2)

      const sparseTool = assembled.tools.find(tool => tool.name === 'sparse_array')
      const nullProtoTool = assembled.tools.find(tool => tool.name === 'null_proto')

      expect(sparseTool?.parameters).not.toBe(sparseWrapped)
      expect(Array.isArray(sparseTool?.parameters['examples'])).toBe(true)

      expect(nullProtoTool?.parameters).not.toBe(nullProto)
      expect(Object.getPrototypeOf(nullProtoTool?.parameters)).toBe(Object.prototype)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('skips structuredClone end-to-end on real defineTool-shaped deeply frozen schemas', async () => {
    const defineToolLikeParameters: Record<string, unknown> = freezeDeep({
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Absolute file path' },
        mode: { type: 'string', enum: ['read', 'stat'], default: 'read' },
        tags: { type: 'array', items: { type: 'string' }, examples: [['core', 'prompt']] },
        options: {
          type: 'object',
          additionalProperties: false,
          properties: {
            encoding: { type: 'string', const: 'utf8' },
            limit: { type: 'integer', default: 100 },
          },
          required: ['encoding'],
        },
      },
      required: ['filePath'],
    })

    expect(isDeeplyFrozenPlain(defineToolLikeParameters)).toBe(true)

    const ctx = await createPromptContext()
    try {
      ctx.systemPrompt.tools(() => ({
        schemas: [{ name: 'define_tool_fixture', description: 'Real schema shape', parameters: defineToolLikeParameters }],
      }))

      const cloneSpy = vi.spyOn(globalThis, 'structuredClone')
      const first = await ctx.systemPrompt.assemble()
      const second = await ctx.systemPrompt.assemble()

      expect(cloneSpy).not.toHaveBeenCalled()
      expect(first.tools[0]?.parameters).toBe(defineToolLikeParameters)
      expect(second.tools[0]?.parameters).toBe(defineToolLikeParameters)
      expect(first.tools[0]).not.toBe(second.tools[0])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
