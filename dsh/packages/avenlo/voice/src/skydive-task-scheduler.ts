/**
 * Unified host-side Skydive task scheduler owning utterance-to-task identity, step budgets,
 * no-progress circuit breaking, post-action observation tracking, and single-owner escalation rules.
 * Keeps control authority strictly on the host: once any OS input has been delivered for a task,
 * escalation to a second planner is permanently blocked to prevent racing duplicate clicks.
 * @module @deepseek-ai/dsh-avenlo-voice/src/skydive-task-scheduler
 */

/** Single-owner lifecycle state for one voice-driven Skydive desktop task. */
export type SkydiveTaskState =
  | 'idle'
  | 'awaiting_proposal'
  | 'executing_input'
  | 'observing_result'
  | 'awaiting_next_step'
  | 'escalated'
  | 'completed'
  | 'uncertain'
  | 'cancelled'

/** Visual input modality backing the active Skydive task. */
export type SkydiveMediaSourceId = 'webrtc_video' | 'ws_frames' | 'screenshot' | 'voice_only'

/** End-to-end correlation identifiers tying one action step back to its call and utterance. */
export interface SkydiveTaskTraceIds {
  readonly sessionId: string
  readonly callGeneration: number
  readonly utteranceId: string
  readonly taskId: string
  readonly stepId: string
  readonly responseId?: string
  readonly toolCallId?: string
  readonly sourceId: SkydiveMediaSourceId
}

/** Separated four-claim observation captured after one Windows foreground action attempt. */
export interface SkydiveStepObservation {
  readonly inputDelivered: boolean
  readonly observeOnly?: boolean
  readonly performed?: string
  readonly snappedTo?: string
  readonly observedCursor?: { readonly x: number; readonly y: number }
  readonly uiChanged?: boolean
  readonly verificationSource?: string
  readonly activeWindow?: string
  readonly focusChanged?: boolean
  readonly reason?: string
}

/** Compact history entry retained per step inside the active task (no images or chat bloat). */
export interface SkydiveTaskStepRecord {
  readonly stepIndex: number
  readonly stepId: string
  readonly toolCallId: string
  readonly actionKind: string
  readonly performed?: string
  readonly activeWindow?: string
  readonly uiChanged?: boolean
  readonly focusChanged?: boolean
  readonly observedAt: number
}

/** Structured per-task latency, budget, and outcome telemetry snapshot. */
export interface SkydiveTaskTelemetry {
  readonly taskId: string
  readonly utteranceId: string
  readonly sourceId: SkydiveMediaSourceId
  readonly state: SkydiveTaskState
  readonly stepCount: number
  readonly deliveredInputs: number
  readonly noProgressCount: number
  readonly responseCount: number
  readonly fallbackReason?: string
  readonly startedAt: number
  readonly firstToolReadyAt?: number
  readonly firstInputAckAt?: number
  readonly firstUiChangeAt?: number
  readonly completedAt?: number
}

/** Deterministic scheduling decision emitted after recording one step outcome. */
export type SkydiveStepDecision =
  | 'continue'
  | 'complete'
  | 'stop_budget'
  | 'stop_no_progress'
  | 'stop_uncertain'
  | 'escalate'

/** Active task state managed exclusively by {@link SkydiveTaskScheduler}. */
export interface SkydiveActiveTask {
  readonly taskId: string
  readonly sessionId: string
  readonly callGeneration: number
  readonly utteranceId: string
  readonly utteranceText: string
  readonly sourceId: SkydiveMediaSourceId
  readonly allowContinuation: boolean
  readonly startedAt: number
  state: SkydiveTaskState
  stepCount: number
  deliveredInputs: number
  noProgressCount: number
  responseCount: number
  currentStepId: string | undefined
  currentToolCallId: string | undefined
  currentActionKind: string | undefined
  currentResponseId: string | undefined
  firstToolReadyAt: number | undefined
  firstInputAckAt: number | undefined
  firstUiChangeAt: number | undefined
  fallbackReason: string | undefined
  readonly steps: SkydiveTaskStepRecord[]
}

/** Input parameters starting a new voice-attributed Skydive task. */
export interface BeginSkydiveTaskInput {
  readonly sessionId: string
  readonly callGeneration: number
  readonly utteranceId: string
  readonly utteranceText: string
  readonly sourceId: SkydiveMediaSourceId
  readonly allowContinuation: boolean
  readonly startedAt?: number
}

/** Maximum host-driven continuation steps executed by Omni for one verified utterance. */
export const SKYDIVE_TASK_MAX_STEPS = 6
/** Maximum consecutive unchanged steps before stopping to avoid blind retry loops. */
export const SKYDIVE_TASK_MAX_NO_PROGRESS_STEPS = 2
/** Maximum wall-clock duration (ms) for one host-driven Skydive task. */
export const SKYDIVE_TASK_MAX_DURATION_MS = 25_000
/** Maximum provider continuation responses permitted inside one task. */
export const SKYDIVE_TASK_MAX_RESPONSES = 6

/**
 * Host-owned single-task state machine enforcing OpenAI-aligned step budgets,
 * separated input/cursor/UI/goal evidence, no-progress stopping, and no dual-model race clicking.
 */
export class SkydiveTaskScheduler {
  private active: SkydiveActiveTask | undefined
  private taskSeq = 0

  /** Return the currently active task, if any. */
  get current(): SkydiveActiveTask | undefined {
    return this.active
  }

  /** Return correlation IDs for the active task's current step. */
  currentTraceIds(): SkydiveTaskTraceIds | undefined {
    const task = this.active
    if (task === undefined) return undefined
    return {
      sessionId: task.sessionId,
      callGeneration: task.callGeneration,
      utteranceId: task.utteranceId,
      taskId: task.taskId,
      stepId: task.currentStepId ?? `${task.taskId}:s0`,
      sourceId: task.sourceId,
      ...(task.currentResponseId === undefined ? {} : { responseId: task.currentResponseId }),
      ...(task.currentToolCallId === undefined ? {} : { toolCallId: task.currentToolCallId }),
    }
  }

  /** Start a new active task, replacing any previous task state cleanly. */
  beginTask(input: BeginSkydiveTaskInput): SkydiveActiveTask {
    this.taskSeq += 1
    const startedAt = input.startedAt ?? Date.now()
    const task: SkydiveActiveTask = {
      taskId: `sky-task-${this.taskSeq}-${input.utteranceId}`,
      sessionId: input.sessionId,
      callGeneration: input.callGeneration,
      utteranceId: input.utteranceId,
      utteranceText: input.utteranceText,
      sourceId: input.sourceId,
      allowContinuation: input.allowContinuation,
      startedAt,
      state: 'awaiting_proposal',
      stepCount: 0,
      deliveredInputs: 0,
      noProgressCount: 0,
      responseCount: 1,
      currentStepId: undefined,
      currentToolCallId: undefined,
      currentActionKind: undefined,
      currentResponseId: undefined,
      firstToolReadyAt: undefined,
      firstInputAckAt: undefined,
      firstUiChangeAt: undefined,
      fallbackReason: undefined,
      steps: [],
    }
    this.active = task
    return task
  }

  /** Transition the active task into `'executing_input'` for one concrete tool proposal. */
  markExecuting(toolCallId: string, actionKind: string, responseId?: string, at = Date.now()): SkydiveActiveTask | undefined {
    const task = this.active
    if (task === undefined) return undefined
    task.stepCount += 1
    task.currentStepId = `${task.taskId}:s${task.stepCount}`
    task.currentToolCallId = toolCallId
    task.currentActionKind = actionKind
    task.currentResponseId = responseId
    task.firstToolReadyAt ??= at
    task.state = 'executing_input'
    return task
  }

  /** Return `true` when the active task belongs to `utteranceId`. */
  isActiveForItem(utteranceId: string): boolean {
    return this.active?.utteranceId === utteranceId
  }

  /** Return `true` strictly when no OS input has been dispatched for the active task. */
  canEscalateToPlanner(): boolean {
    return this.active === undefined || this.active.deliveredInputs === 0
  }

  /**
   * Record one completed step observation, update budgets and no-progress counters,
   * and return the next deterministic host scheduling decision.
   */
  recordStepOutcome(obs: SkydiveStepObservation, at = Date.now()): SkydiveStepDecision {
    const task = this.active
    if (task === undefined) return 'stop_uncertain'
    task.state = 'observing_result'
    if (obs.observeOnly === true) {
      if (obs.uiChanged === false) task.noProgressCount += 1
      else if (obs.uiChanged === true) {
        task.noProgressCount = 0
        task.firstUiChangeAt ??= at
      }
    } else if (obs.inputDelivered) {
      task.deliveredInputs += 1
      task.firstInputAckAt ??= at
      if (obs.uiChanged === true || obs.focusChanged === true) {
        task.noProgressCount = 0
        task.firstUiChangeAt ??= at
      } else {
        task.noProgressCount += 1
      }
    }
    task.steps.push({
      stepIndex: task.stepCount,
      stepId: task.currentStepId ?? `${task.taskId}:s${task.stepCount}`,
      toolCallId: task.currentToolCallId ?? '',
      actionKind: task.currentActionKind ?? obs.performed ?? 'unknown',
      ...(obs.performed === undefined ? {} : { performed: obs.performed }),
      ...(obs.activeWindow === undefined ? {} : { activeWindow: obs.activeWindow }),
      ...(obs.uiChanged === undefined ? {} : { uiChanged: obs.uiChanged }),
      ...(obs.focusChanged === undefined ? {} : { focusChanged: obs.focusChanged }),
      observedAt: at,
    })

    if (!obs.inputDelivered && obs.observeOnly !== true) {
      if (task.deliveredInputs === 0) {
        task.fallbackReason = obs.reason ?? 'input_not_delivered'
        return 'escalate'
      }
      task.fallbackReason = obs.reason ?? 'unconfirmed_input'
      task.state = 'uncertain'
      return 'stop_uncertain'
    }
    if (!task.allowContinuation) {
      return 'complete'
    }
    if (task.noProgressCount >= SKYDIVE_TASK_MAX_NO_PROGRESS_STEPS) {
      task.fallbackReason = 'no_progress_limit'
      return 'stop_no_progress'
    }
    const elapsed = at - task.startedAt
    if (
      task.stepCount >= SKYDIVE_TASK_MAX_STEPS
      || task.responseCount >= SKYDIVE_TASK_MAX_RESPONSES
      || elapsed >= SKYDIVE_TASK_MAX_DURATION_MS
    ) {
      task.fallbackReason = 'budget_exhausted'
      return 'stop_budget'
    }
    task.responseCount += 1
    task.state = 'awaiting_next_step'
    return 'continue'
  }

  /** Build the compact verified JSON payload returned as `function_call_output`. */
  buildToolObservationOutput(obs: SkydiveStepObservation, decision: SkydiveStepDecision): string {
    const task = this.active
    const completedSteps = (task?.steps ?? []).map(step => ({
      step: step.stepIndex,
      action: step.performed ?? step.actionKind,
      ...(step.uiChanged === undefined ? {} : { ui_changed: step.uiChanged }),
      ...(step.activeWindow === undefined ? {} : { active_window: step.activeWindow }),
    }))
    const nextGuidance = decision === 'continue'
      ? (obs.observeOnly === true
        ? 'Observation pause completed with no OS input sent. Inspect the latest live screen frame '
          + 'and call skydive_fast_action for the next step if the target appeared, or reply briefly.'
        : obs.uiChanged === false && obs.focusChanged === true
          ? 'Input focused the target control without large pixel movement. '
            + 'Proceed directly with the next keyboard step (type_text or press_key) if needed, or verify on the live frame.'
          : obs.uiChanged === false
            ? 'Input was delivered, but neither visual change nor focus shift was detected. '
              + 'Do NOT repeat the identical single click: switch to action="double_click" for desktop/Explorer/tree items, '
              + 'send action="press_key" ("Enter" to submit or "Escape" if a modal blocks input), or use action="wait" if loading.'
            : 'Observe the latest live screen frame. Call skydive_fast_action for the next step '
              + 'if the user goal is not yet complete, or reply briefly once visibly achieved.')
      : decision === 'stop_no_progress'
        ? 'Stopped after consecutive steps produced no visual change. Do not retry automatically; report briefly.'
        : decision === 'stop_budget'
          ? 'Task step/time budget reached. Summarize what was observed and stop.'
          : decision === 'stop_uncertain'
            ? 'Action outcome could not be confirmed after prior input. Do not retry automatically; report status.'
            : 'Single step finished. Reply briefly based on visible state.'
    return JSON.stringify({
      status: obs.observeOnly === true ? 'observed' : (obs.inputDelivered ? 'executed' : 'stopped'),
      decision,
      task_id: task?.taskId,
      step: task?.stepCount ?? 0,
      max_steps: SKYDIVE_TASK_MAX_STEPS,
      input_delivered: obs.inputDelivered,
      cursor_confirmed: obs.observedCursor !== undefined,
      ...(obs.observedCursor === undefined ? {} : { cursor: obs.observedCursor }),
      ...(obs.performed === undefined ? {} : { performed: obs.performed }),
      ...(obs.snappedTo === undefined ? {} : { snapped_to: obs.snappedTo }),
      ...(obs.uiChanged === undefined ? {} : { ui_changed: obs.uiChanged }),
      ...(obs.verificationSource === undefined ? {} : { verification_source: obs.verificationSource }),
      ...(obs.activeWindow === undefined ? {} : { active_window: obs.activeWindow }),
      ...(obs.focusChanged === undefined ? {} : { focus_changed: obs.focusChanged }),
      ...(obs.reason === undefined ? {} : { reason: obs.reason }),
      no_progress_count: task?.noProgressCount ?? 0,
      completed_steps: completedSteps,
      next_guidance: nextGuidance,
    })
  }

  /** Finish and clear the active task with `'completed'`, emitting concise telemetry. */
  complete(reason?: string): SkydiveTaskTelemetry | undefined {
    return this.finish('completed', reason)
  }

  /** Cancel and clear the active task with `'cancelled'`, emitting concise telemetry. */
  cancel(reason?: string): SkydiveTaskTelemetry | undefined {
    return this.finish('cancelled', reason)
  }

  /** Mark the active task escalated to an optional visual planner (only valid when 0 inputs delivered). */
  markEscalated(reason: string): SkydiveTaskTelemetry | undefined {
    return this.finish('escalated', reason)
  }

  /** Mark the active task uncertain after unconfirmed post-input failure. */
  markUncertain(reason?: string): SkydiveTaskTelemetry | undefined {
    return this.finish('uncertain', reason)
  }

  private finish(state: SkydiveTaskState, reason?: string): SkydiveTaskTelemetry | undefined {
    const task = this.active
    if (task === undefined) return undefined
    this.active = undefined
    task.state = state
    if (reason !== undefined) task.fallbackReason = reason
    const completedAt = Date.now()
    const telemetry: SkydiveTaskTelemetry = {
      taskId: task.taskId,
      utteranceId: task.utteranceId,
      sourceId: task.sourceId,
      state,
      stepCount: task.stepCount,
      deliveredInputs: task.deliveredInputs,
      noProgressCount: task.noProgressCount,
      responseCount: task.responseCount,
      startedAt: task.startedAt,
      completedAt,
      ...(task.fallbackReason === undefined ? {} : { fallbackReason: task.fallbackReason }),
      ...(task.firstToolReadyAt === undefined ? {} : { firstToolReadyAt: task.firstToolReadyAt }),
      ...(task.firstInputAckAt === undefined ? {} : { firstInputAckAt: task.firstInputAckAt }),
      ...(task.firstUiChangeAt === undefined ? {} : { firstUiChangeAt: task.firstUiChangeAt }),
    }
    console.info(
      `[avenlo-voice] skydive-task id=${telemetry.taskId} state=${telemetry.state} `
      + `src=${telemetry.sourceId} steps=${telemetry.stepCount} inputs=${telemetry.deliveredInputs} `
      + `noProgress=${telemetry.noProgressCount} responses=${telemetry.responseCount} `
      + `durationMs=${completedAt - telemetry.startedAt}`
      + (telemetry.fallbackReason === undefined ? '' : ` reason=${telemetry.fallbackReason}`),
    )
    return telemetry
  }
}
