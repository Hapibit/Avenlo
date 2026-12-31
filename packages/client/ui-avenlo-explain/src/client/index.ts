/**
 * Browser entry promoting `ExplainWidgetCard` onto `'conversation.chat.node'` (`'avenlo-explain'`)
 * and registering a 1-line `ExplainToolRow` receipt on `'tool.call.toolview'` (`'avenlo_explain_widget'`).
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  AVENLO_EXPLAIN_REACTION_EVENT,
  callOptionalMethod,
  getOptionalMethod,
  isPlainRecord,
  type StudyReactionOutcome,
  type StudySourceRef,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  applyPromptToSessionDraft,
  buildExplainFixPrompt,
  EXPLAIN_REACTION_DEDUP_WINDOW_MS,
  MAX_EXPLAIN_PROMPT_CHARS,
  MIN_EXPLAIN_PROMPT_INTERVAL_MS,
  MIN_EXPLAIN_REACTION_INTERVAL_MS,
  PromptRateGate,
  ReactionRateGate,
  resolveSessionConversationTarget,
  sanitizeExplainStateSnapshot,
  sanitizeFollowUpPrompt,
  sendSessionPrompt,
  validateExplainFrameMessage,
} from './bridge.ts'
import type {
  ExplainComposerTarget,
  ExplainRuntimeError,
  ExplainSendResult,
  ValidatedExplainMessage,
} from './bridge.ts'
import { EXPLAIN_CHAT_NODE_KIND, registerExplainConversationNode } from './explain-definition.ts'
import type { ExplainChatCallStage, ExplainChatData } from './explain-definition.ts'
import {
  buildExplainExportFilename,
  buildStandaloneExplainHtml,
  canExportExplainWidgetHtml,
  copyExplainWidgetSource,
  DEFAULT_EXPLAIN_EXPORT_FILENAME,
  downloadStandaloneExplainHtml,
  MAX_EXPLAIN_EXPORT_STEM_CHARS,
} from './export-standalone.ts'
import type {
  BuildStandaloneExplainHtmlOptions,
  ExplainCopySourceOutcome,
  ExplainExportOutcome,
} from './export-standalone.ts'
import {
  EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT,
  EXPLAIN_DISTILL_GRAPH_EVENT,
  EXPLAIN_TEACHING_STYLE_CHANGED_EVENT,
  EXPLAIN_VIEWPORT_ROOT_MARGIN,
  explainFrameMessageRouter,
  ExplainStateSnapshotStore,
  explainStateSnapshotStore,
  HostThemeStore,
  MAX_EXPLAIN_STATE_SNAPSHOTS,
} from './explain-card-runtime.ts'
import type {
  ExplainCardInjected,
  ExplainChatNodeCardProps,
  ExplainFrameBridgeHandle,
  ExplainReactionEvent,
  ExplainTeachingStyle,
  ExplainToolViewCardProps,
  ExplainWidgetCardProps,
} from './explain-card-runtime.ts'
import { ExplainToolRow } from './ExplainToolRow.tsx'
import type { ExplainToolRowProps } from './ExplainToolRow.tsx'
import { ExplainWidgetCard } from './ExplainWidgetCard.tsx'
import { READONLY_PTC_TOOL_NAME, ReadonlyPtcToolCard } from './ReadonlyPtcToolCard.tsx'
import type { ReadonlyPtcToolCardProps } from './ReadonlyPtcToolCard.tsx'
import {
  ExplainFrameLruPool,
  explainFramePool,
  MAX_ACTIVE_FRAMES_GLOBAL,
  MAX_ACTIVE_FRAMES_PER_SESSION,
} from './frame-pool.ts'
import type {
  ExplainFramePoolEntry,
  ExplainFrameSyncPatch,
  ExplainFrameTouchOptions,
} from './frame-pool.ts'
import {
  buildExplainFrameDoc,
  buildExplainShellDoc,
  buildExplainThemeTokens,
  clampFrameHeight,
  createExplainRestoreMessage,
  createExplainThemeMessage,
  DEFAULT_FRAME_HEIGHT_PX,
  EXPLAIN_ERROR_WIRE_KIND,
  EXPLAIN_ESCAPE_WIRE_KIND,
  EXPLAIN_FRAME_SANDBOX,
  EXPLAIN_HEIGHT_WIRE_KIND,
  EXPLAIN_OFFLINE_CSP,
  EXPLAIN_PROMPT_WIRE_KIND,
  EXPLAIN_REACTION_KINDS,
  EXPLAIN_REACTION_WIRE_KIND,
  EXPLAIN_RESTORE_STATE_WIRE_KIND,
  EXPLAIN_SHELL_CSP,
  EXPLAIN_STATE_WIRE_KIND,
  EXPLAIN_STREAM_UPDATE_WIRE_KIND,
  EXPLAIN_THEME_WIRE_KIND,
  EXPLAIN_WIDGET_TOOL_NAME,
  MAX_EXPLAIN_ERROR_MESSAGE_CHARS,
  MAX_EXPLAIN_ERROR_REPORTS,
  MAX_EXPLAIN_ERROR_STACK_CHARS,
  MAX_EXPLAIN_REACTION_DETAIL_CHARS,
  MAX_EXPLAIN_REACTION_TOPIC_CHARS,
  MAX_EXPLAIN_SNAPSHOT_CONTROL_KEY_CHARS,
  MAX_EXPLAIN_SNAPSHOT_CONTROL_KEYS,
  MAX_EXPLAIN_SNAPSHOT_CONTROL_VAL_CHARS,
  MAX_EXPLAIN_SNAPSHOT_PARAM_KEYS,
  MAX_FRAME_HEIGHT_PX,
  MIN_FRAME_HEIGHT_PX,
  parseExplainWidgetMeta,
  resolveHostExplainTheme,
  sanitizeCssTokenValue,
} from './frame.ts'
import type {
  BuildExplainFrameDocOptions,
  BuildExplainShellDocOptions,
  ExplainReactionKind,
  ExplainResolvedTheme,
  ExplainRestoreMessage,
  ExplainStateControlsSnapshot,
  ExplainStateSnapshot,
  ExplainStateSnapshotParams,
  ExplainThemeMessage,
} from './frame.ts'
import { en, NS, zh } from './locales.ts'
import type { ExplainUiKey } from './locales.ts'
import {
  buildExplainStreamingPreviewDoc,
  buildExplainStreamingSyncScript,
  clampStreamingPreviewHeight,
  extractPartialExplainArgs,
  prepareStreamingPreviewHtml,
  readPartialArgsFromPreparingBlock,
  STREAMING_PREVIEW_DEFAULT_HEIGHT_PX,
  STREAMING_PREVIEW_MAX_HEIGHT_PX,
  STREAMING_PREVIEW_MIN_HEIGHT_PX,
  STREAMING_PREVIEW_THROTTLE_MS,
  trimStreamingScripts,
} from './streaming-preview.ts'
import type {
  BuildExplainStreamingPreviewDocOptions,
  PartialArgsReaderLike,
  PartialExplainArgs,
} from './streaming-preview.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Broadcast a validated user exploration reaction emitted by an `avenlo_explain_widget` card.
     * @param event - Session-scoped reaction payload (`explored`, `aha`, or `confused`).
     * @mode emit
     */
    'avenlo/explain-reaction'(event: ExplainReactionEvent): void
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Interactive explanation widget card copy. */
    avenloExplain: ExplainUiKey
  }
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** Interactive explanation widget sending a user-confirmed follow-up prompt into its Session. */
    avenloExplain: unknown
  }
}

export {
  applyPromptToSessionDraft,
  buildExplainExportFilename,
  buildExplainFixPrompt,
  buildExplainFrameDoc,
  buildExplainShellDoc,
  buildExplainStreamingPreviewDoc,
  buildExplainStreamingSyncScript,
  buildExplainThemeTokens,
  buildStandaloneExplainHtml,
  canExportExplainWidgetHtml,
  clampFrameHeight,
  clampStreamingPreviewHeight,
  copyExplainWidgetSource,
  createExplainRestoreMessage,
  createExplainThemeMessage,
  DEFAULT_EXPLAIN_EXPORT_FILENAME,
  DEFAULT_FRAME_HEIGHT_PX,
  downloadStandaloneExplainHtml,
  en,
  EXPLAIN_DISTILL_GRAPH_CLEAR_EVENT,
  EXPLAIN_DISTILL_GRAPH_EVENT,
  EXPLAIN_ERROR_WIRE_KIND,
  EXPLAIN_ESCAPE_WIRE_KIND,
  EXPLAIN_FRAME_SANDBOX,
  EXPLAIN_HEIGHT_WIRE_KIND,
  EXPLAIN_OFFLINE_CSP,
  EXPLAIN_PROMPT_WIRE_KIND,
  EXPLAIN_REACTION_DEDUP_WINDOW_MS,
  EXPLAIN_REACTION_KINDS,
  EXPLAIN_REACTION_WIRE_KIND,
  EXPLAIN_RESTORE_STATE_WIRE_KIND,
  EXPLAIN_SHELL_CSP,
  EXPLAIN_STATE_WIRE_KIND,
  EXPLAIN_STREAM_UPDATE_WIRE_KIND,
  EXPLAIN_TEACHING_STYLE_CHANGED_EVENT,
  EXPLAIN_THEME_WIRE_KIND,
  EXPLAIN_VIEWPORT_ROOT_MARGIN,
  EXPLAIN_WIDGET_TOOL_NAME,
  ExplainFrameLruPool,
  explainFrameMessageRouter,
  explainFramePool,
  ExplainStateSnapshotStore,
  explainStateSnapshotStore,
  ExplainWidgetCard,
  extractPartialExplainArgs,
  HostThemeStore,
  MAX_ACTIVE_FRAMES_GLOBAL,
  MAX_ACTIVE_FRAMES_PER_SESSION,
  MAX_EXPLAIN_ERROR_MESSAGE_CHARS,
  MAX_EXPLAIN_ERROR_REPORTS,
  MAX_EXPLAIN_ERROR_STACK_CHARS,
  MAX_EXPLAIN_EXPORT_STEM_CHARS,
  MAX_EXPLAIN_PROMPT_CHARS,
  MAX_EXPLAIN_REACTION_DETAIL_CHARS,
  MAX_EXPLAIN_REACTION_TOPIC_CHARS,
  MAX_EXPLAIN_SNAPSHOT_CONTROL_KEY_CHARS,
  MAX_EXPLAIN_SNAPSHOT_CONTROL_KEYS,
  MAX_EXPLAIN_SNAPSHOT_CONTROL_VAL_CHARS,
  MAX_EXPLAIN_SNAPSHOT_PARAM_KEYS,
  MAX_EXPLAIN_STATE_SNAPSHOTS,
  MAX_FRAME_HEIGHT_PX,
  MIN_EXPLAIN_PROMPT_INTERVAL_MS,
  MIN_EXPLAIN_REACTION_INTERVAL_MS,
  MIN_FRAME_HEIGHT_PX,
  NS,
  parseExplainWidgetMeta,
  prepareStreamingPreviewHtml,
  PromptRateGate,
  ReactionRateGate,
  READONLY_PTC_TOOL_NAME,
  readPartialArgsFromPreparingBlock,
  ReadonlyPtcToolCard,
  resolveHostExplainTheme,
  resolveSessionConversationTarget,
  sanitizeCssTokenValue,
  sanitizeExplainStateSnapshot,
  sanitizeFollowUpPrompt,
  sendSessionPrompt,
  STREAMING_PREVIEW_DEFAULT_HEIGHT_PX,
  STREAMING_PREVIEW_MAX_HEIGHT_PX,
  STREAMING_PREVIEW_MIN_HEIGHT_PX,
  STREAMING_PREVIEW_THROTTLE_MS,
  trimStreamingScripts,
  validateExplainFrameMessage,
  zh,
}
export type {
  BuildExplainFrameDocOptions,
  BuildExplainShellDocOptions,
  BuildExplainStreamingPreviewDocOptions,
  BuildStandaloneExplainHtmlOptions,
  ExplainCardInjected,
  ExplainChatCallStage,
  ExplainChatData,
  ExplainChatNodeCardProps,
  ExplainComposerTarget,
  ExplainCopySourceOutcome,
  ExplainExportOutcome,
  ExplainFrameBridgeHandle,
  ExplainFramePoolEntry,
  ExplainFrameSyncPatch,
  ExplainFrameTouchOptions,
  ExplainReactionEvent,
  ExplainReactionKind,
  ExplainResolvedTheme,
  ExplainRestoreMessage,
  ExplainRuntimeError,
  ExplainSendResult,
  ExplainStateControlsSnapshot,
  ExplainStateSnapshot,
  ExplainStateSnapshotParams,
  ExplainTeachingStyle,
  ExplainThemeMessage,
  ExplainToolRowProps,
  ExplainToolViewCardProps,
  ExplainUiKey,
  ExplainWidgetCardProps,
  PartialArgsReaderLike,
  PartialExplainArgs,
  ReadonlyPtcToolCardProps,
  StudyReactionOutcome,
  StudySourceRef,
  ValidatedExplainMessage,
}

/** Required client services for registering the promoted Chat node, tool receipt, and dictionaries. */
export const inject = ['slots', 'locale', 'uiConversation']

/**
 * Emit a validated explanation reaction onto both the Client Cordis bus and `window` `CustomEvent` channel.
 * @param ctx - Client application context.
 * @param event - Validated session-scoped reaction payload.
 */
function dispatchExplainReaction(ctx: Context, event: ExplainReactionEvent): void {
  ctx.emit('avenlo/explain-reaction', event)
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(AVENLO_EXPLAIN_REACTION_EVENT, { detail: event }))
  }
}

function optionalCompanionRemote(ctx: Context): unknown {
  try {
    return getOptionalMethod(ctx, 'get')?.call(ctx, 'remote:avenloCompanion')
  } catch (error: unknown) {
    console.debug('[ui-avenlo-explain] optional remote:avenloCompanion lookup failed:', error)
    return undefined
  }
}

function parseTeachingStyleValue(value: unknown): ExplainTeachingStyle | undefined {
  return value === 'balanced'
    || value === 'analogy-first'
    || value === 'hands-on-lab'
    || value === 'concise-direct'
    ? value
    : undefined
}

async function readCompanionTeachingStyle(
  ctx: Context,
  sessionId: SessionId,
  signal?: AbortSignal,
): Promise<ExplainTeachingStyle | undefined> {
  const raw = await callOptionalMethod(optionalCompanionRemote(ctx), 'getLifeHeroSnapshot', sessionId, signal)
  return isPlainRecord(raw) ? parseTeachingStyleValue(raw.teachingStyle) : undefined
}

async function writeCompanionTeachingStyle(
  ctx: Context,
  style: ExplainTeachingStyle,
  signal?: AbortSignal,
): Promise<void> {
  await callOptionalMethod(optionalCompanionRemote(ctx), 'setTeachingStyle', style, signal)
}

/**
 * Register dictionaries, `explainWidgetDefinition`, the `'avenlo-explain'` Chat node card,
 * and the lightweight `'avenlo_explain_widget'` `ExplainToolRow` receipt.
 * @param ctx - Client application context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'avenlo-explain: dictionaries')
  registerExplainConversationNode(ctx)
  ctx.slots.inject('conversation.chat.node', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.node',
        key: EXPLAIN_CHAT_NODE_KIND,
        locale: NS,
        inject: (sessionId: SessionId): ExplainCardInjected => ({
          resolveConversationTarget: () => resolveSessionConversationTarget(ctx, sessionId),
          sendPrompt: text => sendSessionPrompt(ctx, sessionId, text),
          onReaction: (event) => { dispatchExplainReaction(ctx, event) },
          getTeachingStyle: signal => readCompanionTeachingStyle(ctx, sessionId, signal),
          setTeachingStyle: (style, signal) => writeCompanionTeachingStyle(ctx, style, signal),
        }),
      },
      ExplainWidgetCard,
    ),
  )
  ctx.slots.inject('tool.call.toolview', function* () {
    yield ctx.slots.register(
      {
        name: 'tool.call.toolview',
        key: EXPLAIN_WIDGET_TOOL_NAME,
        locale: NS,
      },
      ExplainToolRow,
    )
    yield ctx.slots.register(
      {
        name: 'tool.call.toolview',
        key: READONLY_PTC_TOOL_NAME,
        locale: NS,
      },
      ReadonlyPtcToolCard,
    )
  })
}
