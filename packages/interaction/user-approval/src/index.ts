/**
 * Service Definition for the approval capability seam, covering requests, cancellation, audit, and per-session policy. Missing
 * answerers fail closed; grants apply only to the requested action.
 * @module @deepseek-ai/dsh-user-approval
 */

import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'user-approval': { kind: 'user-approval' } & ContextFormed
  }
}

import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'

declare module '@deepseek-ai/cordis' {
  interface Context {
    approval: ApprovalService
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * The session's approval policy was switched — log-only, durable,
     * replayable, never in the model transcript (the model learns the policy
     * from the runtime-context snapshot and live switch notices). The LAST
     * such event is the session's override.
     * `source: 'delegation'` marks an override seeded into a child; an absent
     * source is a runtime switch.
     */
    'approval/policy': {
      policy: ApprovalPolicy
      /** Marks an override seeded into a child at delegation. */
      source?: 'delegation'
    }
  }
}

import { ApprovalRequestId } from './types.ts'
import type { ApprovalOutcome, ApprovalRequestEvent, ApprovalResponse } from './types.ts'

export { ApprovalRequestId } from './types.ts'
export type { ApprovalDecisionPayload, ApprovalOutcome, ApprovalResponse } from './types.ts'

/** Every {@link ApprovalOutcome}, for runtime normalization of answerer returns. */
const OUTCOMES: readonly ApprovalOutcome[] = ['allowed-once', 'rejected', 'cancelled', 'unavailable']

/** Shell metacharacters that combine commands or redirect streams; never generalized into a prefix grant. */
const SHELL_COMPOUND_PATTERN = /[;&|`<>()\n\r]|\$\(/

/** High-impact root commands that must match exact text rather than a broad prefix. */
const EXACT_ONLY_COMMANDS = new Set([
  'rm',
  'rmdir',
  'del',
  'erase',
  'sudo',
  'su',
  'dd',
  'mkfs',
  'fdisk',
  'format',
  'diskpart',
  'shutdown',
  'reboot',
  'poweroff',
  'halt',
  'kill',
  'killall',
  'pkill',
  'chmod',
  'chown',
  'mv',
])

/** CLIs whose safe prefix includes a subcommand token (e.g. `git status`, `pnpm test`). */
const SUBCOMMAND_CLIS = new Set([
  'git',
  'pnpm',
  'npm',
  'yarn',
  'npx',
  'bun',
  'cargo',
  'go',
  'docker',
  'kubectl',
  'gh',
  'uv',
  'pip',
  'poetry',
  'python',
  'python3',
  'node',
  'deno',
  'dotnet',
  'mvn',
  'gradle',
])

/** Destructive two-word subcommands kept exact-match only. */
const EXACT_ONLY_SUBCOMMANDS = new Set([
  'git push',
  'git reset',
  'git clean',
  'git rebase',
  'git checkout',
  'docker rm',
  'docker rmi',
  'docker system',
  'docker exec',
  'kubectl delete',
  'kubectl apply',
  'npm publish',
  'pnpm publish',
  'yarn publish',
  'cargo publish',
])

interface ResolvedDecision {
  readonly outcome: ApprovalOutcome
  readonly grantSession?: boolean
  readonly scope?: 'session'
  readonly feedback?: string
}

function normalizeCommandScope(command: string): string | undefined {
  const trimmed = command.trim().replace(/\s+/g, ' ')
  if (trimmed.length === 0) return undefined
  if (SHELL_COMPOUND_PATTERN.test(command)) return `cmd-exact:${trimmed}`
  const tokens = trimmed.split(' ')
  const first = tokens[0]?.toLowerCase()
  if (first === undefined || first.length === 0) return undefined
  if (EXACT_ONLY_COMMANDS.has(first)) return `cmd-exact:${trimmed}`
  const second = tokens[1]
  if (SUBCOMMAND_CLIS.has(first) && second !== undefined && /^[a-zA-Z0-9][a-zA-Z0-9:_-]*$/.test(second)) {
    const pair = `${first} ${second.toLowerCase()}`
    if (EXACT_ONLY_SUBCOMMANDS.has(pair)) return `cmd-exact:${trimmed}`
    return `cmd-prefix:${pair}`
  }
  return `cmd-prefix:${first}`
}

function escalationModeOf(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined
  const match = /^escalate sandbox to ([a-z-]+):/.exec(reason)
  return match?.[1]
}

function findToolCallArgs(session: Session, callId: ToolCallId | undefined): Record<string, unknown> | undefined {
  if (callId === undefined) return undefined
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type !== 'tool/call') continue
    if (event.data.callId !== callId) continue
    try {
      const parsed: unknown = JSON.parse(event.data.arguments)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return undefined
    }
    return undefined
  }
  return undefined
}

function approvalScopeKey(req: ApprovalRequest, session: Session): string {
  const mode = escalationModeOf(req.reason)
  const modeSuffix = mode === undefined ? '' : `|mode:${mode}`
  const args = findToolCallArgs(session, req.callId)
  if (args !== undefined) {
    const command = args['command']
    if (typeof command === 'string') {
      const commandScope = normalizeCommandScope(command)
      if (commandScope !== undefined) {
        return `tool:${req.toolName}|${commandScope}${modeSuffix}`
      }
    }
    const action = args['action']
    if (typeof action === 'string' && action.trim().length > 0) {
      return `tool:${req.toolName}|action:${action.trim()}${modeSuffix}`
    }
  }
  return `tool:${req.toolName}${modeSuffix}`
}

function normalizeResponse(raw: unknown): ResolvedDecision {
  if (raw === 'allowed-session') {
    return { outcome: 'allowed-once', grantSession: true, scope: 'session' }
  }
  if (typeof raw === 'string') {
    return OUTCOMES.includes(raw as ApprovalOutcome)
      ? { outcome: raw as ApprovalOutcome }
      : { outcome: 'unavailable' }
  }
  if (raw !== null && typeof raw === 'object') {
    const record = raw as Record<string, unknown>
    if (record['outcome'] === 'allowed-once') {
      return { outcome: 'allowed-once' }
    }
    if (record['outcome'] === 'allowed-session') {
      return { outcome: 'allowed-once', grantSession: true, scope: 'session' }
    }
    if (record['outcome'] === 'rejected') {
      const feedback = typeof record['feedback'] === 'string' ? record['feedback'].trim() : ''
      return feedback.length > 0
        ? { outcome: 'rejected', feedback }
        : { outcome: 'rejected' }
    }
  }
  return { outcome: 'unavailable' }
}

/**
 * A session's approval policy — what happens to an {@link ApprovalService}
 * ask BEFORE any interactive answerer sees it:
 *
 * - `'ask'` (the default) — delegate to the composed answerers; with none
 *   composed the chain falls through to the fail-closed `'unavailable'`.
 * - `'never'` — never prompt anyone: every ask resolves `'rejected'`
 *   deterministically. The strict headless stance (CI, unattended runs) and
 *   the policy whose outcome is knowable without asking.
 */
export type ApprovalPolicy = 'ask' | 'never'

/** Every {@link ApprovalPolicy}, for option advertisement and runtime validation of untrusted policy strings. */
export const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ['ask', 'never']

/** Model-facing statement for the deterministic `'never'` policy. */
const NEVER_SENTENCE = 'Approval prompts are disabled in this session: actions that require approval are rejected automatically — do not request sandbox escalation (do not set `sandbox_permissions`).'
/** Model-facing statement for an interactive policy that may still fail closed. */
const ASK_SENTENCE = 'Approval policy: ask. Operations that require approval may ask through the configured answerers; without an available answerer, the request fails closed.'

/**
 * Whether the log currently sits inside an open turn (a `turn/start` not yet
 * closed by a `turn/end`) — the {@link ApprovalService.request} precondition.
 * The audit pair must be turn-enclosed: the turn is the durable log's
 * commit/replay boundary, so a bare event appended between turns is
 * indistinguishable from a crash tail and silently dropped on reload.
 */
function hasOpenTurn(session: Session): boolean {
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const type = session.eventAt(SessionSeq(seq))?.type
    if (type === 'turn/start') return true
    if (type === 'turn/end') return false
  }
  return false
}

/**
 * Append the sole durable representation of a session policy override. Invalid
 * values throw before the log changes; consumers fold the new value on each read.
 * @param session - the session the override belongs to.
 * @param policy - the policy in effect until the next switch.
 */
export function setApprovalPolicy(session: Session, policy: ApprovalPolicy): void {
  if (!APPROVAL_POLICIES.includes(policy)) {
    throw new TypeError('approval policy must be one of "ask" or "never"')
  }
  session.append('approval/policy', { policy })
}

/**
 * Readonly same-process permission question. `callId` links to an already
 * presented tool call, so arguments are not duplicated here.
 */
export interface ApprovalRequest extends ApprovalRequestEvent {
  /**
   * The agent on whose behalf the question is asked. Routes the question (a
   * UI answerer only answers for agents it owns) and receives the audit
   * events on its session log.
   */
  readonly agent: Agent
  /** The tool the question is about (presentation and audit). */
  readonly toolName: string
  /**
   * The exact tool call being decided, when the asker has one — lets a UI
   * attach the prompt to the tool call it already streamed.
   */
  readonly callId?: ToolCallId
  /** The asker's human-readable explanation of WHY it is asking. */
  readonly reason?: string
  /**
   * Aborting withdraws the question: the request settles `'cancelled'`
   * immediately and a late answer from a still-pending answerer is discarded.
   */
  readonly signal?: AbortSignal
}

/** Plugin config. All optional — `static Config` supplies the defaults. */
export interface Config {
  /**
   * The deployment's default {@link ApprovalPolicy} for sessions without an
   * `approval/policy` override — `'ask'` delegates to the composed answerers
   * (fail-closed with none); `'never'` auto-rejects every ask without
   * prompting (the deterministic CI/unattended stance).
   */
  readonly policy?: ApprovalPolicy
}

/**
 * Approval service that applies session policy before answerers and logs every
 * ask/outcome pair to the requesting session. It exposes deterministic policy
 * changes to the model through the runtime-context snapshot and switch notices.
 */
export class ApprovalService extends Service {
  static Config: z<Config> = z.object({
    policy: z.union(['ask', 'never'] as const).default('ask'),
  })

  /**
   * Ephemeral per-session memory cache of user-granted tool/command prefixes.
   * Keyed by the live {@link Session} instance so switching sessions or
   * restarting automatically drops all cached grants without persisting state.
   */
  private readonly sessionGrants = new WeakMap<Session, Set<string>>()

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'approval')

    const effective = (agent: Agent): ApprovalPolicy => this.effectivePolicy(agent.session)

    // The complete current value travels after retained history, so switching
    // policy does not rewrite the stable system-prompt cache prefix.
    ctx.inject(['systemPrompt'], (scope: Context) => {
      scope.systemPrompt.context({
        name: 'approval:policy',
        order: scope.systemPrompt.getContextOrder('APPROVAL_POLICY'),
        text: (context) => {
          const agent = context.agent
          // A bare assemble() (tests, diagnostics) has no session to state.
          if (agent === undefined) return ''
          const policy = effective(agent)
          return policy === 'never' ? NEVER_SENTENCE : ASK_SENTENCE
        },
      })
    })
  }

  /**
   * Switch one live agent's policy and queue the transition for its next model
   * step. Session initialization uses {@link setApprovalPolicy} directly
   * because there is no previously visible policy to change.
   * @param agent - the live agent whose policy is changing.
   * @param policy - the new effective policy.
   */
  setPolicy(agent: Agent, policy: ApprovalPolicy): void {
    const previous = this.effectivePolicy(agent.session)
    if (previous === policy) return
    if (policy === 'never') this.sessionGrants.delete(agent.session)
    setApprovalPolicy(agent.session, policy)
    agent.inject(createUserMessage({
      content: [{
        type: 'text',
        text: `The approval policy changed from "${previous}" to "${policy}" (changed by the user).`,
      }],
      source: { kind: 'user-approval' },
    }))
  }

  /**
   * Clear all in-memory session-scoped approval grants for one session.
   * @param session - session whose temporary allowlist should be cleared.
   */
  clearSessionGrants(session: Session): void {
    this.sessionGrants.delete(session)
  }

  /**
   * Ask the composed answerers to decide one readonly same-process request.
   * The service borrows the request, agent, session, and live signal directly.
   * The request requires an open turn because the audit pair must be enclosed
   * by the durable log's commit/replay boundary; an idle ask rejects before
   * appending anything. The answerer phase always produces an outcome: an
   * aborted signal yields `'cancelled'`, a missing or throwing answerer yields
   * `'unavailable'` (fail closed), and a rogue non-vocabulary return value is
   * normalized to `'unavailable'`. A failure that prevents either audit append
   * from committing still rejects because returning an unlogged decision would
   * violate the pair. Session contains post-commit observer failures, so an
   * authoritative append cannot reject the request or suppress its matching
   * audit event.
   * @param req - the pending decision (agent, tool identity, reason, signal).
   * @returns the closed outcome; `'allowed-once'` is the only grant.
   * @throws when no turn is open or either audit event fails before the session
   *   append commit point.
   */
  async request(req: ApprovalRequest): Promise<ApprovalOutcome> {
    const session = req.agent.session
    if (!hasOpenTurn(session)) {
      throw new Error(
        'approval.request() outside an open turn: the approval/asked + approval/decided audit pair '
        + 'must be turn-enclosed (a bare event between turns is crash-tail garbage on reload). '
        + 'Ask from inside the turn that needs the decision.',
      )
    }
    const id = ApprovalRequestId(randomUUID())
    session.append('approval/asked', {
      id,
      toolName: req.toolName,
      ...req.callId !== undefined ? { callId: req.callId } : {},
      ...req.reason !== undefined ? { reason: req.reason } : {},
    })
    const scopeKey = approvalScopeKey(req, session)
    const resolution = await this.decide(req, session, scopeKey)
    if (resolution.grantSession) {
      let grants = this.sessionGrants.get(session)
      if (grants === undefined) {
        grants = new Set<string>()
        this.sessionGrants.set(session, grants)
      }
      grants.add(scopeKey)
    }
    session.append('approval/decided', {
      id,
      outcome: resolution.outcome,
      ...resolution.scope !== undefined ? { scope: resolution.scope } : {},
      ...resolution.feedback !== undefined ? { feedback: resolution.feedback } : {},
    })
    if (
      resolution.outcome === 'rejected'
      && resolution.feedback !== undefined
      && typeof req.agent.inject === 'function'
    ) {
      req.agent.inject(createUserMessage({
        content: [{
          type: 'text',
          text: `The user rejected tool "${req.toolName}" with the following guidance: ${resolution.feedback}`,
        }],
        source: { kind: 'user-approval' },
      }))
    }
    return resolution.outcome
  }

  /**
   * The session's effective policy: its own `approval/policy` fold, else the
   * configured default (the schema already defaulted an omitted policy to
   * `'ask'`; the `??` only narrows the optional-input TYPE).
   * @param session - the exact accepted session whose policy applies.
   * @returns the policy every ask for this session resolves under right now.
   */
  private effectivePolicy(session: Session): ApprovalPolicy {
    return this.overrideOf(session) ?? this.config.policy ?? 'ask'
  }

  /**
   * Read the session override without applying the configured default.
   * @param session - session whose log supplies the override.
   * @returns the last logged policy, or `undefined` without one.
   */
  overrideOf(session: Session): ApprovalPolicy | undefined {
    for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = session.eventAt(SessionSeq(seq))
      if (event?.type === 'approval/policy') return event.data.policy
    }
    return undefined
  }

  /**
   * Dispatch the waterfall, contained and raced against the request signal.
   * @param req - the borrowed public request.
   * @param session - the request agent's session used for policy and cache lookup.
   * @param scopeKey - session-scoped tool/command key for in-memory grant lookup.
   * @returns the normalized closed decision.
   */
  private async decide(req: ApprovalRequest, session: Session, scopeKey: string): Promise<ResolvedDecision> {
    const signal = req.signal
    if (signal?.aborted) return { outcome: 'cancelled' }
    // The 'never' policy is decided HERE, before any dispatch: a listener
    // registered with `prepend: true` after this service mounts would sit
    // ahead of any gate LISTENER, so a listener-shaped gate cannot keep the
    // documented promise that 'never' rejects deterministically regardless
    // of registration order — only the service's own request path can.
    if (this.effectivePolicy(session) === 'never') return { outcome: 'rejected' }
    if (this.sessionGrants.get(session)?.has(scopeKey)) {
      return { outcome: 'allowed-once', scope: 'session' }
    }
    // Enter the promise chain BEFORE dispatching: a listener that throws
    // SYNCHRONOUSLY (before its first await) must land in the same rejection
    // path as an async one — `Promise.resolve(call())` would let it escape
    // the containment into the caller.
    const answer: Promise<ResolvedDecision> = Promise.resolve().then(
      () => this.ctx.waterfall(
        scopeTarget(req.agent, req.agent), 'approval/request', req,
        () => Promise.resolve<ApprovalResponse>('unavailable'),
      ),
    ).then(
      // Normalize a rogue (non-vocabulary) answerer return to the fail-closed
      // outcome instead of leaking it into callers' closed-union switches.
      outcome => normalizeResponse(outcome),
      // A throwing answerer must fail the QUESTION closed, not the caller's
      // tool call open — the seam contains its callbacks.
      () => ({ outcome: 'unavailable' }),
    )
    if (signal === undefined) return answer
    return await new Promise<ResolvedDecision>((resolve) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort)
        resolve({ outcome: 'cancelled' })
      }
      signal.addEventListener('abort', onAbort, { once: true })
      void answer.then((decision) => {
        signal.removeEventListener('abort', onAbort)
        // After an abort won the race this resolve is a settled-promise no-op:
        // the late answer is discarded by construction.
        resolve(decision)
      })
    })
  }
}

export default ApprovalService
