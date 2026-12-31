/** Independent task preferences over the primary model and one shared auxiliary model. */
import { addAbortListener } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { Context, Service, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError, LlmError, type ConfigureCall, type LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import { exact, reasoningEffort, SLOT_PREFIX } from './preference.ts'
import type { AuxiliarySlotDescriptor, AuxiliaryTaskPreference } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Live preferences for plugin-declared auxiliary tasks. */
    auxiliaryModel: AuxiliaryModel
  }
}

type Route = Pick<LlmCallConfig, 'provider' | 'model'>

type PrimaryModel = Route | (() => Promise<Route | undefined>)

type AuxiliaryModelErrorCode = 'AUXILIARY_MODEL_UNAVAILABLE' | 'AUXILIARY_TASK_CONFLICT'

/** A missing primary model or a duplicate task declaration. */
export class AuxiliaryModelError extends HarnessError {
  declare readonly code: AuxiliaryModelErrorCode

  constructor(message: string, code: AuxiliaryModelErrorCode) {
    super(message, code)
    this.name = 'AuxiliaryModelError'
  }
}

/** Shared default for all tasks that follow the auxiliary model. */
export interface Config {
  /** Automatic selects the first listed candidate, then the caller's primary model. */
  model: Volatile<Route | 'automatic'>
  /** Preferred level for tasks that inherit the shared model's effort. */
  reasoningEffort: Volatile<string | undefined>
  /** Deployment order for Automatic. Missing entries allow the next candidate. */
  candidates: readonly Route[]
  /** Opt-in fast-tier sibling model IDs per provider, queried only under the active primary provider. */
  sameProviderSiblings?: Readonly<Record<string, readonly string[]>>
}

/** A captured selection. Only the provider bound by prepareCall determines supported effort. */
export interface AuxiliarySelection {
  /** Exact provider and model, without primary model sampling controls. */
  readonly route: Route
  /** Requested preference for cache keys before a provider is contacted. */
  readonly requestedEffort?: string
  /** Compose with prepareCall controls. An unsupported task override rejects before dispatch. */
  readonly configure: ConfigureCall
  /** Optional idempotent release callback forwarded from the budget hook when tokens were reserved. */
  readonly release?: () => void | Promise<void>
}

/** Options controlling per-call auxiliary resolution behavior and budget reservation. */
export interface AuxiliaryResolveOptions {
  /** When `false`, refuse silent fallback to `primary` if no override, candidate, or sibling is available. */
  readonly allowPrimaryFallback?: boolean
  /** When `false`, resolve only the route without invoking the registered budget hook (for preflight checks). */
  readonly reserveBudget?: boolean
  /** Optional estimated token cost forwarded to the registered budget reservation hook. */
  readonly estimatedTokens?: number
  /** Optional idempotency key forwarded to the registered budget reservation hook. */
  readonly creditId?: string
}

/** Result returned by the unified auxiliary-model budget reservation hook. */
export interface AuxiliaryBudgetReservation {
  readonly allowed: boolean
  readonly reason?: string
  /** Optional idempotent release callback refunding this reservation if the call is aborted or never dispatched. */
  readonly release?: () => void | Promise<void>
}

/** Host hook gating background auxiliary model selections against a single shared budget ledger. */
export type AuxiliaryBudgetHook = (request: {
  readonly taskId: string
  readonly route: Route
  readonly estimatedTokens?: number
  readonly creditId?: string
}) => AuxiliaryBudgetReservation | Promise<AuxiliaryBudgetReservation>

/** A caller samples its current preference once per operation. */
export interface AuxiliarySlot {
  /**
   * Resolve a route without inheriting primary model sampling controls.
   * @param primary - current conversation's provider and model, or a lazy reader for the primary route.
   * @param signal - cancels model discovery.
   * @param options - optional fallback policy and budget reservation metadata.
   * @returns the route and effort policy to use during call preparation.
   * @throws If discovery fails, a required primary model is missing, fallback is disallowed, budget is exhausted, or the caller cancels.
   */
  resolve(primary?: PrimaryModel, signal?: AbortSignal, options?: AuxiliaryResolveOptions): Promise<AuxiliarySelection>
}

function conflict(id: string): AuxiliaryModelError {
  return new AuxiliaryModelError(`Conflicting declarations for auxiliary task "${id}"`, 'AUXILIARY_TASK_CONFLICT')
}

function capture(
  task: AuxiliarySlotDescriptor, target?: Route, effort?: string, inherited?: (message: string) => void,
): AuxiliarySelection {
  if (!target) throw new AuxiliaryModelError('Select a primary model or set an auxiliary model.', 'AUXILIARY_MODEL_UNAVAILABLE')
  const { provider, model } = target
  return {
    route: { provider, model },
    ...effort === undefined ? {} : { requestedEffort: effort },
    configure(controls, info) {
      const levels = info.reasoning?.efforts
      if (effort !== undefined) {
        const supported = levels?.find(item => item.id === effort)
        if (supported) return { ...controls, reasoningEffort: supported.id }
        const message = `${task.id}: ${provider}/${model} does not support reasoning effort "${effort}"`
        if (!inherited) throw new LlmError(message, 'UNSUPPORTED_REASONING_EFFORT')
        inherited(message)
      }
      const lowest = task.defaultEffort === 'lowest' ? levels?.[0] : undefined
      return lowest ? { ...controls, reasoningEffort: lowest.id } : controls
    },
  }
}

/** Profile preferences and active declarations for auxiliary tasks. */
export class AuxiliaryModel extends Service {
  static inject = ['llm']
  static Config = z.object({
    model: z.union(['automatic', exact]).default('automatic').volatile(),
    reasoningEffort: reasoningEffort.volatile(),
    candidates: z.array(exact).default([]),
    sameProviderSiblings: z.dict(z.array(z.string().min(1))).default({}),
  })

  private readonly preferences = new Map<string, () => AuxiliaryTaskPreference>()
  private readonly tasks = new Map<string, AuxiliarySlotDescriptor[]>()
  private readonly lifetime = new AbortController()
  private readonly pending = new Set<Promise<boolean>>()
  private readonly lookups = new Map<string, Promise<boolean>>()
  private readonly budgetHookSlot: { current: AuxiliaryBudgetHook | undefined } = { current: undefined }

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'auxiliaryModel')
    const invalidate = () => { this.lookups.clear() }
    ctx.on('llm/adapters-updated', invalidate)
    ctx.on('llm/models-updated', invalidate)
    ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
    ctx.effect(() => async () => {
      this.lifetime.abort()
      await Promise.allSettled(this.pending)
    })
  }

  /**
   * Declare one task for the caller's lifetime. Compositions without this service follow the primary model.
   * @param ctx - declaring plugin context.
   * @param task - stable task name, display label and default source.
   * @param page - use a visible bundle's row or opt into a built-in page for standalone and hidden plugins.
   * @returns a handle that follows service replacement and live preference edits.
   * @throws If an active owner already declares different metadata or policy for this id.
   */
  static bindSlot(ctx: Context, task: Omit<AuxiliarySlotDescriptor, 'settingsNs' | 'rowId'>, page: 'bundle' | 'builtin' = 'bundle'): AuxiliarySlot {
    const owner = ctx.fiber.entry?.options.id
    const rowId = page === 'bundle' ? owner : undefined
    const descriptor = { ...task, settingsNs: SLOT_PREFIX + task.id, ...rowId === undefined ? {} : { rowId } }
    ctx.get('auxiliaryModel')?.checkDeclaration(descriptor)
    let lastWarning: string | undefined
    const warn = (message: string) => {
      if (lastWarning === message) return
      lastWarning = message
      ctx.logger.warn(message)
    }
    const binding = ctx.inject(['auxiliaryModel'], (child) => {
      child.effect(() => child.auxiliaryModel.register(descriptor))
    })
    return {
      async resolve(primary, signal, options) {
        signal?.throwIfAborted()
        const service = ctx.get('auxiliaryModel')
        if (!service) {
          if (options?.allowPrimaryFallback === false) {
            throw new AuxiliaryModelError(
              'Auxiliary model service is unavailable; refusing primary model fallback.',
              'AUXILIARY_MODEL_UNAVAILABLE',
            )
          }
          return capture(descriptor, typeof primary === 'function' ? await primary() : primary)
        }
        // A service installed after its callers can reject an incompatible declaration during injection.
        if (!service.tasks.get(task.id)?.includes(descriptor)) await binding.await()
        if (owner && !service.preferences.has(task.id)) {
          warn(`Missing or disabled ${descriptor.settingsNs} row for ${owner}. Using the declared model policy.`)
        }
        return service.select(descriptor, warn, primary, signal, options)
      },
    }
  }

  /**
   * Read active task metadata without querying any provider.
   * @returns tasks in declaration order.
   */
  list(): AuxiliarySlotDescriptor[] { return [...this.tasks.values()].flatMap(owners => owners.slice(0, 1)) }

  /**
   * Preview Automatic against already loaded provider listings without contacting a provider.
   * @param catalog - advertised models by provider. A null list marks a provider lookup failure.
   * @param primary - optional primary route for previewing opt-in same-provider sibling routing.
   * @returns the first listed route, 'primary' after exhausting the candidates, or null on a blocked lookup.
   */
  previewAutomatic(
    catalog: ReadonlyMap<string, readonly { id: string }[] | null>,
    primary?: { readonly provider: string; readonly model: string },
  ): { provider: string; model: string } | 'primary' | null {
    for (const { provider, model } of this.config.candidates) {
      const listing = catalog.get(provider)
      if (listing === null) return null
      if (listing?.some(item => item.id === model)) return { provider, model }
    }
    if (primary !== undefined) {
      const siblings = this.siblingsFor(primary.provider)
      if (siblings !== undefined && siblings.length > 0) {
        const listing = catalog.get(primary.provider)
        for (const siblingModel of siblings) {
          if (siblingModel === '*' || siblingModel === primary.model) return { ...primary }
          if (listing === null) return null
          if (listing?.some(item => item.id === siblingModel)) {
            return { provider: primary.provider, model: siblingModel }
          }
        }
      }
    }
    return 'primary'
  }

  /**
   * Attach one independently configured preference row. The task may load before or after it.
   * @param task - stable name passed to bindSlot.
   * @param read - read this row's current model and effort at the start of each operation.
   * @returns a disposer that restores the task's declared defaults.
   * @throws If another row already supplies preferences for the same task.
   */
  registerPreference(task: string, read: () => AuxiliaryTaskPreference): () => void {
    if (this.preferences.has(task)) throw new AuxiliaryModelError(`Duplicate preferences for "${task}"`, 'AUXILIARY_TASK_CONFLICT')
    this.preferences.set(task, read)
    return () => { this.preferences.delete(task) }
  }

  /**
   * Register the single shared budget reservation hook enforced before returning auxiliary routes.
   * @param hook - Reservation callback returning `{ allowed: false }` when budget is exhausted.
   * @returns Idempotent disposer removing this hook if still active.
   */
  registerBudgetHook(hook: AuxiliaryBudgetHook): () => void {
    if (this.budgetHookSlot.current !== undefined && this.budgetHookSlot.current !== hook) {
      throw new AuxiliaryModelError('Duplicate auxiliary model budget hook registration', 'AUXILIARY_TASK_CONFLICT')
    }
    this.budgetHookSlot.current = hook
    return () => {
      if (this.budgetHookSlot.current === hook) this.budgetHookSlot.current = undefined
    }
  }

  /**
   * Reserve background budget for a resolved auxiliary (or explicit summarization) route via the single shared hook.
   * @param request - Task identifier, target route, optional token estimate and idempotency key.
   * @param signal - Optional cancellation signal; releases any granted reservation if aborted concurrently.
   * @returns Reservation result including optional idempotent `release` callback.
   */
  async reserveBudget(
    request: {
      readonly taskId: string
      readonly route: Route
      readonly estimatedTokens?: number
      readonly creditId?: string
    },
    signal?: AbortSignal,
  ): Promise<AuxiliaryBudgetReservation> {
    const active = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    active.throwIfAborted()
    const hook = this.budgetHookSlot.current
    if (hook === undefined) return { allowed: true }
    const reservation = await hook({
      taskId: request.taskId,
      route: request.route,
      ...request.estimatedTokens === undefined ? {} : { estimatedTokens: request.estimatedTokens },
      ...request.creditId === undefined ? {} : { creditId: request.creditId },
    })
    if (active.aborted) {
      if (reservation.allowed && reservation.release !== undefined) {
        try {
          await reservation.release()
        } catch (error: unknown) {
          this.ctx.logger.warn(error)
        }
      }
      active.throwIfAborted()
    }
    return reservation
  }

  /**
   * Resolve an auxiliary route directly via the live service for callers that do not hold a bound slot handle.
   * @param task - Task identifier and default model/effort policy.
   * @param primary - Optional current conversation primary route or lazy resolver.
   * @param signal - Optional cancellation signal.
   * @param options - Optional fallback control (`allowPrimaryFallback`) and budget reservation metadata.
   * @returns Resolved route and effort configuration callback.
   */
  async resolveForTask(
    task: Pick<AuxiliarySlotDescriptor, 'id' | 'defaultModel' | 'defaultEffort'>,
    primary?: PrimaryModel,
    signal?: AbortSignal,
    options?: AuxiliaryResolveOptions,
  ): Promise<AuxiliarySelection> {
    const descriptor: AuxiliarySlotDescriptor = {
      id: task.id,
      label: task.id,
      defaultModel: task.defaultModel,
      defaultEffort: task.defaultEffort,
      settingsNs: SLOT_PREFIX + task.id,
    }
    return this.select(descriptor, (message) => { this.ctx.logger.warn(message) }, primary, signal, options)
  }

  private checkDeclaration(task: AuxiliarySlotDescriptor): void {
    const first = this.tasks.get(task.id)?.[0]
    if (first && !isDeepStrictEqual({ ...first, rowId: undefined }, { ...task, rowId: undefined })) {
      throw conflict(task.id)
    }
  }

  private register(task: AuxiliarySlotDescriptor): () => void {
    this.checkDeclaration(task)
    const owners = this.tasks.get(task.id) ?? []
    owners.push(task)
    this.tasks.set(task.id, owners)
    if (owners.length === 1) this.notify()
    return () => {
      const index = owners.indexOf(task)
      owners.splice(index, 1)
      if (owners.length === 0) this.tasks.delete(task.id)
      if (!owners.length || (index === 0 && owners[0]?.rowId !== task.rowId)) this.notify()
    }
  }

  private notify(): void {
    for (const listener of this.ctx.events.dispatch('emit', ['auxiliary-model/changed']) as Array<() => unknown>) {
      try { void Promise.resolve(listener()).catch((error: unknown) => { this.ctx.logger.error(error) }) }
      catch (error) { this.ctx.logger.error(error) }
    }
  }

  private siblingsFor(provider: string): readonly string[] | undefined {
    const map = this.config.sameProviderSiblings
    if (map === undefined || !Object.hasOwn(map, provider)) return undefined
    return map[provider]
  }

  private async select(
    task: AuxiliarySlotDescriptor,
    warn: (message: string) => void,
    primary?: PrimaryModel,
    signal?: AbortSignal,
    options?: AuxiliaryResolveOptions,
  ) {
    const active = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    active.throwIfAborted()
    const allowPrimaryFallback = options?.allowPrimaryFallback !== false
    const override = this.preferences.get(task.id)?.()
    const source = override?.model ?? task.defaultModel
    const selection = source === 'auxiliary' ? this.config.model.get() : source
    const inherit = source === 'auxiliary' && task.defaultEffort === 'inherit' && override?.reasoningEffort === undefined
    const effort = inherit ? this.config.reasoningEffort.get() : override?.reasoningEffort
    const finalize = async (route?: Route): Promise<AuxiliarySelection> => {
      const captured = capture(task, route, effort, inherit ? warn : undefined)
      if (options?.reserveBudget === false || this.budgetHookSlot.current === undefined) return captured
      const reservation = await this.reserveBudget({
        taskId: task.id,
        route: captured.route,
        ...options?.estimatedTokens === undefined ? {} : { estimatedTokens: options.estimatedTokens },
        ...options?.creditId === undefined ? {} : { creditId: options.creditId },
      }, active)
      if (!reservation.allowed) {
        throw new AuxiliaryModelError(
          reservation.reason ?? `Auxiliary model budget exhausted for task "${task.id}".`,
          'AUXILIARY_MODEL_UNAVAILABLE',
        )
      }
      return reservation.release === undefined ? captured : { ...captured, release: reservation.release }
    }
    if (typeof selection === 'object') return finalize(selection)
    const fallback = typeof primary === 'function' ? primary : primary && { ...primary }
    if (selection === 'automatic') {
      for (const { provider, model } of this.config.candidates) {
        const listed = await this.wait(provider, model, active)
        active.throwIfAborted()
        if (listed) return finalize({ provider, model })
      }
    }
    const route = typeof fallback === 'function' ? await fallback() : fallback
    active.throwIfAborted()
    if (selection === 'automatic' && route !== undefined) {
      const siblings = this.siblingsFor(route.provider)
      if (siblings !== undefined && siblings.length > 0) {
        for (const siblingModel of siblings) {
          if (siblingModel === '*' || siblingModel === route.model) return finalize(route)
          const listed = await this.wait(route.provider, siblingModel, active)
          active.throwIfAborted()
          if (listed) return finalize({ provider: route.provider, model: siblingModel })
        }
      }
    }
    if (!allowPrimaryFallback) {
      throw new AuxiliaryModelError(
        `No auxiliary model candidate, override, or same-provider sibling available for task "${task.id}"; refusing primary model fallback.`,
        'AUXILIARY_MODEL_UNAVAILABLE',
      )
    }
    return finalize(route)
  }

  /** Discovery can outlive a caller deadline. Drain outstanding provider work when the service stops. */
  private async wait(provider: string, model: string, signal: AbortSignal): Promise<boolean> {
    const key = JSON.stringify([provider, model])
    const started = this.lookups.get(key)
    const work = started ?? this.ctx.llm.isModelInCatalog(provider, model)
    if (!started) {
      this.lookups.set(key, work)
      this.pending.add(work)
      const forget = () => {
        this.pending.delete(work)
        if (this.lookups.get(key) === work) this.lookups.delete(key)
      }
      void work.then(forget, forget)
    }
    const cancelled = Promise.withResolvers<never>()
    using _listener = addAbortListener(signal, () => {
      cancelled.reject(signal.reason)
    })
    return await Promise.race([work, cancelled.promise])
  }
}

export default AuxiliaryModel
