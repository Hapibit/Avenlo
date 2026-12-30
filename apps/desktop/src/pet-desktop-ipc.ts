/**
 * Desktop pet lease state types plus command, renderer report, notice, and input/move IPC handlers.
 */

import { screen, type BrowserWindow } from 'electron'
import type {
  PetCallState, PetChatState, PetDesktopBounds, PetDesktopCommand,
  PetDesktopEvent, PetDesktopHome, PetDesktopMessage, PetFeedingTreat,
  PetGestureKind, PetTodoResult, PetWhisperNotice,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetPlaybackReceipt, PlaybackIdentity } from '@deepseek-ai/dsh-avenlo-pet/types'
import { clearPetActivationTimer, type PetAppearanceLease } from './pet-desktop-assets.ts'
import type { DesktopPetHudMessage } from './pet-ipc.ts'
import {
  ALLOWED_NOTICE_ACTION_HINTS, bool, bounds, canonical, enumChoice, hasControlCharacter,
  identity, identityKeys, inputRectangle, inputRectangles, noticeText, object, opt,
  pickDefined, positive, recordBoundedSeen, sanitizeWorkText, text,
  validateBehaviorCommand, validateBubbleActions, validateBubbleCapsule, validateChatAffectCommand,
  validateCompanionStateCommand, validateDropFilesEvent, validateEdgePeekCommand,
  validateNoticeImageName, validateSpeakingCommand, validateTodoNoticeItems,
  validateTodoRequestPayload, validateWalkToCommand, validateWindowSupervisorCommand,
} from './pet-ipc-validators.ts'

export interface ReadyWaiter {
  resolve(): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

export interface PetLease extends PetAppearanceLease {
  ownerToken: string | undefined
  ownerEpoch: string | undefined
  tagged: boolean
  petContents: BrowserWindow['webContents']
  ownerContents: BrowserWindow['webContents']
  loaded: boolean
  rendererReady: boolean
  readyAnnounced: boolean
  waiters: Set<ReadyWaiter>
  command?: Extract<PetDesktopCommand, { kind: 'play' }> | undefined
  todoRequests: Map<string, 'list' | 'add' | 'update' | 'remove'>
  todoSeen: Set<string>
  reminderPending: Map<string, number>
  reminderSeen: Set<string>
  commands: Map<string, PlaybackIdentity>
  /** 用户原始配置的普通宠物逻辑尺寸与位置（未被小屏/sizePercent 截断）。 */
  configuredBounds: PetDesktopBounds
  /** 当前生效的普通宠物锚点（已按目标显示器工作区适配）；transient move 不改它。 */
  normalBounds: PetDesktopBounds
  lastPrimarySide?: 'left' | 'right' | 'center' | undefined
  home?: PetDesktopHome
  sizePercent?: number
  menuOpen?: boolean
  sleeping?: boolean
  softSleeping?: boolean
  companionSleeping?: boolean
  panicHidden?: boolean
  unbind: () => void
}

export interface PetIpcHandlerDeps {
  readonly notify: (lease: PetLease, event: PetDesktopEvent) => void
  readonly send: (lease: PetLease, message: PetDesktopMessage | DesktopPetHudMessage) => void
  readonly rendererIdentity: (lease: PetLease) => { readonly identity?: { readonly petId: string; readonly ownerEpoch: string } }
  readonly syncLeasePrimarySide: (lease: PetLease) => void
  readonly syncLeaseGazeSuppressed: (lease: PetLease) => void
  readonly syncVisibilityChange?: () => void
  readonly commitLayoutAndNotify: (lease: PetLease) => void
}

const NOTICE_PRIORITIES = ['normal', 'interactive'] as const
const NOTICE_REACTIONS = ['aha', 'confused', 'explored'] as const
const CHAT_STATES: readonly PetChatState[] = ['sending', 'sent', 'failed', 'unconfirmed']
const CALL_STATES = ['connecting', 'connected', 'speaking', 'ended', 'failed', 'unconfirmed'] as const
const WORK_STATES = ['idle', 'thinking', 'working', 'result', 'waiting', 'success', 'error'] as const
const WORK_SESSION_STATES = ['thinking', 'working', 'result', 'waiting', 'success', 'error'] as const
const GESTURE_KINDS: readonly PetGestureKind[] = ['petting', 'poke', 'tickle', 'soothe', 'tail-slap', 'sulking']
const FEEDING_TREATS: readonly PetFeedingTreat[] = ['meal', 'drink', 'token']
const RECEIPT_STATUSES = ['playing', 'ended', 'failed', 'cancelled'] as const
const CALL_ACTIONS = ['hangup', 'mute', 'interrupt'] as const
const SIMPLE_REPORT_EVENTS = ['stop-request', 'hide-request', 'panic-toggle', 'balance-request'] as const

function parseWorkCommand(input: Record<string, unknown>, generation: number): Extract<PetDesktopCommand, { kind: 'work' }> {
  const state = enumChoice(input.state, WORK_STATES, 'invalid pet work state')
  const task = opt(input.task, v => text(v, 'task', 40))
  type ValidWorkSession = NonNullable<Extract<PetDesktopCommand, { kind: 'work' }>['sessions']>[number]
  let sessions: ValidWorkSession[] | undefined
  if (Array.isArray(input.sessions)) {
    sessions = input.sessions.slice(0, 8).flatMap((rawItem: unknown): ValidWorkSession[] => {
      if (rawItem === null || typeof rawItem !== 'object') return []
      const row = rawItem as Record<string, unknown>
      const sessionId = typeof row.sessionId === 'string' && !hasControlCharacter(row.sessionId)
        ? row.sessionId.trim().slice(0, 128)
        : ''
      const itemState = WORK_SESSION_STATES.find(s => s === row.state)
      if (!sessionId || itemState === undefined) return []
      const normalizedTask = sanitizeWorkText(row.task, 40)
      return [{
        sessionId,
        title: sanitizeWorkText(row.title, 48),
        state: itemState,
        task: normalizedTask.length > 0 ? normalizedTask : null,
        updatedAt: typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : Date.now(),
      }]
    })
  }
  return pickDefined({
    kind: 'work' as const,
    generation,
    state,
    task,
    sessions: sessions !== undefined && sessions.length > 0 ? sessions : undefined,
  })
}

/** Build the primary-to-pet command validator & state-transition dispatch table. */
export function createPetCommandHandlers(
  deps: Pick<PetIpcHandlerDeps, 'syncLeaseGazeSuppressed' | 'syncVisibilityChange'>,
): Record<string, (lease: PetLease, input: Record<string, unknown>) => PetDesktopCommand | undefined> {
  return {
    'walk-to': (l, i) => validateWalkToCommand(i, l.generation),
    'edge-peek': (l, i) => validateEdgePeekCommand(i, l.generation),
    'window-supervisor': (l, i) => {
      const cmd = validateWindowSupervisorCommand(i, l.generation)
      l.handle.setWindowSupervisor?.(cmd.enabled)
      return cmd
    },
    'chat-affect': (l, i) => validateChatAffectCommand(i, l.generation),
    'companion-state': (l, i) => {
      const validated = validateCompanionStateCommand(i, l.generation)
      if (validated.primarySide !== undefined) l.lastPrimarySide = validated.primarySide
      if (validated.command.fullscreenSuppressed !== undefined) l.handle.setFullscreenSuppressed(validated.command.fullscreenSuppressed)
      if (validated.command.resting !== undefined) {
        l.companionSleeping = validated.command.resting === 'sleep'
        deps.syncLeaseGazeSuppressed(l)
      }
      return validated.command
    },
    'soft-sleep': (l, i) => {
      const sleeping = bool(i.sleeping, 'invalid pet soft-sleep state')
      l.softSleeping = sleeping
      deps.syncLeaseGazeSuppressed(l)
      return { kind: 'soft-sleep', generation: l.generation, sleeping }
    },
    'panic-hide': (l, i) => {
      const hidden = bool(i.hidden, 'invalid pet panic-hide state')
      l.panicHidden = hidden
      l.handle.setPanicHidden?.(hidden)
      deps.syncVisibilityChange?.()
      return { kind: 'panic-hide', generation: l.generation, hidden }
    },
    speaking: (l, i) => validateSpeakingCommand(i, l.generation),
    behavior: (l, i) => {
      const cmd = validateBehaviorCommand(i, l.generation)
      l.handle.setLockScreen(cmd.switches.lockScreen)
      return cmd
    },
    work: (l, i) => parseWorkCommand(i, l.generation),
    stop: (l, i) => {
      const commandId = text(i.commandId, 'commandId', 256)
      // 动作可能已自然结束；迟到的停止不得取消后继动作，也不升级为连接故障。
      return l.command?.identity.commandId === commandId ? { kind: 'stop', generation: l.generation, commandId } : undefined
    },
    play: (l, i) => {
      const commandIdentity = identity(i.identity)
      if (commandIdentity.petId !== l.petId) throw new Error('pet command identity does not match pet window')
      const active = l.active
      if (!active || commandIdentity.rendererGeneration !== l.generation
        || commandIdentity.appearanceRevision !== active.appearanceRevision || i.appearanceId !== active.appearanceId
        || i.appearanceVersion !== active.appearanceVersion) throw new Error('pet command requires matching prepared appearance')
      const name = canonical(i.name, 'action name')
      if (!active.assets.some(asset => asset.name === name)) throw new Error('pet unknown action')
      const running = l.command
      if (running && identityKeys.every(k => commandIdentity[k] === running.identity[k]) && name === running.name) {
        return undefined
      }
      const cmd: Extract<PetDesktopCommand, { kind: 'play' }> = {
        kind: 'play', generation: l.generation, identity: commandIdentity,
        appearanceId: active.appearanceId, appearanceVersion: active.appearanceVersion, name,
      }
      l.command = cmd
      l.commands.set(commandIdentity.commandId, commandIdentity)
      while (l.commands.size > 32) {
        const oldest = l.commands.keys().next().value
        if (oldest === undefined) break
        l.commands.delete(oldest)
      }
      return cmd
    },
  }
}

/** Build the pet-renderer-to-primary event report validation & forwarding dispatch table. */
export function createPetReportHandlers(
  deps: Pick<PetIpcHandlerDeps, 'notify' | 'syncLeasePrimarySide' | 'syncLeaseGazeSuppressed'>,
): Record<string, (lease: PetLease, input: Record<string, unknown>) => void> {
  const { notify, syncLeasePrimarySide, syncLeaseGazeSuppressed } = deps
  const handlers: Record<string, (lease: PetLease, input: Record<string, unknown>) => void> = {
    gesture: (l, i) => {
      notify(l, {
        type: 'gesture', generation: l.generation,
        kind: enumChoice(i.kind, GESTURE_KINDS, 'invalid pet gesture kind'),
        gestureId: positive(i.gestureId, 'gestureId'),
      })
    },
    'ptt-voice': (l, i) => {
      notify(l, { type: 'ptt-voice', generation: l.generation, active: bool(i.active, 'invalid pet ptt-voice active flag') })
    },
    feeding: (l, i) => {
      notify(l, { type: 'feeding', generation: l.generation, treat: enumChoice(i.treat, FEEDING_TREATS, 'invalid pet feeding treat') })
    },
    'drop-files': (l, i) => { notify(l, validateDropFilesEvent(i, l.generation)) },
    'bubble-action': (l, i) => {
      const actionId = text(i.actionId, 'actionId', 64)
      const noticeId = opt(i.noticeId, v => text(v, 'noticeId', 128))
      const sessionId = opt(i.sessionId, v => text(v, 'sessionId', 128))
      const draft = opt(i.draft, v => text(v, 'draft', 512))
      notify(l, pickDefined({ type: 'bubble-action' as const, generation: l.generation, actionId, noticeId, sessionId, draft }))
    },
    'asset-ack': (l, i) => {
      const candidate = l.candidate, ack = l.assetAck
      if (!candidate || !ack || i.requestId !== candidate.requestId || i.appearanceRevision !== candidate.appearanceRevision
        || i.name !== ack.name) throw new Error('pet asset acknowledgement identity mismatch')
      clearTimeout(ack.timer); l.assetAck = undefined; ack.resolve()
      notify(l, {
        type: 'asset-ack', generation: l.generation, requestId: candidate.requestId,
        appearanceRevision: candidate.appearanceRevision, name: ack.name,
      })
    },
    prepared: (l, i) => {
      const candidate = l.candidate
      const failingAssetAck = i.ok === false && l.assetAck !== undefined
      if (!candidate || (!l.candidateDelivered && !failingAssetAck) || l.candidatePrepared || i.requestId !== candidate.requestId
        || i.appearanceRevision !== candidate.appearanceRevision || typeof i.ok !== 'boolean') {
        throw new Error('pet prepared identity mismatch')
      }
      const reason = opt(i.reason, v => text(v, 'reason', 1024))
      l.candidateAssets.clear(); l.candidateAssetsGeneration = 0
      l.candidatePrepared = i.ok
      if (!i.ok) {
        l.candidate = undefined
        if (l.assetAck !== undefined) {
          const ack = l.assetAck
          clearTimeout(ack.timer); l.assetAck = undefined
          ack.reject(new Error(reason ?? 'pet asset fetch failed'))
        }
      }
      notify(l, pickDefined({
        type: 'prepared' as const, generation: l.generation, requestId: candidate.requestId,
        appearanceRevision: candidate.appearanceRevision, ok: i.ok, reason,
      }))
    },
    activated: (l, i) => {
      const candidate = l.candidate
      if (!candidate || !l.candidatePrepared || !l.activationRequested || i.requestId !== candidate.requestId
        || i.appearanceRevision !== candidate.appearanceRevision) throw new Error('pet activated identity mismatch')
      clearPetActivationTimer(l)
      l.active = candidate; l.candidate = undefined; l.candidatePrepared = false
      l.activationRequested = false; l.lastPrimarySide = undefined
      notify(l, { type: 'activated', generation: l.generation, requestId: candidate.requestId, appearanceRevision: candidate.appearanceRevision })
      syncLeasePrimarySide(l)
    },
    receipt: (l, i) => {
      const raw = object(i.report, [...identityKeys, 'status', 'reason'])
      const commandId = text(raw.commandId, 'commandId', 256)
      const known = l.commands.get(commandId)
      if (!known || !identityKeys.every(key => raw[key] === known[key])) throw new Error('pet receipt identity mismatch')
      const status = enumChoice(raw.status, RECEIPT_STATUSES, 'invalid pet receipt status')
      const report: PetPlaybackReceipt = pickDefined({ ...known, status, reason: opt(raw.reason, v => text(v, 'reason', 1024)) })
      if (status !== 'playing' && l.command?.identity.commandId === commandId) l.command = undefined
      if (status !== 'playing') l.commands.delete(commandId)
      notify(l, { type: 'receipt', generation: l.generation, report })
    },
    'action-request': (l, i) => { notify(l, { type: 'action-request', generation: l.generation, name: canonical(i.name, 'action name') }) },
    'reminder-receipt': (l, i) => {
      if (l.ownerEpoch === undefined || typeof i.displayed !== 'boolean') throw new TypeError('invalid reminder receipt')
      const requestId = text(i.requestId, 'reminder requestId', 256)
      const expiry = l.reminderPending.get(requestId)
      if (expiry === undefined || !l.reminderPending.delete(requestId)) throw new Error('reminder receipt identity mismatch')
      notify(l, {
        type: 'reminder-receipt', generation: l.generation, requestId,
        displayed: i.displayed && Date.now() < expiry && l.handle.window.isVisible(),
      })
    },
    'whisper-request': (l, i) => {
      if (l.ownerEpoch === undefined) throw new Error('pet whisper requires owner claim')
      notify(l, pickDefined({
        type: 'whisper-request' as const, generation: l.generation,
        requestId: text(i.requestId, 'requestId', 256), imageName: opt(i.imageName, v => text(v, 'imageName', 128)),
      }))
    },
    'sleep-state': (l, i) => {
      const sleeping = bool(i.sleeping, 'invalid pet sleep state')
      l.sleeping = sleeping
      syncLeaseGazeSuppressed(l)
      const hasInteraction = i.interactionId !== undefined || i.interactionStartedAt !== undefined
      if (hasInteraction && l.ownerEpoch === undefined) throw new TypeError('invalid pet sleep interaction')
      notify(l, {
        type: 'sleep-state', generation: l.generation, sleeping,
        ...(hasInteraction ? {
          interactionId: positive(i.interactionId, 'sleep interaction'),
          interactionStartedAt: positive(i.interactionStartedAt, 'sleep interaction start time'),
        } : {}),
      })
    },
    'visibility-state': (l, i) => {
      notify(l, { type: 'visibility-state', generation: l.generation, visible: bool(i.visible, 'invalid pet visibility state') })
    },
    'call-request': (l, i) => { notify(l, { type: 'call-request', generation: l.generation, requestId: text(i.requestId, 'requestId', 256) }) },
    'call-control': (l, i) => {
      notify(l, { type: 'call-control', generation: l.generation, action: enumChoice(i.action, CALL_ACTIONS, 'invalid pet call-control action') })
    },
    'todo-cancel': (l, i) => {
      if (l.ownerEpoch === undefined) throw new Error('pet todo requires owner claim')
      const requestId = text(i.requestId, 'todo requestId', 256)
      if (l.todoRequests.delete(requestId)) notify(l, { type: 'todo-cancel', generation: l.generation, requestId })
    },
    'todo-request': (l, i) => {
      if (l.ownerEpoch === undefined) throw new Error('pet todo requires owner claim')
      const requestId = text(i.requestId, 'todo requestId', 256)
      if (l.todoSeen.has(requestId) || l.todoRequests.has(requestId) || l.todoRequests.size >= 32) {
        throw new Error('pet todo request already pending or limit reached')
      }
      const request = validateTodoRequestPayload(i.request)
      l.todoRequests.set(requestId, request.action)
      recordBoundedSeen(l.todoSeen, requestId)
      try { notify(l, { type: 'todo-request', generation: l.generation, requestId, request }) }
      catch (error) { l.todoRequests.delete(requestId); throw error }
    },
    'input-request': (l, i) => {
      if (typeof i.text !== 'string' || !i.text.trim() || i.text.length > 4096 || hasControlCharacter(i.text, true)) {
        throw new TypeError('invalid pet input text')
      }
      notify(l, {
        type: 'input-request', generation: l.generation, text: i.text,
        requestId: text(i.requestId, 'requestId', 256), attemptId: text(i.attemptId, 'attemptId', 256),
      })
    },
  }
  for (const simpleType of SIMPLE_REPORT_EVENTS) {
    handlers[simpleType] = (l) => { notify(l, { type: simpleType, generation: l.generation }) }
  }
  return handlers
}

/** Validate and deliver a `PET_IPC.notice` payload (including whisper, todo, and reminder sub-payloads). */
export function handlePetNotice(
  input: Record<string, unknown>,
  lease: PetLease,
  deps: Pick<PetIpcHandlerDeps, 'send' | 'rendererIdentity'>,
): void {
  const noticeId = opt(input.noticeId, v => text(v, 'noticeId', 128))
  const priority = opt(input.priority, v => enumChoice(v, NOTICE_PRIORITIES, 'invalid pet notice priority'))
  const reaction = opt(input.reaction, v => enumChoice(v, NOTICE_REACTIONS, 'invalid pet notice reaction'))
  const actionHint = opt(input.actionHint, v => enumChoice(v, ALLOWED_NOTICE_ACTION_HINTS, 'invalid pet notice actionHint'))
  const actions = validateBubbleActions(input.actions)
  const imageName = opt(input.imageName, validateNoticeImageName)
  const capsule = validateBubbleCapsule(input.capsule)
  const call = opt(input.call, (v) => {
    const matched = enumChoice(v, CALL_STATES, 'invalid pet call state')
    return matched as PetCallState
  })
  const chat = opt(input.chat, v => enumChoice(v, CHAT_STATES, 'invalid pet chat state'))
  const sessionId = opt(input.sessionId, v => text(v, 'sessionId', 128))
  if ((chat === undefined) !== (input.requestId === undefined) || (chat === undefined) !== (input.attemptId === undefined)) {
    throw new TypeError('invalid pet chat request identity')
  }
  const requestId = opt(input.requestId, v => text(v, 'requestId', 256))
  const attemptId = opt(input.attemptId, v => text(v, 'attemptId', 256))
  const muted = opt(input.muted, v => bool(v, 'invalid pet mute boolean'))
  const hasDisplayExtras = actions !== undefined || noticeId !== undefined || priority !== undefined || reaction !== undefined
  const hasMediaExtras = imageName !== undefined || capsule !== undefined
  const hasComms = call !== undefined || chat !== undefined || sessionId !== undefined || muted !== undefined

  let whisper: PetWhisperNotice | undefined
  if (input.whisper !== undefined) {
    if (lease.ownerEpoch === undefined || hasComms || hasDisplayExtras) throw new TypeError('invalid pet whisper notice')
    const raw = object(input.whisper, ['state', 'requestId', 'expiresAt', 'automatic'])
    const reqId = text(raw.requestId, 'whisper requestId', 256)
    if (raw.state === 'result') {
      const expiresAt = positive(raw.expiresAt, 'whisper expiry')
      if (raw.automatic !== undefined && raw.automatic !== true) throw new TypeError('invalid pet whisper origin')
      whisper = pickDefined({
        state: 'result' as const,
        requestId: reqId,
        expiresAt,
        automatic: raw.automatic === true ? true as const : undefined,
      })
    } else if (raw.state === 'failed' && raw.expiresAt === undefined && raw.automatic === undefined && !hasMediaExtras) {
      whisper = { state: 'failed', requestId: reqId }
    } else {
      throw new TypeError('invalid pet whisper state')
    }
  }

  let todo: PetTodoResult | undefined
  if (input.todo !== undefined) {
    if (hasDisplayExtras || hasMediaExtras) throw new TypeError('invalid pet todo notice')
    const raw = object(input.todo, ['requestId', 'ok', 'items', 'error'])
    const reqId = text(raw.requestId, 'todo requestId', 256)
    const action = lease.todoRequests.get(reqId)
    if (action === undefined) throw new Error('pet todo request identity mismatch')
    if (raw.ok === false) {
      todo = { requestId: reqId, ok: false, error: text(raw.error, 'todo error', 256) }
    } else if (raw.ok === true && raw.error === undefined) {
      if ((action === 'list') !== (raw.items !== undefined)) throw new TypeError('invalid pet todo result for action')
      todo = pickDefined({ requestId: reqId, ok: true as const, items: validateTodoNoticeItems(raw.items) })
    } else {
      throw new TypeError('invalid pet todo result')
    }
    lease.todoRequests.delete(reqId)
  }

  let reminder: { action: 'show'; requestId: string; expiresAt: number } | { action: 'cancel'; requestId: string } | undefined
  if (input.reminder !== undefined) {
    const blockedReminder = lease.ownerEpoch === undefined || hasComms || whisper !== undefined
      || todo !== undefined || hasDisplayExtras || hasMediaExtras
    if (blockedReminder) throw new TypeError('invalid reminder notice')
    const raw = object(input.reminder, ['action', 'requestId', 'expiresAt'])
    const id = text(raw.requestId, 'reminder requestId', 256)
    if (raw.action === 'show') {
      if (lease.reminderSeen.has(id) || lease.reminderPending.has(id) || lease.reminderPending.size >= 32) {
        throw new Error('duplicate reminder request')
      }
      const expiresAt = raw.expiresAt
      if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + 60_000) {
        throw new TypeError('invalid reminder expiry')
      }
      recordBoundedSeen(lease.reminderSeen, id)
      lease.reminderPending.set(id, expiresAt)
      reminder = { action: 'show', requestId: id, expiresAt }
    } else if (raw.action === 'cancel' && raw.expiresAt === undefined) {
      lease.reminderPending.delete(id)
      reminder = { action: 'cancel', requestId: id }
    } else {
      throw new TypeError('invalid reminder action')
    }
  }

  const canClearBubble = input.text === '' && !hasDisplayExtras && !hasMediaExtras && !hasComms
    && actionHint === undefined && whisper === undefined && todo === undefined && reminder === undefined
  const resolvedText = canClearBubble ? '' : noticeText(input.text, 256)
  const attachIdentity = whisper !== undefined || todo !== undefined || reminder !== undefined

  try {
    deps.send(lease, {
      ...pickDefined({
        type: 'notice' as const, generation: lease.generation, text: resolvedText, noticeId,
        actions: actions !== undefined && actions.length > 0 ? actions : undefined,
        priority, reaction, actionHint, imageName, capsule, call, chat,
        requestId, attemptId, sessionId, muted, whisper, todo, reminder,
      }),
      ...(attachIdentity ? deps.rendererIdentity(lease) : {}),
    })
  } catch (error) {
    if (reminder?.action === 'show') lease.reminderPending.delete(reminder.requestId)
    throw error
  }
}

/** Validate and apply `PET_IPC.rendererInput` interaction hit-box state. */
export function handlePetRendererInput(
  lease: PetLease,
  payload: unknown,
  checkGeneration: (lease: PetLease, value: unknown) => void,
): void {
  const input = object(payload, ['generation', 'state'])
  checkGeneration(lease, input.generation)
  const state = object(input.state, ['interactive', 'dragging', 'menuOpen', 'panelOpen', 'body', 'rects', 'overlayRects'])
  const { interactive, dragging, menuOpen, panelOpen } = state
  if (typeof interactive !== 'boolean' || typeof dragging !== 'boolean'
    || typeof menuOpen !== 'boolean' || (panelOpen !== undefined && typeof panelOpen !== 'boolean')) {
    throw new TypeError('pet input requires boolean interaction flags')
  }
  lease.menuOpen = menuOpen
  lease.handle.setInputState(pickDefined({
    interactive, dragging, menuOpen, panelOpen,
    body: opt(state.body, inputRectangle),
    rects: inputRectangles(state.rects),
    overlayRects: inputRectangles(state.overlayRects),
  }))
}

/** Validate and apply `PET_IPC.rendererMove` transient/committed placement or DIP cursor query. */
export function handlePetRendererMove(
  lease: PetLease,
  payload: unknown,
  checkGeneration: (lease: PetLease, value: unknown) => void,
  deps: Pick<PetIpcHandlerDeps, 'send' | 'commitLayoutAndNotify' | 'syncLeasePrimarySide'>,
): { viewport: PetDesktopBounds } | { cursor: { x: number; y: number } } | undefined {
  const input = object(payload, ['generation', 'bounds', 'transient', 'cursorOnly'])
  checkGeneration(lease, input.generation)
  if (input.cursorOnly !== undefined && typeof input.cursorOnly !== 'boolean') {
    throw new TypeError('pet cursor query flag must be boolean')
  }
  if (input.cursorOnly === true) {
    if (input.bounds !== undefined || input.transient !== undefined) {
      throw new TypeError('pet cursor query must not include move geometry')
    }
    const point = lease.handle.getCursorScreenPoint?.() ?? screen.getCursorScreenPoint()
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return undefined
    return { cursor: { x: Math.round(point.x), y: Math.round(point.y) } }
  }
  if (input.transient !== undefined && typeof input.transient !== 'boolean') throw new TypeError('pet transient move must be boolean')
  const next = bounds(input.bounds)
  if (input.transient === true) {
    const prev = lease.handle.getLayout()
    const target = lease.sizePercent !== undefined && lease.menuOpen !== true
      ? { x: next.x, y: next.y, width: lease.configuredBounds.width, height: lease.configuredBounds.height }
      : next
    lease.handle.setBounds(target)
    const curr = lease.handle.getLayout()
    if (curr.bounds.width !== next.width || curr.bounds.height !== next.height) {
      deps.send(lease, { type: 'layout', generation: lease.generation, layout: curr })
      return undefined
    }
    const changed = curr.viewport.x !== prev.viewport.x || curr.viewport.y !== prev.viewport.y
      || curr.viewport.width !== prev.viewport.width || curr.viewport.height !== prev.viewport.height
    if (changed) {
      deps.send(lease, { type: 'viewport', generation: lease.generation, viewport: curr.viewport })
      return { viewport: curr.viewport }
    }
    return undefined
  }
  // 真实移动之后以新位置为准。临时浮层移动不会解除角落锚点。
  delete lease.home
  // 普通运动只采纳位移；宽高恒定取用户配置尺寸，菜单展开尺寸不会经拖拽/飞行落盘。
  lease.handle.setBounds({ x: next.x, y: next.y, width: lease.configuredBounds.width, height: lease.configuredBounds.height })
  deps.commitLayoutAndNotify(lease)
  deps.syncLeasePrimarySide(lease)
  return undefined
}
