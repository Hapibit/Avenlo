/** Owner Remote RPC adapters and balance formatting helpers for `mount.ts`. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import {
  callOptionalMethod,
  getOptionalMethod,
  unwrapDynamicReply,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { PetFeedingTreat, PetGestureKind } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type {
  PetChatReplyView,
  PetOrganizeBatchResult,
  PetOrganizedEntry,
  PetView,
} from '@deepseek-ai/dsh-avenlo-pet/types'
import type {} from '@deepseek-ai/dsh-avenlo-pet/remote'
import { formatMoney, formatWallets } from './balance-display.ts'
import { LEGACY_PET_ID, type PetBridgeRemote } from './desktop-bridge.ts'

export type PetOwnerRemote = Context['remote']['avenloPet']

export function replyValue<T>(pending: Promise<RemoteResult<T>>): Promise<T> {
  return pending.then(unwrapDynamicReply)
}

export function toReadonlyHook<T>(
  store: { getSnapshot(): T; subscribe(listener: () => void): () => void },
): { getSnapshot: () => T; subscribe: (listener: () => void) => () => void } {
  return {
    getSnapshot: () => store.getSnapshot(),
    subscribe: listener => store.subscribe(listener),
  }
}

export async function queryOwnerBalance(owner: PetOwnerRemote, signal: AbortSignal): Promise<string | null> {
  const result = await replyValue(owner.queryBalance(signal))
  if (!result.ok) {
    if (result.reason === 'unsupported') return `当前默认模型服务商 ${result.provider} 暂不支持余额查询`
    if (result.reason === 'not-signed-in') return '账号未登录'
    if (result.reason === 'credential-missing') return `当前服务商 ${result.provider} 未配置查询凭据`
    if (result.reason === 'account-unavailable') return '账号服务不可用'
    if (result.reason === 'invalid-response') return '余额数据异常'
    return '查询失败，请稍后重试'
  }
  if ('wallets' in result) return formatWallets(result.wallets)
  const windows = result.windows
  const windowText = [
    windows.rolling === undefined ? null : `5小时 ${windows.rolling.percent}%`,
    windows.weekly === undefined ? null : `本周 ${windows.weekly.percent}%`,
    `本月 ${windows.monthly.percent}%`,
  ].filter(value => value !== null).join(' / ')
  const usage = result.usage
  return `用量：${windowText}${usage === undefined ? '' : `；${usage.requests} 次请求，${usage.totalTokens} tokens，约 $${formatMoney(usage.spentUsd)}`}`
}

export interface PetBridgeRemotesOptions {
  readonly owner: PetOwnerRemote
  readonly hasOwnerMethod: (name: string) => boolean
  readonly ignoreOptional: (scope: string) => (error: unknown) => void
  readonly getSelectedId: () => string | undefined
}

export function createPetBridgeRemotes({
  owner,
  hasOwnerMethod,
  ignoreOptional,
  getSelectedId,
}: PetBridgeRemotesOptions): {
  readonly remote: PetBridgeRemote
  readonly scopedRemote: (petId: string, onView: (view: PetView) => void) => PetBridgeRemote
} {
  const forwardGesture = async (
    petId: string,
    session: SessionId | null,
    generation: number,
    gestureId: number,
    kind: PetGestureKind,
    signal: AbortSignal,
  ): Promise<boolean> => {
    if (hasOwnerMethod('recordPetGesture')) {
      try {
        return (await callOptionalMethod<boolean>(owner, 'recordPetGesture', petId, session, generation, gestureId, kind, signal)) ?? false
      } catch (_gestureErr) {
        if (kind === 'petting') throw _gestureErr
        // Legacy hosts accepting only 'petting' fall back cleanly when optional simple gesture exists.
      }
    }
    if (hasOwnerMethod('recordGesture')) {
      return (await callOptionalMethod<boolean>(owner, 'recordGesture', {
        petId,
        gesture: kind,
        ...(session === null ? {} : { sessionId: session }),
      }, signal)) ?? false
    }
    return false
  }

  const forwardFeedingTreat = async (
    petId: string,
    session: SessionId | null,
    treat: PetFeedingTreat,
    signal: AbortSignal,
  ): Promise<boolean> => {
    if (hasOwnerMethod('recordPetFeeding')) {
      try {
        return (await callOptionalMethod<boolean>(owner, 'recordPetFeeding', {
          petId,
          treat,
          ...(session === null ? {} : { sessionId: session }),
        }, undefined, undefined, undefined, signal)) ?? false
      } catch (feedErr: unknown) {
        // Legacy hosts expecting the older 5-arg signature fall back to recordGesture for soothe-like treats.
        ignoreOptional('pet feeding legacy fallback')(feedErr)
      }
    }
    if (hasOwnerMethod('recordGesture') && (treat === 'drink' || treat === 'token')) {
      return (await callOptionalMethod<boolean>(owner, 'recordGesture', {
        petId,
        gesture: 'soothe',
        ...(session === null ? {} : { sessionId: session }),
      }, signal)) ?? false
    }
    return false
  }

  const sharedBridgeMethods = (
    targetPetId: string,
    preserveRequestPetId: boolean,
  ): Omit<
    PetBridgeRemote,
    | 'watch'
    | 'catalog'
    | 'configure'
    | 'importAppearance'
    | 'play'
    | 'stop'
    | 'asset'
    | 'confirmAppearance'
    | 'rendererReady'
    | 'rendererDetached'
    | 'report'
    | 'recordSleep'
    | 'recordFeeding'
    | 'watchChatReplies'
    | 'requestAutomaticWhisper'
    | 'watchWhisper'
    | 'requestWhisper'
    | 'cancelWhisper'
  > => {
    const scopePetId = <T extends { readonly petId?: string }>(req: T): T & { readonly petId: string } => ({
      ...req,
      petId: preserveRequestPetId ? (req.petId ?? targetPetId) : targetPetId,
    })
    const streamSpeech = getOptionalMethod(owner, 'synthesizeSpeechStream') as
      | ((text: string, signal: AbortSignal) => AsyncIterable<string>)
      | undefined
    return {
      listTodos: signal => replyValue(owner.listTodos(signal)),
      addTodo: (input, signal) => replyValue(owner.addTodo(input, signal)),
      updateTodo: (id, patch, expected, signal) => replyValue(owner.updateTodo(id, patch, expected, signal)),
      removeTodo: (id, expected, signal) => replyValue(owner.removeTodo(id, expected, signal)),
      ...(hasOwnerMethod('recordPetGesture') || hasOwnerMethod('recordGesture') ? {
        recordGesture: (session, generation, gestureId, kind, signal) =>
          forwardGesture(targetPetId, session, generation, gestureId, kind, signal),
      } : {}),
      ...(hasOwnerMethod('recordPetFeeding') || hasOwnerMethod('recordGesture') ? {
        recordFeedingTreat: (session, treat, signal) => forwardFeedingTreat(targetPetId, session, treat, signal),
      } : {}),
      ...(hasOwnerMethod('recordNoticeFeedback') ? {
        recordNoticeFeedback: async (request, signal) =>
          (await callOptionalMethod<Awaited<ReturnType<NonNullable<PetBridgeRemote['recordNoticeFeedback']>>>>(
            owner,
            'recordNoticeFeedback',
            request,
            signal,
          )) ?? { ok: false },
      } : {}),
      ...(hasOwnerMethod('sendRichInput') ? {
        sendRichInput: async (request, signal) =>
          (await callOptionalMethod<Awaited<ReturnType<NonNullable<PetBridgeRemote['sendRichInput']>>>>(
            owner,
            'sendRichInput',
            scopePetId(request),
            signal,
          )) ?? { ok: false, mode: request.mode ?? 'ask' },
      } : {}),
      ...(hasOwnerMethod('sendEphemeralChat') ? {
        sendEphemeralChat: async (request, signal) =>
          (await callOptionalMethod<Awaited<ReturnType<NonNullable<PetBridgeRemote['sendEphemeralChat']>>>>(
            owner,
            'sendEphemeralChat',
            scopePetId(request),
            signal,
          )) ?? { ok: false },
      } : {}),
      ...(hasOwnerMethod('organizeFiles') ? {
        organizeFiles: async (request, signal) => {
          const res = await callOptionalMethod<PetOrganizeBatchResult>(owner, 'organizeFiles', scopePetId(request), signal)
          if (res === undefined) throw new Error('organizeFiles unavailable')
          return res
        },
      } : {}),
      ...(hasOwnerMethod('refileOrganizedEntry') ? {
        refileOrganizedEntry: async (request, signal) =>
          (await callOptionalMethod<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }>(
            owner,
            'refileOrganizedEntry',
            scopePetId(request),
            signal,
          )) ?? { ok: false, error: 'Host organizer RPC method refileOrganizedEntry is unavailable' },
      } : {}),
      ...(hasOwnerMethod('undoOrganizedEntry') ? {
        undoOrganizedEntry: async (request, signal) =>
          (await callOptionalMethod<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }>(
            owner,
            'undoOrganizedEntry',
            request,
            signal,
          )) ?? { ok: false, error: 'Host organizer RPC method undoOrganizedEntry is unavailable' },
      } : {}),
      ...(hasOwnerMethod('openOrganizedEntry') ? {
        openOrganizedEntry: async (request, signal) =>
          (await callOptionalMethod<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }>(
            owner,
            'openOrganizedEntry',
            request,
            signal,
          )) ?? { ok: false, error: 'Host organizer RPC method openOrganizedEntry is unavailable' },
      } : {}),
      ...(hasOwnerMethod('listOrganizeCategories') ? {
        listOrganizeCategories: async signal =>
          (await callOptionalMethod<readonly string[]>(owner, 'listOrganizeCategories', signal)) ?? [],
      } : {}),
      sendInput: (sessionId, text, requestId, signal) => replyValue(owner.sendInput(sessionId, text, requestId, signal)),
      ...(hasOwnerMethod('synthesizeSpeech') ? {
        synthesizeSpeech: (text, signal) => replyValue(owner.synthesizeSpeech(text, signal)),
      } : {}),
      ...(streamSpeech !== undefined ? {
        synthesizeSpeechStream: (text, signal) => streamSpeech.call(owner, text, signal),
      } : {}),
      ...(hasOwnerMethod('transcribeSpeech') ? {
        transcribeSpeech: async (pcm16Base64, signal) =>
          (await callOptionalMethod<string>(owner, 'transcribeSpeech', pcm16Base64, signal)) ?? '',
      } : {}),
    }
  }

  const watchChatReplies = getOptionalMethod(owner, 'watchChatReplies') as
    | ((signal: AbortSignal) => AsyncIterable<PetChatReplyView>)
    | undefined

  const remote: PetBridgeRemote = {
    watch: signal => owner.watch(signal),
    catalog: (id, version, signal) => replyValue(owner.catalog(id, version, signal)),
    configure: (update, expected, signal) => replyValue(owner.configure(update, expected, signal)),
    importAppearance: (manifest, files, expected, signal) => replyValue(owner.importAppearance(manifest, files, expected, signal)),
    play: (name, revision, signal) => replyValue(owner.play(name, revision, signal)),
    stop: signal => replyValue(owner.stop(signal)),
    asset: (id, version, name, signal) => replyValue(owner.asset(id, version, name, signal)),
    confirmAppearance: (id, success, reason, signal) => replyValue(owner.confirmAppearance(id, success, reason, signal)),
    rendererReady: (sessionId, generation, signal) => replyValue(owner.rendererReady(sessionId, generation, signal)),
    rendererDetached: (generation, signal) => replyValue(owner.rendererDetached(generation, signal)),
    report: (receipt, signal) => replyValue(owner.report(receipt, signal)),
    ...(watchChatReplies === undefined ? {} : {
      watchChatReplies: (signal: AbortSignal) => watchChatReplies.call(owner, signal),
    }),
    ...sharedBridgeMethods(LEGACY_PET_ID, true),
  }

  const scopedRemote = (petId: string, onView: (view: PetView) => void): PetBridgeRemote => ({
    watch: async function* (signal) {
      for await (const frame of owner.watchPet(petId, signal)) { onView(frame); yield frame }
    },
    catalog: (id, version, signal) => replyValue(owner.catalogPet(petId, id, version, signal)),
    configure: (update, expected, signal) => replyValue(owner.configurePet(petId, update, expected, signal)),
    importAppearance: (manifest, files, expected, signal) =>
      replyValue(owner.importPetAppearance(petId, manifest, files, expected, signal)),
    play: (name, revision, signal) => replyValue(owner.playPet(petId, name, revision, signal)),
    stop: signal => replyValue(owner.stopPet(petId, signal)),
    asset: (id, version, name, signal) => replyValue(owner.assetPet(petId, id, version, name, signal)),
    confirmAppearance: (id, success, reason, signal) => replyValue(owner.confirmPetAppearance(petId, id, success, reason, signal)),
    rendererReady: (sessionId, generation, signal) => replyValue(owner.rendererPetReady(petId, sessionId, generation, signal)),
    rendererDetached: (generation, signal) => replyValue(owner.rendererPetDetached(petId, generation, signal)),
    report: (receipt, signal) => replyValue(owner.reportPet(petId, receipt, signal)),
    ...(hasOwnerMethod('recordPetSleep') ? {
      recordSleep: async (session, generation, interactionId, sleeping, signal) =>
        (await callOptionalMethod<boolean>(owner, 'recordPetSleep', petId, session, generation, interactionId, sleeping, signal)) ?? false,
    } : {}),
    ...(hasOwnerMethod('recordPetFeeding') ? {
      recordFeeding: async (session, generation, playbackId, signal) =>
        (await callOptionalMethod<boolean>(owner, 'recordPetFeeding', petId, session, generation, playbackId, signal)) ?? false,
    } : {}),
    ...(watchChatReplies === undefined ? {} : {
      watchChatReplies: async function* (signal: AbortSignal) {
        for await (const reply of watchChatReplies.call(owner, signal)) {
          const selectedId = getSelectedId()
          if (selectedId === undefined || selectedId === petId) yield reply
        }
      },
    }),
    ...sharedBridgeMethods(petId, false),
    ...(hasOwnerMethod('requestAutomaticWhisper') ? {
      requestAutomaticWhisper: async (sessionId, requestId, signal) => {
        const res = await callOptionalMethod<{ queued: true; requestId: string }>(
          owner,
          'requestAutomaticWhisper',
          petId,
          sessionId,
          requestId,
          signal,
        )
        if (res === undefined) throw new Error('requestAutomaticWhisper unavailable')
        return res
      },
    } : {}),
    ...(hasOwnerMethod('watchWhisper') && hasOwnerMethod('requestWhisper') && hasOwnerMethod('cancelWhisper') ? {
      watchWhisper: (signal: AbortSignal) => owner.watchWhisper(petId, signal),
      requestWhisper: (sessionId, requestId, imageName, signal) =>
        replyValue(owner.requestWhisper(petId, sessionId, requestId, imageName, signal)),
      cancelWhisper: (requestId, signal) => replyValue(owner.cancelWhisper(petId, requestId, signal)),
    } : {}),
  })

  return { remote, scopedRemote }
}
