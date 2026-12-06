import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { resolveAppearance, resolveAppearanceAction } from '../src/appearance.ts'

const root = resolve('synthetic-appearance-root')
const manifest = () => ({
  id: '小龙', version: 'v1',
  actions: [
    { name: '待机', file: 'webm/待机.webm', role: 'idle' },
    { name: '挥手', file: 'mov/挥手.mov', role: 'action' },
    { name: '说话', file: 'webm/说话.webm', role: 'speaking' },
  ],
})
const assets = () => ({ root, resolveFile: vi.fn((file: string) => resolve(root, file)) })

describe('current appearance video admission', () => {
  it('builds a version-bound catalog for PC2005 WebM/MOV files and preserves Chinese action names', () => {
    const result = resolveAppearance(manifest(), assets())
    expect(result.id).toBe('小龙')
    expect(result.version).toBe('v1')
    expect(result.actions).toHaveLength(3)
    expect(result.idleAction).toMatchObject({ name: '待机', role: 'idle', mediaType: 'video/webm' })
    expect(result.actions[1]).toMatchObject({ name: '挥手', mediaType: 'video/quicktime', absolutePath: resolve(root, 'mov/挥手.mov'), appearanceId: '小龙', appearanceVersion: 'v1' })
    expect(result.actions[1]?.identity).toBe(JSON.stringify(['小龙', 'v1', '挥手', 'mov/挥手.mov']))
  })

  it('defaults an omitted action role without inventing an idle or speaking capability', () => {
    const input = manifest()
    const result = resolveAppearance({ ...input, actions: [input.actions[0], { name: '挥手', file: 'wave.webm' }] }, assets())
    expect(result.actions[1]?.role).toBe('action')
    expect(result.actions.some(action => action.role === 'speaking')).toBe(false)
  })

  it.each([null, {}, { id: '', version: 'v1', actions: [] }, { ...manifest(), version: '' }, { ...manifest(), actions: [] }, { ...manifest(), actions: 'idle' }])('rejects a malformed or empty manifest: %j', (input) => {
    expect(() => resolveAppearance(input, assets())).toThrow(/manifest|id|version|actions|idle/u)
  })

  it('rejects duplicate action names and missing required idle', () => {
    const input = manifest()
    expect(() => resolveAppearance({ ...input, actions: [input.actions[0], input.actions[0]] }, assets())).toThrow(/duplicate/u)
    expect(() => resolveAppearance({ ...input, actions: [input.actions[1]] }, assets())).toThrow(/idle/u)
    expect(() => resolveAppearance({ ...input, actions: [input.actions[0], { name: '另一个待机', file: 'other.webm', role: 'idle' }] }, assets())).toThrow(/idle/u)
  })

  it('rejects unknown roles while allowing multiple action or speaking entries', () => {
    const input = manifest()
    expect(() => resolveAppearance({ ...input, actions: [...input.actions, { name: '新动作', file: 'new.webm', role: 'flying' }] }, assets())).toThrow(/role/u)
    const result = resolveAppearance({ ...input, actions: [...input.actions, { name: '说话二', file: 'talk.webm', role: 'speaking' }] }, assets())
    expect(result.actions.filter(action => action.role === 'speaking')).toHaveLength(2)
  })

  it.each(['../outside.webm', '..\\outside.webm', '/outside.webm', 'C:\\outside.webm', 'C:idle.webm', '\\\\server\\share\\idle.webm', '//server/share.webm', 'https://example.test/idle.webm', 'file:///tmp/idle.webm', '%2e%2e/idle.webm', 'a/../../idle.webm', 'webm/idle.webm?x', 'a\u0000.webm'])('rejects unsafe asset references before resolving: %s', (file) => {
    const resolver = assets()
    expect(() => resolveAppearance({ ...manifest(), actions: [{ name: '待机', file, role: 'idle' }] }, resolver)).toThrow(/path/u)
    expect(resolver.resolveFile).not.toHaveBeenCalled()
  })

  it.each(['idle.png', 'idle.json', 'idle.mp4', 'idle.live2d', 'idle.webp'])('does not advertise unsupported media: %s', (file) => {
    expect(() => resolveAppearance({ ...manifest(), actions: [{ name: '待机', file, role: 'idle' }] }, assets())).toThrow(/format/u)
  })

  it('reports missing own-pack assets without searching a main directory', () => {
    const resolver = { root, resolveFile: vi.fn(() => undefined) }
    expect(() => resolveAppearance(manifest(), resolver)).toThrow(/missing/u)
    expect(resolver.resolveFile.mock.calls).toHaveLength(1)
  })

  it('rejects a resolver that returns a file outside the approved root', () => {
    expect(() => resolveAppearance(manifest(), { root, resolveFile: () => resolve(root, '../another-form/idle.webm') })).toThrow(/root/u)
    expect(() => resolveAppearance(manifest(), { root, resolveFile: () => `${root}-other/idle.webm` })).toThrow(/root/u)
    expect(() => resolveAppearance(manifest(), { root: 'relative-root', resolveFile: () => 'idle.webm' })).toThrow(/root/u)
    expect(() => resolveAppearance(manifest(), { root, resolveFile: () => 'relative.webm' })).toThrow(/root/u)
  })

  it('does not turn I/O failures into missing files or a fallback appearance', () => {
    const failure = new Error('synthetic permission failure')
    expect(() => resolveAppearance(manifest(), { root, resolveFile: () => { throw failure } })).toThrow(failure)
  })

  it('rejects stale and other-appearance requests even if their action names match', () => {
    const old = resolveAppearance(manifest(), assets())
    const current = resolveAppearance({ ...manifest(), version: 'v2' }, assets())
    expect(resolveAppearanceAction(current, { appearanceId: '小龙', appearanceVersion: 'v2', name: '挥手' })).toEqual(current.actions[1])
    expect(current.actions[1]?.identity).not.toBe(old.actions[1]?.identity)
    expect(() => resolveAppearanceAction(current, { appearanceId: '小龙', appearanceVersion: 'v1', name: '挥手' })).toThrow(/stale/u)
    expect(() => resolveAppearanceAction(current, { appearanceId: 'another', appearanceVersion: 'v2', name: '挥手' })).toThrow(/stale/u)
    expect(() => resolveAppearanceAction(current, { appearanceId: '小龙', appearanceVersion: 'v2', name: '不存在' })).toThrow(/unknown/u)
  })

  it('does not share mutable manifest objects with the admitted catalog', () => {
    const input = manifest()
    const result = resolveAppearance(input, assets())
    input.actions[0]!.name = '被改写'
    expect(result.idleAction.name).toBe('待机')
  })
})

it('preserves event categories so task-state animation selection can find workStatus actions', () => {
  const input = manifest()
  input.actions.push({ name: '工作状态-思考', file: 'work.webm', role: 'action', pool: 'event', category: 'workStatus' } as never)
  const result = resolveAppearance(input, assets())
  expect(result.actions.find(action => action.name === '工作状态-思考')).toMatchObject({ pool: 'event', category: 'workStatus' })
})
