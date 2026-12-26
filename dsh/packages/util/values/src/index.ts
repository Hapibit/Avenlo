/** Duplicate-install-safe JSON and immutable-value helpers. @module @deepseek-ai/dsh-util-values */

/** A value that round-trips through JSON without loss. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

/**
 * Mark an unreachable closed-union branch.
 * @param value - impossible value; an unhandled typed variant fails at the call site.
 * @param context - optional switch-site label included in the failure message.
 * @returns never; a runtime value that escaped its type always throws.
 */
export function assertNever(value: never, context?: string): never {
  const rendered = (JSON.stringify(value) as string | undefined) ?? String(value)
  throw new Error(`unreachable variant${context ? ` in ${context}` : ''}: ${rendered}`)
}

/** Whether a realm-owned intrinsic prototype has a native constructor matching this engine's representation. */
function hasIntrinsicConstructor(prototype: object, name: 'Array' | 'Object'): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'constructor')
  const constructor: unknown = descriptor?.value
  if (typeof constructor !== 'function') return false
  try {
    return constructor.name === name
      && constructor.prototype === prototype
      && Function.prototype.toString.call(constructor) === Function.prototype.toString.call(name === 'Array' ? Array : Object)
  } catch {
    return false
  }
}

/** Whether a candidate is this or another realm's intrinsic `Object.prototype`. */
function isIntrinsicObjectPrototype(value: object): boolean {
  return value === Object.prototype
    || Object.getPrototypeOf(value) === null && hasIntrinsicConstructor(value, 'Object')
}

/** Whether an array uses one realm's intrinsic `Array.prototype`, not a subclass or forged prototype. */
function hasPlainArrayPrototype(value: unknown[]): boolean {
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype === Array.prototype) return true
  if (!Array.isArray(prototype) || !hasIntrinsicConstructor(prototype, 'Array')) return false
  const objectPrototype: unknown = Object.getPrototypeOf(prototype)
  return typeof objectPrototype === 'object'
    && objectPrototype !== null
    && isIntrinsicObjectPrototype(objectPrototype)
}

/** Whether an object is a plain or null-prototype record from any JavaScript realm. */
function hasPlainObjectPrototype(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === null
    || typeof prototype === 'object' && isIntrinsicObjectPrototype(prototype)
}

/**
 * Test whether a value is a plain array or record from any JavaScript realm, such as an iframe:
 * an array whose prototype is a realm's intrinsic `Array.prototype`, which inherits that realm's
 * `Object.prototype`, or a non-array object whose prototype is `null` or a realm's intrinsic
 * `Object.prototype`. Class instances, built-in objects, and objects that inherit any other
 * prototype, which could supply `toJSON`, fail. Elements and property values are not inspected.
 * @param value - candidate value from any realm.
 * @returns whether the value is a plain array or a plain or null-prototype record.
 */
export function hasPlainPrototype(value: unknown): value is unknown[] | Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  return Array.isArray(value) ? hasPlainArrayPrototype(value) : hasPlainObjectPrototype(value)
}

/** Return every JSON-visible object key, or reject own data JSON would discard. */
function enumerableStringKeys(value: object): string[] | undefined {
  const keys = Reflect.ownKeys(value)
  if (keys.some(key => typeof key !== 'string' || !Object.prototype.propertyIsEnumerable.call(value, key))) return undefined
  return keys as string[]
}

/** One active container, with child reads in its captured key or index order. */
type JsonWalkFrame =
  | { kind: 'array'; source: unknown[]; length: number; index: number; key: number; indices: number[] | undefined; target: JsonValue[] | undefined }
  | { kind: 'object'; source: Record<string, unknown>; keys: string[]; index: number; key: string; target: { [key: string]: JsonValue } | undefined }

/** Validate lossless JSON iteratively, optionally materializing a detached snapshot. */
function walkJsonValue(value: unknown, detach: boolean): JsonValue | true | undefined {
  const ancestors = new Set<object>()
  let root: JsonValue | undefined
  let parent: JsonWalkFrame | undefined
  const assign = (item: JsonValue): void => {
    if (parent === undefined) {
      if (detach) root = item
    } else if (parent.kind === 'array') {
      if (parent.target !== undefined) parent.target[parent.key] = item
    } else if (parent.target !== undefined) {
      Object.defineProperty(parent.target, parent.key, {
        value: item,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
  }

  const frames: JsonWalkFrame[] = []
  let current: unknown = value
  for (;;) {
    if (current === null) {
      assign(null)
    } else if (typeof current === 'boolean' || typeof current === 'string') {
      assign(current)
    } else if (typeof current === 'number') {
      if (!Number.isFinite(current) || Object.is(current, -0)) return undefined
      assign(current)
    } else {
      if (typeof current !== 'object') return undefined
      if (ancestors.has(current)) return undefined
      if (Array.isArray(current)) {
        if (!hasPlainArrayPrototype(current)) return undefined
        const length = current.length
        if (Reflect.ownKeys(current).length !== length + 1) return undefined
        const target = detach ? [] as JsonValue[] : undefined
        if (target !== undefined) assign(target)
        let indices: number[] | undefined
        if (!Number.isInteger(length)) {
          // Capture indices with one subtraction for fractional or coercible Proxy lengths.
          indices = []
          for (let index = length - 1; index >= 0; index--) indices.push(index)
        }
        frames.push({ kind: 'array', source: current, length: indices?.length ?? length, index: 0, key: 0, indices, target })
      } else {
        if (!hasPlainObjectPrototype(current)) return undefined
        const keys = enumerableStringKeys(current)
        if (keys === undefined) return undefined
        const target = detach ? {} as { [key: string]: JsonValue } : undefined
        if (target !== undefined) assign(target)
        frames.push({ kind: 'object', source: current as Record<string, unknown>, keys, index: 0, key: '', target })
      }
      ancestors.add(current)
    }

    for (;;) {
      const frame = frames.at(-1)
      if (frame === undefined) return detach ? root : true
      const length = frame.kind === 'array' ? frame.length : frame.keys.length
      if (frame.index >= length) {
        ancestors.delete(frame.source)
        frames.pop()
        continue
      }
      const index = frame.index++
      parent = frame
      if (frame.kind === 'array') {
        const key = frame.indices === undefined ? index : frame.indices[frame.indices.length - index - 1]
        /* v8 ignore next -- the loop is bounded by the captured index count. */
        if (key === undefined) return undefined
        if (!Object.prototype.hasOwnProperty.call(frame.source, key)) return undefined
        frame.key = key
        current = frame.source[key]
      } else {
        const key = frame.keys[index]
        /* v8 ignore next -- the loop is bounded by the captured key count. */
        if (key === undefined) return undefined
        frame.key = key
        current = frame.source[key]
      }
      break
    }
  }
}

/**
 * Validate and detach lossless JSON in one read per property.
 * @param value - candidate value to validate and detach.
 * @returns the detached snapshot, or `undefined` when the value is not losslessly JSON-serializable.
 */
export function snapshotJsonValue<T>(value: T): T | undefined {
  return walkJsonValue(value, true) as T | undefined
}

/**
 * Test the same lossless JSON rules as {@link snapshotJsonValue} without detaching the value.
 * @param value - candidate value to test.
 * @returns whether the value survives a JSON round trip without loss.
 */
export function isJsonValue(value: unknown): boolean {
  return walkJsonValue(value, false) === true
}

/**
 * Compare JSON-compatible values structurally.
 * @param a - one JSON-compatible value.
 * @param b - the other JSON-compatible value.
 * @returns whether both values contain the same JSON data.
 */
export function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((entry, index) => deepEqualJson(entry, b[index]))
  }
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left)
  if (keys.length !== Object.keys(right).length) return false
  return keys.every(key => key in right && deepEqualJson(left[key], right[key]))
}

const deepFrozenObjects = new WeakSet<object>()

function resolveNodeIsProxy(): ((value: unknown) => boolean) | undefined {
  const proc: unknown = Reflect.get(globalThis, 'process')
  if (typeof proc !== 'object' || proc === null) return undefined
  const loader: unknown = Reflect.get(proc, 'getBuiltinModule')
  if (typeof loader !== 'function') return undefined
  const utilMod: unknown = Reflect.apply(loader, proc, ['node:util'])
  if (typeof utilMod !== 'object' || utilMod === null) return undefined
  const typesObj: unknown = Reflect.get(utilMod, 'types')
  if (typeof typesObj !== 'object' || typesObj === null) return undefined
  const isProxyFn: unknown = Reflect.get(typesObj, 'isProxy')
  if (typeof isProxyFn !== 'function') return undefined
  const proxyArg: [unknown] = [undefined]
  return (value: unknown): boolean => {
    proxyArg[0] = value
    const result = Boolean(Reflect.apply(isProxyFn, typesObj, proxyArg))
    proxyArg[0] = undefined
    return result
  }
}

const nodeIsProxy = resolveNodeIsProxy()

/**
 * Report whether `value` is a JavaScript `Proxy` using Node's `util.types.isProxy` when available.
 * @param value - candidate value to inspect.
 * @returns `true` if `value` is a Proxy, `false` if proven non-Proxy, or `undefined` when unavailable.
 */
export function isRuntimeProxy(value: unknown): boolean | undefined {
  return nodeIsProxy === undefined ? undefined : nodeIsProxy(value)
}

function isHostPlainContainer(node: object): boolean {
  const proto: unknown = Object.getPrototypeOf(node)
  return Array.isArray(node)
    ? proto === Array.prototype
    : proto === Object.prototype || proto === null
}

function isFlatVerifiedFrozen(node: object, depth: number): boolean {
  if (deepFrozenObjects.has(node)) return true
  if (depth > 2 || nodeIsProxy === undefined || nodeIsProxy(node)) return false
  if (!Object.isFrozen(node) || !isHostPlainContainer(node) || Array.isArray(node)) return false
  const keys = Reflect.ownKeys(node)
  if (keys.length > 5) return false
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    if (typeof key !== 'string') return false
    const desc = Object.getOwnPropertyDescriptor(node, key)
    if (
      desc === undefined
      || desc.get !== undefined
      || desc.set !== undefined
      || desc.writable !== false
      || desc.configurable !== false
      || desc.enumerable !== true
    ) {
      return false
    }
    const child: unknown = desc.value
    if (typeof child === 'function') return false
    if (child !== null && typeof child === 'object' && !isFlatVerifiedFrozen(child, depth + 1)) {
      return false
    }
  }
  deepFrozenObjects.add(node)
  return true
}

function hasOnlyPlainFrozenDataProperties(node: object, keys: readonly string[]): boolean {
  if (!Object.isFrozen(node)) return false
  if (Object.getOwnPropertySymbols(node).length > 0) return false
  if (Array.isArray(node)) {
    if (keys.length !== node.length) return false
    if (Object.getOwnPropertyNames(node).length !== node.length + 1) return false
    for (let i = 0; i < node.length; i += 1) {
      if (keys[i] !== String(i)) return false
    }
  } else if (Object.getOwnPropertyNames(node).length !== keys.length) {
    return false
  }
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(node, key)
    if (
      desc === undefined
      || desc.get !== undefined
      || desc.set !== undefined
      || desc.writable !== false
      || desc.configurable !== false
      || desc.enumerable !== true
    ) {
      return false
    }
  }
  return true
}

/**
 * Report whether an object graph was deeply frozen by {@link deepFreeze} or {@link freezeFlatPlain}
 * without mutable leaves (such as `AbortSignal`, `Proxy`, cross-realm prototypes, sparse arrays,
 * `Map`, `Set`, `Date`, `RegExp`, typed arrays, functions, non-enumerable/symbol properties, or
 * getter accessors), making it safe for reference-identity `WeakMap` memoization.
 * @param value - value to inspect.
 * @returns `true` only for non-null host-realm plain objects/arrays whose entire reachable graph is frozen.
 */
export function isDeepFrozen(value: unknown): value is object {
  if (value === null || typeof value !== 'object') return false
  if (deepFrozenObjects.has(value)) return true
  return isFlatVerifiedFrozen(value, 0)
}

/**
 * Fast-path deep freeze for a flat host-realm plain object whose own values are primitives or
 * already {@link isDeepFrozen}. Falls back to {@link deepFreeze} for nested or non-plain graphs.
 * @param value - object to freeze.
 * @returns the same object, frozen and registered for {@link isDeepFrozen} when provably pure.
 */
export function freezeFlatPlain<T extends object>(value: T): T {
  if (deepFrozenObjects.has(value)) return value
  if (nodeIsProxy === undefined || nodeIsProxy(value) || !isHostPlainContainer(value)) {
    return deepFreeze(value)
  }
  Object.freeze(value)
  const keys = Reflect.ownKeys(value)
  if (Array.isArray(value)) {
    if (keys.length !== value.length + 1) return deepFreeze(value)
    for (let i = 0; i < value.length; i += 1) {
      const desc = Object.getOwnPropertyDescriptor(value, i)
      if (
        desc === undefined
        || desc.get !== undefined
        || desc.set !== undefined
        || desc.writable !== false
        || desc.configurable !== false
        || desc.enumerable !== true
      ) {
        return deepFreeze(value)
      }
      const child: unknown = desc.value
      if (typeof child === 'function') return deepFreeze(value)
      if (child !== null && typeof child === 'object' && !deepFrozenObjects.has(child)) {
        return deepFreeze(value)
      }
    }
    deepFrozenObjects.add(value)
    return value
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    if (typeof key !== 'string') return deepFreeze(value)
    const desc = Object.getOwnPropertyDescriptor(value, key)
    if (
      desc === undefined
      || desc.get !== undefined
      || desc.set !== undefined
      || desc.writable !== false
      || desc.configurable !== false
      || desc.enumerable !== true
    ) {
      return deepFreeze(value)
    }
    const child: unknown = desc.value
    if (typeof child === 'function') return deepFreeze(value)
    if (child !== null && typeof child === 'object' && !deepFrozenObjects.has(child)) {
      return deepFreeze(value)
    }
  }
  deepFrozenObjects.add(value)
  return value
}

/**
 * Deep-freeze an object graph in place while leaving live AbortSignal objects mutable.
 * Pure subtrees remain eligible for {@link isDeepFrozen} even when a sibling branch holds a
 * live `AbortSignal` or other mutable leaf.
 * @param value - value to freeze.
 * @returns the same value after every reachable enumerable child is frozen.
 */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (deepFrozenObjects.has(value)) return value
  const seen = new Set<object>()
  const visited: object[] = []
  const impure = new Set<object>()
  const parents = new Map<object, object[]>()
  const linkParent = (child: object, parent: object | undefined): void => {
    if (parent === undefined) return
    const list = parents.get(child)
    if (list === undefined) parents.set(child, [parent])
    else list.push(parent)
  }
  const pending: (
    | { kind: 'visit'; node: unknown; parent: object | undefined }
    | { kind: 'property'; source: Record<string, unknown>; key: string }
  )[] = [{ kind: 'visit', node: value, parent: undefined }]
  while (pending.length > 0) {
    const task = pending.pop()
    /* v8 ignore next -- the loop condition guarantees one pending task. */
    if (task === undefined) continue
    if (task.kind === 'property') {
      pending.push({ kind: 'visit', node: task.source[task.key], parent: task.source })
      continue
    }
    const node = task.node
    if (typeof node === 'function') {
      if (task.parent !== undefined) impure.add(task.parent)
      continue
    }
    if (node === null || typeof node !== 'object') continue
    if (deepFrozenObjects.has(node)) continue
    if (node instanceof AbortSignal) {
      if (task.parent !== undefined) impure.add(task.parent)
      continue
    }
    linkParent(node, task.parent)
    if (seen.has(node)) continue
    seen.add(node)
    Object.freeze(node)
    const keys = Object.keys(node)
    if (nodeIsProxy === undefined || nodeIsProxy(node) || !isHostPlainContainer(node) || !hasOnlyPlainFrozenDataProperties(node, keys)) {
      impure.add(node)
    } else {
      visited.push(node)
    }
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index]
      /* v8 ignore next -- the loop is bounded by the captured key count. */
      if (key === undefined) continue
      pending.push({ kind: 'property', source: node as Record<string, unknown>, key })
    }
  }
  if (impure.size > 0) {
    const queue = [...impure]
    for (let index = 0; index < queue.length; index += 1) {
      const bad = queue[index]
      /* v8 ignore next -- the loop is bounded by the queue length. */
      if (bad === undefined) continue
      const nodeParents = parents.get(bad)
      if (nodeParents === undefined) continue
      for (const parent of nodeParents) {
        if (!impure.has(parent)) {
          impure.add(parent)
          queue.push(parent)
        }
      }
    }
  }
  for (const node of visited) {
    if (!impure.has(node)) deepFrozenObjects.add(node)
  }
  return value
}

/**
 * Weak-key lookup with a strongly retained iterable set of associated values.
 *
 * Each value must belong to only one key. The container performs no automatic
 * cleanup; owners delete associations or clear the container at lifecycle end.
 */
export class WeakMapWithValues<Key extends object, Value> {
  private keys = new WeakMap<Key, Value>()
  private readonly valueSet = new Set<Value>()
  /** Live strongly retained values in insertion order. */
  readonly values: ReadonlySet<Value> = this.valueSet

  /**
   * Read the value associated with a key.
   * @param key - weakly held lookup key.
   * @returns the associated value, or absence.
   */
  get(key: Key): Value | undefined {
    return this.keys.get(key)
  }

  /**
   * Test whether a key has an association.
   * @param key - weakly held lookup key.
   * @returns whether the key is present.
   */
  has(key: Key): boolean {
    return this.keys.has(key)
  }

  /**
   * Associate one key with one caller-unique value.
   * @param key - weakly held lookup key.
   * @param value - strongly retained value that belongs to no other key.
   * @returns this container.
   */
  set(key: Key, value: Value): this {
    if (this.keys.has(key)) {
      const previous = this.keys.get(key) as Value
      if (previous === value) return this
      this.valueSet.delete(previous)
    }
    this.keys.set(key, value)
    this.valueSet.add(value)
    return this
  }

  /**
   * Remove one association and its strongly retained value.
   * @param key - weakly held lookup key.
   * @returns whether an association was removed.
   */
  delete(key: Key): boolean {
    if (!this.keys.has(key)) return false
    const value = this.keys.get(key) as Value
    const deleted = this.keys.delete(key)
    this.valueSet.delete(value)
    return deleted
  }

  /** Remove every association and strongly retained value. */
  clear(): void {
    this.keys = new WeakMap()
    this.valueSet.clear()
  }
}

export { readBrowserModel, readBrowserUserAgent } from './browser-user-agent.ts'
export { PartialArguments, type LengthReadOptions } from './partial-json.ts'
