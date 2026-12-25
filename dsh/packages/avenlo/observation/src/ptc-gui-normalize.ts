/**
 * Pre-consent argument normalization helpers keeping `ptc-gui-bridge.ts` in strict parity
 * with top-level observation tool schemas and alias rules.
 * @module @deepseek-ai/dsh-avenlo-observation/src/ptc-gui-normalize
 */
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { asFiniteNumber, asNonEmptyString, pickDefined } from './internal-utils.ts'
import {
  assertNoUnknownObsKeys,
  collectStringRecord,
  normalizeL1ConnectorParams,
  resolveBrowserActArgs,
  resolveObsBoolAlias,
  resolveObsStringAlias,
  sanitizeZoomInstruction,
} from './tools-schemas-parse.ts'
import { ObservationError } from './types.ts'
import type { L1ConnectorAction } from './types.ts'
import { isPlainObject } from './ui-tree-utils.ts'

export function normalizePtcObserveScreenArgs(args: Record<string, unknown>) {
  assertNoUnknownObsKeys(
    args,
    ['target', 'include_screenshot', 'includeScreenshot', 'include_ui_tree', 'includeUiTree', 'detail', 'ui_query', 'uiQuery', 'annotate_som', 'annotateSom'],
    ['target', 'include_screenshot', 'include_ui_tree', 'detail', 'ui_query', 'annotate_som'],
    'gui.observeScreen',
  )
  const rawDetail = asNonEmptyString(args.detail)
  if (args.detail !== undefined && rawDetail !== 'high' && rawDetail !== 'standard') {
    throw new ToolArgsError(['observation (gui.observeScreen): detail 仅支持 "standard" 或 "high"'])
  }
  const detail: 'standard' | 'high' | undefined = rawDetail === 'high' || rawDetail === 'standard' ? rawDetail : undefined
  return {
    target: asNonEmptyString(args.target),
    includeScreenshot: resolveObsBoolAlias(args, 'include_screenshot', 'includeScreenshot'),
    includeUiTree: resolveObsBoolAlias(args, 'include_ui_tree', 'includeUiTree'),
    detail,
    uiQuery: resolveObsStringAlias(args, 'ui_query', 'uiQuery'),
    annotateSom: resolveObsBoolAlias(args, 'annotate_som', 'annotateSom'),
  }
}

export function normalizePtcZoomArgs(args: Record<string, unknown>) {
  assertNoUnknownObsKeys(
    args,
    ['target', 'x1', 'y1', 'x2', 'y2', 'from_zoom', 'fromZoom', 'description', 'query', 'instruction'],
    ['target', 'x1', 'y1', 'x2', 'y2', 'from_zoom', 'description', 'query', 'instruction'],
    'gui.zoom',
  )
  const x1 = asFiniteNumber(args.x1)
  const y1 = asFiniteNumber(args.y1)
  const x2 = asFiniteNumber(args.x2)
  const y2 = asFiniteNumber(args.y2)
  if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) {
    throw new ObservationError('INVALID_ACTION', 'observation: gui.zoom 需要数值参数 x1, y1, x2, y2')
  }
  return {
    x1, y1, x2, y2,
    ...pickDefined({
      target: asNonEmptyString(args.target),
      fromZoom: resolveObsBoolAlias(args, 'from_zoom', 'fromZoom'),
      description: sanitizeZoomInstruction([args.instruction, args.description, args.query]),
    }),
    persistScreenshot: false,
  }
}

export function normalizePtcVerifyStateArgs(args: Record<string, unknown>) {
  assertNoUnknownObsKeys(
    args,
    ['target', 'pid', 'windowId', 'window_id', 'expect', 'timeoutMs', 'timeout_ms', 'stableSamples', 'stable_samples', 'includeScreenshot', 'include_screenshot'],
    ['target', 'pid', 'windowId', 'expect', 'timeoutMs', 'stableSamples', 'includeScreenshot'],
    'gui.verifyState',
  )
  const expectList = Array.isArray(args.expect)
    ? args.expect.filter((item): item is Readonly<Record<string, unknown>> => isPlainObject(item))
    : []
  if (expectList.length === 0) {
    throw new ObservationError('INVALID_ACTION', 'observation: gui.verifyState 必须提供非空 expect 条件数组')
  }
  return {
    rawTarget: asNonEmptyString(args.target),
    expectList,
    pid: asFiniteNumber(args.pid),
    windowId: resolveObsStringAlias(args, 'window_id', 'windowId'),
    timeoutMs: asFiniteNumber(args.timeoutMs ?? args.timeout_ms),
    stableSamples: asFiniteNumber(args.stableSamples ?? args.stable_samples),
    includeScreenshot: resolveObsBoolAlias(args, 'include_screenshot', 'includeScreenshot'),
  }
}

export function normalizePtcOcrArgs(args: Record<string, unknown>) {
  assertNoUnknownObsKeys(args, ['target'], ['target'], 'gui.ocr')
  return { target: asNonEmptyString(args.target) }
}

export function normalizePtcBrowserArgs(args: Record<string, unknown>, toolName: string): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) {
    if (k === 'profileAttachConfirmed' || k === 'profile_attach_confirmed') continue
    sanitized[k] = v
  }
  return resolveBrowserActArgs(sanitized, toolName)
}

export function normalizePtcL1Args(args: Record<string, unknown>): L1ConnectorAction {
  assertNoUnknownObsKeys(args, ['connector', 'operation', 'target', 'params'], ['connector', 'operation', 'target', 'params'], 'gui.l1')
  const connector = asNonEmptyString(args.connector) as L1ConnectorAction['connector']
  const operation = asNonEmptyString(args.operation) ?? ''
  return {
    connector,
    operation,
    ...pickDefined({ target: asNonEmptyString(args.target) }),
    params: normalizeL1ConnectorParams(args.params),
  }
}

export function normalizePtcReplaySkillArgs(args: Record<string, unknown>) {
  assertNoUnknownObsKeys(args, ['skillId', 'skill_id', 'params'], ['skillId', 'params'], 'gui.replaySkill')
  const skillId = resolveObsStringAlias(args, 'skill_id', 'skillId')
  if (skillId === undefined || skillId.trim().length === 0) {
    throw new ObservationError('INVALID_ACTION', 'observation: gui.replaySkill 必须提供 skillId 字段')
  }
  return { skillId: skillId.trim(), params: collectStringRecord(args.params) }
}
