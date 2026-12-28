/** Personal todo SQLite fallback and Phase-1 companion Remote parsers/bindings. */
import type { Context } from '@deepseek-ai/cordis'
import { callOptionalMethod, getOptionalMethod, isPlainRecord, unwrapDynamicReply } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { GrowthEvolutionResult, PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  CompanionHeroLatestDiary,
  CompanionHumanActions,
  CompanionLifeSchedulerReason,
  CompanionLifeSchedulerStatus,
  CompanionUserRhythmSummary,
  PersonalTodo,
  PersonalTodoActions,
  PersonaTreeView,
} from './types.ts'

type RemoteReply = { ok: true; value: unknown } | { ok: false; error: Error }

interface PetTodoRemote {
  listTodos(signal: AbortSignal): Promise<RemoteReply>
  addTodo(input: { text: string; dueAt: number | null }, signal: AbortSignal): Promise<RemoteReply>
  updateTodo(
    id: string,
    patch: { text?: string; dueAt?: number | null; done?: boolean },
    expectedUpdatedAt: number,
    signal: AbortSignal,
  ): Promise<RemoteReply>
  removeTodo(id: string, expectedUpdatedAt: number, signal: AbortSignal): Promise<RemoteReply>
}

const PET_TODO_METHODS = ['listTodos', 'addTodo', 'updateTodo', 'removeTodo'] as const
const COMPANION_TODO_METHODS = ['listPersonalTodos', 'addPersonalTodo', 'updatePersonalTodo', 'removePersonalTodo'] as const
const LIFE_SCHEDULER_REASONS: ReadonlySet<string> = new Set([
  'disabled', 'startup_grace', 'silent_mode', 'dnd', 'l0_focus',
  'budget_exhausted', 'model_error', 'no_idle_session', 'already_ran_today', 'completed',
])

function finiteNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function getOptionalService(ctx: Context, name: string): object | undefined {
  const value: unknown = (ctx.get as (key: string) => unknown)(name)
  return value !== null && typeof value === 'object' ? value : undefined
}

function getPetTodoRemote(ctx: Context): PetTodoRemote | undefined {
  const target = getOptionalService(ctx, 'remote:avenloPet')
  if (target === undefined) return undefined
  if (!PET_TODO_METHODS.every(name => getOptionalMethod(target, name) !== undefined)) return undefined
  return target as PetTodoRemote
}

function getCompanionTodoRemote(ctx: Context): object | undefined {
  const target = getOptionalService(ctx, 'remote:avenloCompanion')
  if (target === undefined) return undefined
  if (!COMPANION_TODO_METHODS.every(name => getOptionalMethod(target, name) !== undefined)) return undefined
  return target
}

function parsePersonalTodoList(raw: unknown): PersonalTodo[] {
  if (!Array.isArray(raw)) throw new Error('invalid todo list')
  return raw.map((item: unknown): PersonalTodo => {
    if (item === null || typeof item !== 'object') throw new Error('invalid todo item')
    const id: unknown = Reflect.get(item, 'id')
    const text: unknown = Reflect.get(item, 'text')
    const done: unknown = Reflect.get(item, 'done')
    const dueAt: unknown = Reflect.get(item, 'dueAt')
    const updatedAt: unknown = Reflect.get(item, 'updatedAt')
    if (
      finiteNum(updatedAt) === undefined
      || typeof id !== 'string'
      || typeof text !== 'string'
      || typeof done !== 'boolean'
      || !(dueAt === null || finiteNum(dueAt) !== undefined)
    ) {
      throw new Error('invalid todo item')
    }
    return { id, text, done, dueAt: dueAt as number | null, updatedAt: updatedAt as number }
  })
}

/**
 * Resolve personal todo actions across the pet Remote (desktop) and the companion Remote
 * SQLite fallback (Web / no-Pet environments) without duplicating mounts.
 * @param ctx - Client Cordis context.
 * @returns Live-checked personal todo actions backed by whichever owner is mounted.
 */
export function createPersonalTodoActions(ctx: Context): PersonalTodoActions {
  const resolveProvider = (): { readonly kind: 'pet'; readonly remote: PetTodoRemote } | { readonly kind: 'companion'; readonly remote: object } => {
    const pet = getPetTodoRemote(ctx)
    if (pet !== undefined) return { kind: 'pet', remote: pet }
    const companion = getCompanionTodoRemote(ctx)
    if (companion !== undefined) return { kind: 'companion', remote: companion }
    throw new Error('个人待办暂不可用')
  }

  return {
    available: () => getPetTodoRemote(ctx) !== undefined || getCompanionTodoRemote(ctx) !== undefined,
    async list(signal) {
      const provider = resolveProvider()
      if (provider.kind === 'pet') {
        return parsePersonalTodoList(unwrapDynamicReply(await provider.remote.listTodos(signal)))
      }
      const raw = await callOptionalMethod(provider.remote, 'listPersonalTodos', signal)
      return parsePersonalTodoList(raw)
    },
    async add(input, signal) {
      const provider = resolveProvider()
      if (provider.kind === 'pet') {
        unwrapDynamicReply(await provider.remote.addTodo(input, signal))
        return
      }
      const created = await callOptionalMethod(provider.remote, 'addPersonalTodo', input, signal)
      if (created === undefined) throw new Error('个人待办暂不可用')
    },
    async update(id, patch, expectedUpdatedAt, signal) {
      const provider = resolveProvider()
      if (provider.kind === 'pet') {
        if (unwrapDynamicReply(await provider.remote.updateTodo(id, patch, expectedUpdatedAt, signal)) === null) {
          throw new Error('待办不存在')
        }
        return
      }
      const isToggleOnly = patch.done !== undefined && patch.text === undefined && patch.dueAt === undefined
      const updated = isToggleOnly && getOptionalMethod(provider.remote, 'togglePersonalTodo') !== undefined
        ? await callOptionalMethod(provider.remote, 'togglePersonalTodo', id, patch.done, expectedUpdatedAt, signal)
        : await callOptionalMethod(provider.remote, 'updatePersonalTodo', id, patch, expectedUpdatedAt, signal)
      if (updated === null || updated === undefined) throw new Error('待办不存在')
    },
    async remove(id, expectedUpdatedAt, signal) {
      const provider = resolveProvider()
      if (provider.kind === 'pet') {
        if (unwrapDynamicReply(await provider.remote.removeTodo(id, expectedUpdatedAt, signal)) === 0) {
          throw new Error('待办不存在')
        }
        return
      }
      const removed = await callOptionalMethod<number>(provider.remote, 'removePersonalTodo', id, expectedUpdatedAt, signal)
      if (removed === 0 || removed === undefined) throw new Error('待办不存在')
    },
  }
}

/** Parse optional `latestDiary` preview from raw `getLifeHeroSnapshot` payloads. */
export function parseHeroLatestDiary(raw: unknown): CompanionHeroLatestDiary | undefined {
  if (!isPlainRecord(raw)) return undefined
  const id = nonEmptyString(raw.id)
  const date = nonEmptyString(raw.date)
  if (id === undefined || date === undefined || typeof raw.snippet !== 'string') return undefined
  return {
    id,
    date,
    moodLabel: typeof raw.moodLabel === 'string' ? raw.moodLabel : '',
    snippet: raw.snippet,
    createdAt: finiteNum(raw.createdAt) ?? 0,
  }
}

/** Parse optional `lifeSchedulerStatus` telemetry from raw `getLifeHeroSnapshot` payloads. */
export function parseLifeSchedulerStatus(raw: unknown): CompanionLifeSchedulerStatus | undefined {
  if (!isPlainRecord(raw)) return undefined
  const reason = typeof raw.lastSkipReason === 'string' && LIFE_SCHEDULER_REASONS.has(raw.lastSkipReason)
    ? (raw.lastSkipReason as CompanionLifeSchedulerReason)
    : null
  return {
    autoEnabled: raw.autoEnabled === true,
    lastRunAt: finiteNum(raw.lastRunAt) ?? null,
    lastDiaryDate: nonEmptyString(raw.lastDiaryDate) ?? null,
    lastDreamDate: nonEmptyString(raw.lastDreamDate) ?? null,
    lastSkipReason: reason,
    lastError: nonEmptyString(raw.lastError) ?? null,
    nextWakeupAt: finiteNum(raw.nextWakeupAt) ?? null,
  }
}

/** Bind Phase-1 PersonaTree and 7-day local desktop rhythm Remote actions via `callOptionalMethod`. */
export function bindCompanionInsightActions(
  readCompanion: () => object | undefined,
): Pick<
  CompanionHumanActions,
  'getPersonaTree' | 'resolveGrowthReview' | 'getUserRhythmSummary' | 'clearUserRhythm'
> {
  return {
    getPersonaTree: async (signal) => {
      const tree = await callOptionalMethod<PersonaTreeView>(readCompanion(), 'getPersonaTree', signal)
      if (tree === undefined) throw new Error('avenloCompanion: getPersonaTree is unavailable')
      return tree
    },
    resolveGrowthReview: async (id, action, signal) => {
      const result = await callOptionalMethod<{ persona: PersonaRecord; tree: PersonaTreeView }>(
        readCompanion(),
        'resolveGrowthReview',
        id,
        action,
        signal,
      )
      if (result === undefined) throw new Error('avenloCompanion: resolveGrowthReview is unavailable')
      return result
    },
    getUserRhythmSummary: async (signal) => {
      const summary = await callOptionalMethod<CompanionUserRhythmSummary>(readCompanion(), 'getUserRhythmSummary', signal)
      if (summary === undefined) throw new Error('avenloCompanion: getUserRhythmSummary is unavailable')
      return summary
    },
    clearUserRhythm: async (signal) => {
      const result = await callOptionalMethod<{ cleared: boolean; removedDays: number }>(
        readCompanion(),
        'clearUserRhythm',
        signal,
      )
      if (result === undefined) throw new Error('avenloCompanion: clearUserRhythm is unavailable')
      return result
    },
  }
}

/**
 * Bind cross-device global growth evolution and auto-evolution configuration via `getOptionalMethod`
 * so newer clients stay backward-compatible with hosts lacking global evolution RPCs.
 */
export function bindCompanionGrowthEvolutionActions(
  readCompanion: () => object | undefined,
  readFallbackSessionId: () => SessionId | undefined,
): Pick<CompanionHumanActions, 'setGrowthAutoEvolution' | 'evolveGrowthGlobal'> {
  return {
    setGrowthAutoEvolution: async (enabled, everyTurns, signal) => {
      const remote = readCompanion()
      if (remote === undefined) throw new Error('Avenlo companion Remote is unavailable')
      if (getOptionalMethod(remote, 'setGlobalGrowthAutoEvolution') === undefined) {
        throw new Error('avenloCompanion: setGlobalGrowthAutoEvolution is unavailable')
      }
      await callOptionalMethod(remote, 'setGlobalGrowthAutoEvolution', enabled, everyTurns, signal)
    },
    evolveGrowthGlobal: async (signal) => {
      const remote = readCompanion()
      if (remote === undefined) throw new Error('Avenlo companion Remote is unavailable')
      if (getOptionalMethod(remote, 'requestGlobalGrowthEvolution') !== undefined) {
        const result = await callOptionalMethod<GrowthEvolutionResult>(remote, 'requestGlobalGrowthEvolution', signal)
        if (result === undefined) throw new Error('avenloCompanion: requestGlobalGrowthEvolution returned empty')
        return result
      }
      const fallbackSession = readFallbackSessionId()
      if (fallbackSession !== undefined && getOptionalMethod(remote, 'requestGrowthEvolution') !== undefined) {
        const result = await callOptionalMethod<GrowthEvolutionResult>(
          remote,
          'requestGrowthEvolution',
          fallbackSession,
          'all',
          signal,
        )
        if (result === undefined) throw new Error('avenloCompanion: requestGrowthEvolution returned empty')
        return result
      }
      throw new Error('avenloCompanion: requestGlobalGrowthEvolution is unavailable')
    },
  }
}
