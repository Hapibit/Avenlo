/** 记忆写入的入口来源判定；只接受现有 Host 文本与语音最终转写的完整字段组合。 */
export interface OwnerSourceLike {
  readonly kind: string
  readonly [key: string]: unknown
}

/** DSH uses the user role for internal control continuations. They carry no new user evidence. */
export function isSkydiveContinuation(source: { readonly kind: string }): boolean {
  return source.kind === 'user' && 'skydiveContinuation' in source && source.skydiveContinuation === true
}

const SKYDIVE_SESSION_PREFIX = 'avenlo-skydive-'
const SKYDIVE_VOICE_CUE_PREFIX = 'avenlo-pet:voice:avenlo-skydive-'

/** 判断会话标识是否属于 Skydive 控屏会话或其语音线索桶（严禁写入 `memory_cues` 与晚间日记）。 */
export function isSkydiveCueSession(sessionId: string): boolean {
  const trimmed = sessionId.trim()
  return trimmed.startsWith(SKYDIVE_SESSION_PREFIX) || trimmed.startsWith(SKYDIVE_VOICE_CUE_PREFIX)
}

/** 校验最终语音转写的完整字段集合。
 * @param source - 会话用户消息携带的来源字段。
 * @returns 是否匹配含通话令牌与转写标识的最终语音来源。
 */
export function isVoiceFinalSource(source: OwnerSourceLike): boolean {
  if (source.kind !== 'user' || !('form' in source) || source.form !== 'voice-final') return false
  if (!('callToken' in source) || typeof source.callToken !== 'string' || source.callToken.length === 0) return false
  if (!('transcriptId' in source) || typeof source.transcriptId !== 'string' || source.transcriptId.length === 0) return false
  if ('skydive' in source && source.skydive !== undefined && typeof source.skydive !== 'boolean') return false
  return Object.keys(source).every(key => ['kind', 'form', 'callToken', 'transcriptId', 'skydive'].includes(key))
}

/** 识别 Host 文本入口的请求关联和可选时区字段。
 * @param source - 会话事件携带的来源字段。
 * @returns 是否匹配以非空请求标识关联的普通文本来源。
 */
export function isHostTextSource(source: OwnerSourceLike): boolean {
  if (!('rpcId' in source) || typeof source.rpcId !== 'string' || source.rpcId.length === 0) return false
  if ('form' in source && source.form !== undefined) return false
  return Object.keys(source).every(key => ['kind', 'rpcId', 'clientTimeZone'].includes(key))
}

/**
 * 只接受现有 voice-final 与 Host 文本入口的完整字段组合；principal 与非 user 来源一律不视为 owner。
 * 残余风险：同进程调用方仍可伪造这些字段，本包无法证明来源确由真实 Host/语音桥写出。
 * @param source - 已从本会话 user/message 事件取得的持久来源。
 * @returns 是否可按 owner 直接写入；false 时仍保留用户确认。
 */
export function isOwnerSource(source: OwnerSourceLike): boolean {
  if (source.kind !== 'user') return false
  if ('principal' in source && source.principal !== undefined) return false
  return isVoiceFinalSource(source) || isHostTextSource(source)
}
