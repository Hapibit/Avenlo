/** Bind one streamed command to one nested ToolRuntime execution and its durable dispatch pair. */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolExecution, ToolExecutionResult, ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { assertLiveRootAgent } from './consent.ts'
import { ObservationError } from './types.ts'
import { isPlainObject } from './ui-tree-utils.ts'

type ChildName = 'avenlo_observe_screen' | 'avenlo_observe_act'

function validChild(name: string, input: Readonly<Record<string, unknown>>): boolean {
  if (name === 'avenlo_observe_screen') {
    return isDeepStrictEqual(input, { target: input.target, include_screenshot: true, include_ui_tree: false })
  }
  return name === 'avenlo_observe_act' && input.delivery_mode === 'foreground' && input.return_screenshot === 'standard'
    && (input.mouseSpeed === undefined || input.mouseSpeed === 'instant' || input.mouseSpeed === 'fast')
    && typeof input.action === 'string' && !('steps' in input)
    && ['click', 'double_click', 'hover', 'drag', 'scroll', 'press_key', 'hotkey', 'type_text', 'wait'].includes(input.action)
}

interface Admission {
  readonly agent: Agent
  readonly root: ToolExecution['callId']
  readonly id: ToolExecution['callId']
  readonly name: ChildName
  readonly definition: ToolDefinition
  readonly args: Readonly<Record<string, unknown>>
  readonly signal: AbortSignal
  readonly beforeInput?: (() => void) | undefined
  child?: ToolExecutionToken
}

/** One instance belongs to the policy owner. A parent token alone never grants desktop access. */
export class SkydiveLineDispatch {
  private readonly pending = new Map<ToolExecutionToken, Admission>()

  /** Bind the frame check to the same command that passed the nested call guard. */
  checkFrame(exec: Readonly<ToolExecution>): void {
    const check = exec.parent && this.pending.get(exec.parent)?.beforeInput
    if (!check || !this.allows(exec)) throw new ObservationError('CONTROL_DENIED', '控屏指令已失效。')
    check()
  }

  /** Bind the token minted by the registry on entry. Rechecks must see that exact invocation. */
  allows(exec: Readonly<ToolExecution>): boolean {
    const slot = exec.parent && this.pending.get(exec.parent)
    if (!slot || slot.signal.aborted || exec.signal.aborted || exec.agent !== slot.agent
      || exec.rootCallId !== slot.root || exec.callId !== slot.id || exec.name !== slot.name
      || slot.agent.ctx.tools.get(slot.name, slot.agent) !== slot.definition
      || !isDeepStrictEqual(exec.arguments, slot.args)) return false
    if (slot.child === undefined) {
      // Around-dispatch wrappers may subsequently fuse a deadline into the original signal.
      if (exec.signal !== slot.signal) return false
      slot.child = exec.token
    }
    return slot.child === exec.token
  }

  /** Run through the normal approval, guard, execution and output policies, including on cancellation. */
  async execute(
    agent: Agent,
    parent: ToolRunContext,
    name: ChildName,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    beforeInput?: () => void,
  ): Promise<ToolExecutionResult> {
    const combined = AbortSignal.any([parent.signal, signal])
    combined.throwIfAborted()
    assertLiveRootAgent(agent.ctx, parent.agent, agent)
    const outer = parent.arguments
    const tools = agent.ctx.tools
    const definition = tools.get(name, agent)
    const input = structuredClone(args)
    if (!definition || parent.parent !== undefined || parent.rootCallId !== parent.callId || parent.name !== 'avenlo_observe_act'
      || !isPlainObject(outer) || outer.action !== 'stream' || input.target !== (outer.target ?? 'screen')
      || !agent.ctx.get('avenloSkydiveTurns')?.has(agent.session.id) || tools.isReadOnly(parent)
      || this.pending.has(parent.token)) {
      throw new ObservationError('CONTROL_DENIED', '控屏指令与当前任务不匹配或已有指令在执行。')
    }
    if (!validChild(name, input) || (name === 'avenlo_observe_act' && !beforeInput)) {
      throw new ObservationError('CONTROL_DENIED', '控屏指令仅允许指定窗口的单步前台操作或观察。')
    }
    const subCallId = `sky-${randomUUID()}` as ToolExecution['callId']
    const { rootCallId, callId: parentCallId } = parent
    const identity = { rootCallId, parentCallId, subCallId, name, arguments: input }
    const schema = { name, description: definition.description, parameters: structuredClone(definition.parameters) }
    this.pending.set(parent.token, { agent, root: rootCallId, id: subCallId, name, definition, args: input, signal: combined, beforeInput })
    try {
      agent.session.append('tool/ptc-dispatch-start', identity)
      let result: ToolExecutionResult | undefined
      try {
        result = await tools.execute({
          agent, name, schema, arguments: input, callId: subCallId, rootCallId, parent: parent.token, signal: combined,
        })
      } finally {
        // An unexpected registry failure can occur after input. Never retry it or leave an open sub-call.
        agent.session.append('tool/ptc-dispatch', {
          ...identity,
          isError: result?.isError ?? true,
          content: result?.content ?? [{ type: 'text', text: '控屏指令结果未确认，请重新观察，勿重复执行。' }],
          ...(result?.meta === undefined ? {} : { meta: result.meta }),
          ...(result?.error?.info === undefined ? {} : { error: result.error.info }),
        })
      }
      for (const context of result.additionalContexts ?? []) parent.deferContext(context)
      if (result.concludesTurn) parent.concludeTurn()
      return result
    } finally {
      this.pending.delete(parent.token)
    }
  }
}
