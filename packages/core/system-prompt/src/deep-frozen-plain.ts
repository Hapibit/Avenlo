/** Memoized structural immutability check for plain frozen tool-parameter graphs. */

import { types } from 'node:util'

const deepFrozenPlainObjects = new WeakSet<object>()

function isImmutablePrimitive(value: unknown): boolean {
  return value === null
    || value === undefined
    || typeof value === 'boolean'
    || typeof value === 'number'
    || typeof value === 'string'
    || typeof value === 'bigint'
}

function isPlainContainer(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value)
  return Array.isArray(value) ? proto === Array.prototype : proto === Object.prototype
}

function isArrayIndexKey(key: string, length: number): boolean {
  const index = Number(key)
  return Number.isInteger(index) && index >= 0 && index < length && String(index) === key
}

/**
 * Verify that `value` is a non-proxy plain object/array graph (`Object.prototype` / dense
 * `Array.prototype`) whose every reachable node is frozen, contains only enumerable string-keyed
 * data properties (plus array `length`), and holds no mutable or non-plain leaves. Confirmed
 * graphs are memoized in {@link deepFrozenPlainObjects} for O(1) subsequent checks.
 * @param value - candidate value to inspect for deep plain immutability.
 * @returns `true` only when the entire reachable graph is frozen and plain.
 */
export function isDeeplyFrozenPlain(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  if (deepFrozenPlainObjects.has(value)) return true
  const seen = new WeakSet<object>()
  const visited: object[] = []
  const pending: object[] = [value]
  while (pending.length > 0) {
    const node = pending.pop()
    if (node === undefined) continue
    if (deepFrozenPlainObjects.has(node) || seen.has(node)) continue
    if (types.isProxy(node)) return false
    if (!isPlainContainer(node) || !Object.isFrozen(node)) return false
    seen.add(node)
    visited.push(node)
    const isArray = Array.isArray(node)
    const ownKeys = Reflect.ownKeys(node)
    if (isArray && ownKeys.length !== node.length + 1) return false
    for (const key of ownKeys) {
      if (typeof key !== 'string') return false
      const desc = Object.getOwnPropertyDescriptor(node, key)
      if (desc === undefined) return false
      if (desc.get !== undefined || desc.set !== undefined) return false
      if (isArray) {
        if (key === 'length') continue
        if (!isArrayIndexKey(key, node.length)) return false
      }
      if (desc.enumerable !== true) return false
      const child: unknown = desc.value
      if (isImmutablePrimitive(child)) continue
      if (typeof child !== 'object' || child === null) return false
      if (!deepFrozenPlainObjects.has(child) && !seen.has(child)) pending.push(child)
    }
  }
  for (const node of visited) deepFrozenPlainObjects.add(node)
  return true
}
