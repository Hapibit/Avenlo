/**
 * Graphical MCP tool server manager and one-click diagnostics view.
 * Renders cleanly both inside the Plugins page tab (`plugins.tab`) and as a
 * standalone Settings section (`settings.section`).
 */

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button,
  IconChevronRightOutlineRegular,
  IconCloseOutlineMedium,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningOutlineRegular,
  Input,
  Modal,
  SegmentedControl,
  StateDot,
  Switch,
  Toast,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  McpServerCreateInput,
  McpServerInfo,
  McpServerStatus,
  McpServerTransport,
} from '@deepseek-ai/dsh-client-ui-plugin-manager/types'
import type { PluginManagerLocaleKey } from './locales.ts'
import {
  isValidMcpServerName,
  parseCliArgs,
  type McpDiagnosticFeedback,
  type McpNotice,
  type McpServersFace,
} from './mcp-store.ts'
import css from './McpServersPanel.module.css'

type Translate = (key: PluginManagerLocaleKey, params?: Record<string, string>) => string

/** Props injected by slot rendering into the MCP management panel. */
export type McpServersPanelProps = InjectFace<McpServersFace> & PropsLocale<'pluginManager'> & {
  /** Compact spacing variant when hosted inside the Settings modal column. */
  readonly variant?: 'tab' | 'settings'
}

interface KvDraftRow {
  readonly id: number
  readonly key: string
  readonly value: string
}

const STATUS_DOT = {
  connected: 'done',
  connecting: 'warning',
  error: 'error',
  disabled: 'idle',
} satisfies Record<McpServerStatus, StateDotState>

const STATUS_LABEL = {
  connected: 'mcpStatusConnected',
  connecting: 'mcpStatusConnecting',
  error: 'mcpStatusError',
  disabled: 'mcpStatusDisabled',
} satisfies Record<McpServerStatus, PluginManagerLocaleKey>

function serverTargetLine(server: McpServerInfo): string {
  if (server.transport === 'streamable-http') return server.url ?? ''
  const parts = [server.command ?? '', ...(server.args ?? [])].filter(Boolean)
  return parts.join(' ')
}

function formatNotice(notice: McpNotice, t: Translate): string {
  if (notice.kind === 'added') return t('mcpAddedNotice', { name: notice.serverName })
  if (notice.kind === 'removed') return t('mcpRemovedNotice', { name: notice.serverName })
  const reason = notice.reason.trim().length > 0 ? notice.reason : t('reasonOperationError')
  return t('mcpActionFailed', { reason })
}

function ServerCard({
  server,
  writable,
  busy,
  diagnosing,
  diagnostic,
  t,
  onSetEnabled,
  onReconnect,
  onRequestDelete,
}: {
  readonly server: McpServerInfo
  readonly writable: boolean
  readonly busy: boolean
  readonly diagnosing: boolean
  readonly diagnostic: McpDiagnosticFeedback | undefined
  readonly t: Translate
  readonly onSetEnabled: (serverName: string, enabled: boolean) => void
  readonly onReconnect: (serverName: string) => void
  readonly onRequestDelete: (server: McpServerInfo) => void
}): ReactNode {
  const canMutate = writable && server.managed
  const target = serverTargetLine(server)
  const transportLabel = server.transport === 'streamable-http' ? t('mcpTransportHttp') : t('mcpTransportStdio')

  return (
    <li className={css.card} data-mcp-server={server.serverName} data-mcp-status={server.status}>
      <div className={css.cardTop}>
        <div className={css.cardIdentity}>
          <h3 className={css.serverName}>{server.serverName}</h3>
          <span
            className={clsx(css.statusInline, server.status === 'error' && css.statusInlineError)}
            data-mcp-status-label={server.status}
          >
            <StateDot state={STATUS_DOT[server.status]} size={10} />
            <span>{t(STATUS_LABEL[server.status])}</span>
          </span>
          {!server.managed && (
            <span className={css.unmanagedNote} title={t('mcpUnmanagedHint')}>
              {t('mcpUnmanagedTag')}
            </span>
          )}
        </div>

        <div className={css.cardControls}>
          <Button
            variant="outline"
            size="sm"
            disabled={diagnosing || busy || !server.enabled}
            icon={diagnosing ? <StateDot state="ongoing" size={14} /> : <IconRefreshOutlineRegular size={13} />}
            onClick={() => { onReconnect(server.serverName) }}
          >
            {diagnosing ? t('mcpReconnecting') : t('mcpReconnect')}
          </Button>

          <Switch
            checked={server.enabled}
            disabled={!canMutate || busy}
            label={t('mcpToggleAria', { name: server.serverName })}
            title={!server.managed ? t('mcpUnmanagedHint') : undefined}
            onChange={(next) => { onSetEnabled(server.serverName, next) }}
          />

          {canMutate && (
            <Button
              variant="ghost"
              size="sm"
              className={css.deleteBtn}
              disabled={busy || diagnosing}
              aria-label={t('mcpDeleteAria', { name: server.serverName })}
              icon={<IconTrashOutlineRegular size={13} />}
              onClick={() => { onRequestDelete(server) }}
            >
              {t('mcpDelete')}
            </Button>
          )}
        </div>
      </div>

      <div className={css.metaRow}>
        <span className={css.metaItem}>{transportLabel}</span>
        {target.length > 0 && (
          <code className={css.monoTarget} title={target}>{target}</code>
        )}
        <span className={css.metaItem}>{t('mcpToolsCount', { count: String(server.toolCount) })}</span>
        {server.lastLatencyMs !== null && (
          <span className={css.metaItem}>{t('mcpLatencyMs', { ms: String(server.lastLatencyMs) })}</span>
        )}
      </div>

      {(server.envKeys.length > 0 || server.headerKeys.length > 0 || (server.cwd !== undefined && server.cwd.length > 0)) && (
        <div className={css.keysRow}>
          {server.cwd !== undefined && server.cwd.length > 0 && (
            <span>
              {t('mcpCwdLabel')}: <span className={css.keyList}>{server.cwd}</span>
            </span>
          )}
          {server.envKeys.length > 0 && (
            <span>
              {t('mcpEnvKeysLabel')}: <span className={css.keyList}>{server.envKeys.join(', ')}</span>
            </span>
          )}
          {server.headerKeys.length > 0 && (
            <span>
              {t('mcpHeaderKeysLabel')}: <span className={css.keyList}>{server.headerKeys.join(', ')}</span>
            </span>
          )}
        </div>
      )}

      {diagnostic !== undefined && (
        <div
          className={clsx(css.diagBanner, diagnostic.ok ? css.diagSuccess : css.diagFailed)}
          role="status"
          data-mcp-diagnostic={server.serverName}
        >
          <StateDot state={diagnostic.ok ? 'done' : 'error'} size={10} />
          <span>
            {diagnostic.ok
              ? t('mcpDiagSuccess', { ms: String(diagnostic.latencyMs), count: String(diagnostic.toolCount) })
              : t('mcpDiagFailed', { ms: String(diagnostic.latencyMs), error: diagnostic.error ?? '' })}
          </span>
        </div>
      )}

      {server.status === 'error' && server.lastError !== null && diagnostic?.error !== server.lastError && (
        <div className={css.errorBox} role="alert">
          <span className={css.errorTitle}>{t('mcpErrorLabel')}</span>
          <span>{server.lastError}</span>
        </div>
      )}

      <details className={css.toolsDetails}>
        <summary className={css.toolsSummary}>
          <span className={css.toolsChevron} aria-hidden="true">
            <IconChevronRightOutlineRegular size={12} />
          </span>
          <span>{t('mcpToolsToggle', { count: String(server.toolCount) })}</span>
        </summary>
        {server.tools.length === 0 ? (
          <p className={css.toolsEmpty}>{t('mcpToolsEmpty')}</p>
        ) : (
          <ul className={css.toolsList}>
            {server.tools.map((tool) => (
              <li key={tool.publicName} className={css.toolItem}>
                <span className={css.toolName}>{tool.name}</span>
                <p className={css.toolDesc}>
                  {tool.description.trim().length > 0 ? tool.description : t('mcpToolNoDescription')}
                </p>
              </li>
            ))}
          </ul>
        )}
      </details>
    </li>
  )
}

function AddServerModal({
  open,
  adding,
  serverError,
  t,
  onClose,
  onSubmit,
}: {
  readonly open: boolean
  readonly adding: boolean
  readonly serverError: string | null
  readonly t: Translate
  readonly onClose: () => void
  readonly onSubmit: (input: McpServerCreateInput) => Promise<boolean>
}): ReactNode {
  const formId = useId()
  const transportId = useId()
  const [transport, setTransport] = useState<McpServerTransport>('stdio')
  const [serverName, setServerName] = useState('')
  const [command, setCommand] = useState('')
  const [argsText, setArgsText] = useState('')
  const [cwd, setCwd] = useState('')
  const [url, setUrl] = useState('')
  const [kvRows, setKvRows] = useState<readonly KvDraftRow[]>([])
  const [nextRowId, setNextRowId] = useState(1)
  const [validationError, setValidationError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setTransport('stdio')
    setServerName('')
    setCommand('')
    setArgsText('')
    setCwd('')
    setUrl('')
    setKvRows([])
    setNextRowId(1)
    setValidationError(null)
  }, [open])

  const addKvRow = (): void => {
    setKvRows((rows) => [...rows, { id: nextRowId, key: '', value: '' }])
    setNextRowId((id) => id + 1)
  }

  const updateKvRow = (id: number, field: 'key' | 'value', nextValue: string): void => {
    setKvRows((rows) => rows.map((row) => (row.id === id ? { ...row, [field]: nextValue } : row)))
  }

  const removeKvRow = (id: number): void => {
    setKvRows((rows) => rows.filter((row) => row.id !== id))
  }

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    setValidationError(null)

    const trimmedName = serverName.trim()
    if (!isValidMcpServerName(trimmedName)) {
      setValidationError(t('mcpValidationName'))
      return
    }

    const kvRecord: Record<string, string> = {}
    for (const row of kvRows) {
      const k = row.key.trim()
      if (k.length === 0 && row.value.length === 0) continue
      if (k.length === 0) {
        setValidationError(t('mcpValidationKvKey'))
        return
      }
      kvRecord[k] = row.value
    }

    if (transport === 'stdio') {
      const trimmedCmd = command.trim()
      if (trimmedCmd.length === 0) {
        setValidationError(t('mcpValidationCommand'))
        return
      }
      const args = parseCliArgs(argsText)
      const trimmedCwd = cwd.trim()
      const payload: McpServerCreateInput = {
        serverName: trimmedName,
        transport: 'stdio',
        command: trimmedCmd,
        ...(args.length > 0 ? { args } : {}),
        ...(trimmedCwd.length > 0 ? { cwd: trimmedCwd } : {}),
        ...(Object.keys(kvRecord).length > 0 ? { env: kvRecord } : {}),
      }
      await onSubmit(payload)
      return
    }

    const trimmedUrl = url.trim()
    let validHttpUrl = false
    try {
      const parsed = new URL(trimmedUrl)
      validHttpUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch {
      validHttpUrl = false
    }
    if (!validHttpUrl) {
      setValidationError(t('mcpValidationUrl'))
      return
    }

    const payload: McpServerCreateInput = {
      serverName: trimmedName,
      transport: 'streamable-http',
      url: trimmedUrl,
      ...(Object.keys(kvRecord).length > 0 ? { headers: kvRecord } : {}),
    }
    await onSubmit(payload)
  }

  const resolvedServerError = serverError === null
    ? null
    : (serverError.trim().length > 0 ? serverError : t('reasonOperationError'))
  const displayedError = validationError ?? resolvedServerError
  const kvLabel = transport === 'stdio' ? t('mcpFieldEnv') : t('mcpFieldHeaders')

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('mcpAddTitle')}
      description={t('mcpAddDescription')}
      closeLabel={t('close')}
      className={clsx(css.glassModal)}
      contentClassName={clsx(css.modalScroll)}
      footer={(
        <div className={css.modalFooter}>
          <Button variant="outline" size="sm" disabled={adding} onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button variant="primary" size="sm" type="submit" form={formId} disabled={adding}>
            {adding ? t('mcpAddSubmitting') : t('mcpAddSubmit')}
          </Button>
        </div>
      )}
    >
      <form id={formId} className={css.form} onSubmit={(event) => { void handleSubmit(event) }}>
        <div className={css.field}>
          <span className={css.fieldLabel}>{t('mcpAddTransportLabel')}</span>
          <SegmentedControl<McpServerTransport>
            id={transportId}
            value={transport}
            label={t('mcpAddTransportLabel')}
            disabled={adding}
            options={[
              { value: 'stdio', label: t('mcpTransportStdioOption') },
              { value: 'streamable-http', label: t('mcpTransportHttpOption') },
            ]}
            onChange={(next) => {
              setTransport(next)
              setValidationError(null)
              setKvRows([])
            }}
          />
        </div>

        <div className={css.field}>
          <label className={css.fieldLabel} htmlFor={`${formId}-name`}>{t('mcpFieldName')}</label>
          <Input
            id={`${formId}-name`}
            data-modal-autofocus
            value={serverName}
            disabled={adding}
            placeholder={t('mcpFieldNamePlaceholder')}
            autoComplete="off"
            onChange={(event) => { setServerName(event.target.value) }}
          />
          <p className={css.fieldHint}>{t('mcpFieldNameHint')}</p>
        </div>

        {transport === 'stdio' ? (
          <>
            <div className={css.field}>
              <label className={css.fieldLabel} htmlFor={`${formId}-command`}>{t('mcpFieldCommand')}</label>
              <Input
                id={`${formId}-command`}
                value={command}
                disabled={adding}
                placeholder={t('mcpFieldCommandPlaceholder')}
                autoComplete="off"
                onChange={(event) => { setCommand(event.target.value) }}
              />
            </div>

            <div className={css.field}>
              <label className={css.fieldLabel} htmlFor={`${formId}-args`}>{t('mcpFieldArgs')}</label>
              <textarea
                id={`${formId}-args`}
                className={css.textarea}
                value={argsText}
                disabled={adding}
                placeholder={t('mcpFieldArgsPlaceholder')}
                onChange={(event) => { setArgsText(event.target.value) }}
              />
            </div>

            <div className={css.field}>
              <label className={css.fieldLabel} htmlFor={`${formId}-cwd`}>{t('mcpFieldCwd')}</label>
              <Input
                id={`${formId}-cwd`}
                value={cwd}
                disabled={adding}
                placeholder={t('mcpFieldCwdPlaceholder')}
                autoComplete="off"
                onChange={(event) => { setCwd(event.target.value) }}
              />
            </div>
          </>
        ) : (
          <div className={css.field}>
            <label className={css.fieldLabel} htmlFor={`${formId}-url`}>{t('mcpFieldUrl')}</label>
            <Input
              id={`${formId}-url`}
              type="url"
              value={url}
              disabled={adding}
              placeholder={t('mcpFieldUrlPlaceholder')}
              autoComplete="off"
              onChange={(event) => { setUrl(event.target.value) }}
            />
          </div>
        )}

        <div className={css.kvSection}>
          <div className={css.kvHead}>
            <span className={css.fieldLabel}>{kvLabel}</span>
            <Button
              variant="ghost"
              size="sm"
              disabled={adding}
              icon={<IconPlusOutlineRegular size={12} />}
              onClick={addKvRow}
            >
              {t('mcpKvAdd')}
            </Button>
          </div>
          {kvRows.length > 0 && (
            <div className={css.kvList}>
              {kvRows.map((row, index) => (
                <div key={row.id} className={css.kvRow}>
                  <Input
                    value={row.key}
                    disabled={adding}
                    placeholder={t('mcpKvKeyPlaceholder')}
                    aria-label={`${kvLabel} ${t('mcpKvKeyPlaceholder')} ${index + 1}`}
                    autoComplete="off"
                    onChange={(event) => { updateKvRow(row.id, 'key', event.target.value) }}
                  />
                  <Input
                    type="password"
                    value={row.value}
                    disabled={adding}
                    placeholder={t('mcpKvValuePlaceholder')}
                    aria-label={`${kvLabel} ${t('mcpKvValuePlaceholder')} ${index + 1}`}
                    autoComplete="off"
                    onChange={(event) => { updateKvRow(row.id, 'value', event.target.value) }}
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={adding}
                    aria-label={t('mcpKvRemoveAria', { n: String(index + 1) })}
                    onClick={() => { removeKvRow(row.id) }}
                  >
                    <IconCloseOutlineMedium size={13} aria-hidden="true" />
                  </Button>
                </div>
              ))}
            </div>
          )}
          <p className={css.secretNote}>{t('mcpSecretHint')}</p>
        </div>

        {displayedError !== null && (
          <p className={css.formError} role="alert">{displayedError}</p>
        )}
      </form>
    </Modal>
  )
}

/**
 * MCP Tool Servers management panel with live status dots, collapsible tool
 * inspection, visual Add Server modal, one-click diagnostics, and two-step
 * delete confirmation.
 */
export function McpServersPanel({
  useMcpServers,
  ensure,
  refresh,
  openAdd,
  closeAdd,
  addServer,
  setEnabled,
  reconnect,
  requestDelete,
  cancelDelete,
  confirmDelete,
  dismissNotice,
  t,
  variant = 'tab',
}: McpServersPanelProps): ReactNode {
  const state = useMcpServers(current => current)
  const initialStatusRef = useRef(state.status)
  const lastFocusRefreshRef = useRef(0)

  useEffect(() => {
    if (initialStatusRef.current === 'ready') {
      refresh()
    } else {
      ensure()
    }
  }, [ensure, refresh])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const triggerRefresh = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now - lastFocusRefreshRef.current < 1500) return
      lastFocusRefreshRef.current = now
      refresh()
    }
    window.addEventListener('focus', triggerRefresh)
    document.addEventListener('visibilitychange', triggerRefresh)
    return () => {
      window.removeEventListener('focus', triggerRefresh)
      document.removeEventListener('visibilitychange', triggerRefresh)
    }
  }, [refresh])

  const connectedCount = state.servers.filter((server) => server.status === 'connected').length
  const totalTools = state.servers.reduce((acc, server) => acc + server.toolCount, 0)
  const canAdd = state.status === 'ready' && state.writable

  return (
    <section
      className={clsx(css.panel, variant === 'settings' && css.panelSettings)}
      data-mcp-servers-panel
      aria-busy={state.status === 'loading' || state.refreshing}
    >
      <header className={css.head}>
        <div className={css.heading}>
          <h2 className={css.title}>{t('mcpTitle')}</h2>
          <p className={css.subtitle}>{t('mcpSubtitle')}</p>
        </div>
        <div className={css.actions}>
          <Button
            variant="outline"
            size="sm"
            disabled={state.status === 'loading' || state.refreshing || state.status === 'unavailable'}
            icon={state.refreshing ? <StateDot state="ongoing" size={14} /> : <IconRefreshOutlineRegular size={13} />}
            onClick={refresh}
          >
            {t('mcpRefresh')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!canAdd}
            icon={<IconPlusOutlineRegular size={13} />}
            onClick={openAdd}
          >
            {t('mcpAddServer')}
          </Button>
        </div>
      </header>

      {state.status === 'ready' && state.servers.length > 0 && (
        <div className={css.summaryRow}>
          <span className={css.summaryStat}>
            {t('mcpSummaryTotal', { count: String(state.servers.length) })}
          </span>
          <span className={css.summaryStat}>
            <StateDot state={connectedCount > 0 ? 'done' : 'idle'} size={8} />
            {t('mcpSummaryConnected', { count: String(connectedCount) })}
          </span>
          <span className={css.summaryStat}>
            {t('mcpSummaryTools', { count: String(totalTools) })}
          </span>
        </div>
      )}

      {state.status === 'ready' && !state.writable && (
        <div className={css.readOnlyBanner} role="status">
          <StateDot state="idle" size={10} />
          <span>{t('mcpReadOnlyNotice')}</span>
        </div>
      )}

      {(state.status === 'idle' || state.status === 'loading') && (
        <p className={css.statusMessage} role="status">
          <StateDot state="ongoing" size={14} />
          <span>{t('mcpLoading')}</span>
        </p>
      )}

      {state.status === 'unavailable' && (
        <p className={css.statusMessage} role="status">
          <StateDot state="idle" size={10} />
          <span>{t('mcpUnavailable')}</span>
        </p>
      )}

      {state.status === 'error' && (
        <div className={css.errorState} role="alert">
          <span className={css.statusInline}>
            <StateDot state="error" size={10} />
            <span>{t('mcpLoadError')}</span>
          </span>
          <Button variant="outline" size="sm" onClick={refresh}>{t('retry')}</Button>
        </div>
      )}

      {state.status === 'ready' && state.servers.length === 0 && (
        <div className={css.emptyCard} data-mcp-empty>
          <h3 className={css.emptyTitle}>{t('mcpEmptyTitle')}</h3>
          <p className={css.emptyDescription}>{t('mcpEmptyDescription')}</p>
          <div className={css.emptyExamples}>
            <div className={css.emptyExampleItem}>
              <strong className={css.emptyExampleTitle}>{t('mcpTransportStdio')}</strong>
              <span>{t('mcpEmptyExampleLocal')}</span>
            </div>
            <div className={css.emptyExampleItem}>
              <strong className={css.emptyExampleTitle}>{t('mcpTransportHttp')}</strong>
              <span>{t('mcpEmptyExampleRemote')}</span>
            </div>
          </div>
          {canAdd && (
            <Button
              variant="primary"
              size="sm"
              icon={<IconPlusOutlineRegular size={13} />}
              onClick={openAdd}
            >
              {t('mcpAddServer')}
            </Button>
          )}
          <p className={css.syncHint}>{t('mcpSyncConfigHint')}</p>
        </div>
      )}

      {state.status === 'ready' && state.servers.length > 0 && (
        <ul className={css.list}>
          {state.servers.map((server) => (
            <ServerCard
              key={server.id}
              server={server}
              writable={state.writable}
              busy={state.busyServers.includes(server.serverName)}
              diagnosing={state.diagnosingServers.includes(server.serverName)}
              diagnostic={state.diagnostics[server.serverName]}
              t={t}
              onSetEnabled={(name, next) => { void setEnabled(name, next) }}
              onReconnect={(name) => { void reconnect(name) }}
              onRequestDelete={requestDelete}
            />
          ))}
        </ul>
      )}

      <AddServerModal
        open={state.addOpen}
        adding={state.adding}
        serverError={state.addError}
        t={t}
        onClose={closeAdd}
        onSubmit={addServer}
      />

      <Modal
        open={state.deleteTarget !== null}
        onClose={cancelDelete}
        title={state.deleteTarget !== null ? t('mcpDeleteConfirmTitle', { name: state.deleteTarget.serverName }) : ''}
        description={t('mcpDeleteConfirmDescription')}
        closeLabel={t('close')}
        className={clsx(css.glassModal, css.confirmModal)}
        footer={(
          <div className={css.modalFooter}>
            <Button variant="outline" size="sm" disabled={state.deleting} onClick={cancelDelete}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              className={css.dangerButton}
              disabled={state.deleting}
              onClick={() => { void confirmDelete() }}
            >
              {state.deleting ? t('mcpDeleting') : t('mcpDeleteConfirmAction')}
            </Button>
          </div>
        )}
      />

      {state.notice !== null && (
        <Toast
          key={state.notice.seq}
          text={formatNotice(state.notice, t)}
          icon={state.notice.kind === 'error' ? <IconWarningOutlineRegular /> : undefined}
          onDone={dismissNotice}
        />
      )}
    </section>
  )
}

/** Settings-hosted wrapper passing compact settings spacing to {@link McpServersPanel}. */
export function McpServersSettingsSection(props: McpServersPanelProps): ReactNode {
  return <McpServersPanel {...props} variant="settings" />
}
