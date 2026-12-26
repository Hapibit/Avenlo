/**
 * Action-level execution helpers backing {@link createCuaWorkerDispatcher}:
 * Win32 fast-mouse single-step execution and `@trycua/cua-driver` native action dispatch.
 */
import { setImmediate as yieldForInput } from 'node:timers/promises'
import {
  escalateUnavailable, ESCALATION_REASONS, ESCALATION_TARGETS, fastMouseOptionsFromParams,
  normalizeCallToolOutcome, parseToolRawJson, serializeCallToolPayload, throwIfCallToolError,
} from './cua-worker-protocol.ts'
import { asFiniteNumber, pickDefined } from './internal-utils.ts'
import { guardPointerOwner, type PointerOwner } from './skydive-pointer.ts'
import { ObservationError } from './types.ts'
import type { CuaActionResult, CuaDriverInstance, CuaDriverModule } from './types.ts'
import { isMouseSpeedProfile, type FastMousePoint, type FastMouseStep } from './types-fast-control.ts'
import { assertSignalNotAborted, reportObservationUnexpectedFallback } from './ui-tree-utils.ts'
import { FOREGROUND_TEXT_CHUNK_UNITS } from './win32-fast-keyboard.ts'
import { executeFastMouseBatch, type Win32MouseFfi } from './win32-fast-mouse.ts'
import type { Win32RoiCaptureFfi } from './win32-fast-roi-diff.ts'
import { createPreClickRoiCaptureSlot } from './win32-worker-guard.ts'

const asString = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined
const asBoolean = (value: unknown): boolean | undefined => typeof value === 'boolean' ? value : undefined

/** The planned endpoint alone cannot confirm where Windows put the shared cursor. */
export function readConfirmedCursor(ffi: Win32MouseFfi, expected: FastMousePoint) {
  try {
    const point = ffi.getCursorPos()
    if (point && Math.abs(point.x - expected.x) <= 1 && Math.abs(point.y - expected.y) <= 1) {
      return { observedCursorX: point.x, observedCursorY: point.y }
    }
  } catch (error) {
    // The input has already been delivered. Never turn a failed visual readback into a retry.
    reportObservationUnexpectedFallback('Skydive cursor readback', error, 'process')
  }
  return undefined
}

/** Execute one foreground Win32 fast-mouse step with optional pre-click ROI capture and cursor readback. */
export async function executeWin32FastMouseSingleStep(input: {
  readonly actionKind: string
  readonly params: Readonly<Record<string, unknown>>
  readonly fastStep: FastMouseStep
  readonly fastFfi: Win32MouseFfi
  readonly physical: boolean
  readonly windowPid: number | undefined
  readonly targetWinId: bigint | undefined
  readonly expectedExePath: string | undefined
  readonly signal: AbortSignal
  readonly resolvePointerOwner: () => PointerOwner | undefined
  readonly resolveRoiCaptureFfi: () => Win32RoiCaptureFfi | null
  readonly sampleForeground: () => unknown
}): Promise<Record<string, unknown>> {
  const {
    actionKind, params, fastStep, fastFfi, physical, windowPid, targetWinId, expectedExePath,
    signal, resolvePointerOwner, resolveRoiCaptureFfi, sampleForeground,
  } = input
  const rawSpeed = params.mouseSpeed ?? params.speedProfile
  if (physical && rawSpeed !== undefined && !isMouseSpeedProfile(rawSpeed)) {
    throw new ObservationError('INVALID_ACTION', '控屏鼠标移动轨迹参数无效。')
  }
  const mouseOptions = fastMouseOptionsFromParams(params, signal)
  const effectiveMouseOptions = physical
    ? { ...mouseOptions, speedProfile: mouseOptions.speedProfile ?? 'instant' }
    : mouseOptions
  const hasCoords = fastStep.kind !== 'scroll'
    || (fastStep.x === undefined) === (fastStep.y === undefined)
  if (physical && !hasCoords) {
    throw new ObservationError('INVALID_ACTION', '控屏要求指定鼠标位置和受控移动轨迹。')
  }
  const isClickStep = fastStep.kind === 'click' || fastStep.kind === 'right_click'
    || fastStep.kind === 'double_click' || fastStep.kind === 'triple_click'
  const preClickSlot = params.capturePreClickRoi === true && isClickStep
    ? createPreClickRoiCaptureSlot(resolveRoiCaptureFfi)
    : undefined
  const fgBefore = sampleForeground()
  const fastRes = await executeFastMouseBatch([fastStep], fastFfi, {
    ...effectiveMouseOptions,
    ...(preClickSlot === undefined ? {} : { onBeforeClickDown: preClickSlot.onBeforeClickDown }),
    ...(physical ? { assertHit: guardPointerOwner(resolvePointerOwner(), windowPid, targetWinId, expectedExePath) } : {}),
  })
  if (fastRes.aborted) {
    throw new ObservationError(
      'ABORTED',
      fastRes.abortDetail ?? `observation: Win32 fast mouse aborted (${fastRes.abortReason ?? 'manual_abort'})`,
    )
  }
  const performed = actionKind === 'move' ? 'hover' : actionKind
  const coordMeta: Record<string, unknown> = fastStep.kind === 'drag'
    ? { x: fastStep.x, y: fastStep.y, toX: fastStep.toX, toY: fastStep.toY }
    : (fastStep.kind === 'scroll' ? {} : { x: fastStep.x, y: fastStep.y })
  const abortedAfterMouse = (s: AbortSignal): boolean => s.aborted
  const fgAfter = sampleForeground()
  return {
    performed,
    deliveryMode: 'foreground',
    fastMouse: true,
    elapsedMs: fastRes.elapsedMs,
    finalX: fastRes.finalPos.x,
    finalY: fastRes.finalPos.y,
    ...(physical && fastRes.dispatchedEvents > 0 && !abortedAfterMouse(signal)
      ? readConfirmedCursor(fastFfi, fastRes.finalPos) : undefined),
    ...(fgBefore ? { fgBefore } : {}),
    ...(fgAfter ? { fgAfter } : {}),
    ...preClickSlot?.readFields(),
    ...coordMeta,
  }
}

/** Dispatch one non-fast-path control action through the loaded `@trycua/cua-driver` instance. */
export async function executeCuaDriverAction(input: {
  readonly actionKind: string
  readonly params: Readonly<Record<string, unknown>>
  readonly loadedMod: CuaDriverModule
  readonly instance: CuaDriverInstance
  readonly windowPid: number | undefined
  readonly targetWinId: bigint | undefined
  readonly displayId: string
  readonly signal: AbortSignal
  readonly callToolDeliveryModeTools: ReadonlySet<string>
  readonly pointerGuard: (() => void) | undefined
  readonly resolveFastMouseFfi: () => Win32MouseFfi | null
}): Promise<Record<string, unknown>> {
  const {
    actionKind, params, loadedMod, instance, windowPid, targetWinId, displayId,
    signal, callToolDeliveryModeTools, pointerGuard, resolveFastMouseFfi,
  } = input

  const cuaTarget = windowPid !== undefined && targetWinId !== undefined
    ? new loadedMod.ActionTarget.Window({ pid: windowPid, windowId: targetWinId })
    : new loadedMod.ActionTarget.Desktop({ displayId })
  const deliveryModeParam = asString(params.deliveryMode) ?? 'background'
  const deliveryMode = deliveryModeParam === 'foreground'
    ? loadedMod.InputDeliveryMode.Foreground
    : loadedMod.InputDeliveryMode.Background
  const elementToken = asString(params.elementToken)
  const snapshotId = asString(params.snapshotId)
  const fromZoom = asBoolean(params.fromZoom) === true
    && elementToken === undefined
    && asString(params.coordinateSpace) !== 'screen'

  const tokenPayload = elementToken !== undefined
    ? { element_token: elementToken, ...(snapshotId !== undefined ? { snapshot_id: snapshotId } : {}) }
    : {}
  const runNormalizedCallTool = async (
    toolName: string,
    performed: string,
    payload: Readonly<Record<string, unknown>>,
    extra: Readonly<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> => {
    const res = await instance.callTool(toolName, serializeCallToolPayload(payload, targetWinId), { signal })
    return normalizeCallToolOutcome(performed, deliveryModeParam, res, extra)
  }

  const runDriverOrCallTool = async (
    toolPayload: Readonly<Record<string, unknown>>,
    extra: Readonly<Record<string, unknown>>,
    fallbackCall: () => Promise<unknown>,
  ): Promise<Record<string, unknown>> => {
    if (windowPid === undefined && deliveryModeParam === 'background') return escalateUnavailable(actionKind, extra)
    if (windowPid !== undefined && targetWinId !== undefined && callToolDeliveryModeTools.has(actionKind)) {
      return runNormalizedCallTool(actionKind, actionKind, { pid: windowPid, delivery_mode: deliveryModeParam, ...toolPayload }, extra)
    }
    await fallbackCall()
    return { performed: actionKind, deliveryMode: deliveryModeParam, ...extra }
  }

  switch (actionKind) {
    case 'click': {
      const x = asFiniteNumber(params.x) ?? 0
      const y = asFiniteNumber(params.y) ?? 0
      const button = asString(params.button) ?? 'left'
      const clickExtra = elementToken === undefined ? { x, y } : { elementToken }
      const clickOutcomeMeta = { ...clickExtra, ...pickDefined({ snapshotId }) }
      if ((fromZoom || button !== 'left') && windowPid !== undefined && targetWinId !== undefined) {
        return runNormalizedCallTool('click', 'click', {
          pid: windowPid,
          delivery_mode: deliveryModeParam,
          button,
          count: 1,
          ...(fromZoom ? { from_zoom: true } : {}),
          ...(elementToken !== undefined ? tokenPayload : { x, y }),
        }, clickOutcomeMeta)
      }
      const position = elementToken !== undefined
        ? new loadedMod.ClickPosition.Element({ elementToken })
        : new loadedMod.ClickPosition.Coordinates({ x, y })
      const clickRes: CuaActionResult = await instance.click({ target: cuaTarget, position, deliveryMode }, { signal })
      if (clickRes.escalation !== undefined) {
        return {
          performed: 'click',
          deliveryMode: deliveryModeParam,
          escalated: true,
          escalationTarget: ESCALATION_TARGETS[clickRes.escalation.target] ?? 'foreground',
          escalationReason: ESCALATION_REASONS[clickRes.escalation.reason] ?? 'delivery_failed',
          ...clickOutcomeMeta,
        }
      }
      if (clickRes.effect === 4) {
        return escalateUnavailable('click', clickExtra, deliveryModeParam, 'permission_required')
      }
      return {
        performed: 'click',
        deliveryMode: clickRes.delivery?.mode === loadedMod.InputDeliveryMode.Foreground ? 'foreground' : deliveryModeParam,
        ...clickOutcomeMeta,
      }
    }
    case 'right_click': {
      const x = asFiniteNumber(params.x) ?? 0
      const y = asFiniteNumber(params.y) ?? 0
      const clickExtra = elementToken === undefined ? { x, y } : { elementToken }
      const clickOutcomeMeta = { ...clickExtra, ...pickDefined({ snapshotId }) }
      if (windowPid !== undefined && targetWinId !== undefined) {
        return runNormalizedCallTool('click', 'right_click', {
          pid: windowPid,
          delivery_mode: deliveryModeParam,
          button: 'right',
          count: 1,
          ...(fromZoom ? { from_zoom: true } : {}),
          ...(elementToken !== undefined ? tokenPayload : { x, y }),
        }, clickOutcomeMeta)
      }
      return runNormalizedCallTool('click', 'right_click', {
        delivery_mode: deliveryModeParam,
        button: 'right',
        count: 1,
        ...(elementToken !== undefined ? tokenPayload : { x, y }),
      }, clickOutcomeMeta)
    }
    case 'double_click':
    case 'triple_click': {
      const x = asFiniteNumber(params.x) ?? 0
      const y = asFiniteNumber(params.y) ?? 0
      const button = asString(params.button) ?? 'left'
      return runNormalizedCallTool(actionKind, actionKind, {
        ...(windowPid !== undefined && targetWinId !== undefined ? { pid: windowPid } : {}),
        delivery_mode: deliveryModeParam,
        button,
        ...(fromZoom ? { from_zoom: true } : {}),
        ...(elementToken !== undefined ? tokenPayload : { x, y }),
      }, { ...(elementToken === undefined ? { x, y } : { elementToken }), ...pickDefined({ snapshotId }) })
    }
    case 'hover': {
      const x = asFiniteNumber(params.x) ?? 0
      const y = asFiniteNumber(params.y) ?? 0
      if (deliveryModeParam === 'background') return escalateUnavailable('hover', { x, y })
      await instance.moveCursor({ x, y, target: cuaTarget }, { signal })
      return { performed: 'hover', deliveryMode: 'foreground', x, y }
    }
    case 'drag': {
      const x = asFiniteNumber(params.x) ?? 0, y = asFiniteNumber(params.y) ?? 0
      const toX = asFiniteNumber(params.toX) ?? 0, toY = asFiniteNumber(params.toY) ?? 0
      return runDriverOrCallTool(
        { from_x: x, from_y: y, to_x: toX, to_y: toY, ...(fromZoom ? { from_zoom: true } : {}) },
        { x, y, toX, toY },
        () => instance.drag({ startX: x, startY: y, endX: toX, endY: toY, target: cuaTarget }, { signal }),
      )
    }
    case 'scroll': {
      const deltaX = asFiniteNumber(params.deltaX) ?? 0
      const deltaY = asFiniteNumber(params.deltaY) ?? 0
      const rawX = asFiniteNumber(params.x)
      const rawY = asFiniteNumber(params.y)
      const fallbackCursor = rawX === undefined || rawY === undefined ? resolveFastMouseFfi()?.getCursorPos() : null
      const x = rawX ?? fallbackCursor?.x ?? 0
      const y = rawY ?? fallbackCursor?.y ?? 0
      const amount = Math.max(1, Math.abs(Math.round(deltaY !== 0 ? deltaY : deltaX)))
      const dirName = deltaY !== 0 ? (deltaY < 0 ? 'down' : 'up') : (deltaX < 0 ? 'left' : 'right')
      const direction = deltaY !== 0
        ? (deltaY < 0 ? (loadedMod.ScrollDirection?.Down ?? 1) : (loadedMod.ScrollDirection?.Up ?? 0))
        : (deltaX < 0 ? (loadedMod.ScrollDirection?.Left ?? 2) : (loadedMod.ScrollDirection?.Right ?? 3))
      return runDriverOrCallTool(
        { direction: dirName, amount, ...pickDefined({ x: rawX, y: rawY }) },
        {},
        () => instance.scroll({ x, y, direction, amount: BigInt(amount), target: cuaTarget }, { signal }),
      )
    }
    case 'type_text': {
      const text = asString(params.text) ?? ''
      const typePart = (part: string) => runDriverOrCallTool(
        { text: part, ...tokenPayload },
        { length: part.length },
        () => instance.typeText({ text: part, target: cuaTarget }, { signal }),
      )
      if (!pointerGuard || text.length <= FOREGROUND_TEXT_CHUNK_UNITS) return typePart(text)
      // A missing native fast path must not create an uninterruptible driver fallback.
      let start = 0
      while (start < text.length) {
        if (start) {
          await yieldForInput()
          assertSignalNotAborted(signal)
          pointerGuard()
        }
        let end = Math.min(text.length, start + FOREGROUND_TEXT_CHUNK_UNITS)
        const last = text.charCodeAt(end - 1)
        if (end < text.length && ((last >= 0xd800 && last <= 0xdbff) || (last === 13 && text.charCodeAt(end) === 10))) end--
        const result = await typePart(text.slice(start, end))
        if (result.escalated === true) {
          if (!start) return result
          throw new ObservationError('CONTROL_DENIED', '部分文字已输入，禁止自动重放。')
        }
        start = end
      }
      return { performed: 'type_text', deliveryMode: deliveryModeParam, length: text.length }
    }
    case 'press_key': {
      const key = asString(params.key) ?? ''
      return runDriverOrCallTool({ key }, { key }, () => instance.pressKey({ key, target: cuaTarget }, { signal }))
    }
    case 'hotkey': {
      const keys = Array.isArray(params.keys) ? params.keys.filter((k): k is string => typeof k === 'string') : []
      return runDriverOrCallTool({ keys }, {}, () => instance.hotkey({ keys, target: cuaTarget }, { signal }))
    }
    case 'invoke_element':
    case 'set_value': {
      const isSetValue = actionKind === 'set_value'
      const text = asString(params.text) ?? ''
      const res = await instance.callTool(
        actionKind,
        serializeCallToolPayload(
          {
            ...(windowPid !== undefined && targetWinId !== undefined ? { pid: windowPid } : {}),
            delivery_mode: deliveryModeParam,
            ...tokenPayload,
            ...pickDefined({
              automationId: asString(params.automationId),
              name: asString(params.name),
              controlType: asString(params.controlType),
              ...(isSetValue ? { value: text } : { pattern: asString(params.pattern) }),
            }),
          },
          targetWinId,
        ),
        { signal },
      )
      return normalizeCallToolOutcome(
        actionKind,
        deliveryModeParam,
        res,
        isSetValue ? { valueLength: text.length } : {},
      )
    }
    case 'bring_to_front': {
      if (windowPid !== undefined && targetWinId !== undefined) {
        const res = await instance.callTool('bring_to_front', serializeCallToolPayload({ pid: windowPid }, targetWinId), { signal })
        throwIfCallToolError('bring_to_front', res, parseToolRawJson(res.rawJson))
        return { performed: 'bring_to_front' }
      }
      break
    }
  }

  throw new ObservationError('INVALID_ACTION', `observation: worker 不支持的动作 "${actionKind}"`)
}
