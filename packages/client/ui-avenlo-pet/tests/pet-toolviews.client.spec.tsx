// @vitest-environment jsdom
import { useState } from 'react'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { en, NS, zh, type PetKey } from '../src/client/locales.ts'
import {
  PET_TOOLVIEW_NAMES,
  PetToolViewCard,
  registerPetToolViews,
  type PetToolViewCardProps,
} from '../src/client/pet-toolviews.tsx'

function makeTranslator(dict: Readonly<Record<PetKey, string>>): TranslateNS<typeof NS> {
  return ((key: PetKey, params?: Record<string, string | number>) => {
    let text = dict[key]
    if (params !== undefined) {
      for (const [paramKey, paramValue] of Object.entries(params)) {
        text = text.replaceAll(`{${paramKey}}`, String(paramValue))
      }
    }
    return text
  }) as TranslateNS<typeof NS>
}

const tZh = makeTranslator(zh)
const tEn = makeTranslator(en)

function Harness(
  props: Omit<PetToolViewCardProps, 'useDisclosure'> & { readonly initialOpen?: boolean },
) {
  const { initialOpen = false, ...rest } = props
  const useDisclosure = () => {
    const [expanded, setExpanded] = useState(initialOpen)
    return { expanded, toggle: () => { setExpanded(prev => !prev) } }
  }
  return <PetToolViewCard {...rest} useDisclosure={useDisclosure} />
}

function makeArgsReader(values: Readonly<Record<string, string | undefined>>) {
  return {
    text: (key: string) => values[key],
  }
}

describe('pet-toolviews', () => {
  afterEach(() => {
    cleanup()
  })

  it('registers all 5 avenlo_pet_* wire names on tool.call.toolview and cleans up on dispose', async () => {
    const ctx = new Context()
    ctx.provide('locale', new LocaleRuntime(ctx))
    await ctx.plugin(SlotRegistry)
    ctx.slots.register(
      {
        name: 'root',
        children: {
          'tool.call.toolview': { kind: 'keyed', scope: 'session' },
        },
      } as never,
      () => null,
    )

    try {
      const fiber = ctx.plugin({
        name: 'test-pet-toolviews',
        inject: ['slots'],
        apply: (child) => { registerPetToolViews(child) },
      })
      await fiber
      const entries = ctx.slots.entriesOfSlot('tool.call.toolview')
      const registeredKeys = entries
        .filter(entry => entry.component === PetToolViewCard)
        .map(entry => entry.options.key)
      expect(registeredKeys).toEqual([...PET_TOOLVIEW_NAMES])
      for (const entry of entries) {
        if (entry.component === PetToolViewCard) {
          expect(entry.locale).toBe(NS)
        }
      }
      await fiber.dispose()
      const remaining = ctx.slots.entriesOfSlot('tool.call.toolview')
        .filter(entry => entry.component === PetToolViewCard)
      expect(remaining).toHaveLength(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('renders avenlo_pet_get cleanly in ZH/EN and strictly strips petId, revision, and raw JSON', () => {
    const payload = {
      petId: 'pet-secret-9981',
      revision: 42,
      enabled: true,
      boundSessionId: 'sess-internal-xyz',
      profile: { name: '大肥鱼' },
      appearance: {
        id: 'builtin',
        version: 'v9.8.7',
        revision: 77,
        actions: [{ name: 'wave', role: 'action' }, { name: 'idle', role: 'idle' }],
      },
      growth: {
        enabled: true,
        currentStageId: 'stage-secret-2',
        stages: [
          { id: 'stage-secret-1', label: '幼鱼期', appearanceId: 'a1', appearanceVersion: '1' },
          { id: 'stage-secret-2', label: '元气成长期', appearanceId: 'a2', appearanceVersion: '2' },
        ],
      },
      renderer: { generation: 5, ready: true },
    }

    const inspect = vi.fn()
    const view = render(
      <Harness
        callId="call-get-1"
        toolName="avenlo_pet_get"
        phase="result"
        block={{
          kind: 'tool-result',
          name: 'avenlo_pet_get',
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          isError: false,
        }}
        inspect={inspect}
        t={tZh}
        initialOpen
      />,
    )

    const text = view.container.textContent ?? ''
    expect(text).toContain('查看桌宠信息')
    expect(text).toContain('大肥鱼')
    expect(text).toContain('元气成长期')
    expect(text).toContain('内置形象 · 2 个动作')
    expect(text).toContain('桌宠已就绪')
    expect(text).not.toContain('pet-secret-9981')
    expect(text).not.toContain('stage-secret-2')
    expect(text).not.toContain('sess-internal-xyz')
    expect(text).not.toContain('77')
    expect(text).not.toContain('42')
    expect(text).not.toContain('"petId"')

    fireEvent.click(screen.getByRole('button', { name: zh.petToolInspect }))
    expect(inspect).toHaveBeenCalledOnce()

    cleanup()
    const enView = render(
      <Harness
        callId="call-get-2"
        toolName="avenlo_pet_get"
        phase="result"
        block={{
          kind: 'tool-result',
          name: 'avenlo_pet_get',
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          isError: false,
        }}
        t={tEn}
        initialOpen
      />,
    )
    expect(enView.container.textContent).toContain('Pet info')
    expect(enView.container.textContent).toContain('Built-in · 2 actions')
    expect(enView.container.textContent).toContain('Pet is ready')
  })

  it('renders avenlo_pet_catalog grouped by category and strips scheduler/weight/movement params', () => {
    const catalogPayload = {
      petId: 'pet-catalog-01',
      id: 'dafeiyu',
      version: '3.2.1',
      revision: 19,
      actions: [
        { name: 'wave', role: 'action', pool: 'category', category: '打招呼', weight: 95, noMirror: true },
        { name: 'bow', role: 'action', pool: 'category', category: '打招呼', weight: 40 },
        { name: 'nap', role: 'action', pool: 'sleep', sleepPhase: 'loop', weight: 15 },
        { name: 'walk_left', role: 'action', pool: 'move', movement: { minDist: 120, maxDist: 480 } },
      ],
      scheduler: { top: { idle: 50, turn: 10, move: 40 }, categories: { dance: 88 }, action: 80 },
    }

    const view = render(
      <Harness
        callId="call-cat-1"
        toolName="avenlo_pet_catalog"
        phase="result"
        block={{
          kind: 'tool-result',
          name: 'avenlo_pet_catalog',
          content: [{ type: 'text', text: JSON.stringify(catalogPayload) }],
          isError: false,
        }}
        t={tZh}
        initialOpen
      />,
    )

    const text = view.container.textContent ?? ''
    expect(text).toContain('4 个可用动作')
    expect(text).toContain('打招呼')
    expect(text).toContain('wave · bow')
    expect(text).toContain('睡眠动作')
    expect(text).toContain('nap')
    expect(text).toContain('移动动作')
    expect(text).toContain('walk_left')
    expect(text).not.toContain('scheduler')
    expect(text).not.toContain('weight')
    expect(text).not.toContain('minDist')
    expect(text).not.toContain('480')
    expect(text).not.toContain('pet-catalog-01')
    expect(text).not.toContain('sleepPhase')
  })

  it('deduplicates repeated action names within a catalog group so summary matches sum of group counts', () => {
    const catalogPayload = {
      actions: [
        { name: 'wave', pool: 'category', category: '打招呼' },
        { name: 'wave', pool: 'category', category: '打招呼' },
        { name: ' wave ', pool: 'category', category: '打招呼' },
        { name: 'bow', pool: 'category', category: '打招呼' },
        { name: 'nap', pool: 'sleep' },
      ],
    }

    const view = render(
      <Harness
        callId="call-cat-dedup-1"
        toolName="avenlo_pet_catalog"
        phase="result"
        block={{
          kind: 'tool-result',
          name: 'avenlo_pet_catalog',
          content: [{ type: 'text', text: JSON.stringify(catalogPayload) }],
          isError: false,
        }}
        t={tZh}
        initialOpen
      />,
    )

    const text = view.container.textContent ?? ''
    expect(text).toContain('3 个可用动作')
    expect(text).not.toContain('5 个可用动作')
    expect(text).toContain('打招呼')
    expect(text).toContain('2 个')
    expect(text).toContain('wave · bow')
    expect(text).toContain('睡眠动作')
    expect(text).toContain('1 个')
    expect(text).toContain('nap')
  })

  it('renders avenlo_pet_action in ZH/EN with delivery status and strips appearance_revision, pet_id, commandId', () => {
    const record = {
      petId: 'pet-id-hidden-7',
      sessionId: 'sess-hidden-7',
      playbackId: 'pb-hidden-7',
      commandId: 'cmd-hidden-999',
      appearanceRevision: 88,
      rendererGeneration: 3,
      name: 'wave',
      status: 'ended',
      rendererTerminalReported: true,
    }

    const view = render(
      <Harness
        callId="call-act-1"
        toolName="avenlo_pet_action"
        phase="result"
        block={{
          kind: 'tool-result',
          name: 'avenlo_pet_action',
          args: makeArgsReader({ name: 'wave', appearance_revision: '88', pet_id: 'pet-id-hidden-7' }),
          call: {
            name: 'avenlo_pet_action',
            argsRaw: JSON.stringify({ name: 'wave', appearance_revision: 88, pet_id: 'pet-id-hidden-7' }),
          },
          content: [{ type: 'text', text: JSON.stringify(record) }],
          isError: false,
        }}
        t={tZh}
        initialOpen
      />,
    )

    const text = view.container.textContent ?? ''
    expect(text).toContain('播放桌宠动作 · wave')
    expect(text).toContain('已播放')
    expect(text).not.toContain('cmd-hidden-999')
    expect(text).not.toContain('pet-id-hidden-7')
    expect(text).not.toContain('88')
    expect(text).not.toContain('appearance_revision')
    expect(text).not.toContain('pb-hidden-7')

    cleanup()
    const failedView = render(
      <Harness
        callId="call-act-2"
        toolName="avenlo_pet_action"
        phase="result"
        block={{
          kind: 'tool-result',
          name: 'avenlo_pet_action',
          args: makeArgsReader({ name: 'dance' }),
          content: [{ type: 'text', text: JSON.stringify({ ...record, name: 'dance', status: 'failed', reason: 'clip missing' }) }],
          isError: false,
        }}
        t={tEn}
        initialOpen
      />,
    )
    expect(failedView.container.textContent).toContain('Pet action · dance')
    expect(failedView.container.textContent).toContain('Failed')
    expect(screen.getByRole('alert').textContent).toBe('clip missing')
  })

  it('renders avenlo_pet_stop as a clean 1-line receipt in ZH/EN without leaking internal IDs', () => {
    const view = render(
      <Harness
        callId="call-stop-1"
        toolName="avenlo_pet_stop"
        phase="result"
        block={{
          kind: 'tool-result',
          name: 'avenlo_pet_stop',
          content: [{
            type: 'text',
            text: JSON.stringify({
              petId: 'pet-stop-9',
              commandId: 'cmd-stop-9',
              name: 'dance',
              status: 'playing',
              cancelReason: 'user-stop',
            }),
          }],
          isError: false,
        }}
        t={tZh}
      />,
    )
    const text = view.container.textContent ?? ''
    expect(text).toContain('请求停止桌宠动作')
    expect(text).toContain('dance')
    expect(text).toContain('已请求')
    expect(text).not.toContain('pet-stop-9')
    expect(text).not.toContain('cmd-stop-9')

    cleanup()
    const idleEn = render(
      <Harness
        callId="call-stop-2"
        toolName="avenlo_pet_stop"
        phase="result"
        block={{
          kind: 'tool-result',
          name: 'avenlo_pet_stop',
          content: [{ type: 'text', text: 'null' }],
          isError: false,
        }}
        t={tEn}
      />,
    )
    expect(idleEn.container.textContent).toContain('Stop pet action')
    expect(idleEn.container.textContent).toContain('No active action')
    expect(idleEn.container.textContent).toContain('Requested')
  })

  it('renders avenlo_pet_grow transition summary and strips target_stage_id, event_id, expected_revision, and raw view JSON', () => {
    const growPayload = {
      petId: 'pet-grow-01',
      revision: 12,
      profile: { name: '小锦鲤' },
      growth: {
        enabled: true,
        currentStageId: 'stage-id-golden-3',
        stages: [
          { id: 'stage-id-egg-1', label: '鱼卵期', appearanceId: 'app-1', appearanceVersion: '1.0' },
          { id: 'stage-id-golden-3', label: '锦鲤成体', appearanceId: 'app-3', appearanceVersion: '3.0' },
        ],
      },
      pendingAppearance: null,
    }

    const view = render(
      <Harness
        callId="call-grow-1"
        toolName="avenlo_pet_grow"
        phase="result"
        block={{
          kind: 'tool-result',
          name: 'avenlo_pet_grow',
          args: makeArgsReader({
            target_stage_id: 'stage-id-golden-3',
            event_id: 'grow-evt-2026-99',
            expected_revision: '11',
          }),
          content: [{ type: 'text', text: JSON.stringify(growPayload) }],
          isError: false,
        }}
        t={tZh}
        initialOpen
      />,
    )

    const text = view.container.textContent ?? ''
    expect(text).toContain('更新桌宠成长')
    expect(text).toContain('切换至 锦鲤成体')
    expect(text).toContain('小锦鲤')
    expect(text).toContain('已应用')
    expect(text).not.toContain('stage-id-golden-3')
    expect(text).not.toContain('grow-evt-2026-99')
    expect(text).not.toContain('expected_revision')
    expect(text).not.toContain('pet-grow-01')
    expect(text).not.toContain('app-3')
    expect(text).not.toContain('"growth"')
  })

  it('handles preparing, start, error, and stopped lifecycle states and toggles disclosure via useDisclosure', () => {
    const { rerender, container } = render(
      <Harness
        callId="call-life-1"
        toolName="avenlo_pet_action"
        phase="preparing"
        block={{ phase: 'preparing', name: 'avenlo_pet_action', args: makeArgsReader({ name: 'jump' }) }}
        t={tZh}
      />,
    )
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_pet_action"]')?.getAttribute('data-status')).toBe('preparing')
    expect(container.textContent).toContain('播放桌宠动作 · jump')
    expect(container.textContent).toContain('准备中')

    rerender(
      <Harness
        callId="call-life-1"
        toolName="avenlo_pet_action"
        phase="start"
        block={{ phase: 'start', name: 'avenlo_pet_action', argsRaw: '{"name":"jump","appearance_revision":9}' }}
        t={tZh}
      />,
    )
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_pet_action"]')?.getAttribute('data-status')).toBe('running')
    expect(container.textContent).toContain('执行中')

    rerender(
      <Harness
        callId="call-life-1"
        toolName="avenlo_pet_action"
        phase="result"
        block={{
          kind: 'tool-result',
          name: 'avenlo_pet_action',
          content: [{ type: 'text', text: 'pet: 桌宠暂未就绪' }],
          isError: true,
        }}
        t={tZh}
      />,
    )
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_pet_action"]')?.getAttribute('data-status')).toBe('error')
    expect(screen.queryByRole('alert')).toBeNull()
    const row = container.querySelector('[data-disclosure-row]')
    if (row === null) throw new Error('expected disclosure row')
    fireEvent.click(row)
    expect(screen.getByRole('alert').textContent).toBe('pet: 桌宠暂未就绪')

    rerender(
      <Harness
        callId="call-life-1"
        toolName="avenlo_pet_action"
        phase="result"
        block={{
          kind: 'tool-result',
          name: 'avenlo_pet_action',
          content: [],
          isError: true,
          error: { name: 'AbortError', code: 'interrupted' },
        }}
        t={tEn}
      />,
    )
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_pet_action"]')?.getAttribute('data-status')).toBe('stopped')
    expect(container.textContent).toContain('Interrupted')
  })
})
