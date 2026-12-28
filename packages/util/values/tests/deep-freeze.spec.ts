/** Soundness tests for deepFreeze, freezeFlatPlain, and isDeepFrozen WeakMap-memoization guard. */

import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { deepFreeze, freezeFlatPlain, isDeepFrozen } from '../src/index.ts'

describe('deepFreeze, freezeFlatPlain, and isDeepFrozen', () => {
  it('marks plain deep-frozen JSON graphs (objects, null-proto records, arrays, cycles) as deeply frozen', () => {
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { key: 'v' })
    const graph = {
      name: 'tool',
      nested: [{ ok: true, count: 3, empty: null }, nullProto],
    }
    expect(isDeepFrozen(graph)).toBe(false)
    expect(deepFreeze(graph)).toBe(graph)
    expect(isDeepFrozen(graph)).toBe(true)
    expect(isDeepFrozen(graph.nested)).toBe(true)
    expect(isDeepFrozen(graph.nested[0])).toBe(true)
    expect(isDeepFrozen(nullProto)).toBe(true)
    expect(deepFreeze(graph)).toBe(graph)

    const cyclic: Record<string, unknown> = { label: 'loop' }
    cyclic.self = cyclic
    deepFreeze(cyclic)
    expect(isDeepFrozen(cyclic)).toBe(true)
  })

  it('keeps pure sibling subtrees marked isDeepFrozen even when a root object also holds an AbortSignal', () => {
    const controller = new AbortController()
    const tools = [{ name: 'read_file', parameters: { type: 'object' } }]
    const sharedImpure = { nested: new Date(0) }
    const options = deepFreeze({
      signal: controller.signal,
      tools,
      left: { shared: sharedImpure },
      right: { shared: sharedImpure },
    })

    expect(isDeepFrozen(options)).toBe(false)
    expect(isDeepFrozen(options.tools)).toBe(true)
    expect(isDeepFrozen(options.tools[0])).toBe(true)
    expect(isDeepFrozen(options.left)).toBe(false)
    expect(isDeepFrozen(options.right)).toBe(false)
    expect(isDeepFrozen(sharedImpure)).toBe(false)
  })

  it('rejects primitives and shallow Object.freeze() graphs with mutable children', () => {
    expect(isDeepFrozen(null)).toBe(false)
    expect(isDeepFrozen(undefined)).toBe(false)
    expect(isDeepFrozen('text')).toBe(false)
    expect(isDeepFrozen(42)).toBe(false)

    const child = { mutable: 'a' }
    const shallowFrozen = Object.freeze({ child })
    expect(Object.isFrozen(shallowFrozen)).toBe(true)
    expect(isDeepFrozen(shallowFrozen)).toBe(false)

    child.mutable = 'b'
    expect(shallowFrozen.child.mutable).toBe('b')

    deepFreeze(shallowFrozen)
    expect(isDeepFrozen(shallowFrozen)).toBe(true)
    expect(isDeepFrozen(child)).toBe(true)
  })

  it('rejects Proxies (toJSON traps, preventExtensions TOCTOU, revocable), cross-realm prototypes, and sparse arrays', () => {
    let payload = 'v1'
    const proxyToJson = new Proxy(Object.freeze({ type: 'object' }), {
      get(target, prop, receiver): unknown {
        if (prop === 'toJSON') return () => payload
        return Reflect.get(target, prop, receiver)
      },
    })
    deepFreeze(proxyToJson)
    expect(isDeepFrozen(proxyToJson)).toBe(false)
    payload = 'v2'
    expect(JSON.stringify(proxyToJson)).toBe('"v2"')

    const toctouTarget: Record<string, unknown> = { description: 'initial' }
    let liveState = 'a'
    const toctouProxy = new Proxy(toctouTarget, {
      preventExtensions(target) {
        Object.defineProperty(target, 'description', {
          get: () => liveState,
          enumerable: true,
          configurable: false,
        })
        return Reflect.preventExtensions(target)
      },
    })
    deepFreeze(toctouProxy)
    expect(isDeepFrozen(toctouProxy)).toBe(false)
    liveState = 'b'
    expect(toctouProxy.description).toBe('b')

    const { proxy: revocable, revoke } = Proxy.revocable(Object.freeze({ ok: 1 }), {})
    deepFreeze(revocable)
    expect(isDeepFrozen(revocable)).toBe(false)
    revoke()
    expect(isDeepFrozen(revocable)).toBe(false)

    let isExtCalled = false
    const trappedProxy = new Proxy(Object.freeze({ ok: 1 }), {
      isExtensible(target) {
        isExtCalled = true
        return Reflect.isExtensible(target)
      },
    })
    expect(isDeepFrozen(trappedProxy)).toBe(false)
    expect(isExtCalled).toBe(false)

    const foreign: unknown = runInNewContext('({ name: "xr", nested: [1, 2] })')
    deepFreeze(foreign)
    expect(isDeepFrozen(foreign)).toBe(false)

    const sparse = new Array<number>(3)
    sparse[1] = 42
    deepFreeze(sparse)
    expect(isDeepFrozen(sparse)).toBe(false)

    const sparseWithExpando = Object.assign([] as unknown[], { foo: 'expando' })
    sparseWithExpando.length = 2
    sparseWithExpando[0] = 'ok'
    deepFreeze(sparseWithExpando)
    expect(isDeepFrozen(sparseWithExpando)).toBe(false)
  })

  it('never marks graphs containing mutable leaves, built-ins, subclasses, functions, accessors, symbols, or hidden props', () => {
    const withMap = deepFreeze({ cache: new Map([['k', 'v']]) })
    expect(isDeepFrozen(withMap)).toBe(false)

    const withSet = deepFreeze({ items: new Set([1]) })
    expect(isDeepFrozen(withSet)).toBe(false)

    const withDate = deepFreeze({ at: new Date(0) })
    expect(isDeepFrozen(withDate)).toBe(false)

    const withArrayBuffer = deepFreeze({ buf: new ArrayBuffer(4) })
    expect(isDeepFrozen(withArrayBuffer)).toBe(false)

    const withRegExp = deepFreeze({ re: /abc/g })
    expect(isDeepFrozen(withRegExp)).toBe(false)

    const withEmptyTypedArray = deepFreeze({ bytes: new Uint8Array(0) })
    expect(isDeepFrozen(withEmptyTypedArray)).toBe(false)

    const withNonEmptyTypedArray = { safe: { a: 1 }, bytes: new Uint8Array([1, 2, 3]) }
    expect(() => deepFreeze(withNonEmptyTypedArray)).toThrow(TypeError)
    expect(isDeepFrozen(withNonEmptyTypedArray)).toBe(false)
    expect(isDeepFrozen(withNonEmptyTypedArray.bytes)).toBe(false)

    const flatFrozen = Object.freeze({ type: 'text-delta', index: 0, text: 'hi' })
    const flatTimed = Object.freeze({ time: 1, chunk: flatFrozen })
    expect(isDeepFrozen(flatFrozen)).toBe(true)
    expect(isDeepFrozen(flatTimed)).toBe(true)

    class SubList extends Array<number> {}
    const withSubclass = deepFreeze({ list: new SubList(1, 2) })
    expect(isDeepFrozen(withSubclass)).toBe(false)

    const withFn = deepFreeze({ fn: () => 1 })
    expect(isDeepFrozen(withFn)).toBe(false)

    let counter = 0
    const withGetter = deepFreeze({
      get dynamic(): number {
        counter += 1
        return counter
      },
    })
    expect(isDeepFrozen(withGetter)).toBe(false)

    const sym = Symbol('hidden')
    const withSymbol = deepFreeze({ [sym]: { mutable: true }, ok: 1 })
    expect(isDeepFrozen(withSymbol)).toBe(false)

    const withNonEnum: Record<string, unknown> = { ok: 1 }
    Object.defineProperty(withNonEnum, 'secret', { value: { mutable: true }, enumerable: false })
    deepFreeze(withNonEnum)
    expect(isDeepFrozen(withNonEnum)).toBe(false)
  })

  it('freezeFlatPlain marks flat objects and pre-frozen children as isDeepFrozen while rejecting proxies and mutable leaves', () => {
    const chunk = freezeFlatPlain({ type: 'text-delta', index: 0, text: 'hi' })
    const timed = freezeFlatPlain({ time: 123, chunk })
    expect(Object.isFrozen(chunk)).toBe(true)
    expect(Object.isFrozen(timed)).toBe(true)
    expect(isDeepFrozen(chunk)).toBe(true)
    expect(isDeepFrozen(timed)).toBe(true)

    const proxy = new Proxy(Object.freeze({ a: 1 }), {})
    freezeFlatPlain(proxy)
    expect(isDeepFrozen(proxy)).toBe(false)

    const nestedMutable = freezeFlatPlain({ a: { b: 1 } })
    expect(isDeepFrozen(nestedMutable)).toBe(true)
    expect(isDeepFrozen(nestedMutable.a)).toBe(true)

    const withFn = freezeFlatPlain({ fn: () => 1, nested: { mutable: 0 } })
    expect(isDeepFrozen(withFn)).toBe(false)
    expect(Object.isFrozen(withFn.nested)).toBe(true)
    expect(isDeepFrozen(withFn.nested)).toBe(true)

    const arrWithFn = freezeFlatPlain([() => 1, { mutable: 0 }])
    expect(isDeepFrozen(arrWithFn)).toBe(false)
    expect(Object.isFrozen(arrWithFn[1])).toBe(true)
    expect(isDeepFrozen(arrWithFn[1])).toBe(true)
  })
})
