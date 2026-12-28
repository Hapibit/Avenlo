/** Polished `tool.call.toolview` cards for the 2 QQ tools (`avenlo_qq_list_contacts` and `avenlo_qq_send`). */
import {
  IconPaperPlaneOutlineRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  isPlainRecord,
  truncateInline,
  type AvenloKeyValueField,
  type AvenloKeyValueListItem,
  type AvenloToolStatus,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  formatToolDate,
  readToolArgString,
  translateToolView,
  type ToolViewLocale,
  type ToolViewLocaleKey,
} from '../toolview-locales.ts'
import { createKeyValueToolView, lookupLabel, numVal, strVal } from '../toolview-factory.tsx'

const MAX_LIST_ITEMS = 16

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
export const QqListContactsToolView = createKeyValueToolView(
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
export const QqSendToolView = createKeyValueToolView(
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
