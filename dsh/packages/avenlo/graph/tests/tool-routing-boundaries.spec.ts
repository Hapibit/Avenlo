import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { GRAPH_PATCH_TOOL, GRAPH_WRITE_TOOL, registerGraphTools } from '../src/tools.ts'

interface RegisteredTool {
  readonly name: string
  readonly description: string
}

describe('graph tool negative boundaries', () => {
  it('points interactive animated/slider demonstrations to avenlo_explain_widget on write and patch', () => {
    const tools: RegisteredTool[] = []
    const agent = {
      session: { id: 'sess-graph-routing', header: {} },
      ctx: {
        get: () => undefined,
        tools: {
          register: (definition: RegisteredTool) => {
            tools.push(definition)
            return () => {}
          },
        },
      },
    } as never as Agent
    const dispose = registerGraphTools(agent)
    try {
      const writeDesc = tools.find(tool => tool.name === GRAPH_WRITE_TOOL)?.description ?? ''
      const patchDesc = tools.find(tool => tool.name === GRAPH_PATCH_TOOL)?.description ?? ''
      for (const desc of [writeDesc, patchDesc]) {
        expect(desc).toContain('.graph.json')
        expect(desc).toContain('avenlo_explain_widget')
      }
    } finally {
      dispose()
    }
  })
})
