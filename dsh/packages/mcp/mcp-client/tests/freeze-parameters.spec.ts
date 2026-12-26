import { isDeepFrozen } from '@deepseek-ai/dsh-util-values'
import { describe, expect, it, vi } from 'vitest'
import { freezeDetachedParameters } from '../src/freeze-parameters.ts'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createTrapRecordingProxy(target: Record<string, unknown>, traps: string[]): Record<string, unknown> {
  return new Proxy(target, {
    get(obj, prop) {
      traps.push(`get:${String(prop)}`)
      return typeof prop === 'string' ? obj[prop] : undefined
    },
    set(obj, prop, value, receiver) {
      traps.push(`set:${String(prop)}`)
      return Reflect.set(obj, prop, value, receiver)
    },
    has(obj, prop) {
      traps.push(`has:${String(prop)}`)
      return Reflect.has(obj, prop)
    },
    ownKeys(obj) {
      traps.push('ownKeys')
      return Reflect.ownKeys(obj)
    },
    getOwnPropertyDescriptor(obj, prop) {
      traps.push(`getOwnPropertyDescriptor:${String(prop)}`)
      return Reflect.getOwnPropertyDescriptor(obj, prop)
    },
    getPrototypeOf(obj) {
      traps.push('getPrototypeOf')
      return Reflect.getPrototypeOf(obj)
    },
    setPrototypeOf(obj, proto) {
      traps.push('setPrototypeOf')
      return Reflect.setPrototypeOf(obj, proto)
    },
    isExtensible(obj) {
      traps.push('isExtensible')
      return Reflect.isExtensible(obj)
    },
    preventExtensions(obj) {
      traps.push('preventExtensions')
      return Reflect.preventExtensions(obj)
    },
    defineProperty(obj, prop, desc) {
      traps.push(`defineProperty:${String(prop)}`)
      return Reflect.defineProperty(obj, prop, desc)
    },
    deleteProperty(obj, prop) {
      traps.push(`deleteProperty:${String(prop)}`)
      return Reflect.deleteProperty(obj, prop)
    },
  })
}

describe('freezeDetachedParameters', () => {
  it('detaches and deeply freezes plain nested object/array graphs while preserving caller ownership', () => {
    const nestedArray: unknown[] = ['alpha', { count: 2, flag: true, empty: null, missing: undefined, big: 9n }]
    const nestedObject: Record<string, unknown> = {
      type: 'string',
      enum: nestedArray,
    }
    const input: Record<string, unknown> = {
      type: 'object',
      properties: { query: nestedObject },
      required: ['query'],
    }

    const result = freezeDetachedParameters(input)

    expect(result).not.toBe(input)
    expect(isDeepFrozen(result)).toBe(true)
    expect(Object.isFrozen(input)).toBe(false)
    expect(result).toEqual(input)

    const resultProps = result.properties
    expect(isPlainRecord(resultProps)).toBe(true)
    if (!isPlainRecord(resultProps)) return
    expect(resultProps).not.toBe(input.properties)
    expect(Object.isFrozen(resultProps)).toBe(true)

    const resultQuery = resultProps.query
    expect(isPlainRecord(resultQuery)).toBe(true)
    if (!isPlainRecord(resultQuery)) return
    expect(resultQuery).not.toBe(nestedObject)
    expect(Array.isArray(resultQuery.enum)).toBe(true)
    expect(resultQuery.enum).not.toBe(nestedArray)
    expect(Object.isFrozen(resultQuery.enum)).toBe(true)

    // Mutating caller-owned input must leave the frozen output untouched.
    input.type = 'mutated'
    nestedObject.type = 'number'
    nestedArray.push('beta')
    const secondItem = nestedArray[1]
    if (isPlainRecord(secondItem)) secondItem.count = 999

    expect(result.type).toBe('object')
    expect(resultQuery.type).toBe('string')
    expect(resultQuery.enum).toEqual(['alpha', { count: 2, flag: true, empty: null, missing: undefined, big: 9n }])

    // Frozen output rejects direct mutation in strict mode.
    expect(() => {
      result.type = 'blocked'
    }).toThrow(TypeError)
  })

  it('preserves own "__proto__" properties via Object.defineProperty without polluting Object.prototype', () => {
    const nested: Record<string, unknown> = {}
    Object.defineProperty(nested, '__proto__', {
      value: { innerPolluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    })
    const input: Record<string, unknown> = {
      type: 'object',
      properties: nested,
    }
    Object.defineProperty(input, '__proto__', {
      value: { rootPolluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    })

    const result = freezeDetachedParameters(input)

    expect(result).not.toBe(input)
    expect(isDeepFrozen(result)).toBe(true)
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
    expect(Object.hasOwn(result, '__proto__')).toBe(true)
    const rootProtoDesc = Object.getOwnPropertyDescriptor(result, '__proto__')
    expect(rootProtoDesc?.enumerable).toBe(true)
    expect(rootProtoDesc?.value).toEqual({ rootPolluted: true })
    expect(Object.isFrozen(rootProtoDesc?.value)).toBe(true)

    const resultProps = result.properties
    expect(isPlainRecord(resultProps)).toBe(true)
    if (!isPlainRecord(resultProps)) return
    expect(Object.getPrototypeOf(resultProps)).toBe(Object.prototype)
    expect(Object.hasOwn(resultProps, '__proto__')).toBe(true)
    const nestedProtoDesc = Object.getOwnPropertyDescriptor(resultProps, '__proto__')
    expect(nestedProtoDesc?.value).toEqual({ innerPolluted: true })
    expect(Object.isFrozen(nestedProtoDesc?.value)).toBe(true)

    expect(Object.hasOwn(Object.prototype, 'rootPolluted')).toBe(false)
    expect(Object.hasOwn(Object.prototype, 'innerPolluted')).toBe(false)
    expect('rootPolluted' in {}).toBe(false)
    expect('innerPolluted' in {}).toBe(false)
  })

  it('normalizes Object.create(null) containers to Object.prototype and deeply freezes them', () => {
    const nestedNull: Record<string, unknown> = { tag: 'leaf' }
    Object.setPrototypeOf(nestedNull, null)
    const rootNull: Record<string, unknown> = { type: 'object', nested: nestedNull }
    Object.setPrototypeOf(rootNull, null)

    expect(Object.getPrototypeOf(rootNull)).toBeNull()
    expect(Object.getPrototypeOf(nestedNull)).toBeNull()

    const result = freezeDetachedParameters(rootNull)

    expect(result).not.toBe(rootNull)
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
    expect(isDeepFrozen(result)).toBe(true)
    expect(result.type).toBe('object')
    expect(isPlainRecord(result.nested)).toBe(true)
    if (!isPlainRecord(result.nested)) return
    expect(result.nested).not.toBe(nestedNull)
    expect(Object.getPrototypeOf(result.nested)).toBe(Object.prototype)
    expect(result.nested.tag).toBe('leaf')
    expect(Object.isFrozen(result.nested)).toBe(true)
  })

  it('handles 15,000-level deep nesting without stack overflow', () => {
    let deep: Record<string, unknown> = { leaf: 'deep-ok' }
    for (let index = 0; index < 15_000; index += 1) {
      deep = { next: deep }
    }

    const result = freezeDetachedParameters(deep)

    // Compare references via boolean expression so Vitest's `.toBe` hint helper does not recursively walk 15,000 levels.
    expect(result !== deep).toBe(true)
    expect(isDeepFrozen(result)).toBe(true)

    let cursor: unknown = result
    for (let index = 0; index < 15_000; index += 1) {
      expect(isPlainRecord(cursor)).toBe(true)
      if (!isPlainRecord(cursor)) return
      cursor = cursor.next
    }
    expect(cursor).toEqual({ leaf: 'deep-ok' })
    expect(Object.isFrozen(cursor)).toBe(true)
  })

  it('handles a 30-level diamond DAG without exponential blowup and preserves shared references', () => {
    let dag: Record<string, unknown> = { leaf: 42 }
    for (let index = 0; index < 30; index += 1) {
      dag = { left: dag, right: dag, pair: [dag, dag] }
    }

    const start = performance.now()
    const result = freezeDetachedParameters(dag)
    const elapsedMs = performance.now() - start

    expect(elapsedMs).toBeLessThan(200)
    // Compare references via boolean expressions so Vitest's `.toBe` hint helper does not traverse the diamond DAG exponentially.
    expect(result !== dag).toBe(true)
    expect(isDeepFrozen(result)).toBe(true)
    expect(result.left === result.right).toBe(true)
    expect(Array.isArray(result.pair)).toBe(true)
    if (Array.isArray(result.pair)) {
      expect(result.pair[0] === result.left).toBe(true)
      expect(result.pair[1] === result.right).toBe(true)
    }
  })

  describe('exotic and non-plain fallbacks returned untouched with 0 side effects', () => {
    it('returns root, nested-object, and array-element Proxies untouched with 0 traps triggered', () => {
      const rootTraps: string[] = []
      const rootProxy = createTrapRecordingProxy({ type: 'object' }, rootTraps)
      expect(freezeDetachedParameters(rootProxy)).toBe(rootProxy)
      expect(rootTraps).toEqual([])

      const nestedTraps: string[] = []
      const nestedProxy = createTrapRecordingProxy({ type: 'string' }, nestedTraps)
      const withNestedProxy: Record<string, unknown> = { nested: nestedProxy }
      expect(freezeDetachedParameters(withNestedProxy)).toBe(withNestedProxy)
      expect(Object.isFrozen(withNestedProxy)).toBe(false)
      expect(nestedTraps).toEqual([])

      const arrayTraps: string[] = []
      const arrayProxy = createTrapRecordingProxy({ type: 'number' }, arrayTraps)
      const withArrayProxy: Record<string, unknown> = { items: [arrayProxy] }
      expect(freezeDetachedParameters(withArrayProxy)).toBe(withArrayProxy)
      expect(Object.isFrozen(withArrayProxy)).toBe(false)
      expect(arrayTraps).toEqual([])
    })

    it('returns objects and arrays with getter accessors untouched with 0 getter invocations', () => {
      const rootGetter = vi.fn(() => 'root-value')
      const rootWithGetter: Record<string, unknown> = {}
      Object.defineProperty(rootWithGetter, 'dynamic', {
        get: rootGetter,
        enumerable: true,
        configurable: true,
      })
      expect(freezeDetachedParameters(rootWithGetter)).toBe(rootWithGetter)
      expect(Object.isFrozen(rootWithGetter)).toBe(false)
      expect(rootGetter).toHaveBeenCalledTimes(0)

      const nestedGetter = vi.fn(() => 'nested-value')
      const nestedObj: Record<string, unknown> = {}
      Object.defineProperty(nestedObj, 'computed', {
        get: nestedGetter,
        enumerable: true,
        configurable: true,
      })
      const withNestedGetter: Record<string, unknown> = { child: nestedObj }
      expect(freezeDetachedParameters(withNestedGetter)).toBe(withNestedGetter)
      expect(Object.isFrozen(withNestedGetter)).toBe(false)
      expect(nestedGetter).toHaveBeenCalledTimes(0)

      const arrayGetter = vi.fn(() => 'item-value')
      const arrayWithGetter: unknown[] = [0]
      Object.defineProperty(arrayWithGetter, '0', {
        get: arrayGetter,
        enumerable: true,
        configurable: true,
      })
      const withArrayGetter: Record<string, unknown> = { items: arrayWithGetter }
      expect(freezeDetachedParameters(withArrayGetter)).toBe(withArrayGetter)
      expect(Object.isFrozen(withArrayGetter)).toBe(false)
      expect(arrayGetter).toHaveBeenCalledTimes(0)
    })

    it('returns sparse arrays untouched', () => {
      const sparse: unknown[] = new Array<unknown>(3)
      sparse[0] = 'first'
      sparse[2] = 'last'
      const input: Record<string, unknown> = { items: sparse }

      expect(freezeDetachedParameters(input)).toBe(input)
      expect(Object.isFrozen(input)).toBe(false)
      expect(Object.isFrozen(sparse)).toBe(false)
    })

    it('returns non-plain leaves (Date, Map) untouched', () => {
      const withDate: Record<string, unknown> = { createdAt: new Date(0) }
      expect(freezeDetachedParameters(withDate)).toBe(withDate)
      expect(Object.isFrozen(withDate)).toBe(false)

      const withMap: Record<string, unknown> = { mapping: new Map([['a', 1]]) }
      expect(freezeDetachedParameters(withMap)).toBe(withMap)
      expect(Object.isFrozen(withMap)).toBe(false)

      const withArrayDate: Record<string, unknown> = { items: [new Date(0)] }
      expect(freezeDetachedParameters(withArrayDate)).toBe(withArrayDate)
      expect(Object.isFrozen(withArrayDate)).toBe(false)
    })

    it('returns functions untouched', () => {
      const withFn: Record<string, unknown> = { validate: () => true }
      expect(freezeDetachedParameters(withFn)).toBe(withFn)
      expect(Object.isFrozen(withFn)).toBe(false)

      const withArrayFn: Record<string, unknown> = { handlers: [() => false] }
      expect(freezeDetachedParameters(withArrayFn)).toBe(withArrayFn)
      expect(Object.isFrozen(withArrayFn)).toBe(false)
    })

    it('returns symbol keys and symbol values untouched', () => {
      const symKey = Symbol('meta')
      const withSymbolKey: Record<string, unknown> = { type: 'object' }
      Object.defineProperty(withSymbolKey, symKey, {
        value: 'hidden',
        enumerable: true,
        configurable: true,
        writable: true,
      })
      expect(freezeDetachedParameters(withSymbolKey)).toBe(withSymbolKey)
      expect(Object.isFrozen(withSymbolKey)).toBe(false)

      const withSymbolValue: Record<string, unknown> = { marker: Symbol('value') }
      expect(freezeDetachedParameters(withSymbolValue)).toBe(withSymbolValue)
      expect(Object.isFrozen(withSymbolValue)).toBe(false)
    })

    it('returns non-enumerable keys untouched', () => {
      const withHiddenKey: Record<string, unknown> = { type: 'object' }
      Object.defineProperty(withHiddenKey, 'secret', {
        value: 'non-enum',
        enumerable: false,
        configurable: true,
        writable: true,
      })
      expect(freezeDetachedParameters(withHiddenKey)).toBe(withHiddenKey)
      expect(Object.isFrozen(withHiddenKey)).toBe(false)

      const nestedHidden: Record<string, unknown> = { visible: true }
      Object.defineProperty(nestedHidden, 'secret', {
        value: 'non-enum',
        enumerable: false,
        configurable: true,
        writable: true,
      })
      const withNestedHidden: Record<string, unknown> = { nested: nestedHidden }
      expect(freezeDetachedParameters(withNestedHidden)).toBe(withNestedHidden)
      expect(Object.isFrozen(withNestedHidden)).toBe(false)
    })
  })
})
