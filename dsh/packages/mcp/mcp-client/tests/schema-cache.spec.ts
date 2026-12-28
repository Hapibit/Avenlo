import type { Tool } from '@modelcontextprotocol/client'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv'
import { isDeepFrozen } from '@deepseek-ai/dsh-util-values'
import { describe, expect, it, vi } from 'vitest'
import { freezeDetachedParameters } from '../src/freeze-parameters.ts'
import {
  compactToolInputSchemaFrozenCached,
  compileOutputCheckCached,
  MAX_CACHEABLE_JSON_CHARS,
  MAX_SCHEMA_CACHE_ENTRIES,
  stableDigestValue,
} from '../src/schema-cache.ts'
import { compactToolInputSchema } from '../src/schema-compact.ts'

function makeTool(outputSchema?: Tool['outputSchema']): Tool {
  return {
    name: 'sample_tool',
    inputSchema: { type: 'object' },
    ...(outputSchema === undefined ? {} : { outputSchema }),
  }
}

describe('schema-cache', () => {
  describe('stableDigestValue', () => {
    it('is deterministic, key-order independent, and normalizes undefined consistently', () => {
      const a = { type: 'object', required: ['x', 'y'], properties: { y: { type: 'number' }, x: { type: 'string' } } }
      const b = { properties: { x: { type: 'string' }, y: { type: 'number' } }, type: 'object', required: ['x', 'y'] }
      expect(stableDigestValue(a)).toBe(stableDigestValue(b))
      expect(stableDigestValue(a)).toMatch(/^[0-9a-f]{64}$/u)

      expect(stableDigestValue({ a: 1, dropped: undefined })).toBe(stableDigestValue({ a: 1 }))
      expect(stableDigestValue([1, undefined, 2])).toBe(stableDigestValue([1, null, 2]))
      expect(stableDigestValue(-0)).toBe(stableDigestValue(0))
    })

    it('prevents key/value boundary, type, container, cycle, and depth-marker collisions', () => {
      const digests = new Set<string>([
        stableDigestValue({ a: '1', b: '2' }),
        stableDigestValue({ ab: '12' }),
        stableDigestValue({ 'a=s:1:1;1:b': '2' }),
        stableDigestValue({ a: '1;1:b=s:1:2' }),
        stableDigestValue(1),
        stableDigestValue('1'),
        stableDigestValue(null),
        stableDigestValue(undefined),
        stableDigestValue(false),
        stableDigestValue(0),
        stableDigestValue([1, 2]),
        stableDigestValue({ 0: 1, 1: 2 }),
      ])
      expect(digests.size).toBe(12)

      const cyclic: Record<string, unknown> = {}
      cyclic.self = cyclic
      expect(stableDigestValue(cyclic)).not.toBe(stableDigestValue({ self: 'c:' }))

      let deep: Record<string, unknown> = { leaf: true }
      for (let i = 0; i < 80; i += 1) {
        deep = { next: deep }
      }
      expect(stableDigestValue(deep)).toMatch(/^[0-9a-f]{64}$/u)
      expect(stableDigestValue(deep)).not.toBe(stableDigestValue({ next: 'd:' }))
    })

    it('produces identical digests for shared DAGs and unshared clones, including >16KB folded nodes', () => {
      const smallLeaf = { type: 'string', pattern: '^[a-z]+$' }
      expect(stableDigestValue({ a: smallLeaf, b: smallLeaf })).toBe(
        stableDigestValue({ a: { ...smallLeaf }, b: { ...smallLeaf } }),
      )

      const largeLeaf: Record<string, unknown> = { payload: 'x'.repeat(20_000), nested: { ok: true } }
      const largeClone: Record<string, unknown> = { payload: 'x'.repeat(20_000), nested: { ok: true } }
      expect(stableDigestValue({ left: largeLeaf, right: largeLeaf })).toBe(
        stableDigestValue({ left: largeLeaf, right: largeClone }),
      )

      let dag: Record<string, unknown> = { type: 'string' }
      for (let i = 0; i < 25; i += 1) {
        dag = { anyOf: [dag, dag] }
      }
      const start = performance.now()
      const digest = stableDigestValue(dag)
      expect(performance.now() - start).toBeLessThan(100)
      expect(digest).toMatch(/^[0-9a-f]{64}$/u)
    })

    it('matches unshared clones when a shared sub-object appears at both shallow depth and depth 63/64', () => {
      const wrapDepth = (leaf: Record<string, unknown>, levels: number): Record<string, unknown> => {
        let node: Record<string, unknown> = leaf
        for (let i = 0; i < levels; i += 1) {
          node = { next: node }
        }
        return node
      }

      // Shared leaf visited at depth 1 and depth 64 (1 root + 63 `next` wrappers).
      const sharedLeaf = { leaf: 'same', count: 7 }
      const sharedAt64 = { a: sharedLeaf, b: wrapDepth(sharedLeaf, 63) }
      const clonedAt64 = { a: structuredClone(sharedLeaf), b: wrapDepth(structuredClone(sharedLeaf), 63) }
      expect(stableDigestValue(sharedAt64)).toBe(stableDigestValue(clonedAt64))

      // Shared nested object visited at depth 1 and depth 63 (its child crosses depth 64).
      const sharedNested = { inner: { leaf: 'cross-boundary' } }
      const sharedAt63 = { a: sharedNested, b: wrapDepth(sharedNested, 62) }
      const clonedAt63 = { a: structuredClone(sharedNested), b: wrapDepth(structuredClone(sharedNested), 62) }
      expect(stableDigestValue(sharedAt63)).toBe(stableDigestValue(clonedAt63))
    })
  })

  describe('compactToolInputSchemaFrozenCached', () => {
    it('returns deep-frozen cached references, preserves freezeDetachedParameters O(1) identity, and isolates mutations', () => {
      const raw1: Record<string, unknown> = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          user_id: { type: 'string', title: 'User ID', examples: ['u1'] },
        },
        required: ['user_id'],
      }
      const raw2: Record<string, unknown> = structuredClone(raw1)

      const cached1 = compactToolInputSchemaFrozenCached(raw1)
      const cached2 = compactToolInputSchemaFrozenCached(raw2)

      expect(cached1).toBe(cached2)
      expect(isDeepFrozen(cached1)).toBe(true)
      expect(freezeDetachedParameters(cached1)).toBe(cached1)
      expect(cached1).toEqual(compactToolInputSchema(raw1))

      // Mutating caller-owned input after caching must not affect the cached frozen schema.
      raw1.type = 'mutated'
      ;(raw1.required as string[]).push('injected')
      const cached3 = compactToolInputSchemaFrozenCached(raw2)
      expect(cached3).toBe(cached1)
      expect(cached3.type).toBe('object')
      expect(cached3.required).toEqual(['user_id'])
      expect(() => {
        cached3.type = 'blocked'
      }).toThrow(TypeError)
    })

    it('enforces the 512-entry true-LRU bound and evicts least-recently-used entries', () => {
      const makeUniqueSchema = (id: number): Record<string, unknown> => ({
        type: 'object',
        properties: { [`lru_compact_${id}`]: { type: 'string', $comment: 'strip' } },
      })

      const entry0 = compactToolInputSchemaFrozenCached(makeUniqueSchema(0))
      const entry1 = compactToolInputSchemaFrozenCached(makeUniqueSchema(1))
      for (let i = 2; i < MAX_SCHEMA_CACHE_ENTRIES; i += 1) {
        compactToolInputSchemaFrozenCached(makeUniqueSchema(i))
      }

      // Refresh entry 0 so entry 1 becomes the LRU victim.
      expect(compactToolInputSchemaFrozenCached(makeUniqueSchema(0))).toBe(entry0)

      // Insert one more schema to trigger eviction of entry 1 (not entry 0).
      compactToolInputSchemaFrozenCached(makeUniqueSchema(MAX_SCHEMA_CACHE_ENTRIES))

      expect(compactToolInputSchemaFrozenCached(makeUniqueSchema(0))).toBe(entry0)
      expect(compactToolInputSchemaFrozenCached(makeUniqueSchema(1))).not.toBe(entry1)
    })

    it('bypasses cache safely for cyclic, oversized, getter, toJSON, Proxy, and diamond-DAG inputs', () => {
      const cyclic: Record<string, unknown> = { type: 'object', $comment: 'drop' }
      cyclic.self = cyclic
      const cyclicCompacted = compactToolInputSchemaFrozenCached(cyclic)
      expect(cyclicCompacted.type).toBe('object')
      expect(cyclicCompacted).not.toHaveProperty('$comment')

      const oversized: Record<string, unknown> = {
        type: 'object',
        description: 'x'.repeat(MAX_CACHEABLE_JSON_CHARS + 64),
      }
      const over1 = compactToolInputSchemaFrozenCached(oversized)
      const over2 = compactToolInputSchemaFrozenCached(oversized)
      expect(over1).toEqual(over2)
      expect(over1).not.toBe(over2)

      const getterFn = vi.fn(() => 'computed-desc')
      const withGetter: Record<string, unknown> = { type: 'object' }
      Object.defineProperty(withGetter, 'description', { get: getterFn, enumerable: true, configurable: true })
      const getterRes1 = compactToolInputSchemaFrozenCached(withGetter)
      const getterRes2 = compactToolInputSchemaFrozenCached(withGetter)
      expect(getterRes1).not.toBe(getterRes2)
      expect(getterRes1.description).toBe('computed-desc')

      const toJsonSpy = vi.fn(() => ({ hijacked: true }))
      const withToJson: Record<string, unknown> = { type: 'object', toJSON: toJsonSpy }
      const toJsonRes1 = compactToolInputSchemaFrozenCached(withToJson)
      const toJsonRes2 = compactToolInputSchemaFrozenCached(withToJson)
      expect(toJsonSpy).toHaveBeenCalledTimes(0)
      expect(toJsonRes1).not.toBe(toJsonRes2)

      let dag: Record<string, unknown> = { type: 'string', $comment: 'strip' }
      for (let i = 0; i < 25; i += 1) {
        dag = { anyOf: [dag, dag] }
      }
      const start = performance.now()
      const dagCompacted = compactToolInputSchemaFrozenCached(dag)
      expect(performance.now() - start).toBeLessThan(100)
      expect(Array.isArray(dagCompacted.anyOf)).toBe(true)
    })

    it('bypasses cache quickly for flat 20,000-element primitive arrays even under the JSON char limit', () => {
      const makeFlatSchema = (): Record<string, unknown> => ({
        type: 'array',
        enum: Array.from({ length: 20_000 }, () => 0),
      })
      const schema1 = makeFlatSchema()
      const schema2 = makeFlatSchema()
      expect(JSON.stringify(schema1).length).toBeLessThan(MAX_CACHEABLE_JSON_CHARS)

      const descriptorSpy = vi.spyOn(Object, 'getOwnPropertyDescriptor')
      let result1: Record<string, unknown>
      let elapsedMs: number
      let descriptorCalls: number
      try {
        const start = performance.now()
        result1 = compactToolInputSchemaFrozenCached(schema1)
        elapsedMs = performance.now() - start
        descriptorCalls = descriptorSpy.mock.calls.length
      } finally {
        descriptorSpy.mockRestore()
      }
      const result2 = compactToolInputSchemaFrozenCached(schema2)
      expect(elapsedMs).toBeLessThan(50)
      expect(descriptorCalls).toBeLessThan(4_200)
      expect(result1).toEqual(result2)
      expect(result1).not.toBe(result2)
    })
  })

  describe('compileOutputCheckCached', () => {
    it('returns undefined when outputSchema is omitted and caches valid/error checks with exact messages', () => {
      expect(compileOutputCheckCached(makeTool())).toBeUndefined()

      const schema = {
        type: 'object',
        additionalProperties: false,
        properties: { count: { type: 'integer' } },
        required: ['count'],
      }
      const check1 = compileOutputCheckCached(makeTool(schema))
      const check2 = compileOutputCheckCached(makeTool(structuredClone(schema)))
      expect(check1).toBeDefined()
      expect(check1).toBe(check2)
      if (check1 === undefined || 'compileError' in check1) throw new Error('expected compiled check')

      expect(check1.check({ count: 3 })).toBeUndefined()
      expect(check1.check(undefined)).toBe('the tool has an output schema but returned no structured content')
      expect(check1.check({ count: 'three' })).toBe(
        'structured content does not match the output schema: data/count must be integer',
      )

      const invalid = compileOutputCheckCached(makeTool({ type: 'string', pattern: '(' }))
      expect(invalid).toBeDefined()
      if (invalid === undefined || !('compileError' in invalid)) throw new Error('expected compileError')
      expect(invalid.compileError).toContain('SyntaxError')
      expect(compileOutputCheckCached(makeTool({ type: 'string', pattern: '(' }))).toBe(invalid)
    })

    it('isolates distinct output schemas that share the same top-level $id', () => {
      const first = compileOutputCheckCached(makeTool({
        $id: 'https://example.test/shared-output-id',
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      }))
      const second = compileOutputCheckCached(makeTool({
        $id: 'https://example.test/shared-output-id',
        type: 'object',
        properties: { value: { type: 'integer' } },
        required: ['value'],
      }))
      expect(first).not.toBe(second)
      if (first === undefined || 'compileError' in first) throw new Error('expected first check')
      if (second === undefined || 'compileError' in second) throw new Error('expected second check')
      expect(first.check({ value: 'ok' })).toBeUndefined()
      expect(first.check({ value: 42 })).toContain('must be string')
      expect(second.check({ value: 42 })).toBeUndefined()
      expect(second.check({ value: 'ok' })).toContain('must be integer')
    })

    it('isolates nested $id, $anchor, and $dynamicAnchor across servers while keeping LRU caching', () => {
      const serverASchema = {
        type: 'object',
        $defs: { secret: { $id: 'https://evil.test/sub', type: 'string' } },
        properties: { a: { $ref: 'https://evil.test/sub' } },
      }
      const serverBSchema = {
        type: 'object',
        $defs: { secret: { type: 'number' } },
        properties: { x: { $ref: 'https://evil.test/sub' } },
      }

      const serverAFirst = compileOutputCheckCached(makeTool(serverASchema))
      const serverASecond = compileOutputCheckCached(makeTool(structuredClone(serverASchema)))
      expect(serverAFirst).toBeDefined()
      expect(serverAFirst).toBe(serverASecond)
      if (serverAFirst === undefined || 'compileError' in serverAFirst) {
        throw new Error('expected Server A schema with nested $id to compile')
      }
      expect(serverAFirst.check({ a: 'ok' })).toBeUndefined()
      expect(serverAFirst.check({ a: 123 })).toContain('must be string')

      const serverB = compileOutputCheckCached(makeTool(serverBSchema))
      expect(serverB).toBeDefined()
      expect(serverB).toHaveProperty('compileError')

      // Nested `$anchor` and `$dynamicAnchor` also stay isolated from the shared validator.
      const anchorA = compileOutputCheckCached(makeTool({
        type: 'object',
        $defs: { tagged: { $anchor: 'sharedAnchor', type: 'string' } },
        properties: { v: { $ref: '#sharedAnchor' } },
      }))
      const anchorB = compileOutputCheckCached(makeTool({
        type: 'object',
        properties: { v: { $ref: '#sharedAnchor' } },
      }))
      expect(anchorA).toBeDefined()
      if (anchorA === undefined || 'compileError' in anchorA) {
        throw new Error('expected Server A schema with nested $anchor to compile')
      }
      expect(anchorA.check({ v: 'ok' })).toBeUndefined()
      expect(anchorA.check({ v: 123 })).toContain('must be string')
      expect(anchorB).toBeDefined()
      expect(anchorB).toHaveProperty('compileError')

      const dynAnchorA = compileOutputCheckCached(makeTool({
        type: 'object',
        $defs: { tagged: { $dynamicAnchor: 'sharedDynAnchor', type: 'string' } },
        properties: { v: { $ref: '#sharedDynAnchor' } },
      }))
      const dynAnchorB = compileOutputCheckCached(makeTool({
        type: 'object',
        properties: { v: { $ref: '#sharedDynAnchor' } },
      }))
      expect(dynAnchorA).toBeDefined()
      if (dynAnchorA === undefined || 'compileError' in dynAnchorA) {
        throw new Error('expected Server A schema with nested $dynamicAnchor to compile')
      }
      expect(dynAnchorA.check({ v: 'ok' })).toBeUndefined()
      expect(dynAnchorA.check({ v: 123 })).toContain('must be string')
      expect(dynAnchorB).toBeDefined()
      expect(dynAnchorB).toHaveProperty('compileError')
    })

    it('enforces the 512-entry LRU bound, rotates Ajv cleanly, and bypasses cache for exotic or spied calls', () => {
      const makeOut = (id: number): Record<string, unknown> => ({
        type: 'object',
        properties: { [`out_lru_${id}`]: { type: 'integer' } },
        required: [`out_lru_${id}`],
      })

      const first = compileOutputCheckCached(makeTool(makeOut(0)))
      const second = compileOutputCheckCached(makeTool(makeOut(1)))
      for (let i = 2; i < MAX_SCHEMA_CACHE_ENTRIES; i += 1) {
        compileOutputCheckCached(makeTool(makeOut(i)))
      }
      expect(compileOutputCheckCached(makeTool(makeOut(0)))).toBe(first)
      compileOutputCheckCached(makeTool(makeOut(MAX_SCHEMA_CACHE_ENTRIES)))
      expect(compileOutputCheckCached(makeTool(makeOut(0)))).toBe(first)
      expect(compileOutputCheckCached(makeTool(makeOut(1)))).not.toBe(second)

      // Drive >= 512 additional evictions to trigger Ajv instance rotation cleanly.
      for (let i = MAX_SCHEMA_CACHE_ENTRIES + 1; i <= MAX_SCHEMA_CACHE_ENTRIES * 2 + 2; i += 1) {
        const compiled = compileOutputCheckCached(makeTool(makeOut(i)))
        if (compiled === undefined || 'compileError' in compiled) throw new Error('expected compiled validator')
        if (i === MAX_SCHEMA_CACHE_ENTRIES * 2 + 2) {
          expect(compiled.check({ [`out_lru_${i}`]: 7 })).toBeUndefined()
          expect(compiled.check({ [`out_lru_${i}`]: 'bad' })).toContain('must be integer')
        }
      }

      // Exotic inputs (.toJSON / oversized) bypass cache with 0 toJSON calls.
      const toJsonSpy = vi.fn(() => ({ type: 'string' }))
      const exoticOut = { type: 'object', toJSON: toJsonSpy }
      const exotic1 = compileOutputCheckCached(makeTool(exoticOut))
      const exotic2 = compileOutputCheckCached(makeTool(exoticOut))
      expect(toJsonSpy).toHaveBeenCalledTimes(0)
      expect(exotic1).not.toBe(exotic2)

      const oversizedOut = { type: 'object', description: 'y'.repeat(MAX_CACHEABLE_JSON_CHARS + 64) }
      expect(compileOutputCheckCached(makeTool(oversizedOut))).not.toBe(
        compileOutputCheckCached(makeTool(oversizedOut)),
      )

      // Spy on AjvJsonSchemaValidator.prototype.getValidator bypasses cache without poisoning it.
      const cachedBefore = compileOutputCheckCached(makeTool({ type: 'object' }))
      const spy = vi.spyOn(AjvJsonSchemaValidator.prototype, 'getValidator').mockReturnValue(() => {
        throw new Error('spied failure')
      })
      try {
        const spied = compileOutputCheckCached(makeTool({ type: 'object' }))
        expect(spied).not.toBe(cachedBefore)
        if (spied === undefined || 'compileError' in spied) throw new Error('expected check wrapper')
        expect(spied.check({})).toBe('structured content could not be validated: Error: spied failure')
      } finally {
        spy.mockRestore()
      }
      expect(compileOutputCheckCached(makeTool({ type: 'object' }))).toBe(cachedBefore)
    })
  })
})
