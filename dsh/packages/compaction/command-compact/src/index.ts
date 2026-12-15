/**
 * Human-facing `/compact` command over the backend-independent compaction seam.
 * @module @deepseek-ai/dsh-command-compact
 */

import type { Context } from '@deepseek-ai/cordis'
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands/brand'
import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'

export const name = 'command-compact'
export const inject = ['commands', 'compaction']

const MAX_FOCUS_CHARS = 500

/** Fail loudly if a locally closed union gains an unhandled member. */
/* v8 ignore start -- closed-union backstop is unreachable without violating the TypeScript contract */
function assertNever(value: never): never {
  throw new TypeError(`unknown manual compaction error code: ${String(value)}`)
}
/* v8 ignore stop */

/** Convert expected capability failures into concise human-only outcomes. */
function expectedFailure(error: ManualCompactionError): CommandResult {
  switch (error.code) {
    case 'busy':
      return {
        kind: 'error',
        text: 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.',
      }
    case 'cancelled':
      return { kind: 'error', text: 'Compaction cancelled.' }
    case 'changed':
      return {
        kind: 'error',
        text: 'The history selected for compaction changed before it could be replaced. The attempt is recorded in the session log.',
      }
    case 'summary':
      return {
        kind: 'error',
        text: 'Compaction could not produce a useful summary. The attempt is recorded in the session log.',
      }
    case 'commit':
      return {
        kind: 'error',
        text: 'Compaction did not finish cleanly; some session history may have changed. Inspect the current session state before retrying.',
      }
    case 'persistence':
      return {
        kind: 'error',
        text: 'Compaction finished, but the session could not be saved.',
      }
    /* v8 ignore next 2 -- ManualCompactionErrorCode is closed and every member is handled above */
    default: return assertNever(error.code)
  }
}

/** Format a concise human-readable compaction accounting receipt. */
function formatCompactionReceipt(
  shadowedCount: number,
  shadowedTokenCount: number,
  summaryTokenCount: number | undefined,
  focus: string,
): string {
  const focusSuffix = focus.length > 0 ? ` (focus: ${focus})` : ''
  if (summaryTokenCount !== undefined && shadowedTokenCount > 0) {
    const savedPct = Math.max(
      0,
      Math.round(((shadowedTokenCount - summaryTokenCount) / shadowedTokenCount) * 100),
    )
    return `Compacted ${shadowedCount} history items (~${shadowedTokenCount} -> ~${summaryTokenCount} tokens, -${savedPct}%)${focusSuffix}.`
  }
  return `Compacted ${shadowedCount} history items (~${shadowedTokenCount} tokens)${focusSuffix}.`
}

/** Execute one manual compaction request, optionally forwarding a focus retention directive. */
async function executeCompact(
  ctx: Context,
  invocation: CommandInvocation,
): Promise<CommandResult> {
  const focus = invocation.rawInput.trim()
  if (focus.length > MAX_FOCUS_CHARS) {
    return {
      kind: 'error',
      text: `Compaction focus instruction must be ${MAX_FOCUS_CHARS} characters or fewer.`,
    }
  }
  try {
    const result = focus.length > 0
      ? await ctx.compaction.compactNow(invocation.agent, invocation.signal, invocation.commandId, { focus })
      : await ctx.compaction.compactNow(invocation.agent, invocation.signal, invocation.commandId)
    if (result === null) return { kind: 'success', text: 'No compactable history yet.' }
    return {
      kind: 'success',
      text: formatCompactionReceipt(
        result.shadowedSeqs.length,
        result.shadowedTokenCount,
        result.summaryTokenCount,
        focus,
      ),
      sourceEventSeq: result.summarySeq,
    }
  } catch (error: unknown) {
    if (invocation.signal.aborted) return { kind: 'error', text: 'Compaction cancelled.' }
    if (error instanceof ManualCompactionError) return expectedFailure(error)
    throw error
  }
}

/**
 * Register `/compact` for every composed human-command adapter.
 * @param ctx - context carrying the command registry and the compaction seam.
 */
export function apply(ctx: Context): void {
  const active = new Set<Promise<CommandResult>>()
  const handler = (invocation: CommandInvocation): Promise<CommandResult> => {
    const operation = executeCompact(ctx, invocation)
    active.add(operation)
    const retire = (): void => { active.delete(operation) }
    // Both branches retire without rethrowing, so the derived observer promise
    // cannot become an unhandled mirror of an expected handler rejection.
    void operation.then(retire, retire)
    return operation
  }

  ctx.effect(function* () {
    // Yield drain before registration: composite teardown is LIFO, so no new
    // invocation can enter while already-started handler promises quiesce.
    yield async () => { await Promise.allSettled(active) }
    yield ctx.commands.register({
      definitionId: CommandDefinitionId('@deepseek-ai/dsh-command-compact'),
      name: 'compact',
      description: 'Compact older conversation history',
      input: { hint: '[focus]' },
      handler,
    })
  }, 'command-compact lifecycle')
}
