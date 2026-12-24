/** 大肥鱼身体设置与独立模拟递质持久化至单一权威 `avenlo-core.sqlite`（`companion_kv`: `'body'` / `'physiology'`）。 */
import type { StatementSync } from 'node:sqlite'
import { cycleDay } from './body.ts'
import {
  applyBodyInteractionCount,
  applyBodyMeal,
  applyBodyStateAction,
  applyComfortConfigDelta,
  builtinBodyState,
  circadianBodyPhysiology,
  initialBodyState,
  projectBodyCueSummary,
  projectBodyState,
  rerollBodyState,
  settlePhysiology,
  validateBodyInputs,
} from './body-state.ts'
import type {
  BodyAction,
  BodyCueSummary,
  BodyInteractionKind,
  BodyOverview,
  BodyPhysiology,
  BodySchedule,
  BodyUpdate,
  CanonicalVitals,
  DailyBody,
  HomeBodyConfig,
  HomeBodyState,
} from './body-state.ts'
import { CompanionCoreDb, openCompanionCoreDb } from './core-db-client.ts'
import type { AvenloCoreDbPort } from './service-contracts.ts'
import { isRecord, localDay } from './shared.ts'

const BODY_KV_KEY = 'body'
const PHYSIOLOGY_KV_KEY = 'physiology'

const counterFields = ['petCount', 'sootheCount', 'treatCount', 'tailSlapCount'] as const
const configFields = [
  'enabled', 'cycleStart', 'cycleDays', 'periodDays', 'jitter', 'intimacy', 'note', 'extraPrompt', 'alwaysPrompt',
  ...counterFields, 'firstMetAt',
] as const
const physicalFields = [
  'dopamine', 'oxytocin', 'cortisol', 'serotonin', 'noradrenaline', 'crh', 'acth', 'adrenaline',
  'acetylcholine', 'endorphin', 'vasopressin', 'melatonin', 'ghrelin', 'leptin', 'glucose',
  'anger', 'resentment', 'soothe', 'fear', 'worry', 'dread',
] as const

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('companion: invalid body JSON object')
  return value
}
function field(raw: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return Object.hasOwn(raw, key) ? raw[key] : fallback
}
function textField(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max) throw new Error('companion: invalid body text')
  return value
}
function numeric(value: unknown, low: number, high: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high || (integer && !Number.isInteger(value))) {
    throw new Error('companion: invalid body number')
  }
  return value
}
function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('companion: invalid body boolean')
  return value
}
function date(value: unknown): string {
  const day = textField(value, 10)
  if (day) cycleDay({ cycleStart: day, cycleDays: 28, periodDays: 5, jitter: 0 }, '2000-01-01')
  return day
}
function validatePatch(patch: unknown): asserts patch is BodyUpdate {
  const raw = object(patch)
  if (Object.keys(raw).some(key => !configFields.includes(key as typeof configFields[number]))) {
    throw new Error('companion: invalid body setting field')
  }
  const candidate = { ...initialBodyState(0).config, ...raw }
  readConfig(candidate, initialBodyState(0).config)
}
function readConfig(raw: Record<string, unknown>, defaults: HomeBodyConfig): HomeBodyConfig {
  const result: HomeBodyConfig = {
    enabled: boolean(field(raw, 'enabled', defaults.enabled)),
    cycleStart: date(field(raw, 'cycleStart', defaults.cycleStart)),
    cycleDays: numeric(field(raw, 'cycleDays', defaults.cycleDays), 20, 45, true),
    periodDays: numeric(field(raw, 'periodDays', defaults.periodDays), 1, 10, true),
    jitter: numeric(field(raw, 'jitter', defaults.jitter), -2, 2, true),
    intimacy: numeric(field(raw, 'intimacy', defaults.intimacy), 0, 400),
    note: textField(field(raw, 'note', defaults.note), 120),
    extraPrompt: textField(field(raw, 'extraPrompt', defaults.extraPrompt), 500),
    alwaysPrompt: textField(field(raw, 'alwaysPrompt', defaults.alwaysPrompt), 1500),
  }
  for (const key of counterFields) {
    const value = field(raw, key, defaults[key])
    if (value !== undefined) result[key] = numeric(value, 0, Number.MAX_SAFE_INTEGER, true)
  }
  const firstMet = field(raw, 'firstMetAt', defaults.firstMetAt)
  if (firstMet !== undefined) result.firstMetAt = numeric(firstMet, 0, Number.MAX_SAFE_INTEGER)
  cycleDay(result, '2000-01-01')
  return result
}
function readDaily(raw: Record<string, unknown>, defaults: DailyBody): DailyBody {
  const symptoms = field(raw, 'symptoms', defaults.symptoms)
  if (!Array.isArray(symptoms) || symptoms.length > 100
    || !symptoms.every((value: unknown): value is string => typeof value === 'string' && value.length <= 120)) {
    throw new Error('companion: invalid body symptoms')
  }
  return {
    flow: numeric(field(raw, 'flow', defaults.flow), 0, 3, true),
    pain: numeric(field(raw, 'pain', defaults.pain), 0, 3, true),
    symptoms: [...symptoms],
    symptomDate: date(field(raw, 'symptomDate', defaults.symptomDate)),
    dream: boolean(field(raw, 'dream', defaults.dream)),
    dreamDate: date(field(raw, 'dreamDate', defaults.dreamDate)),
    extraPromptDate: date(field(raw, 'extraPromptDate', defaults.extraPromptDate)),
  }
}
function readPhysiology(raw: Record<string, unknown>, defaults: BodyPhysiology): BodyPhysiology {
  const allowed = ['version', ...physicalFields, 'lastUpdate', 'sleeping', 'sleepMode', 'sleepSince', 'groggyUntil']
  if (Object.keys(raw).some(key => !allowed.includes(key))) throw new Error('companion: invalid independent physiology field')
  if (raw.version !== 1) throw new Error('companion: unsupported independent physiology version')
  if (allowed.some(key => !Object.hasOwn(raw, key))) throw new Error('companion: incomplete independent physiology file')
  const result = { ...defaults }
  for (const key of physicalFields) result[key] = numeric(field(raw, key, defaults[key]), 0, 1)
  result.lastUpdate = numeric(field(raw, 'lastUpdate', defaults.lastUpdate), 0, Number.MAX_SAFE_INTEGER)
  result.sleeping = boolean(field(raw, 'sleeping', defaults.sleeping))
  const mode = field(raw, 'sleepMode', defaults.sleepMode)
  if (mode !== '' && mode !== 'night' && mode !== 'nap') throw new Error('companion: invalid sleep mode')
  result.sleepMode = mode
  for (const key of ['sleepSince', 'groggyUntil'] as const) {
    const value = field(raw, key, defaults[key])
    result[key] = value === null ? null : numeric(value, 0, Number.MAX_SAFE_INTEGER)
  }
  if (result.sleeping !== (result.sleepMode !== '')) throw new Error('companion: inconsistent sleep state')
  return result
}

function readKvObject(prepare: (sql: string) => StatementSync, key: string): Record<string, unknown> | undefined {
  const row = prepare('SELECT value_json FROM companion_kv WHERE key = ?').get(key) as { value_json?: unknown } | undefined
  if (typeof row?.value_json !== 'string') return undefined
  return object(JSON.parse(row.value_json))
}

function writeKvObject(prepare: (sql: string) => StatementSync, key: string, value: Record<string, unknown>, now = Date.now()): void {
  prepare(
    `INSERT INTO companion_kv (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), now)
}

/** `HomeBodyStore.act` 的可选执行控制参数。 */
export interface BodyStoreActOptions {
  readonly persistSoothe?: boolean
  readonly fatigue?: number
  readonly beforeWrite?: () => Promise<void> | void
}

/** 绑定至 `avenlo-core.sqlite` 的身体与递质子存储（外部仍以 `CompanionStore` 为状态拥有者）。 */
export class HomeBodyStore {
  private pending: Promise<void> = Promise.resolve()
  private bodyExists: boolean
  private physiologyExists: boolean

  private constructor(
    private readonly db: CompanionCoreDb,
    private readonly ownsDb: boolean,
    private state: HomeBodyState,
    bodyExists: boolean,
    physiologyExists: boolean,
  ) {
    this.bodyExists = bodyExists
    this.physiologyExists = physiologyExists
  }

  /**
   * 打开已有身体设置；仅显式传入 `initializeAt` 时在事务内写入默认配置，保留已有数据。
   * @param targetPathOrDb - `avenlo-core.sqlite` 路径、目录或已打开的 {@link CompanionCoreDb}。
   * @param initializeAt - 首次默认时间戳（毫秒）；省略时保持只读零落盘打开。
   */
  static open(
    targetPathOrDb: string | AvenloCoreDbPort | CompanionCoreDb,
    initializeAt?: number,
  ): Promise<HomeBodyStore> {
    const ownsDb = !(targetPathOrDb instanceof CompanionCoreDb)
    const db = openCompanionCoreDb(targetPathOrDb)
    try {
      if (initializeAt !== undefined) {
        const initial = builtinBodyState(initializeAt)
        db.withImmediateTx((_db, prepare) => {
          if (readKvObject(prepare, BODY_KV_KEY) === undefined) {
            writeKvObject(prepare, BODY_KV_KEY, { ...initial.config, ...initial.daily }, initializeAt)
          }
        })
      }
      const initial = initialBodyState(initializeAt ?? Date.now())
      const loaded = db.withRead((_db, prepare) => ({
        body: readKvObject(prepare, BODY_KV_KEY),
        physiology: readKvObject(prepare, PHYSIOLOGY_KV_KEY),
      }), { body: undefined, physiology: undefined })
      if (loaded.body) {
        initial.config = readConfig(loaded.body, initial.config)
        initial.daily = readDaily(loaded.body, initial.daily)
      }
      if (loaded.physiology) {
        initial.physiology = readPhysiology(loaded.physiology, initial.physiology)
      }
      return Promise.resolve(
        new HomeBodyStore(db, ownsDb, initial, loaded.body !== undefined, loaded.physiology !== undefined),
      )
    } catch (error: unknown) {
      if (ownsDb) db.close()
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /** 从 SQLite 重新对齐内存身体与递质状态（用于外部回滚或跨领域刷新）。 */
  resyncFromDb(): void {
    const initial = initialBodyState(Date.now())
    const loaded = this.db.withRead((_db, prepare) => ({
      body: readKvObject(prepare, BODY_KV_KEY),
      physiology: readKvObject(prepare, PHYSIOLOGY_KV_KEY),
    }), { body: undefined, physiology: undefined })
    if (loaded.body) {
      initial.config = readConfig(loaded.body, initial.config)
      initial.daily = readDaily(loaded.body, initial.daily)
    }
    if (loaded.physiology) {
      initial.physiology = readPhysiology(loaded.physiology, initial.physiology)
    }
    this.state = initial
    this.bodyExists = loaded.body !== undefined
    this.physiologyExists = loaded.physiology !== undefined
  }

  enabled(): boolean { return this.state.config.enabled }
  configSnapshot(): HomeBodyConfig { return { ...this.state.config } }

  currentAnger(canonical: CanonicalVitals, schedule?: BodySchedule, now = Date.now()): number {
    const safeNow = Number.isFinite(now) && now >= 0 ? now : Date.now()
    validateBodyInputs(canonical, schedule)
    const base = this.physiologyExists ? this.state.physiology : circadianBodyPhysiology(canonical, safeNow, schedule)
    return settlePhysiology(base, canonical, safeNow, schedule).anger
  }

  cueSummary(day: string, canonical: CanonicalVitals, schedule?: BodySchedule, now = Date.now()): BodyCueSummary {
    const safeNow = Number.isFinite(now) && now >= 0 ? now : Date.now()
    const source = this.physiologyExists
      ? this.state
      : { ...this.state, physiology: circadianBodyPhysiology(canonical, safeNow, schedule) }
    return projectBodyCueSummary(source, day, canonical, safeNow, schedule)
  }

  snapshot(canonical?: CanonicalVitals, schedule?: BodySchedule, now = Date.now()): HomeBodyState {
    const safeNow = Number.isFinite(now) && now >= 0 ? now : Date.now()
    if (canonical === undefined) return structuredClone(this.state)
    validateBodyInputs(canonical, schedule)
    const base = this.physiologyExists ? this.state.physiology : circadianBodyPhysiology(canonical, safeNow, schedule)
    return {
      config: structuredClone(this.state.config),
      daily: structuredClone(this.state.daily),
      physiology: settlePhysiology(base, canonical, safeNow, schedule),
    }
  }

  overview(month: string, day: string, canonical: CanonicalVitals, schedule?: BodySchedule, now = Date.now()): BodyOverview {
    const safeNow = Number.isFinite(now) && now >= 0 ? now : Date.now()
    const source = this.physiologyExists
      ? this.state
      : { ...this.state, physiology: circadianBodyPhysiology(canonical, safeNow, schedule) }
    return projectBodyState(source, month, day, canonical, safeNow, schedule)
  }

  private readBodySlotInTx(prepare: (sql: string) => StatementSync): {
    current: Record<string, unknown>
    config: HomeBodyConfig
    daily: DailyBody
  } {
    const raw = readKvObject(prepare, BODY_KV_KEY)
    if (raw === undefined && this.bodyExists) throw new Error('companion: body record disappeared')
    const current = raw ?? {}
    return { current, config: readConfig(current, this.state.config), daily: readDaily(current, this.state.daily) }
  }

  private serialize(operation: () => Promise<void> | void, signal: AbortSignal): Promise<void> {
    const task = this.pending.then(() => { signal.throwIfAborted(); return operation() })
    this.pending = task.then(() => {}, () => {})
    return task
  }

  /** 在单事务内原子保存用户对身体设置的显式编辑。 */
  update(patch: BodyUpdate, signal: AbortSignal): Promise<void> {
    const rawPatch: unknown = patch
    const input = rawPatch !== null && typeof rawPatch === 'object' && !Array.isArray(rawPatch) ? { ...rawPatch } : rawPatch
    return this.serialize(() => {
      validatePatch(input)
      signal.throwIfAborted()
      const now = Date.now()
      const committed = this.db.withImmediateTx((_db, prepare) => {
        const { current, config, daily } = this.readBodySlotInTx(prepare)
        const nextConfig = readConfig({ ...config, ...input }, config)
        if (Object.hasOwn(input, 'extraPrompt')) daily.extraPromptDate = localDay(now)
        if (['cycleStart', 'cycleDays', 'periodDays', 'jitter'].some(key => Object.hasOwn(input, key))) daily.symptomDate = ''
        signal.throwIfAborted()
        writeKvObject(prepare, BODY_KV_KEY, { ...current, ...nextConfig, ...daily }, now)
        return { config: nextConfig, daily }
      })
      this.state = { ...this.state, config: committed.config, daily: committed.daily }
      this.bodyExists = true
    }, signal)
  }

  /** 在单个 `withImmediateTx` 内原子执行模拟动作（同时提交 `physiology` 与 `comfort` 亲密度，天然 ACID 回滚）。 */
  act(
    action: BodyAction,
    signal: AbortSignal,
    canonical?: CanonicalVitals,
    schedule?: BodySchedule,
    persistSootheOrOptions: boolean | BodyStoreActOptions = true,
  ): Promise<void> {
    const options: BodyStoreActOptions = typeof persistSootheOrOptions === 'boolean'
      ? { persistSoothe: persistSootheOrOptions }
      : persistSootheOrOptions
    const persistSoothe = options.persistSoothe ?? true
    const fatigue = options.fatigue ?? 1
    const input = canonical === undefined ? undefined : { ...canonical }
    const sleepSchedule = schedule === undefined ? undefined : { ...schedule }
    return this.serialize(async () => {
      if (!['comfort', 'annoy', 'calm', 'reroll'].includes(action)) throw new Error('companion: invalid body action')
      if (!Number.isFinite(fatigue) || fatigue <= 0 || fatigue > 1) throw new Error('companion: invalid body action fatigue')
      if (action !== 'reroll') {
        if (!this.state.config.enabled) throw new Error('companion: simulated body is disabled')
        if (input === undefined) throw new Error('companion: body action needs canonical vitals')
        validateBodyInputs(input, sleepSchedule)
      }
      signal.throwIfAborted()
      await options.beforeWrite?.()
      signal.throwIfAborted()
      if (action === 'reroll') {
        const now = Date.now()
        const next = this.db.withImmediateTx((_db, prepare) => {
          const { current, config, daily } = this.readBodySlotInTx(prepare)
          const rerolled = rerollBodyState({ ...this.state, config, daily }, localDay(now))
          signal.throwIfAborted()
          writeKvObject(prepare, BODY_KV_KEY, { ...current, ...rerolled.config, ...rerolled.daily }, now)
          return rerolled
        })
        this.state = { ...this.state, config: next.config, daily: next.daily }
        this.bodyExists = true
        return
      }
      if (input === undefined) throw new Error('companion: canonical vitals are required for body action')
      const committed = this.db.withImmediateTx((_db, prepare) => {
        const rawPhys = readKvObject(prepare, PHYSIOLOGY_KV_KEY)
        if (rawPhys === undefined && this.physiologyExists) throw new Error('companion: physiology record disappeared')
        const actionNow = Date.now()
        const physiology = rawPhys
          ? readPhysiology(rawPhys, this.state.physiology)
          : circadianBodyPhysiology(input, actionNow, sleepSchedule)
        const next = applyBodyStateAction(
          { ...this.state, physiology },
          action,
          input,
          actionNow,
          sleepSchedule,
          { persistSoothe, fatigue },
        )
        signal.throwIfAborted()
        writeKvObject(prepare, PHYSIOLOGY_KV_KEY, { version: 1, ...next.physiology }, actionNow)
        let nextBody: { config: HomeBodyConfig; daily: DailyBody } | undefined
        if (action === 'comfort' && persistSoothe) {
          const { current, config: baseConfig, daily } = this.readBodySlotInTx(prepare)
          const nextConfig = applyComfortConfigDelta(baseConfig, actionNow)
          signal.throwIfAborted()
          writeKvObject(prepare, BODY_KV_KEY, { ...current, ...nextConfig, ...daily }, actionNow)
          nextBody = { config: nextConfig, daily }
        }
        return { physiology: next.physiology, nextBody }
      })
      this.state = {
        ...this.state,
        physiology: committed.physiology,
        ...(committed.nextBody === undefined ? {} : committed.nextBody),
      }
      this.physiologyExists = true
      if (committed.nextBody !== undefined) this.bodyExists = true
    }, signal)
  }

  /** 增量记录细分桌宠互动计数。 */
  recordInteractionCount(kind: BodyInteractionKind, signal: AbortSignal): Promise<void> {
    return this.serialize(() => {
      if (!this.state.config.enabled) return
      signal.throwIfAborted()
      const now = Date.now()
      const committed = this.db.withImmediateTx((_db, prepare) => {
        const { current, config: baseConfig, daily } = this.readBodySlotInTx(prepare)
        const nextConfig = applyBodyInteractionCount(baseConfig, kind, now)
        signal.throwIfAborted()
        writeKvObject(prepare, BODY_KV_KEY, { ...current, ...nextConfig, ...daily }, now)
        return { config: nextConfig, daily }
      })
      this.state = { ...this.state, config: committed.config, daily: committed.daily }
      this.bodyExists = true
    }, signal)
  }

  /** 在明确进食事件提交后同步回升代谢激素并持久化至 SQLite。 */
  meal(beforeHunger: number, canonical: CanonicalVitals, now: number, schedule?: BodySchedule): Promise<void> {
    const input = { ...canonical }
    const sleepSchedule = schedule === undefined ? undefined : { ...schedule }
    const signal = new AbortController().signal
    return this.serialize(() => {
      validateBodyInputs(input, sleepSchedule)
      const nextPhys = this.db.withImmediateTx((_db, prepare) => {
        const raw = readKvObject(prepare, PHYSIOLOGY_KV_KEY)
        if (raw === undefined && this.physiologyExists) throw new Error('companion: physiology record disappeared')
        const physiology = raw
          ? readPhysiology(raw, this.state.physiology)
          : circadianBodyPhysiology({ ...input, hunger: beforeHunger }, now, sleepSchedule)
        const next = applyBodyMeal({ ...this.state, physiology }, beforeHunger, input, now, sleepSchedule)
        writeKvObject(prepare, PHYSIOLOGY_KV_KEY, { version: 1, ...next.physiology }, now)
        return next.physiology
      })
      this.state = { ...this.state, physiology: nextPhys }
      this.physiologyExists = true
    }, signal)
  }

  idle(): Promise<void> { return this.pending }

  dispose(): void {
    if (this.ownsDb) this.db.close()
  }
}
