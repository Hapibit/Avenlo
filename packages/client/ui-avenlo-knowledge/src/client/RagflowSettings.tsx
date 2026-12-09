import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type JSX, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { KnowledgeProfileConfig } from './embedding-settings.ts'
import type { KnowledgeUiKey } from './locales.ts'
import css from './KnowledgeSettingsPage.module.css'

interface Connection {
  readonly active: boolean
  readonly endpoint: string
  readonly keyConfigured: boolean
}

/** Owner operations available in the workspace knowledge settings. Credentials have no readback action. */
export interface RagflowActions {
  readonly profile: ConfigForm<KnowledgeProfileConfig>
  readonly connection: (signal?: AbortSignal) => Promise<Connection>
  readonly setKey: (endpoint: string, key: string, signal?: AbortSignal) => Promise<boolean>
  readonly create: (workspaceId: string, signal?: AbortSignal) => Promise<string>
}

type Translator = (key: KnowledgeUiKey) => string

function canonicalEndpoint(text: string): string {
  const url = new URL(text.trim())
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    || url.username || url.password || url.search || url.hash || /[\\\t\r\n]/u.test(text)) {
    throw new Error('Invalid RAGFlow endpoint')
  }
  return url.href.replace(/\/+$/u, '')
}

/**
 * Store an explicitly selected endpoint and clear dataset identities belonging to the previous server.
 * @param profile - Official revisioned profile form.
 * @param input - Owner-entered service address.
 * @param previous - Effective service address when the form was opened.
 * @param revision - Revision at which the owner began editing.
 * @returns Whether the profile accepted the change.
 */
export async function saveRagflowEndpoint(
  profile: ConfigForm<KnowledgeProfileConfig>, input: string, previous: string, revision: number,
): Promise<boolean> {
  const endpoint = canonicalEndpoint(input)
  if (profile.getSnapshot().revision !== revision) return false
  if (previous && canonicalEndpoint(previous) === endpoint) return true
  return profile.mutate([{ op: 'set', path: ['ragflow'], value: { endpoint, workspaceDatasets: {} } }], revision)
}

/**
 * Change only the selected workspace's private dataset binding.
 * @param profile - Revisioned profile owning all bindings.
 * @param workspaceId - Registered workspace selected in settings.
 * @param input - Dataset identifier, or empty to detach.
 * @param revision - Revision seen when editing began.
 * @returns Whether the saved revision still matched and accepted the change.
 */
export async function saveRagflowBinding(
  profile: ConfigForm<KnowledgeProfileConfig>, workspaceId: string, input: string, revision: number,
): Promise<boolean> {
  const snapshot = profile.getSnapshot()
  if (snapshot.revision !== revision) return false
  const dataset = input.trim()
  const bindings = snapshot.value?.ragflow?.workspaceDatasets ?? {}
  if (dataset && (!/^[\w-]{1,128}$/u.test(dataset)
    || Object.entries(bindings).some(([id, bound]) => id !== workspaceId && bound === dataset))) {
    throw new Error('Invalid or already bound dataset')
  }
  const path = ['ragflow', 'workspaceDatasets', workspaceId]
  return profile.mutate([dataset ? { op: 'set', path, value: dataset } : { op: 'unset', path }], revision)
}

/**
 * Disable remote RAGFlow mode by clearing the configured endpoint and dataset bindings in one revisioned edit.
 * @param profile - Revisioned profile owning the RAGFlow settings.
 * @param revision - Revision seen when editing began.
 * @returns Whether the saved revision still matched and accepted the change.
 */
export async function disableRagflowConnection(
  profile: ConfigForm<KnowledgeProfileConfig>, revision: number,
): Promise<boolean> {
  if (profile.getSnapshot().revision !== revision) return false
  return profile.mutate([{ op: 'unset', path: ['ragflow'] }], revision)
}

interface Props {
  readonly controls?: RagflowActions | undefined
  readonly workspaceId?: string | undefined
  readonly onChanged: () => void
  readonly onActiveChange?: (active: boolean) => void
  readonly t: Translator
  readonly children?: ReactNode
}

/**
 * Select the active backend settings for the current profile.
 * @param props - Optional remote RAGFlow controls, selected workspace id, change hook, locale translator, and local engine fallback.
 * @returns Either the remote RAGFlow configuration card or the local knowledge engine cards.
 */
export function RagflowSettings({ controls, workspaceId, t, onChanged, onActiveChange, children }: Props): JSX.Element {
  const [info, setInfo] = useState<Connection | null>(null)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [disabledLocally, setDisabledLocally] = useState(false)
  const [disabledNotice, setDisabledNotice] = useState(false)
  const [pendingDataset, setPendingDataset] = useState<{ readonly workspaceId: string; readonly id: string } | null>(null)
  const [pendingMessage, setPendingMessage] = useState<KnowledgeUiKey | null>(null)
  const activeChangeRef = useRef(onActiveChange)
  activeChangeRef.current = onActiveChange
  useEffect(() => {
    void retry
    if (controls === undefined) return
    const request = new AbortController()
    void controls.connection(request.signal).then((result) => {
      if (!request.signal.aborted) { setInfo(result); setFailed(false) }
    }, () => { if (!request.signal.aborted) setFailed(true) })
    return () => { request.abort() }
  }, [controls, retry])
  const effectiveActive = info !== null && info.active && !disabledLocally
  useEffect(() => {
    if (controls === undefined) {
      activeChangeRef.current?.(false)
      return
    }
    if (info !== null) activeChangeRef.current?.(effectiveActive)
  }, [controls, effectiveActive, info])
  if (controls === undefined) return <>{children}</>
  if (failed) return <div className={css.feedback} role="alert">{t('statusUnavailable')}
    <Button variant="outline" size="sm" onClick={() => { setRetry(value => value + 1) }}>{t('retryStatus')}</Button></div>
  if (info === null) return <p role="status" className={css.hint}>{t('ragflowLoading')}</p>
  if (!effectiveActive) {
    return <>
      {disabledNotice && (
        <div className={css.feedback} role="status">
          <p className={css.hint}>{t('ragflowDisabledNotice')}</p>
          {info.active && (
            <Button variant="outline" size="sm" onClick={() => {
              setDisabledLocally(false)
              setDisabledNotice(false)
            }}>
              {t('ragflowReconnectButton')}
            </Button>
          )}
        </div>
      )}
      {children}
    </>
  }
  return <RagflowEditor
    key={JSON.stringify([workspaceId, info.endpoint, info.keyConfigured, retry])}
    controls={controls}
    workspaceId={workspaceId}
    info={info}
    t={t}
    initialDataset={pendingDataset !== null && pendingDataset.workspaceId === workspaceId ? pendingDataset.id : undefined}
    initialMessage={pendingMessage}
    onCreatedDataset={(wsId, id) => { setPendingDataset({ workspaceId: wsId, id }) }}
    onClearPending={() => { setPendingDataset(null); setPendingMessage(null) }}
    onClearMessage={() => { setPendingMessage(null) }}
    onDisabled={() => {
      setDisabledLocally(true)
      setDisabledNotice(true)
      setPendingDataset(null)
      setPendingMessage(null)
      setRetry(value => value + 1)
      onChanged()
    }}
    onChanged={(nextMessage) => {
      setPendingMessage(nextMessage ?? null)
      setRetry(value => value + 1)
      onChanged()
    }}
  />
}

interface EditorProps {
  readonly controls: RagflowActions
  readonly workspaceId?: string | undefined
  readonly info: Connection
  readonly t: Translator
  readonly initialDataset?: string | undefined
  readonly initialMessage?: KnowledgeUiKey | null | undefined
  readonly onCreatedDataset: (workspaceId: string, id: string) => void
  readonly onClearPending: () => void
  readonly onClearMessage: () => void
  readonly onDisabled: () => void
  readonly onChanged: (nextMessage?: KnowledgeUiKey) => void
}

function RagflowEditor({
  controls,
  workspaceId,
  info,
  t,
  initialDataset,
  initialMessage,
  onCreatedDataset,
  onClearPending,
  onClearMessage,
  onDisabled,
  onChanged,
}: EditorProps): JSX.Element {
  const { profile } = controls
  const subscribeProfile = useCallback((listener: () => void) => profile.subscribe(listener), [profile])
  const getProfileSnapshot = useCallback(() => profile.getSnapshot(), [profile])
  const snapshot = useSyncExternalStore(subscribeProfile, getProfileSnapshot, getProfileSnapshot)
  if (snapshot.status !== 'ready' || snapshot.revision === undefined) return <p role="status" className={css.hint}>
    {t(snapshot.status === 'unavailable' ? 'ragflowFormUnavailable' : 'ragflowLoading')}</p>
  return <RagflowFields
    controls={controls}
    workspaceId={workspaceId}
    info={info}
    t={t}
    initialDataset={initialDataset}
    initialMessage={initialMessage}
    onCreatedDataset={onCreatedDataset}
    onClearPending={onClearPending}
    onClearMessage={onClearMessage}
    onDisabled={onDisabled}
    onChanged={onChanged}
    writable={snapshot.writable}
    revision={snapshot.revision}
    configured={snapshot.value?.ragflow}
  />
}

function RagflowFields({
  controls,
  workspaceId,
  info,
  t,
  initialDataset,
  initialMessage,
  onCreatedDataset,
  onClearPending,
  onClearMessage,
  onDisabled,
  onChanged,
  revision,
  writable,
  configured,
}: EditorProps & {
  readonly revision: number
  readonly writable: boolean
  readonly configured: KnowledgeProfileConfig['ragflow']
}): JSX.Element {
  const [endpoint, setEndpoint] = useState(info.endpoint)
  const [secret, setSecret] = useState('')
  const savedDataset = (workspaceId && configured?.workspaceDatasets?.[workspaceId]) || ''
  const [dataset, setDataset] = useState(savedDataset || initialDataset || '')
  const [draftRevision, setDraftRevision] = useState<number>()
  const [message, setMessage] = useState<KnowledgeUiKey | null>(initialMessage ?? null)
  const [busy, setBusy] = useState(false)
  const [confirmDisable, setConfirmDisable] = useState(false)
  const operation = useRef<AbortController>()
  useEffect(() => () => { operation.current?.abort() }, [])
  const markEdited = (): void => { setDraftRevision(previous => previous ?? revision); setMessage(null); onClearMessage() }
  const changedEndpoint = endpoint.trim().replace(/\/+$/u, '') !== info.endpoint.replace(/\/+$/u, '')
  const unavailable = !writable || busy
  const saveConnectionDisabled = unavailable || !endpoint.trim() || (!changedEndpoint && !secret)
  const bindDisabled = unavailable || changedEndpoint || !info.keyConfigured || dataset.trim() === savedDataset
  const createDisabled = unavailable || changedEndpoint || !info.keyConfigured

  async function perform(action: 'connection' | 'bind' | 'create' | 'disable'): Promise<void> {
    if (operation.current !== undefined) return
    const expectedRevision = draftRevision ?? revision
    if (expectedRevision !== controls.profile.getSnapshot().revision) { setMessage('ragflowConflict'); return }
    const request = new AbortController()
    operation.current = request
    setBusy(true)
    setMessage(null)
    onClearMessage()
    let failure: KnowledgeUiKey = action === 'disable' ? 'ragflowDisableFailed' : 'ragflowSaveFailed'
    try {
      if (action === 'disable') {
        if (!await disableRagflowConnection(controls.profile, expectedRevision)) {
          setDraftRevision(undefined)
          setMessage('ragflowConflict')
          return
        }
        if (!request.signal.aborted) {
          setConfirmDisable(false)
          onDisabled()
        }
        return
      }
      if (action === 'connection') {
        failure = 'ragflowEndpointInvalid'
        const normalized = canonicalEndpoint(endpoint)
        const endpointMutated = !info.endpoint || normalized !== canonicalEndpoint(info.endpoint)
        failure = 'ragflowSaveFailed'
        if (!await saveRagflowEndpoint(controls.profile, normalized, info.endpoint, expectedRevision)) {
          setDraftRevision(undefined)
          setMessage('ragflowConflict')
          return
        }
        if (endpointMutated) onClearPending()
        if (secret) {
          failure = 'ragflowKeyFailed'
          let keySaved = false
          try {
            keySaved = await controls.setKey(normalized, secret, request.signal)
          } catch {
            keySaved = false
          }
          if (!keySaved) {
            if (!request.signal.aborted) {
              if (endpointMutated) {
                setDraftRevision(undefined)
                onChanged('ragflowKeyFailed')
              } else {
                setMessage('ragflowKeyFailed')
              }
            }
            return
          }
        }
        setSecret('')
      } else if (workspaceId !== undefined) {
        let id = dataset
        if (action === 'create') {
          failure = 'ragflowCreateFailed'
          id = await controls.create(workspaceId, request.signal)
          if (request.signal.aborted) return
          setDataset(id)
          onCreatedDataset(workspaceId, id)
        }
        failure = 'ragflowBindingInvalid'
        if (!await saveRagflowBinding(controls.profile, workspaceId, id, expectedRevision)) {
          setDraftRevision(undefined)
          setMessage('ragflowConflict')
          return
        }
      }
      if (!request.signal.aborted) {
        onClearPending()
        onChanged()
      }
    } catch {
      if (!request.signal.aborted) setMessage(failure)
    } finally {
      operation.current = undefined
      if (!request.signal.aborted) setBusy(false)
    }
  }

  return <section className={css.card} aria-label={t('ragflowTitle')}>
    <h3>{t('ragflowTitle')}</h3>
    <p className={css.callout}>{t('ragflowRemoteOnlyHint')}</p>
    <div className={css.fieldGrid}>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('ragflowEndpoint')}</span>
        <input className={css.textInput} type="url" value={endpoint} autoComplete="off" disabled={unavailable}
          onChange={(event) => { markEdited(); setEndpoint(event.currentTarget.value) }} />
      </label>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('ragflowKey')}</span>
        <input className={css.textInput} type="password" value={secret} autoComplete="new-password" disabled={unavailable}
          onChange={(event) => { markEdited(); setSecret(event.currentTarget.value) }} />
      </label>
    </div>
    <p className={css.hint}>{t(info.keyConfigured && !changedEndpoint ? 'ragflowKeyConfigured' : 'ragflowKeyHelp')}</p>
    {changedEndpoint && Object.keys(configured?.workspaceDatasets ?? {}).length > 0 && <p className={css.hint}>{t('ragflowRebindHelp')}</p>}
    <div className={css.actions}>
      <Button
        variant="outline"
        size="sm"
        disabled={saveConnectionDisabled}
        title={saveConnectionDisabled && !busy ? t(writable ? 'ragflowSaveConnectionDisabledHint' : 'ragflowFormUnavailable') : undefined}
        onClick={() => { void perform('connection') }}
      >
        {t('ragflowSaveConnection')}
      </Button>
    </div>
    {workspaceId !== undefined && <>
      <div className={css.sectionDivider} />
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('ragflowDataset')}</span>
        <input className={css.textInput} type="text" value={dataset} autoComplete="off" disabled={unavailable || changedEndpoint || !info.keyConfigured}
          onChange={(event) => { markEdited(); setDataset(event.currentTarget.value) }} />
      </label>
      <p className={css.hint}>{t('ragflowDatasetHelp')}</p>
      <div className={css.actions}>
        <Button
          variant="outline"
          size="sm"
          disabled={bindDisabled}
          title={bindDisabled && !busy ? t(writable ? 'ragflowBindDisabledHint' : 'ragflowFormUnavailable') : undefined}
          onClick={() => { void perform('bind') }}
        >
          {t(dataset.trim() ? 'ragflowBind' : 'ragflowUnbind')}
        </Button>
        {!dataset && !savedDataset && (
          <Button
            variant="outline"
            size="sm"
            disabled={createDisabled}
            title={createDisabled && !busy ? t(writable ? 'ragflowCreateDisabledHint' : 'ragflowFormUnavailable') : undefined}
            onClick={() => { void perform('create') }}
          >
            {t('ragflowCreate')}
          </Button>
        )}
      </div>
    </>}
    <div className={css.sectionDivider} />
    {!confirmDisable ? (
      <div className={css.actions}>
        <Button
          variant="outline"
          size="sm"
          className={css.dangerButton}
          disabled={unavailable}
          title={!writable ? t('ragflowFormUnavailable') : undefined}
          onClick={() => { setConfirmDisable(true) }}
        >
          {t('ragflowDisableButton')}
        </Button>
      </div>
    ) : (
      <div className={css.confirmPrompt}>
        <p className={css.hint}>{t('ragflowDisablePrompt')}</p>
        <div className={css.actions}>
          <Button
            variant="outline"
            size="sm"
            className={css.dangerButton}
            disabled={unavailable}
            onClick={() => { void perform('disable') }}
          >
            {t('ragflowDisableConfirm')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => { setConfirmDisable(false) }}
          >
            {t('ragflowDisableCancel')}
          </Button>
        </div>
      </div>
    )}
    {message !== null && <div className={css.feedback}><p role="alert" className={css.error}>{t(message)}</p>
      {message === 'ragflowConflict' && <Button variant="outline" size="sm" onClick={() => { onChanged() }}>{t('retryStatus')}</Button>}</div>}
  </section>
}
