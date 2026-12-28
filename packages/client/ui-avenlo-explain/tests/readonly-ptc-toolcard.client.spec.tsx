// @vitest-environment jsdom
import { useState } from 'react'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as explainUi from '../src/client/index.ts'
import {
  en,
  EXPLAIN_WIDGET_TOOL_NAME,
  READONLY_PTC_TOOL_NAME,
  ReadonlyPtcToolCard,
  zh,
  type ExplainUiKey,
  type ReadonlyPtcToolCardProps,
} from '../src/client/index.ts'
import { ExplainToolRow } from '../src/client/ExplainToolRow.tsx'

function makeTranslator(dict: Readonly<Record<ExplainUiKey, string>>): ReadonlyPtcToolCardProps['t'] {
  return ((key: ExplainUiKey, params?: Record<string, string | number>) => {
    let text = dict[key]
    if (params !== undefined) {
      for (const [paramKey, paramValue] of Object.entries(params)) {
        text = text.replaceAll(`{${paramKey}}`, String(paramValue))
      }
    }
    return text
  }) as ReadonlyPtcToolCardProps['t']
}

const tZh = makeTranslator(zh)
const tEn = makeTranslator(en)

function unboundHook(): never {
  throw new Error('Unexpected slot hook call in unit test')
}

const baseStandardProps: GlobalStandardProps & SessionStandardProps = {
  sessionId: SessionId('sess-ptc-test'),
  useSession: unboundHook,
  useProjection: () => undefined,
  useAccess: () => true,
  useChat: unboundHook,
  useTrajectory: unboundHook,
  useConversation: unboundHook,
  useInput: unboundHook,
  inputActions: {} as SessionStandardProps['inputActions'],
} as never

const loadImageStub = Object.assign(async () => '', {})

function makeArgs(values: Readonly<Record<string, string | undefined>>): ReadonlyPtcToolCardProps['block']['args'] {
  const entries = Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined)
  return entries.length === 0 ? PartialArguments.EMPTY : PartialArguments.fromObject(Object.fromEntries(entries))
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

type HarnessProps = DistributiveOmit<
  ReadonlyPtcToolCardProps,
  keyof GlobalStandardProps | keyof SessionStandardProps | 'useDisclosure' | 'openFile' | 'loadImage'
> & { readonly initialOpen?: boolean }

function Harness(props: HarnessProps) {
  const { initialOpen = false, ...rest } = props
  const useDisclosure = () => {
    const [expanded, setExpanded] = useState(initialOpen)
    return { expanded, setExpanded, toggle: () => { setExpanded(prev => !prev) } }
  }
  const merged = {
    ...baseStandardProps,
    ...rest,
    useDisclosure,
    openFile: () => {},
    loadImage: loadImageStub,
  } as ReadonlyPtcToolCardProps
  return <ReadonlyPtcToolCard {...merged} />
}

describe('ReadonlyPtcToolCard (avenlo_readonly_ptc)', () => {
  afterEach(() => {
    cleanup()
  })

  it('registers avenlo_readonly_ptc alongside avenlo_explain_widget on tool.call.toolview and disposes cleanly', async () => {
    const ctx = new Context()
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('uiConversation', { events: { register: () => () => {} } } as never)
    await ctx.plugin(SlotRegistry)
    ctx.slots.register(
      {
        name: 'root',
        children: {
          'conversation.chat.node': { kind: 'keyed', scope: 'session' },
          'tool.call.toolview': { kind: 'keyed', scope: 'session' },
        },
      } as never,
      () => null,
    )

    try {
      const fiber = await ctx.plugin(explainUi)
      const entries = ctx.slots.entriesOfSlot('tool.call.toolview')
      expect(entries.some(entry => entry.options.key === EXPLAIN_WIDGET_TOOL_NAME && entry.component === ExplainToolRow)).toBe(true)
      expect(entries.some(entry => entry.options.key === READONLY_PTC_TOOL_NAME && entry.component === ReadonlyPtcToolCard)).toBe(true)
      await fiber.dispose()
      expect(ctx.slots.entriesOfSlot('tool.call.toolview')).toHaveLength(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('renders purpose, sub-call count pill, Shiki JS CodeBlock, and clean stdout without raw JSON dumps', () => {
    const scriptCode = 'const files = await tools.glob({ pattern: "*.ts" })\nreturn files.length'
    const inspect = vi.fn()
    const rawArgs = JSON.stringify({ purpose: '统计源码文件数量', code: scriptCode })

    const view = render(
      <Harness
        callId="call-ptc-1"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(10),
          time: 1000,
          callId: 'call-ptc-1',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({}),
          call: { name: READONLY_PTC_TOOL_NAME, argsRaw: rawArgs },
          callTime: 900,
          content: [{ type: 'text', text: 'Found 42 TypeScript files' }],
          isError: false,
          meta: { ok: true, toolCalls: 3, truncated: false },
          subCalls: [],
        }}
        inspect={inspect}
        t={tZh}
      />,
    )

    // Collapsed view: purpose + sub-call count pill + inspect button, code/output hidden.
    expect(view.container.textContent).toContain('只读脚本')
    expect(view.container.textContent).toContain('统计源码文件数量')
    expect(view.container.textContent).toContain('3 次只读调用')
    expect(screen.queryByText('Found 42 TypeScript files')).toBeNull()
    expect(view.container.textContent).not.toContain('{"purpose"')

    fireEvent.click(screen.getByRole('button', { name: zh.inspectCall }))
    expect(inspect).toHaveBeenCalledOnce()

    // Expand via disclosure row -> shows formatted CodeBlock and clean stdout.
    const row = view.container.querySelector('[data-disclosure-row]')
    if (row === null) throw new Error('expected disclosure row')
    fireEvent.click(row)

    expect(screen.getByRole('button', { name: zh.ptcCopyCode })).toBeDefined()
    expect(view.container.textContent).toContain('const files = await tools.glob')
    expect(view.container.textContent).toContain('输出结果')
    expect(view.container.textContent).toContain('Found 42 TypeScript files')
    expect(view.container.textContent).not.toContain('\\n')
  })

  it('uses localized fallback purpose when omitted and renders EN sub-call counts cleanly', () => {
    const view = render(
      <Harness
        callId="call-ptc-en"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(12),
          time: 2000,
          callId: 'call-ptc-en',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ code: 'return 1 + 1' }),
          call: { name: READONLY_PTC_TOOL_NAME, argsRaw: JSON.stringify({ code: 'return 1 + 1' }) },
          callTime: 1900,
          content: [{ type: 'text', text: JSON.stringify({ ok: true, toolCalls: 4, output: '2' }) }],
          isError: false,
          subCalls: [],
        }}
        t={tEn}
        initialOpen
      />,
    )

    expect(view.container.textContent).toContain('Read-only script')
    expect(view.container.textContent).toContain('Read-only script analysis')
    expect(view.container.textContent).toContain('4 read-only calls')
    expect(view.container.textContent).toContain('Output')
    expect(view.container.textContent).toContain('2')
    expect(view.container.textContent).not.toContain('"toolCalls"')
  })

  it('handles preparing (streaming partial purpose/code), running, error, and stopped states', () => {
    const { rerender, container } = render(
      <Harness
        callId="call-ptc-life"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="preparing"
        block={{
          phase: 'preparing',
          callId: 'call-ptc-life',
          name: READONLY_PTC_TOOL_NAME,
          turn: 1,
          step: 1,
          time: 100,
          subCalls: [],
          args: makeArgs({ purpose: '交叉检查配置', code: 'const cfg = await tools.read(' }),
        }}
        t={tZh}
        initialOpen
      />,
    )
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_readonly_ptc"]')?.getAttribute('data-status')).toBe('preparing')
    expect(container.textContent).toContain('交叉检查配置')
    expect(container.textContent).toContain('const cfg = await tools.read(')
    expect(container.textContent).toContain('准备中')

    rerender(
      <Harness
        callId="call-ptc-life"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="start"
        block={{
          phase: 'start',
          callId: 'call-ptc-life',
          name: READONLY_PTC_TOOL_NAME,
          turn: 1,
          step: 1,
          time: 200,
          subCalls: [],
          args: makeArgs({}),
          argsRaw: JSON.stringify({ purpose: '交叉检查配置', code: 'return await tools.read({ path: "a.ts" })' }),
        }}
        t={tZh}
        initialOpen
      />,
    )
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_readonly_ptc"]')?.getAttribute('data-status')).toBe('running')
    expect(container.textContent).toContain('执行中')

    rerender(
      <Harness
        callId="call-ptc-life"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(20),
          time: 300,
          callId: 'call-ptc-life',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ purpose: '交叉检查配置', code: 'throw new Error("boom")' }),
          call: null,
          callTime: 200,
          content: [{ type: 'text', text: 'avenlo_readonly_ptc 执行失败 (runtime): boom' }],
          isError: true,
          subCalls: [],
        }}
        t={tZh}
        initialOpen
      />,
    )
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_readonly_ptc"]')?.getAttribute('data-status')).toBe('error')
    expect(screen.getByRole('alert').textContent).toContain('boom')

    rerender(
      <Harness
        callId="call-ptc-life"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(21),
          time: 400,
          callId: 'call-ptc-life',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ purpose: 'Cross-check config', code: 'await tools.read({ path: "a.ts" })' }),
          call: null,
          callTime: 200,
          content: [],
          isError: true,
          error: { name: 'AbortError', code: 'interrupted' },
          subCalls: [],
        }}
        t={tEn}
        initialOpen
      />,
    )
    expect(container.querySelector('[data-avenlo-tool-card="avenlo_readonly_ptc"]')?.getAttribute('data-status')).toBe('stopped')
    expect(container.textContent).toContain('Interrupted')
  })

  it('guards JSON error objects lacking error/message and malformed JSON/array payloads', () => {
    const { rerender } = render(
      <Harness
        callId="call-ptc-err-json"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(30),
          time: 1000,
          callId: 'call-ptc-err-json',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ purpose: 'Inspect payload', code: 'return 1' }),
          call: null,
          callTime: 900,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'E_INTERNAL', detail: 'raw-secret' }) }],
          isError: true,
          subCalls: [],
        }}
        t={tZh}
        initialOpen
      />,
    )
    expect(screen.getByRole('alert').textContent).toBe(zh.unknownFailure)
    expect(screen.getByRole('alert').textContent).not.toContain('E_INTERNAL')

    rerender(
      <Harness
        callId="call-ptc-err-broken"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(31),
          time: 1100,
          callId: 'call-ptc-err-broken',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ purpose: 'Malformed object', code: 'return 1' }),
          call: null,
          callTime: 1000,
          content: [{ type: 'text', text: '{broken' }],
          isError: true,
          error: { name: 'ToolError', code: 'TOOL_ERR', reason: '{broken' },
          subCalls: [],
        }}
        t={tEn}
        initialOpen
      />,
    )
    expect(screen.getByRole('alert').textContent).toBe(en.unknownFailure)
    expect(screen.getByRole('alert').textContent).not.toContain('{broken')

    rerender(
      <Harness
        callId="call-ptc-err-array"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(32),
          time: 1200,
          callId: 'call-ptc-err-array',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ purpose: 'Array error', code: 'return 1' }),
          call: null,
          callTime: 1100,
          content: [{ type: 'text', text: '[1,2]' }],
          isError: true,
          subCalls: [],
        }}
        t={tZh}
        initialOpen
      />,
    )
    expect(screen.getByRole('alert').textContent).toBe(zh.unknownFailure)
    expect(screen.getByRole('alert').textContent).not.toContain('[1,2]')
  })

  it('strips UUIDs and 64-char hex hashes from error messages and falls back when empty', () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000'
    const hex64 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'

    const { rerender } = render(
      <Harness
        callId="call-ptc-err-redact"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(33),
          time: 1300,
          callId: 'call-ptc-err-redact',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ purpose: 'Redact tokens', code: 'return 1' }),
          call: null,
          callTime: 1200,
          content: [{ type: 'text', text: `Request ${uuid} failed for digest ${hex64} in sandbox` }],
          isError: true,
          subCalls: [],
        }}
        t={tEn}
        initialOpen
      />,
    )
    const alertText = screen.getByRole('alert').textContent
    expect(alertText).toBe('Request failed for digest in sandbox')
    expect(alertText).not.toContain(uuid)
    expect(alertText).not.toContain(hex64)

    rerender(
      <Harness
        callId="call-ptc-err-only-tokens"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(34),
          time: 1400,
          callId: 'call-ptc-err-only-tokens',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ purpose: 'Only tokens', code: 'return 1' }),
          call: null,
          callTime: 1300,
          content: [{ type: 'text', text: JSON.stringify({ error: `${uuid} ${hex64}` }) }],
          isError: true,
          subCalls: [],
        }}
        t={tZh}
        initialOpen
      />,
    )
    expect(screen.getByRole('alert').textContent).toBe(zh.unknownFailure)
  })

  it('suppresses the host empty sentinel so no output section is rendered', () => {
    const view = render(
      <Harness
        callId="call-ptc-empty-sentinel"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(35),
          time: 1500,
          callId: 'call-ptc-empty-sentinel',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ purpose: '无输出脚本', code: 'await tools.glob({ pattern: "*.ts" })' }),
          call: null,
          callTime: 1400,
          content: [{ type: 'text', text: '(avenlo_readonly_ptc 执行完成，无输出)' }],
          isError: false,
          meta: { ok: true, toolCalls: 2, truncated: false },
          subCalls: [],
        }}
        t={tZh}
        initialOpen
      />,
    )
    expect(view.container.querySelector('[data-avenlo-tool-card="avenlo_readonly_ptc"]')?.getAttribute('data-status')).toBe('done')
    expect(view.container.textContent).toContain('2 次只读调用')
    expect(view.container.textContent).not.toContain('(avenlo_readonly_ptc 执行完成，无输出)')
    expect(view.container.textContent).not.toContain(zh.ptcOutputLabel)
  })

  it('preserves bare JSON objects, arrays, and primitives produced by formatRunOutput with presentationMeta', () => {
    const bareObjectText = JSON.stringify({ count: 42, files: [] }, null, 2)
    const { rerender, container } = render(
      <Harness
        callId="call-ptc-bare-obj"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(40),
          time: 1600,
          callId: 'call-ptc-bare-obj',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ purpose: '统计文件', code: 'return { count: 42, files: [] }' }),
          call: null,
          callTime: 1500,
          content: [{ type: 'text', text: bareObjectText }],
          isError: false,
          meta: { toolCalls: 2, truncated: false, sandbox: { mode: 'read-only', denied: false, enforcement: 'full' } },
          subCalls: [],
        }}
        t={tZh}
        initialOpen
      />,
    )
    expect(container.textContent).toContain('2 次只读调用')
    expect(container.textContent).toContain(zh.ptcOutputLabel)
    expect(container.textContent).toContain('"count": 42')
    expect(container.textContent).toContain('"files": []')

    const okWithBusinessText = JSON.stringify({ ok: true, count: 7 }, null, 2)
    rerender(
      <Harness
        callId="call-ptc-ok-business"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(41),
          time: 1610,
          callId: 'call-ptc-ok-business',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ purpose: '业务对象含 ok', code: 'return { ok: true, count: 7 }' }),
          call: null,
          callTime: 1510,
          content: [{ type: 'text', text: okWithBusinessText }],
          isError: false,
          meta: { toolCalls: 1, truncated: true, sandbox: { mode: 'read-only', denied: true, enforcement: 'full' } },
          subCalls: [],
        }}
        t={tZh}
        initialOpen
      />,
    )
    expect(container.textContent).toContain('"count": 7')
    expect(container.textContent).toContain(zh.ptcTruncatedHint)
    expect(container.textContent).toContain(zh.ptcSandboxDenied)

    const okFalseText = JSON.stringify({ ok: false }, null, 2)
    rerender(
      <Harness
        callId="call-ptc-ok-false"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(42),
          time: 1620,
          callId: 'call-ptc-ok-false',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ purpose: '布尔检查', code: 'return { ok: false }' }),
          call: null,
          callTime: 1520,
          content: [{ type: 'text', text: okFalseText }],
          isError: false,
          meta: { toolCalls: 1, truncated: false },
          subCalls: [],
        }}
        t={tEn}
        initialOpen
      />,
    )
    expect(container.textContent).toContain('"ok": false')

    const bareArrayText = JSON.stringify([{ path: 'a.ts' }, { path: 'b.ts' }], null, 2)
    rerender(
      <Harness
        callId="call-ptc-bare-array"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(43),
          time: 1630,
          callId: 'call-ptc-bare-array',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ purpose: '返回数组', code: 'return [{ path: "a.ts" }, { path: "b.ts" }]' }),
          call: null,
          callTime: 1530,
          content: [{ type: 'text', text: bareArrayText }],
          isError: false,
          meta: { toolCalls: 3, truncated: false },
          subCalls: [],
        }}
        t={tEn}
        initialOpen
      />,
    )
    expect(container.textContent).toContain('"path": "a.ts"')
    expect(container.textContent).toContain('"path": "b.ts"')

    for (const primitive of ['42', 'true', 'null', 'plain summary'] as const) {
      rerender(
        <Harness
          callId={`call-ptc-prim-${primitive}`}
          toolName={READONLY_PTC_TOOL_NAME}
          phase="result"
          block={{
            kind: 'tool-result',
            seq: SessionSeq(44),
            time: 1640,
            callId: `call-ptc-prim-${primitive}`,
            name: READONLY_PTC_TOOL_NAME,
            args: makeArgs({ purpose: '基本类型', code: `return ${primitive}` }),
            call: null,
            callTime: 1540,
            content: [{ type: 'text', text: primitive }],
            isError: false,
            meta: { toolCalls: 1, truncated: false },
            subCalls: [],
          }}
          t={tEn}
          initialOpen
        />,
      )
      expect(container.textContent).toContain(en.ptcOutputLabel)
      expect(container.textContent).toContain(primitive)
    }

    // Control-only { ok: true } envelope without business fields stays hidden.
    rerender(
      <Harness
        callId="call-ptc-control-only"
        toolName={READONLY_PTC_TOOL_NAME}
        phase="result"
        block={{
          kind: 'tool-result',
          seq: SessionSeq(45),
          time: 1650,
          callId: 'call-ptc-control-only',
          name: READONLY_PTC_TOOL_NAME,
          args: makeArgs({ purpose: '控制壳', code: 'return' }),
          call: null,
          callTime: 1550,
          content: [{ type: 'text', text: JSON.stringify({ ok: true, toolCalls: 2, truncated: false }) }],
          isError: false,
          subCalls: [],
        }}
        t={tZh}
        initialOpen
      />,
    )
    expect(container.textContent).toContain('2 次只读调用')
    expect(container.textContent).not.toContain('"ok": true')
    expect(container.textContent).not.toContain(zh.ptcOutputLabel)
  })
})
