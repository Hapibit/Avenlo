/**
 * 当前形象的本地视频素材准入；不读写形态选择或成长记录。
 *
 * 裁剪自 PC2005-cloud/dsh-pet c25386848f70f6e40902e4376f6e7b1e196bc326：
 * src/host/anim.ts（当前条目动作目录与点名校验）、src/host/routes/assets.ts
 * （WebM/MOV、本地根内文件解析）、src/host/config/read.ts（条目与素材根对应）。
 * 不继承 main 素材回退、URL 点播或旧配置存盘；资源声明不是持久状态格式。
 *
 * MIT License
 * Copyright (c) 2026 PC2005-cloud
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { isAbsolute, relative, sep } from 'node:path'
import type { PetActionMeta, PetActionPool, PetMovement, PetSchedulerConfig, PetSleepPhase } from './types.ts'

/** 获准素材根的解析能力；由 Host 校验真实文件与符号链接。 */
export interface AppearanceAssets {
  /** 获准素材目录的绝对规范路径。 */
  root: string
  /** realpath 后确认普通文件，再返回规范路径；不存在返回 undefined，其他 I/O 错误抛出。 */
  resolveFile(relativePath: string): string | undefined
}

/** 已通过形象准入的单个视频动作。 */
export interface AppearanceAction extends PetActionMeta {
  file: string
  absolutePath: string
  mediaType: 'video/webm' | 'video/quicktime'
  appearanceId: string
  appearanceVersion: string
  identity: string
}

/** 当前形象的已校验动作目录，不代表媒体已经解码或出画。 */
export interface ValidatedAppearance {
  id: string
  version: string
  actions: readonly AppearanceAction[]
  idleAction: AppearanceAction
  scheduler: PetSchedulerConfig
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`invalid appearance ${field}`)
  }
  return value as Record<string, unknown>
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`invalid appearance ${field}`)
  }
  return value
}

function assetPath(value: unknown): string {
  const file = text(value, 'path')
  // 相对 POSIX 路径避免 Windows 分隔符、盘符、ADS、URL 及二次解码歧义。
  if (/[\\:%?#\u0000-\u001f<>"|*]/u.test(file) || file.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/u.test(part))) {
    throw new Error('invalid appearance asset path')
  }
  return file
}

function localRoot(root: string): void {
  if (!isAbsolute(root) || /^[\\/]{2}/u.test(root) || /[\u0000-\u001f]/u.test(root)) {
    throw new Error('appearance asset root must be an absolute local canonical directory')
  }
}

const pools: readonly PetActionPool[] = ['idle', 'turn', 'drag', 'click', 'move', 'category', 'event', 'sleep', 'baifan']
const sleepPhases: readonly PetSleepPhase[] = ['start', 'loop', 'end']

function finite(value: unknown, field: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) throw new Error(`invalid appearance ${field}`)
  return value
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`invalid appearance ${field}`)
  return value
}

function optionalWeight(value: unknown): number | undefined {
  if (value === undefined) return undefined
  const weight = finite(value, 'action weight')
  if (weight > 1000) throw new Error('invalid appearance action weight')
  return weight
}

function parseMovement(value: unknown): PetMovement {
  const movement = record(value, 'movement')
  const minDist = finite(movement.minDist, 'movement.minDist')
  const maxDist = finite(movement.maxDist, 'movement.maxDist')
  if (minDist > maxDist) throw new Error('invalid appearance movement range')
  return {
    minDist, maxDist, margin: finite(movement.margin, 'movement.margin'),
    leadSec: finite(movement.leadSec, 'movement.leadSec'), tailSec: finite(movement.tailSec, 'movement.tailSec'),
  }
}

function parseScheduler(value: unknown, actions: readonly AppearanceAction[]): PetSchedulerConfig {
  const defaults = { top: { idle: 10, turn: 5, move: 5 }, categories: {} as Record<string, number>, action: 80 }
  for (const action of actions) {
    if (action.pool === 'category' && action.category !== undefined && defaults.categories[action.category] === undefined) {
      defaults.categories[action.category] = action.weight ?? 10
    }
  }
  if (value === undefined) return defaults
  const input = record(value, 'scheduler')
  const top = input.top === undefined ? defaults.top : record(input.top, 'scheduler.top')
  const resolvedTop = {
    idle: finite(top.idle, 'scheduler.top.idle'),
    turn: finite(top.turn, 'scheduler.top.turn'),
    move: finite(top.move, 'scheduler.top.move'),
  }
  const categories = input.categories === undefined ? defaults.categories : record(input.categories, 'scheduler.categories')
  const resolvedCategories: Record<string, number> = {}
  for (const [name, weight] of Object.entries(categories)) resolvedCategories[text(name, 'scheduler category')] = finite(weight, 'scheduler category weight')
  return { top: resolvedTop, categories: resolvedCategories, action: input.action === undefined ? defaults.action : finite(input.action, 'scheduler.action') }
}

function containedFile(root: string, file: string): void {
  const within = relative(root, file)
  if (!isAbsolute(file) || /^[\\/]{2}/u.test(file) || within === '' || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    throw new Error('appearance asset resolved outside approved root')
  }
}

/**
 * 校验内部形象声明及其本地文件；缺包或缺 idle 时失败，不回退 main。
 * @param manifest 外部声明，字段为 id、version 和 actions（name、file、role）。
 * @param assets 受控本地素材根和文件解析器。
 * @returns 与形象版本绑定的动作目录。
 */
export function resolveAppearance(manifest: unknown, assets: AppearanceAssets): ValidatedAppearance {
  localRoot(assets.root)
  const input = record(manifest, 'manifest')
  const id = text(input.id, 'id')
  const version = text(input.version, 'version')
  if (!Array.isArray(input.actions) || input.actions.length === 0) throw new Error('appearance actions required')
  const names = new Set<string>()
  const actions = input.actions.map((value: unknown): AppearanceAction => {
    const action = record(value, 'actions entry')
    const name = text(action.name, 'action name')
    if (names.has(name)) throw new Error(`duplicate appearance action: ${name}`)
    names.add(name)
    const file = assetPath(action.file)
    const lower = file.toLowerCase()
    const mediaType = lower.endsWith('.webm') ? 'video/webm' : lower.endsWith('.mov') ? 'video/quicktime' : undefined
    if (!mediaType) throw new Error(`unsupported appearance format: ${file}`)
    const role = action.role === undefined ? 'action' : action.role
    if (role !== 'idle' && role !== 'action' && role !== 'speaking') throw new Error('invalid appearance action role')
    const pool: PetActionPool = action.pool === undefined
      ? (role === 'idle' ? 'idle' : role === 'speaking' ? 'event' : 'category')
      : pools.includes(action.pool as PetActionPool) ? action.pool as PetActionPool : (() => { throw new Error('invalid appearance action pool') })()
    if (pool === 'idle' && role !== 'idle') throw new Error('appearance idle pool requires idle role')
    const category = pool === 'category' || pool === 'event'
      ? text(action.category ?? '默认', 'action category')
      : undefined
    const weight = optionalWeight(action.weight)
    const noMirror = optionalBoolean(action.noMirror, 'action noMirror')
    const movement = action.movement === undefined
      ? (pool === 'move' ? { minDist: 60, maxDist: 240, margin: 20, leadSec: 2, tailSec: 2 } : undefined)
      : parseMovement(action.movement)
    const sleepPhase = pool === 'sleep'
      ? (action.sleepPhase === undefined ? undefined : sleepPhases.includes(action.sleepPhase as PetSleepPhase) ? action.sleepPhase as PetSleepPhase : (() => { throw new Error('invalid appearance sleep phase') })())
      : undefined
    const absolutePath = assets.resolveFile(file)
    if (absolutePath === undefined) throw new Error(`missing appearance asset: ${file}`)
    containedFile(assets.root, absolutePath)
    return {
      name, file, absolutePath, mediaType, role, pool,
      ...(category === undefined ? {} : { category }),
      ...(weight === undefined ? {} : { weight }),
      ...(noMirror === undefined ? {} : { noMirror }),
      ...(movement === undefined ? {} : { movement }),
      ...(sleepPhase === undefined ? {} : { sleepPhase }),
      appearanceId: id, appearanceVersion: version,
      identity: JSON.stringify([id, version, name, file]),
    }
  })
  const idleActions = actions.filter(action => action.role === 'idle')
  const idleAction = idleActions[0]
  if (idleActions.length !== 1 || !idleAction) throw new Error('appearance requires exactly one idle action')
  return { id, version, actions, idleAction, scheduler: parseScheduler(input.scheduler, actions) }
}

/**
 * 从当前形象目录解析动作，并拒绝其他形象或旧版本的指令。
 * @param appearance 当前已校验形象。
 * @param request 动作名与取得目录时的形象身份。
 * @returns 同形象同版本的动作。
 */
export function resolveAppearanceAction(
  appearance: ValidatedAppearance,
  request: { appearanceId: string; appearanceVersion: string; name: string },
): AppearanceAction {
  if (request.appearanceId !== appearance.id || request.appearanceVersion !== appearance.version) {
    throw new Error('stale appearance action request')
  }
  const action = appearance.actions.find(candidate => candidate.name === request.name)
  if (!action) throw new Error(`unknown appearance action: ${request.name}`)
  return action
}
