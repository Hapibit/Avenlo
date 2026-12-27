import { describe, expect, it } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { READONLY_PTC_TOOL_NAME, registerReadonlyPtcTool } from '../src/readonly-ptc.ts'

describe('F-08c UI review fix: avenlo_readonly_ptc presentationMeta', () => {
  it('emits toolCalls, truncated, and sandbox.denied via output.presentationMeta', () => {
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
    const controller = new AbortController()
    const dispose = registerReadonlyPtcTool(fakeAgent as never, fakeAgent.ctx as never, controller.signal)
    try {
      expect(registered?.name).toBe(READONLY_PTC_TOOL_NAME)
      const meta = registered?.output?.presentationMeta?.(
        { code: 'return 1', purpose: 'check' },
        {
          ok: true,
          toolCalls: 3,
          availableTools: ['read'],
          output: 'trimmed',
          truncated: true,
          sandbox: { mode: 'read-only', denied: true, enforcement: 'full' },
        },
      )
      expect(meta).toEqual({
        toolCalls: 3,
        truncated: true,
        sandbox: { mode: 'read-only', denied: true, enforcement: 'full' },
      })
    } finally {
      dispose()
    }
  })
})
