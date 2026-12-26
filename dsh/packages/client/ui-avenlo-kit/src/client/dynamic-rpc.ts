/** Pure runtime helpers for inspecting plain records, optional methods, and dynamic Remote replies. */

/** Mapped object type omitting keys whose values are strictly `undefined` and converting `| undefined` keys to optional properties. */
export type DefinedProperties<T extends Record<string, unknown>> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K]
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>
}

/** Untyped callable signature returned by {@link getOptionalMethod}. */
export type OptionalMethod = (...args: readonly unknown[]) => unknown

/** Envelope or direct value returned by dynamic Cordis/Typert Remote calls. */
export type DynamicReply<T = unknown> =
  | T
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown }

/**
 * Check whether `value` is a plain key-value object record (`Object.prototype` or `null` prototype), excluding arrays and built-ins.
 * @param value - Unknown runtime value to inspect.
 * @returns `true` when `value` is a non-null plain object record.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Shallow-copy own enumerable properties of `obj` while omitting entries whose value is `undefined`.
 * @param obj - Source record potentially containing `undefined` fields.
 * @returns New plain object preserving all defined property values (`null`, `false`, `0`, and `''` are kept).
 */
export function pickDefined<T extends Record<string, unknown>>(obj: T): DefinedProperties<T> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      result[key] = value
    }
  }
  return result as DefinedProperties<T>
}

/**
 * Look up an optional method on a runtime service or proxy object without throwing on non-objects.
 * @param target - Candidate host/service/proxy object.
 * @param name - Property name of the optional method.
 * @returns Callable function when present, or `undefined` when missing or non-callable.
 */
export function getOptionalMethod(target: unknown, name: string): OptionalMethod | undefined {
  if ((typeof target !== 'object' || target === null) && typeof target !== 'function') {
    return undefined
  }
  const candidate: unknown = Reflect.get(target, name)
  return typeof candidate === 'function' ? (candidate as OptionalMethod) : undefined
}

/**
 * Normalize an unknown thrown value or rejection payload into an `Error` instance,
 * preserving existing `Error` instances, non-empty strings, primitives, and plain `{ message }` records.
 * @param rawError - Unknown error value to normalize.
 * @param fallback - Fallback error string when `rawError` carries no usable detail.
 * @returns Normalized `Error` instance with original non-undefined payload attached as `cause` when synthesized.
 */
export function normalizeUnknownError(rawError: unknown, fallback = 'Remote request failed'): Error {
  if (rawError instanceof Error) return rawError
  if (typeof rawError === 'string' && rawError.length > 0) {
    return /* plain-error: browser dynamic-rpc normalizes unknown rejections to Error */ new Error(rawError)
  }
  if (typeof rawError === 'number' || typeof rawError === 'boolean' || typeof rawError === 'bigint') {
    return /* plain-error: browser dynamic-rpc normalizes unknown rejections to Error */ new Error(String(rawError))
  }
  if (isPlainRecord(rawError) && typeof rawError.message === 'string' && rawError.message.length > 0) {
    return /* plain-error: browser dynamic-rpc normalizes unknown rejections to Error */ new Error(rawError.message, { cause: rawError })
  }
  const options = rawError === undefined ? undefined : { cause: rawError }
  return /* plain-error: browser dynamic-rpc normalizes unknown rejections to Error */ new Error(fallback, options)
}

/**
 * Unwrap a dynamic Remote reply (`{ ok: true, value }`, `{ ok: false, error }`, or a direct unboxed value).
 * @param reply - Raw reply returned by a Remote or service method.
 * @returns The unwrapped `value` when `ok === true`, or `reply` directly when no boolean `ok` envelope is present.
 */
export function unwrapDynamicReply<T = unknown>(reply: DynamicReply<T>): T {
  if (typeof reply === 'object' && reply !== null && !Array.isArray(reply) && Object.hasOwn(reply, 'ok')) {
    const ok: unknown = Reflect.get(reply, 'ok')
    if (typeof ok === 'boolean') {
      if (!ok) {
        throw normalizeUnknownError(Object.hasOwn(reply, 'error') ? Reflect.get(reply, 'error') : undefined)
      }
      if (Object.hasOwn(reply, 'value')) {
        const value: unknown = Reflect.get(reply, 'value')
        return value as T
      }
      return reply as T
    }
  }
  return reply as T
}

/**
 * Invoke an optional method on `target` preserving `this` binding, await its result, and unwrap any `{ ok, value | error }` envelope.
 * @param target - Candidate service or proxy object.
 * @param name - Optional method name to invoke.
 * @param args - Positional arguments passed to the method.
 * @returns Unwrapped return value, or `undefined` if `target` lacks a callable `name` method.
 */
export async function callOptionalMethod<T = unknown>(
  target: unknown,
  name: string,
  ...args: readonly unknown[]
): Promise<T | undefined> {
  const method = getOptionalMethod(target, name)
  if (method === undefined) return undefined
  const reply: unknown = await Promise.resolve(Reflect.apply(method, target, args))
  return unwrapDynamicReply(reply) as T | undefined
}
