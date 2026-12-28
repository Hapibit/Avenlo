// @vitest-environment jsdom
import { useState } from 'react'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  en,
  READONLY_PTC_TOOL_NAME,
  ReadonlyPtcToolCard,
  zh,
  type ExplainUiKey,
  type ReadonlyPtcToolCardProps,
} from '../src/client/index.ts'

function unusedGlobalSlotHook(): never {
  throw new Error('Unexpected global slot hook call in ReadonlyPtcToolCard test')
}

function makeGlobalStandardProps(): GlobalStandardProps {
  const stubs = {
    usePanelInfo: unusedGlobalSlotHook,
    useRemoteAccess: unusedGlobalSlotHook,
    useSessions: unusedGlobalSlotHook,
    useSessionStatus: unusedGlobalSlotHook,
    useSessionRetainInfo: unusedGlobalSlotHook,
    useSessionAccess: unusedGlobalSlotHook,
    useWorkspaces: unusedGlobalSlotHook,
    useWorkspaceAccess: unusedGlobalSlotHook,
    useResource: unusedGlobalSlotHook,
    useContextMenu: unusedGlobalSlotHook,
    useMediaQuery: unusedGlobalSlotHook,
    useMobile: unusedGlobalSlotHook,
    useDocumentPortal: unusedGlobalSlotHook,
    useDocumentViewport: unusedGlobalSlotHook,
    useTheme: unusedGlobalSlotHook,
  }
  return stubs
}

const globalStandardProps = makeGlobalStandardProps()

function makeT(dict: Readonly<Record<ExplainUiKey, string>>): ReadonlyPtcToolCardProps['t'] {
  const messages: ReadonlyMap<string, string> = new Map(Object.entries(dict))
  return (key, params) => {
    let text = messages.get(key) ?? key
    if (params !== undefined) {
      for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
    }
    return text
  }
}

function Harness(props: {
  readonly meta: Record<string, unknown>
  readonly text: string
  readonly t: ReadonlyPtcToolCardProps['t']
}) {
  const [expanded, setExpanded] = useState(true)
  return (
    <ReadonlyPtcToolCard
      {...globalStandardProps}
      sessionId={SessionId('sess-ptc-meta')}
      useSession={(() => undefined) as never}
      useProjection={() => undefined}
      useAccess={() => true}
      useChat={(() => undefined) as never}
      useTrajectory={(() => undefined) as never}
      useConversation={(() => undefined) as never}
      useInput={(() => undefined) as never}
      inputActions={{} as never}
      openFile={() => {}}
      loadImage={Object.assign(async () => '', {})}
      useDisclosure={() => ({ expanded, setExpanded, toggle: () => { setExpanded(v => !v) } })}
      callId="call-meta-1"
      toolName={READONLY_PTC_TOOL_NAME}
      phase="result"
      block={{
        kind: 'tool-result',
        seq: SessionSeq(10),
        time: 1000,
        callId: 'call-meta-1',
        name: READONLY_PTC_TOOL_NAME,
        args: PartialArguments.fromObject({ purpose: '沙箱截断测试', code: 'return "ok"' }),
        call: { name: READONLY_PTC_TOOL_NAME, argsRaw: JSON.stringify({ purpose: '沙箱截断测试', code: 'return "ok"' }) },
        callTime: 900,
        content: [{ type: 'text', text: props.text }],
        isError: false,
        meta: props.meta,
        subCalls: [],
      }}
      t={props.t}
    />
  )
}

describe('F-08c UI review fix: ReadonlyPtcToolCard surfaces truncated and sandbox.denied hints from presentationMeta', () => {
  afterEach(() => {
    cleanup()
  })

  it('displays truncation hint even when baseOutput is empty and displays sandbox denied warning', () => {
    const view = render(
      <Harness
        meta={{ toolCalls: 2, truncated: true, sandbox: { mode: 'read-only', denied: true } }}
        text="(avenlo_readonly_ptc 执行完成，无输出)"
        t={makeT(zh)}
      />,
    )
    expect(view.container.textContent).toContain('2 次只读调用')
    expect(view.container.textContent).toContain(`[${zh.ptcTruncatedHint}]`)
    expect(view.container.textContent).toContain(zh.ptcSandboxDenied)

    cleanup()
    const enView = render(
      <Harness
        meta={{ toolCalls: 1, truncated: true, sandbox: { mode: 'read-only', denied: true } }}
        text="partial stdout"
        t={makeT(en)}
      />,
    )
    expect(enView.container.textContent).toContain('1 read-only call')
    expect(enView.container.textContent).toContain(`[${en.ptcTruncatedHint}]`)
    expect(enView.container.textContent).toContain(en.ptcSandboxDenied)
  })
})
