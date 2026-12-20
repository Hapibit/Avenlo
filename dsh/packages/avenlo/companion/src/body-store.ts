/** 大肥鱼身体设置和独立模拟递质由现有 CompanionStore 内部持有。 */
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { invalidateCompanionIoCachePath, readTextStatCached, writeUtf8IfChanged } from './json-io-cache.ts'
import { withCompanionFileLock } from './storage-locks.ts'
import { cycleDay } from './body.ts'
import { isRecord, localDay, writeJsonAtomic } from './shared.ts'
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
import type { BodyAction, BodyCueSummary, BodyInteractionKind, BodyOverview, BodyPhysiology, BodySchedule, BodyUpdate, CanonicalVitals, DailyBody, HomeBodyConfig, HomeBodyState } from './body-state.ts'

const counterFields = ['petCount', 'sootheCount', 'treatCount', 'tailSlapCount'] as const
const configFields = [
  'enabled', 'cycleStart', 'cycleDays', 'periodDays', 'jitter', 'intimacy', 'note', 'extraPrompt', 'alwaysPrompt',
  ...counterFields, 'firstMetAt',
] as const
const physicalFields = ['dopamine', 'oxytocin', 'cortisol', 'serotonin', 'noradrenaline', 'crh', 'acth', 'adrenaline', 'acetylcholine', 'endorphin', 'vasopressin', 'melatonin', 'ghrelin', 'leptin', 'glucose', 'anger', 'resentment', 'soothe', 'fear', 'worry', 'dread'] as const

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
  if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high || (integer && !Number.isInteger(value))) throw new Error('companion: invalid body number')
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
  if (Object.keys(raw).some(key => !configFields.includes(key as typeof configFields[number]))) throw new Error('companion: invalid body setting field')
  const candidate = { ...initialBodyState(0).config, ...raw }
  readConfig(candidate, initialBodyState(0).config)
}
function readConfig(raw: Record<string, unknown>, defaults: HomeBodyConfig): HomeBodyConfig {
  const result: HomeBodyConfig = {
    enabled: boolean(field(raw, 'enabled', defaults.enabled)), cycleStart: date(field(raw, 'cycleStart', defaults.cycleStart)),
    cycleDays: numeric(field(raw, 'cycleDays', defaults.cycleDays), 20, 45, true), periodDays: numeric(field(raw, 'periodDays', defaults.periodDays), 1, 10, true),
    jitter: numeric(field(raw, 'jitter', defaults.jitter), -2, 2, true), intimacy: numeric(field(raw, 'intimacy', defaults.intimacy), 0, 400),
    note: textField(field(raw, 'note', defaults.note), 120), extraPrompt: textField(field(raw, 'extraPrompt', defaults.extraPrompt), 500),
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
    flow: numeric(field(raw, 'flow', defaults.flow), 0, 3, true), pain: numeric(field(raw, 'pain', defaults.pain), 0, 3, true),
    symptoms: [...symptoms], symptomDate: date(field(raw, 'symptomDate', defaults.symptomDate)),
    dream: boolean(field(raw, 'dream', defaults.dream)), dreamDate: date(field(raw, 'dreamDate', defaults.dreamDate)),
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
async function readRawFileOrUndefined(path: string): Promise<string | undefined> {
  return readTextStatCached(path)
}
async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  const content = await readRawFileOrUndefined(path)
  if (content === undefined) return undefined
  return object(JSON.parse(content))
}
async function restoreFileRaw(path: string, raw: string | undefined): Promise<void> {
  await withCompanionFileLock(path, async () => {
    if (raw === undefined) {
      await rm(path, { force: true })
      invalidateCompanionIoCachePath(path)
    } else {
      await writeUtf8IfChanged(path, raw, { mode: 0o600, dirMode: 0o700 })
    }
  })
}

export async function rollbackCompanionFileRaw(path: string, raw: string | undefined, context: string): Promise<void> {
  try {
    await restoreFileRaw(path, raw)
  } catch (rollbackError) {
    console.warn(`companion: failed to restore ${path} ${context}`, rollbackError)
  }
}

export interface PetRollbackSnapshot<TMood, TVitals> {
  readonly targetFile: string
  readonly prevRaw: string | undefined
  readonly mood: TMood
  readonly vitals: TVitals
  readonly eventNo: number
  readonly moodRevision: number
  readonly lastEffectiveSootheIntimacyAt: number
}

export async function capturePetRollback<TMood, TVitals>(
  targetFile: string,
  state: { mood: TMood; vitals: TVitals; eventNo: number; moodRevision: number; lastEffectiveSootheIntimacyAt: number },
): Promise<PetRollbackSnapshot<TMood, TVitals>> {
  return {
    targetFile,
    prevRaw: await readTextStatCached(targetFile),
    mood: structuredClone(state.mood),
    vitals: structuredClone(state.vitals),
    eventNo: state.eventNo,
    moodRevision: state.moodRevision,
    lastEffectiveSootheIntimacyAt: state.lastEffectiveSootheIntimacyAt,
  }
}
async function write(path: string, value: Record<string, unknown>): Promise<void> {
  await writeJsonAtomic(path, value)
}

/** `HomeBodyStore.act` 的可选执行控制参数。 */
export interface BodyStoreActOptions {
  readonly persistSoothe?: boolean
  readonly fatigue?: number
  readonly beforeWrite?: () => Promise<void> | void
}

/** 跨文件事务写入前采集的身体内存与磁盘回滚快照。 */
export interface BodyStoreRollbackSnapshot {
  readonly state: HomeBodyState
  readonly bodyExists: boolean
  readonly physiologyExists: boolean
  readonly bodyRaw: string | undefined
  readonly physiologyRaw: string | undefined
}

/** 同目录内两个独立文件的子组件；外部仍以 CompanionStore 为状态拥有者。 */
export class HomeBodyStore {
  private pending: Promise<void> = Promise.resolve()
  private bodyExists: boolean
  private physiologyExists: boolean

  private constructor(private readonly directory: string, private state: HomeBodyState, bodyExists: boolean, physiologyExists: boolean) {
    this.bodyExists = bodyExists; this.physiologyExists = physiologyExists
  }

  /**
   * 捕获当前内存身体状态与磁盘原始文本，用于多文件联动写入失败时完整回滚。
   * @returns 可传入 {@link restoreRollbackState} 的状态快照。
   */
  async captureRollbackState(): Promise<BodyStoreRollbackSnapshot> {
    const bodyPath = join(this.directory, 'body.json')
    const physiologyPath = join(this.directory, 'physiology.json')
    const [bodyRaw, physiologyRaw] = await Promise.all([
      readRawFileOrUndefined(bodyPath),
      readRawFileOrUndefined(physiologyPath),
    ])
    return {
      state: structuredClone(this.state),
      bodyExists: this.bodyExists,
      physiologyExists: this.physiologyExists,
      bodyRaw,
      physiologyRaw,
    }
  }

  /**
   * 当后续跨文件写操作（如 `mood.json` 提交）失败时，恢复内存与 `body.json`/`physiology.json` 至写入前快照。
   * @param snapshot - 由 {@link captureRollbackState} 捕获的事前快照。
   */
  async restoreRollbackState(snapshot: BodyStoreRollbackSnapshot): Promise<void> {
    const bodyPath = join(this.directory, 'body.json')
    const physiologyPath = join(this.directory, 'physiology.json')
    await Promise.all([
      restoreFileRaw(physiologyPath, snapshot.physiologyRaw),
      restoreFileRaw(bodyPath, snapshot.bodyRaw),
    ])
    this.state = structuredClone(snapshot.state)
    this.bodyExists = snapshot.bodyExists
    this.physiologyExists = snapshot.physiologyExists
  }

  /**
   * 当跨文件回滚恢复失败时，从磁盘重新读取 `body.json` 与 `physiology.json` 对齐内存视图。
   */
  async resyncFromDisk(): Promise<void> {
    const initial = initialBodyState(Date.now())
    const [body, physiology] = await Promise.all([
      readJson(join(this.directory, 'body.json')),
      readJson(join(this.directory, 'physiology.json')),
    ])
    if (body) {
      initial.config = readConfig(body, initial.config)
      initial.daily = readDaily(body, initial.daily)
    }
    if (physiology) {
      initial.physiology = readPhysiology(physiology, initial.physiology)
    }
    this.state = initial
    this.bodyExists = body !== undefined
    this.physiologyExists = physiology !== undefined
  }

  /** 打开已有设置；仅显式传入初始化时间时在文件锁内保存缺失身体配置，保留已有文件及明确空值。
   * @param directory - CompanionStore 领域目录。
   * @param initializeAt - 首次默认的毫秒时间；省略时保持只读打开。
   * @returns 损坏文件会拒绝打开的身体子组件。
   */
  static async open(directory: string, initializeAt?: number): Promise<HomeBodyStore> {
    if (initializeAt !== undefined) {
      const initial = builtinBodyState(initializeAt)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const path = join(directory, 'body.json')
      await withCompanionFileLock(path, async () => {
        if (await readJson(path) === undefined) await write(path, { ...initial.config, ...initial.daily })
      })
    }
    const initial = initialBodyState(initializeAt ?? Date.now())
    const [body, physiology] = await Promise.all([readJson(join(directory, 'body.json')), readJson(join(directory, 'physiology.json'))])
    if (body) { initial.config = readConfig(body, initial.config); initial.daily = readDaily(body, initial.daily) }
    if (physiology) initial.physiology = readPhysiology(physiology, initial.physiology)
    return new HomeBodyStore(directory, initial, body !== undefined, physiology !== undefined)
  }

  /** 读取模拟身体的当前开关，供 Companion 写入前检查。
   * @returns 当前用户是否开启模拟身体。
   */
  enabled(): boolean { return this.state.config.enabled }

  /** 只读获取当前身体设置浅副本，跳过递质结算与整态深克隆。
   * @returns 当前身体配置浅副本。
   */
  configSnapshot(): HomeBodyConfig {
    return { ...this.state.config }
  }

  /** 轻量结算当前基础生理愤怒值（0..1），避免整态克隆或整月周期计算。
   * @param canonical - CompanionStore 当前的饥、渴、困值。
   * @param schedule - 主人设置的本地时区作息。
   * @param now - 本次只读取样的毫秒时间，默认当前时间。
   * @returns 结算后的 `anger` 数值（`0..1`）。
   */
  currentAnger(canonical: CanonicalVitals, schedule?: BodySchedule, now = Date.now()): number {
    const safeNow = Number.isFinite(now) && now >= 0 ? now : Date.now()
    validateBodyInputs(canonical, schedule)
    const base = this.physiologyExists
      ? this.state.physiology
      : circadianBodyPhysiology(canonical, safeNow, schedule)
    return settlePhysiology(base, canonical, safeNow, schedule).anger
  }

  /** 轻量投影表达/日常轮询所需体感摘要，跳过整月周期日历与激素预测重算。
   * @param day - 当前日历日期 YYYY-MM-DD。
   * @param canonical - CompanionStore 当前的饥、渴、困值。
   * @param schedule - 主人设置的本地时区作息。
   * @param now - 本次只读取样的毫秒时间，默认当前时间。
   * @returns 轻量模拟体感摘要。
   */
  cueSummary(
    day: string,
    canonical: CanonicalVitals,
    schedule?: BodySchedule,
    now = Date.now(),
  ): BodyCueSummary {
    const safeNow = Number.isFinite(now) && now >= 0 ? now : Date.now()
    const source = this.physiologyExists
      ? this.state
      : { ...this.state, physiology: circadianBodyPhysiology(canonical, safeNow, schedule) }
    return projectBodyCueSummary(source, day, canonical, safeNow, schedule)
  }

  /** 读取脱离内部引用的身体与递质状态副本；传入规范生理值时返回结算至 `now` 的模拟递质（不写盘）。
   * @param canonical - 可选当前规范饥、渴、困值。
   * @param schedule - 可选的本地时区作息。
   * @param now - 本次只读取样的毫秒时间，默认当前时间。
   * @returns 脱离内部引用的身体状态副本。
   */
  snapshot(canonical?: CanonicalVitals, schedule?: BodySchedule, now = Date.now()): HomeBodyState {
    const safeNow = Number.isFinite(now) && now >= 0 ? now : Date.now()
    if (canonical === undefined) {
      return structuredClone(this.state)
    }
    validateBodyInputs(canonical, schedule)
    const base = this.physiologyExists
      ? this.state.physiology
      : circadianBodyPhysiology(canonical, safeNow, schedule)
    return {
      config: structuredClone(this.state.config),
      daily: structuredClone(this.state.daily),
      physiology: settlePhysiology(base, canonical, safeNow, schedule),
    }
  }

  /** 使用当前规范生理值产生副本，不因读取而写文件或推进已保存的事件时间。
   * @param month - 目标日历月份 YYYY-MM。
   * @param day - 当前日历日期 YYYY-MM-DD。
   * @param canonical - CompanionStore 当前的饥、渴、困值。
   * @param schedule - 主人设置的本地时区作息。
   * @param now - 本次只读取样的毫秒时间，默认当前时间。
   * @returns 标记为模拟数据的面板投影。
   */
  overview(
    month: string,
    day: string,
    canonical: CanonicalVitals,
    schedule?: BodySchedule,
    now = Date.now(),
  ): BodyOverview {
    const safeNow = Number.isFinite(now) && now >= 0 ? now : Date.now()
    const source = this.physiologyExists
      ? this.state
      : { ...this.state, physiology: circadianBodyPhysiology(canonical, safeNow, schedule) }
    return projectBodyState(source, month, day, canonical, safeNow, schedule)
  }

  private async readBodySlot(bodyPath: string): Promise<{ current: Record<string, unknown>; config: HomeBodyConfig; daily: DailyBody }> {
    const raw = await readJson(bodyPath)
    if (raw === undefined && this.bodyExists) throw new Error('companion: body file disappeared')
    const current = raw ?? {}
    return { current, config: readConfig(current, this.state.config), daily: readDaily(current, this.state.daily) }
  }

  private serialize(operation: () => Promise<void>, signal: AbortSignal): Promise<void> {
    const task = this.pending.then(() => { signal.throwIfAborted(); return operation() })
    this.pending = task.then(() => {}, () => {})
    return task
  }

  /** 检查后原子保存用户显式修改；不丢弃文件中已有的其他原件字段。
   * @param patch - 可编辑的身体设置，超限或未知字段会拒绝。
   * @param signal - 排队、等待锁和原子提交开始前的取消。
   * @returns 提交完成时完成的 Promise。
   */
  update(patch: BodyUpdate, signal: AbortSignal): Promise<void> {
    const rawPatch: unknown = patch
    const input = rawPatch !== null && typeof rawPatch === 'object' && !Array.isArray(rawPatch) ? { ...rawPatch } : rawPatch
    return this.serialize(async () => {
      validatePatch(input)
      signal.throwIfAborted()
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      const path = join(this.directory, 'body.json')
      await withCompanionFileLock(path, async () => {
        const { current, config, daily } = await this.readBodySlot(path)
        const nextConfig = readConfig({ ...config, ...input }, config)
        if (Object.hasOwn(input, 'extraPrompt')) daily.extraPromptDate = localDay(Date.now())
        if (['cycleStart', 'cycleDays', 'periodDays', 'jitter'].some(key => Object.hasOwn(input, key))) daily.symptomDate = ''
        signal.throwIfAborted()
        await write(path, { ...current, ...nextConfig, ...daily })
        this.state = { ...this.state, config: nextConfig, daily }; this.bodyExists = true
      }, { signal })
    }, signal)
  }

  /** 保存明确的面板动作；除重抽外，调用者须传入动作时的最新规范生理值。
   * @param action - 模拟动作，重抽需要已设置周期起点。
   * @param signal - 排队、等待锁和原子提交开始前的取消。
   * @param canonical - 动作时 CompanionStore 的饥、渴、困值；重抽可省略。
   * @param schedule - 动作时的作息；省略时使用原件默认值。
   * @param persistSootheOrOptions - 布尔开关（`comfort` 时是否同步递增 `sootheCount` 与 `intimacy`，默认 `true`）或细粒度执行控制选项。
   * @returns 提交完成时完成的 Promise。
   */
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
      if (!Number.isFinite(fatigue) || fatigue <= 0 || fatigue > 1) {
        throw new Error('companion: invalid body action fatigue')
      }
      if (action !== 'reroll') {
        if (!this.state.config.enabled) throw new Error('companion: simulated body is disabled')
        if (input === undefined) throw new Error('companion: body action needs canonical vitals')
        validateBodyInputs(input, sleepSchedule)
      }
      signal.throwIfAborted()
      await options.beforeWrite?.()
      signal.throwIfAborted()
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      if (action === 'reroll') {
        const path = join(this.directory, 'body.json')
        await withCompanionFileLock(path, async () => {
          const { current, config, daily } = await this.readBodySlot(path)
          const next = rerollBodyState({ ...this.state, config, daily }, localDay(Date.now()))
          signal.throwIfAborted()
          await write(path, { ...current, ...next.config, ...next.daily })
          this.state = { ...this.state, config: next.config, daily: next.daily }; this.bodyExists = true
        }, { signal })
      } else {
        const prevState = structuredClone(this.state)
        const prevBodyExists = this.bodyExists
        const prevPhysiologyExists = this.physiologyExists
        const path = join(this.directory, 'physiology.json')
        const bodyPath = join(this.directory, 'body.json')
        let prevPhysiologyRaw: string | undefined
        let actionNow = 0
        await withCompanionFileLock(path, async () => {
          prevPhysiologyRaw = await readRawFileOrUndefined(path)
          const raw = prevPhysiologyRaw === undefined ? undefined : object(JSON.parse(prevPhysiologyRaw))
          if (raw === undefined && this.physiologyExists) throw new Error('companion: physiology file disappeared')
          if (input === undefined) throw new Error('companion: canonical vitals are required for body action')
          if (action === 'comfort' && persistSoothe) await this.readBodySlot(bodyPath)
          actionNow = Date.now()
          const physiology = raw
            ? readPhysiology(raw, this.state.physiology)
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
          await write(path, { version: 1, ...next.physiology })
          this.state = { ...this.state, physiology: next.physiology }; this.physiologyExists = true
        }, { signal })
        if (action === 'comfort' && persistSoothe) {
          try {
            await withCompanionFileLock(bodyPath, async () => {
              const { current, config: baseConfig, daily } = await this.readBodySlot(bodyPath)
              const nextConfig = applyComfortConfigDelta(baseConfig, actionNow)
              signal.throwIfAborted()
              await write(bodyPath, { ...current, ...nextConfig, ...daily })
              this.state = { ...this.state, config: nextConfig, daily }
              this.bodyExists = true
            }, { signal })
          } catch (error) {
            await this.rollbackPhysiologyOrResync(path, {
              state: prevState, bodyExists: prevBodyExists, physiologyExists: prevPhysiologyExists,
              bodyRaw: undefined, physiologyRaw: prevPhysiologyRaw,
            })
            throw error
          }
        }
      }
    }, signal)
  }

  private async rollbackPhysiologyOrResync(physiologyPath: string, snap: BodyStoreRollbackSnapshot): Promise<void> {
    try {
      await restoreFileRaw(physiologyPath, snap.physiologyRaw)
      this.state = snap.state
      this.bodyExists = snap.bodyExists
      this.physiologyExists = snap.physiologyExists
    } catch (rollbackError) {
      try {
        await this.resyncFromDisk()
      } catch (resyncError) {
        console.warn('companion: body rollback and disk resync failed', { rollbackError, resyncError })
      }
      console.warn('companion: failed to restore physiology.json after body write error; resynced from disk', rollbackError)
    }
  }

  async rollbackOrResync(snapshot: BodyStoreRollbackSnapshot, context: string): Promise<void> {
    try {
      await this.restoreRollbackState(snapshot)
    } catch (rollbackError) {
      try {
        await this.resyncFromDisk()
      } catch (resyncError) {
        console.warn(`companion: body rollback and disk resync failed ${context}`, { rollbackError, resyncError })
      }
      console.warn(`companion: failed to restore body rollback state ${context}; resynced from disk`, rollbackError)
    }
  }

  /**
   * 仅按具体桌宠互动类型增量落盘 `petCount`/`sootheCount`/`treatCount`/`tailSlapCount` 与首次互动时间，不触发额外生理递质跃迁。
   * @param kind - 细分桌宠互动类型。
   * @param signal - 提交前取消信号。
   */
  recordInteractionCount(kind: BodyInteractionKind, signal: AbortSignal): Promise<void> {
    return this.serialize(async () => {
      if (!this.state.config.enabled) return
      signal.throwIfAborted()
      const now = Date.now()
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      const bodyPath = join(this.directory, 'body.json')
      await withCompanionFileLock(bodyPath, async () => {
        const { current, config: baseConfig, daily } = await this.readBodySlot(bodyPath)
        const nextConfig = applyBodyInteractionCount(baseConfig, kind, now)
        signal.throwIfAborted()
        await write(bodyPath, { ...current, ...nextConfig, ...daily })
        this.state = { ...this.state, config: nextConfig, daily }
        this.bodyExists = true
      }, { signal })
    }, signal)
  }

  /**
   * 在明确进食事件提交后同步回升代谢激素并持久化独立生理文件。
   * @param beforeHunger - 进食前规范饥饿值（0 至 1）。
   * @param canonical - 进食后的规范三维生理值。
   * @param now - 进食事件的毫秒时间。
   * @param schedule - 动作时的作息；省略时使用默认值。
   * @returns 提交完成时完成的 Promise。
   */
  meal(beforeHunger: number, canonical: CanonicalVitals, now: number, schedule?: BodySchedule): Promise<void> {
    const input = { ...canonical }
    const sleepSchedule = schedule === undefined ? undefined : { ...schedule }
    const signal = new AbortController().signal
    return this.serialize(async () => {
      validateBodyInputs(input, sleepSchedule)
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      const path = join(this.directory, 'physiology.json')
      await withCompanionFileLock(path, async () => {
        const raw = await readJson(path)
        if (raw === undefined && this.physiologyExists) throw new Error('companion: physiology file disappeared')
        const physiology = raw
          ? readPhysiology(raw, this.state.physiology)
          : circadianBodyPhysiology({ ...input, hunger: beforeHunger }, now, sleepSchedule)
        const next = applyBodyMeal({ ...this.state, physiology }, beforeHunger, input, now, sleepSchedule)
        await write(path, { version: 1, ...next.physiology })
        this.state = { ...this.state, physiology: next.physiology }
        this.physiologyExists = true
      })
    }, signal)
  }

  /** 等待本实例已入队的操作完成。
   * @returns 在队列清空时完成的 Promise。
   */
  idle(): Promise<void> { return this.pending }
}
