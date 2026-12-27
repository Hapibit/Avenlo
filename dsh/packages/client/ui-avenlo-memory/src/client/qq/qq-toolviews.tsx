/** Polished `tool.call.toolview` cards for the 2 QQ tools (`avenlo_qq_list_contacts` and `avenlo_qq_send`). */
import { memo, useMemo, type ComponentType, type ReactNode } from 'react'
import {
  IconPaperPlaneOutlineRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  AvenloKeyValueCard,
  extractFirstTextContent,
  isPlainRecord,
  parseToolJsonObject,
  truncateInline,
  type AvenloKeyValueField,
  type AvenloKeyValueListItem,
  type AvenloToolStatus,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  detectToolViewLocale,
  extractToolErrorMessage,
  formatToolDate,
  lifecycleStatusLabel,
  readToolArgString,
  resolveBaseToolStatus,
  translateToolView,
  useSafeToolDisclosure,
  type AvenloToolViewProps,
  type ToolBlockLike,
  type ToolViewLocale,
  type ToolViewLocaleKey,
} from '../toolview-locales.ts'

const MAX_LIST_ITEMS = 16

interface QqToolViewSpec {
  readonly title: string
  readonly summary?: string | undefined
  readonly status?: AvenloToolStatus | undefined
  readonly statusLabel?: string | undefined
  readonly fields?: readonly AvenloKeyValueField[] | undefined
  readonly items?: readonly AvenloKeyValueListItem[] | undefined
  readonly note?: string | undefined
  readonly errorText?: string | undefined
}

interface QqBuildContext {
  readonly block: ToolBlockLike
  readonly status: AvenloToolStatus
  readonly locale: ToolViewLocale
  readonly parsed: Record<string, unknown> | null
}

const strVal = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined)
const numVal = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function errorFor(status: AvenloToolStatus, block: ToolBlockLike, locale: ToolViewLocale): string | undefined {
  if (status !== 'error' && status !== 'stopped') return undefined
  return extractToolErrorMessage(block, translateToolView(locale, status === 'stopped' ? 'stoppedDetailFallback' : 'errorDetailFallback'))
}

function lookupLabel(map: Readonly<Record<string, ToolViewLocaleKey>>, raw: unknown, locale: ToolViewLocale): string {
  if (typeof raw !== 'string') return ''
  const key = map[raw]
  return key !== undefined ? translateToolView(locale, key) : ''
}

function createQqKeyValueToolView(icon: ReactNode, build: (ctx: QqBuildContext) => QqToolViewSpec): ComponentType<AvenloToolViewProps> {
  return memo(function QqToolView(props: AvenloToolViewProps) {
    const disclosure = useSafeToolDisclosure(props.useDisclosure)
    const locale = useMemo(() => detectToolViewLocale(props.t('close')), [props.t])
    const baseStatus = resolveBaseToolStatus(props.phase, props.block)
    const spec = useMemo(() => {
      const rawText = baseStatus === 'done' ? extractFirstTextContent(props.block.content) : ''
      const parsed = rawText.length > 0 ? parseToolJsonObject(rawText) : null
      return build({ block: props.block, status: baseStatus, locale, parsed })
    }, [props.block, baseStatus, locale])
    const effectiveStatus = spec.status ?? baseStatus
    return (
      <AvenloKeyValueCard
        toolName={props.toolName}
        icon={icon}
        title={spec.title}
        summary={spec.summary}
        status={effectiveStatus}
        statusLabel={spec.statusLabel ?? lifecycleStatusLabel(locale, effectiveStatus)}
        fields={spec.fields}
        items={spec.items}
        note={spec.note}
        errorText={spec.errorText ?? errorFor(baseStatus, props.block, locale)}
        open={disclosure.expanded}
        onToggle={disclosure.toggle}
        inspect={props.inspect}
        inspectLabel={translateToolView(locale, 'inspectCall')}
      />
    )
  })
}

const QQ_GATEWAY_LABELS: Readonly<Record<string, ToolViewLocaleKey>> = {
  connected: 'qqGatewayConnected',
  connecting: 'qqGatewayConnecting',
  disconnected: 'qqGatewayDisconnected',
  error: 'qqGatewayError',
}

function formatQqTargetType(targetType: unknown, locale: ToolViewLocale): string {
  if (targetType === 'group') return translateToolView(locale, 'qqTypeGroup')
  if (targetType === 'private') return translateToolView(locale, 'qqTypePrivate')
  return translateToolView(locale, 'qqTypeAll')
}

/** Toolview card for `avenlo_qq_list_contacts` showing friend/group names and gateway status without `scopeKey`. */
export const QqListContactsToolView = createQqKeyValueToolView(
  <IconUsersOutlineRegular size={16} />,
  ({ block, status, locale, parsed }) => {
    const title = translateToolView(locale, 'qqContactsTitle')
    const argQuery = readToolArgString(block, 'query')
    if (status !== 'done' || parsed === null) {
      return { title, summary: argQuery !== undefined ? truncateInline(argQuery, 48) : undefined }
    }
    const gatewayLabel = lookupLabel(QQ_GATEWAY_LABELS, parsed.gatewayStatus, locale)
    const contacts = Array.isArray(parsed.conversations) ? parsed.conversations.filter(isPlainRecord) : []
    const total = numVal(parsed.total) ?? contacts.length
    const nextStatus: AvenloToolStatus = parsed.ok === false ? 'stopped' : 'done'
    let statusLabel: string | undefined
    if (parsed.ok === false) statusLabel = translateToolView(locale, 'statusBlocked')
    else if (gatewayLabel.length > 0) statusLabel = gatewayLabel
    const summary = total === 0
      ? translateToolView(locale, 'qqContactsEmpty')
      : translateToolView(locale, 'qqContactsSummary', { count: total })
    const fields: AvenloKeyValueField[] = []
    if (gatewayLabel.length > 0) fields.push({ label: translateToolView(locale, 'qqContactsGatewayLabel'), value: gatewayLabel })
    fields.push({ label: translateToolView(locale, 'qqContactsCountLabel'), value: String(total), mono: true })
    if (argQuery !== undefined) fields.push({ label: translateToolView(locale, 'qqContactsQueryLabel'), value: argQuery })
    const items: AvenloKeyValueListItem[] = []
    for (const c of contacts.slice(0, MAX_LIST_ITEMS)) {
      const displayName = strVal(c.displayName)
      const targetId = strVal(c.targetId)
      const itemTitle = displayName ?? targetId
      if (itemTitle === undefined) continue
      const kindLabel = formatQqTargetType(c.targetType, locale)
      const meta = displayName !== undefined && targetId !== undefined && displayName !== targetId
        ? `${kindLabel} · ${targetId}`
        : kindLabel
      items.push({ title: itemTitle, meta })
    }
    const noteParts = [
      strVal(parsed.syncWarning),
      contacts.length > MAX_LIST_ITEMS ? translateToolView(locale, 'qqContactsMore', { count: contacts.length - MAX_LIST_ITEMS }) : undefined,
    ].filter((v): v is string => v !== undefined)
    return { title, summary, status: nextStatus, statusLabel, fields, items, note: noteParts.join(' ') || undefined }
  },
)

/** Toolview card for `avenlo_qq_send` showing recipient, truncated message, formatted `sentAt`, and status without `scopeKey`. */
export const QqSendToolView = createQqKeyValueToolView(
  <IconPaperPlaneOutlineRegular size={16} />,
  ({ block, status, locale, parsed }) => {
    const title = translateToolView(locale, 'qqSendTitle')
    const valueObj = parsed !== null && isPlainRecord(parsed.value) ? parsed.value : undefined
    const targetType = strVal(valueObj?.targetType) ?? readToolArgString(block, 'target_type', 'targetType')
    const displayName = strVal(valueObj?.displayName)
    const targetId = strVal(valueObj?.targetId) ?? readToolArgString(block, 'target_id', 'targetId')
    const messageText = strVal(valueObj?.text) ?? readToolArgString(block, 'text')
    const kindLabel = targetType !== undefined ? formatQqTargetType(targetType, locale) : ''
    let recipient = ''
    if (displayName !== undefined && targetId !== undefined && displayName !== targetId) {
      recipient = `${kindLabel} ${displayName} (${targetId})`.trim()
    } else if (displayName !== undefined) {
      recipient = `${kindLabel} ${displayName}`.trim()
    } else if (targetId !== undefined) {
      recipient = `${kindLabel} ${targetId}`.trim()
    }
    const summary = [recipient, messageText !== undefined ? truncateInline(messageText, 56) : ''].filter(Boolean).join(' · ') || undefined
    if (status !== 'done' || parsed === null) return { title, summary }
    let nextStatus: AvenloToolStatus = 'done'
    let statusLabel: string | undefined
    let errorText: string | undefined
    if (parsed.ok === true) {
      statusLabel = translateToolView(locale, 'statusSent')
    } else if (parsed.ok === false) {
      const code = strVal(parsed.code)
      const msg = strVal(parsed.message)
      if (code === 'CANCELLED') {
        nextStatus = 'stopped'
        statusLabel = translateToolView(locale, 'statusCancelled')
        errorText = msg
      } else if (code === 'CONFIRMATION_REQUIRED' || code === 'UNAVAILABLE') {
        nextStatus = 'stopped'
        statusLabel = translateToolView(locale, 'statusBlocked')
        errorText = msg
      } else {
        nextStatus = 'error'
        statusLabel = translateToolView(locale, 'statusError')
        errorText = msg ?? translateToolView(locale, 'errorDetailFallback')
      }
    }
    const fields: AvenloKeyValueField[] = []
    if (recipient.length > 0) fields.push({ label: translateToolView(locale, 'qqSendRecipientLabel'), value: recipient })
    if (messageText !== undefined) fields.push({ label: translateToolView(locale, 'qqSendMessageLabel'), value: messageText })
    const sentAtStr = formatToolDate(valueObj?.sentAt ?? parsed.sentAt, locale)
    if (sentAtStr.length > 0) fields.push({ label: translateToolView(locale, 'qqSendTimeLabel'), value: sentAtStr })
    return { title, summary, status: nextStatus, statusLabel, fields, errorText }
  },
)
