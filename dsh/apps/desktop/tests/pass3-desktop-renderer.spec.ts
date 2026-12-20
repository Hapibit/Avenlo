import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

interface FakeElement {
  id: string
  hidden: boolean
  disabled: boolean
  open: boolean
  value: string
  textContent: string
  dataset: Record<string, string>
  children: FakeElement[]
  listeners: Map<string, Array<(event: Record<string, unknown>) => void>>
  classList: { toggle: () => void; add: () => void; remove: () => void }
  addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => void
  setAttribute: () => void
  blur: ReturnType<typeof vi.fn>
  focus: ReturnType<typeof vi.fn>
  replaceChildren: () => void
  append: () => void
  scrollTop: number
}

function makeElement(id: string): FakeElement {
  const listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>()
  return {
    id,
    hidden: false,
    disabled: false,
    open: false,
    value: '',
    textContent: '',
    dataset: {},
    children: [],
    listeners,
    classList: { toggle: () => {}, add: () => {}, remove: () => {} },
    addEventListener: (type, listener) => {
      const list = listeners.get(type) ?? []
      list.push(listener)
      listeners.set(type, list)
    },
    setAttribute: () => {},
    blur: vi.fn(),
    focus: vi.fn(),
    replaceChildren: () => {},
    append: () => {},
    scrollTop: 0,
  }
}

function createElementStore(): (id: string) => FakeElement {
  const elements = new Map<string, FakeElement>()
  return (id: string): FakeElement => {
    let el = elements.get(id)
    if (el === undefined) {
      el = makeElement(id)
      elements.set(id, el)
    }
    return el
  }
}

describe('desktop renderer update scripts regressions', () => {
  it('mandatory-update.js does not clear in-flight busy flag when clicking later during confirmation', async () => {
    const source = readFileSync(resolve('apps/desktop/renderer/mandatory-update.js'), 'utf8')
    const get = createElementStore()
    const pendingRefresh = Promise.withResolvers<undefined>()
    const pendingLater = Promise.withResolvers<undefined>()
    const messages = new Proxy({}, { get: () => 'text' })
    let subscriber: ((view: unknown) => void) | undefined
    const baseView = {
      locale: { id: 'en', messages },
      policy: { blocking: true, checking: false },
      update: { phase: 'idle', version: '1.0.1' },
    }
    const docListeners = new Map<string, Array<(event: Record<string, unknown>) => void>>()
    const context = {
      window: {
        dshMandatoryUpdate: {
          action: vi.fn((action: string) => {
            if (action === 'refresh') return pendingRefresh.promise
            if (action === 'later') return pendingLater.promise
            return Promise.resolve()
          }),
          subscribe: (fn: (view: unknown) => void) => { subscriber = fn; return () => {} },
          status: () => Promise.resolve(baseView),
        },
        addEventListener: () => {},
      },
      document: {
        body: makeElement('body'),
        documentElement: { lang: 'en' },
        title: '',
        activeElement: null,
        getElementById: get,
        addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
          const list = docListeners.get(type) ?? []
          list.push(listener)
          docListeners.set(type, list)
        },
      },
      Promise,
    }
    vm.runInNewContext(source, context, { filename: 'mandatory-update.js' })
    await Promise.resolve()
    subscriber!(baseView)
    expect(get('refresh').disabled).toBe(false)

    // Start in-flight refresh (acquires busy = true)
    for (const fn of get('refresh').listeners.get('click') ?? []) fn({})
    expect(get('refresh').disabled).toBe(true)

    // Confirmation appears; user clicks `later` which completes before refresh finishes
    subscriber!({
      ...baseView,
      confirmation: { active: true, version: '1.0.1', revision: 1 },
    })
    for (const fn of get('later').listeners.get('click') ?? []) fn({})
    pendingLater.resolve(undefined)
    await Promise.resolve()
    await Promise.resolve()

    // Outer refresh is still in-flight, so busy must remain true and refresh stays disabled
    subscriber!(baseView)
    expect(get('refresh').disabled).toBe(true)

    pendingRefresh.resolve(undefined)
    await Promise.resolve()
    await Promise.resolve()
    expect(get('refresh').disabled).toBe(false)
  })

  it('update-dialog.js ignores close click before view loads and guards Tab with zero focusable controls', async () => {
    const source = readFileSync(resolve('apps/desktop/renderer/update-dialog.js'), 'utf8')
    const get = createElementStore()
    const docListeners = new Map<string, Array<(event: Record<string, unknown>) => void>>()
    const respond = vi.fn(() => Promise.resolve())
    const context = {
      window: {
        dshUpdateDialog: {
          respond,
          subscribe: () => () => {},
          status: () => new Promise(() => {}),
        },
        addEventListener: () => {},
      },
      document: {
        body: makeElement('body'),
        documentElement: { lang: 'en' },
        title: '',
        activeElement: null,
        getElementById: get,
        querySelector: () => makeElement('main'),
        querySelectorAll: () => [],
        addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
          const list = docListeners.get(type) ?? []
          list.push(listener)
          docListeners.set(type, list)
        },
      },
      Promise,
    }
    vm.runInNewContext(source, context, { filename: 'update-dialog.js' })

    expect(() => {
      for (const fn of get('close').listeners.get('click') ?? []) fn({})
    }).not.toThrow()
    expect(respond).not.toHaveBeenCalled()

    const preventDefault = vi.fn()
    expect(() => {
      for (const fn of docListeners.get('keydown') ?? []) fn({ key: 'Tab', shiftKey: false, preventDefault })
    }).not.toThrow()
    expect(preventDefault).not.toHaveBeenCalled()
  })
})
