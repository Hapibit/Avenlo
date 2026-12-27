/**
 * Internal helper that detaches and deeply freezes plain object/array tool parameter schemas.
 * @module
 */

import { types } from 'node:util'
import { deepFreeze, isDeepFrozen } from '@deepseek-ai/dsh-util-values'

type DetachedContainer =
  | { kind: 'array'; source: unknown[]; target: unknown[] }
  | { kind: 'object'; source: object; target: Record<string, unknown> }

function isPlainImmutablePrimitive(value: unknown): boolean {
  return value === null
    || value === undefined
    || typeof value === 'boolean'
    || typeof value === 'number'
    || typeof value === 'string'
    || typeof value === 'bigint'
}

function isPlainArrayIndex(key: string, length: number): boolean {
  const index = Number(key)
  return Number.isInteger(index) && index >= 0 && index < length && String(index) === key
}

/**
 * Detach and deeply freeze a plain object/array input schema so callers retain
 * ownership of their original object and `SystemPrompt.assemble` can skip
 * per-turn `structuredClone`. Non-plain or exotic graphs fall back untouched.
 * @param inputSchema - candidate MCP tool input schema object.
 * @returns a detached, deeply frozen copy for plain graphs, or `inputSchema` untouched.
 */
export function freezeDetachedParameters(inputSchema: Record<string, unknown>): Record<string, unknown> {
  const candidate: unknown = inputSchema
  if (typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate) && isDeepFrozen(candidate)) {
    return inputSchema
  }
  const clones = new Map<object, object>()
  const cloneContainer = (source: object): DetachedContainer | undefined => {
    if (types.isProxy(source)) return undefined
    const proto: unknown = Object.getPrototypeOf(source)
    if (Array.isArray(source)) {
      if (proto !== Array.prototype) return undefined
      const ownKeys = Reflect.ownKeys(source)
      if (ownKeys.length !== source.length + 1) return undefined
      for (const key of ownKeys) {
        if (typeof key !== 'string') return undefined
        if (key === 'length') continue
        if (!isPlainArrayIndex(key, source.length)) return undefined
        const desc = Object.getOwnPropertyDescriptor(source, key)
        if (desc === undefined || desc.get !== undefined || desc.set !== undefined || desc.enumerable !== true) {
          return undefined
        }
      }
      const target: unknown[] = new Array<unknown>(source.length)
      clones.set(source, target)
      return { kind: 'array', source, target }
    }
    if (proto !== Object.prototype && proto !== null) return undefined
    for (const key of Reflect.ownKeys(source)) {
      if (typeof key !== 'string') return undefined
      const desc = Object.getOwnPropertyDescriptor(source, key)
      if (desc === undefined || desc.get !== undefined || desc.set !== undefined || desc.enumerable !== true) {
        return undefined
      }
    }
    const target: Record<string, unknown> = {}
    clones.set(source, target)
    return { kind: 'object', source, target }
  }

  const root = cloneContainer(inputSchema)
  if (root === undefined || root.kind !== 'object') return inputSchema

  const pending: DetachedContainer[] = [root]
  while (pending.length > 0) {
    const task = pending.pop()
    if (task === undefined) continue
    if (task.kind === 'array') {
      for (let index = 0; index < task.source.length; index++) {
        const child: unknown = task.source[index]
        if (isPlainImmutablePrimitive(child)) {
          task.target[index] = child
          continue
        }
        if (typeof child !== 'object' || child === null) return inputSchema
        const existing = clones.get(child)
        if (existing !== undefined) {
          task.target[index] = existing
          continue
        }
        const next = cloneContainer(child)
        if (next === undefined) return inputSchema
        task.target[index] = next.target
        pending.push(next)
      }
      continue
    }
    for (const key of Object.keys(task.source)) {
      const desc = Object.getOwnPropertyDescriptor(task.source, key)
      if (desc === undefined) return inputSchema
      const child: unknown = desc.value
      let value: unknown
      if (isPlainImmutablePrimitive(child)) {
        value = child
      } else {
        if (typeof child !== 'object' || child === null) return inputSchema
        const existing = clones.get(child)
        if (existing !== undefined) {
          value = existing
        } else {
          const next = cloneContainer(child)
          if (next === undefined) return inputSchema
          value = next.target
          pending.push(next)
        }
      }
      Object.defineProperty(task.target, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
  }
  return deepFreeze(root.target)
}
