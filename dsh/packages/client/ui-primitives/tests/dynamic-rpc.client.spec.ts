/** Unit tests for {@link dynamic-rpc} runtime helpers. */
import { describe, expect, it } from 'vitest'
import {
  callOptionalMethod,
  getOptionalMethod,
  isPlainRecord,
  pickDefined,
  unwrapDynamicReply,
} from '@deepseek-ai/dsh-client-ui-primitives'

describe('isPlainRecord', () => {
  it('accepts plain and null-prototype objects while rejecting primitives, arrays, and built-ins', () => {
    expect(isPlainRecord({})).toBe(true)
    expect(isPlainRecord({ a: 1 })).toBe(true)
    expect(isPlainRecord(Object.create(null))).toBe(true)

    expect(isPlainRecord(null)).toBe(false)
    expect(isPlainRecord(undefined)).toBe(false)
    expect(isPlainRecord('text')).toBe(false)
    expect(isPlainRecord(42)).toBe(false)
    expect(isPlainRecord([])).toBe(false)
    expect(isPlainRecord(new Date())).toBe(false)
    expect(isPlainRecord(new Map())).toBe(false)
    expect(isPlainRecord(new Error('x'))).toBe(false)
  })
})

describe('pickDefined', () => {
  it('strips undefined keys while keeping falsy and null values', () => {
    const result: { a: number; b?: string; c: null; d: boolean; e: string } = pickDefined({
      a: 0,
      b: undefined as string | undefined,
      c: null,
      d: false,
      e: '',
    })
    expect(result).toEqual({ a: 0, c: null, d: false, e: '' })
    expect(Object.hasOwn(result, 'b')).toBe(false)
  })
})

describe('getOptionalMethod and callOptionalMethod', () => {
  it('returns undefined when target is non-object or property is missing/non-callable', async () => {
    expect(getOptionalMethod(null, 'run')).toBeUndefined()
    expect(getOptionalMethod(undefined, 'run')).toBeUndefined()
    expect(getOptionalMethod('str', 'run')).toBeUndefined()
    expect(getOptionalMethod({ run: 'not-fn' }, 'run')).toBeUndefined()

    await expect(callOptionalMethod(null, 'run')).resolves.toBeUndefined()
    await expect(callOptionalMethod({}, 'missing')).resolves.toBeUndefined()
  })

  it('preserves this binding, supports function-targets, and unwraps sync/async replies', async () => {
    const service = {
      prefix: 'hi',
      greet(name: string) {
        return { ok: true as const, value: `${this.prefix}:${name}` }
      },
      async fail() {
        return { ok: false as const, error: new Error('rpc failed') }
      },
      direct(n: number) {
        return n * 2
      },
    }

    const fnTarget = Object.assign(() => 'base', { ping: () => 'pong' })
    expect(getOptionalMethod(fnTarget, 'ping')?.()).toBe('pong')

    await expect(callOptionalMethod<string>(service, 'greet', 'avenlo')).resolves.toBe('hi:avenlo')
    await expect(callOptionalMethod<number>(service, 'direct', 21)).resolves.toBe(42)
    await expect(callOptionalMethod(service, 'fail')).rejects.toThrow('rpc failed')
  })
})

describe('unwrapDynamicReply', () => {
  it('unwraps ok envelopes, throws normalized errors on ok=false, and passes direct values through', () => {
    const emptyReply: { readonly ok: true; readonly value: unknown } = { ok: true, value: undefined }
    expect(unwrapDynamicReply({ ok: true as const, value: { id: '1' } })).toEqual({ id: '1' })
    expect(unwrapDynamicReply(emptyReply)).toBeUndefined()
    const nonEnvelope: { readonly ok: string; readonly value: number } = { ok: 'yes', value: 123 }
    expect(unwrapDynamicReply<{ readonly ok: string; readonly value: number }>(nonEnvelope)).toEqual({ ok: 'yes', value: 123 })
    expect(unwrapDynamicReply([1, 2])).toEqual([1, 2])
    expect(unwrapDynamicReply('direct')).toBe('direct')
    expect(unwrapDynamicReply(null)).toBeNull()

    const realErr = new Error('boom')
    expect(() => unwrapDynamicReply({ ok: false as const, error: realErr })).toThrow(realErr)
    expect(() => unwrapDynamicReply({ ok: false as const, error: 'bad input' })).toThrow('bad input')
    expect(() => unwrapDynamicReply({ ok: false as const, error: { message: 'structured fail' } })).toThrow('structured fail')
    expect(() => unwrapDynamicReply({ ok: false as const, error: '' })).toThrow('Remote request failed')
    expect(() => unwrapDynamicReply({ ok: false as const, error: undefined })).toThrow('Remote request failed')

    // Domain objects with `ok: true` and no own `value` pass through intact.
    expect(unwrapDynamicReply({ ok: true, count: 5 })).toEqual({ ok: true, count: 5 })

    // Inherited prototype `ok` / `error` properties are ignored.
    const inheritedFail: unknown = Object.create({ ok: false, error: 'inherited_fail' })
    expect(unwrapDynamicReply(inheritedFail)).toBe(inheritedFail)
    const ownFalseInheritedError: unknown = Object.assign(Object.create({ error: 'proto_err' }), { ok: false })
    expect(() => unwrapDynamicReply(ownFalseInheritedError)).toThrow('Remote request failed')
  })
})
