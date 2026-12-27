import { describe, expect, it } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { PTC_GUI_TOOL_NAME, registerPtcGuiTool } from '../src/ptc-gui-bridge.ts'

function registerCapturedTool(): { registered: ToolDefinition | undefined; dispose: () => void } {
  let registered: ToolDefinition | undefined
  const fakeAgent = {
    id: 'agent-1',
    session: { id: 'sess-1', header: { origin: 'user', cwd: process.cwd() } },
    ctx: {
      tools: {
        register(def: ToolDefinition) {
          registered = def
          return () => {}
        },
      },
    },
  }
  const lifetime = new AbortController()
  const dispose = registerPtcGuiTool(
    fakeAgent as never,
    {} as never,
    {} as never,
    lifetime.signal,
  )
  return { registered, dispose }
}

describe('avenlo_observe_ptc output.presentationMeta alignment', () => {
  it('emits toolCalls, truncated, and sandbox.denied via output.presentationMeta', () => {
    const { registered, dispose } = registerCapturedTool()
    try {
      expect(registered?.name).toBe(PTC_GUI_TOOL_NAME)
      const meta = registered?.output?.presentationMeta?.(
        { code: 'return 1', purpose: 'check gui ptc meta' },
        {
          ok: true,
          toolCalls: 4,
          output: 'trimmed',
          truncated: true,
          sandbox: { mode: 'read-only', denied: true, enforcement: 'full' },
        },
      )
      expect(meta).toEqual({
        toolCalls: 4,
        truncated: true,
        sandbox: { mode: 'read-only', denied: true, enforcement: 'full' },
      })
    } finally {
      dispose()
    }
  })

  it('omits optional sandbox and enforcement fields when absent', () => {
    const { registered, dispose } = registerCapturedTool()
    try {
      expect(registered?.output?.presentationMeta?.(
        { code: 'return 1' },
        { ok: true, toolCalls: 2, output: 'ok', truncated: false },
      )).toEqual({
        toolCalls: 2,
        truncated: false,
      })

      expect(registered?.output?.presentationMeta?.(
        { code: 'return 1' },
        { ok: true, toolCalls: 1, output: 'ok', truncated: false, sandbox: { mode: 'read-only', denied: false } },
      )).toEqual({
        toolCalls: 1,
        truncated: false,
        sandbox: { mode: 'read-only', denied: false },
      })
    } finally {
      dispose()
    }
  })
})
