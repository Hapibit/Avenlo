import type React from 'react'
import { useEffect, useId, useReducer, useRef } from 'react'
import { Button, Checkbox, Tag, type TagTone } from '@deepseek-ai/dsh-client-ui-primitives'
import { HomeCard, HomeChoices, HomeTabs } from '../HomeCard.tsx'
import { NumberField, TextField } from '../LifestyleFields.tsx'
import lifeCss from '../LifestylePanels.module.css'
import {
  createQqTranslator,
  formatQqNotice,
  QQ_STICKER_TAG_CHIPS,
  resolveQqLocale,
  translateQqErrorCode,
} from './locales.ts'
import type { QqCompanionUiRemote, QqDeliveryTarget, QqTtsBackend } from './qq-contract.ts'
import {
  buildSaveRequest,
  computeSettingsFormPhase,
  createInitialQqUiState,
  DEFAULT_TTS_BACKEND_OPTION,
  loadQqWorkspaceSnapshot,
  reduceQqUiState,
  SPEECH_RATE_MAX,
  SPEECH_RATE_MIN,
  TTS_BACKEND_OPTIONS,
  type QqSettingsDraft,
} from './qq-ui-controller.ts'
import qqCss from './QqCompanionPane.module.css'

const PHASE_TONES: Readonly<Record<'unavailable' | 'draft' | 'saved', TagTone>> = {
  unavailable: 'neutral',
  draft: 'warning',
  saved: 'success',
}

const DELIVERY_TARGETS: readonly QqDeliveryTarget[] = ['desktop_pet', 'qq_owner_dm', 'silent']

/** Props accepted by `QqCompanionPane`. */
export interface QqCompanionPaneProps {
  readonly remote?: QqCompanionUiRemote | undefined
  readonly active?: boolean | undefined
  readonly sampleTabLabel?: string | undefined
}

/**
 * Render the 4th Companion Lifestyle sub-tab managing QQ dual-embodiment, cloud/WASM voice audition, stickers, and isolated scopes.
 * @param props - Optional `avenloQq` Remote bridge, tab visibility flag, and sibling translated tab copy for locale sync.
 * @returns QQ Companion workbench element.
 */
export function QqCompanionPane(props: QqCompanionPaneProps): React.JSX.Element {
  const { remote, active = true, sampleTabLabel } = props
  const locale = resolveQqLocale(sampleTabLabel)
  const t = createQqTranslator(locale)
  const [state, dispatch] = useReducer(reduceQqUiState, undefined, createInitialQqUiState)
  const navId = useId()
  const stickerReqSeq = useRef(0)
  const auditionReqSeq = useRef(0)
  const savingRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (!active) return
    let cancelled = false
    void loadQqWorkspaceSnapshot(remote).then(
      (action) => { if (!cancelled && mountedRef.current) dispatch(action) },
      (err: unknown) => {
        if (!cancelled && mountedRef.current) {
          dispatch({ type: 'LOAD_UNAVAILABLE', reason: err instanceof Error ? err.message : 'qq.err.load_failed' })
        }
      },
    )
    return () => { cancelled = true }
  }, [remote, active])

  const phase = computeSettingsFormPhase(state)
  const phaseBadge = phase === 'unavailable' ? t.phaseUnavailable : phase === 'draft' ? t.phaseDraft : t.phaseSaved
  const draft = state.draft
  const ov = state.overview
  const hasErrors = Object.keys(state.fieldErrors).length > 0
  const selectedBackend = TTS_BACKEND_OPTIONS.find(o => o.value === (draft?.ttsBackend ?? 'edge-whale'))
    ?? DEFAULT_TTS_BACKEND_OPTION
  const noticeOut = formatQqNotice(state.notice, locale)
  const patchDraft = (patch: Partial<QqSettingsDraft>): void => { dispatch({ type: 'PATCH_DRAFT', patch }) }

  const saveDraft = (): void => {
    if (!remote || !ov || !state.baseline || !draft || hasErrors || phase !== 'draft' || state.saving || savingRef.current) {
      return
    }
    savingRef.current = true
    dispatch({ type: 'SAVE_START' })
    void remote.saveSettings(buildSaveRequest(ov.revision, state.baseline, draft))
      .then((res) => {
        if (!mountedRef.current) return
        if (res.ok) dispatch({ type: 'SAVE_SUCCESS', overview: res.value })
        else if (res.code === 'REVISION_CONFLICT') {
          dispatch({ type: 'SAVE_CONFLICT', currentRevision: res.currentRevision ?? ov.revision + 1 })
        } else {
          dispatch({
            type: 'SAVE_ERROR',
            codeOrDetail: res.message,
            ...(res.fieldErrors !== undefined ? { fieldErrors: res.fieldErrors } : {}),
          })
        }
      })
      .finally(() => { savingRef.current = false })
  }

  const reloadHostBaseline = (): void => {
    if (!remote) return
    void remote.getOverview().then((res) => {
      if (!mountedRef.current) return
      if (res.ok) dispatch({ type: 'RELOAD_HOST_BASELINE', overview: res.value })
      else dispatch({ type: 'SAVE_ERROR', codeOrDetail: res.message })
    })
  }

  const triggerPanic = (): void => {
    if (!remote) return
    void remote.triggerPanicSilent().then((res) => {
      if (mountedRef.current && res.ok) dispatch({ type: 'PANIC_SUCCESS', atMs: res.value.triggeredAtMs })
    })
  }

  const runAudition = (): void => {
    if (!remote || !draft) return
    const seq = ++auditionReqSeq.current
    void remote.auditionVoice({ backend: draft.ttsBackend, voiceId: draft.ttsVoiceId, speechRate: draft.ttsSpeechRate })
      .then((res) => {
        if (!mountedRef.current || seq !== auditionReqSeq.current) return
        if (res.ok) dispatch({ type: 'AUDITION_READY', audioBase64: res.value.audioBase64, durationMs: res.value.durationMs })
        else dispatch({ type: 'SAVE_ERROR', codeOrDetail: res.message })
      })
  }

  return (
    <div className={lifeCss.stack}>
      <div className={qqCss.panicBanner}>
        <div className={qqCss.headerRow}>
          <Tag tone={PHASE_TONES[phase]}>{phaseBadge}</Tag>
          {ov && (
            <span className={lifeCss.note}>
              {t.headerMetrics(ov.gatewayStatus, ov.revision, ov.counts.stickersTotal, ov.counts.peersTotal)}
            </span>
          )}
        </div>
        <Button size="sm" variant="outline" disabled={!remote} onClick={triggerPanic}>{t.panicButton}</Button>
      </div>

      {noticeOut && <p role="status" className={lifeCss.feedback}>{noticeOut}</p>}
      {state.conflictRevision !== null && (
        <div className={qqCss.conflictBar}>
          <span className={lifeCss.note}>{t.conflictBanner(state.conflictRevision)}</span>
          <Button size="sm" variant="outline" onClick={reloadHostBaseline}>{t.reloadBaselineButton}</Button>
        </div>
      )}

      <HomeTabs
        label={t.navAria}
        value={state.subTab}
        onChange={(subTab) => { dispatch({ type: 'SET_SUBTAB', subTab }) }}
        items={[
          { value: 'gateway', label: t.tabGateway, id: `${navId}-gw`, panelId: `${navId}-gw-p`, dirty: phase === 'draft' },
          { value: 'stickers', label: t.tabStickers(state.stickers.length), id: `${navId}-st`, panelId: `${navId}-st-p` },
          { value: 'ledger', label: t.tabLedger(state.peerProfiles.length), id: `${navId}-lg`, panelId: `${navId}-lg-p` },
        ]}
      />

      {phase === 'unavailable' && (
        <HomeCard title={t.unavailableCardTitle} subtitle={t.unavailableCardSubtitle}>
          <p className={lifeCss.note}>
            {state.unavailableReason ? translateQqErrorCode(state.unavailableReason, locale) : t.unavailableFallbackNote}
          </p>
        </HomeCard>
      )}

      {phase !== 'unavailable' && draft && state.subTab === 'gateway' && (
        <div id={`${navId}-gw-p`} role="tabpanel" aria-labelledby={`${navId}-gw`} className={lifeCss.stack}>
          <HomeCard
            title={t.gatewayCardTitle}
            extra={(
              <Tag tone={ov?.silentLatchActive ? 'danger' : 'info'}>
                {ov?.silentLatchActive ? t.latchLockedTag : t.latchRoutingTag}
              </Tag>
            )}
          >
            <HomeChoices<QqDeliveryTarget>
              label={t.deliveryGroupTitle}
              value={draft.activeDeliveryTarget}
              items={DELIVERY_TARGETS.map(value => ({ value, label: t.deliveryChoice(value) }))}
              disabled={state.saving}
              onChange={(activeDeliveryTarget) => { patchDraft({ activeDeliveryTarget }) }}
            />
            <div className={qqCss.formGrid}>
              <TextField label={t.wsUrlField} value={draft.wsUrl} disabled={state.saving} onChange={(wsUrl) => { patchDraft({ wsUrl }) }} />
              <TextField label={t.botQqField} value={draft.botQq} disabled={state.saving} onChange={(botQq) => { patchDraft({ botQq }) }} />
              <TextField label={t.ownerQqField} value={draft.ownerQq} disabled={state.saving} onChange={(ownerQq) => { patchDraft({ ownerQq }) }} />
              <TextField
                label={t.oneBotTokenField}
                type="password"
                value={draft.oneBotTokenInput}
                disabled={state.saving}
                onChange={(oneBotTokenInput) => { patchDraft({ oneBotTokenInput, clearOneBotToken: false }) }}
              />
            </div>
            {ov?.hasOneBotToken && (
              <Checkbox
                label={t.clearOneBotTokenCheck}
                checked={draft.clearOneBotToken}
                disabled={state.saving}
                onChange={(clearOneBotToken) => {
                  patchDraft({ clearOneBotToken, ...(clearOneBotToken ? { oneBotTokenInput: '' } : {}) })
                }}
              />
            )}
            {Object.entries(state.fieldErrors).map(([k, code]) => (
              <p key={k} className={qqCss.fieldError}>{translateQqErrorCode(code, locale)}</p>
            ))}
            <Checkbox
              label={t.surfEnableCheck}
              checked={draft.surfEnabled}
              disabled={state.saving}
              onChange={(surfEnabled) => { patchDraft({ surfEnabled }) }}
            />
          </HomeCard>

          <HomeCard title={t.voiceCardTitle} subtitle={t.voiceCardSubtitle}>
            <HomeChoices<QqTtsBackend>
              label={t.ttsEngineGroupTitle}
              value={draft.ttsBackend}
              items={TTS_BACKEND_OPTIONS.map(o => ({ value: o.value, label: t.ttsBackendChoice(o.value) }))}
              disabled={state.saving}
              onChange={(ttsBackend) => {
                const preset = TTS_BACKEND_OPTIONS.find(o => o.value === ttsBackend)
                patchDraft({ ttsBackend, ...(preset ? { ttsVoiceId: preset.defaultVoice } : {}) })
              }}
            />
            <div className={qqCss.formGrid}>
              <TextField
                label={t.voiceIdField}
                value={draft.ttsVoiceId}
                disabled={state.saving}
                onChange={(ttsVoiceId) => { patchDraft({ ttsVoiceId }) }}
              />
              <NumberField
                label={t.speechRateField}
                min={SPEECH_RATE_MIN}
                max={SPEECH_RATE_MAX}
                step={0.05}
                value={draft.ttsSpeechRate}
                disabled={state.saving}
                onChange={(ttsSpeechRate) => { patchDraft({ ttsSpeechRate }) }}
              />
              {selectedBackend.needsKey && (
                <TextField
                  label={t.ttsApiKeyField}
                  type="password"
                  value={draft.ttsApiKeyInput}
                  disabled={state.saving}
                  onChange={(ttsApiKeyInput) => { patchDraft({ ttsApiKeyInput, clearTtsApiKey: false }) }}
                />
              )}
            </div>
            {selectedBackend.needsKey && ov?.ttsConfig.hasApiKey && (
              <Checkbox
                label={t.clearTtsApiKeyCheck}
                checked={draft.clearTtsApiKey}
                disabled={state.saving}
                onChange={(clearTtsApiKey) => {
                  patchDraft({ clearTtsApiKey, ...(clearTtsApiKey ? { ttsApiKeyInput: '' } : {}) })
                }}
              />
            )}
            {state.auditionAudioBase64 && (
              <audio controls className={qqCss.audioPlayer} src={`data:audio/wav;base64,${state.auditionAudioBase64}`} />
            )}
            <div className={lifeCss.actions}>
              <Button variant="outline" disabled={state.saving || hasErrors} onClick={runAudition}>{t.auditionButton}</Button>
              <Button
                variant="outline"
                disabled={state.saving || phase !== 'draft'}
                onClick={() => { dispatch({ type: 'DISCARD_DRAFT' }) }}
              >
                {t.discardDraftButton}
              </Button>
              <Button variant="primary" disabled={state.saving || phase !== 'draft' || hasErrors} onClick={saveDraft}>
                {t.saveSettingsButton}
              </Button>
            </div>
          </HomeCard>
        </div>
      )}

      {phase !== 'unavailable' && state.subTab === 'stickers' && (
        <div id={`${navId}-st-p`} role="tabpanel" aria-labelledby={`${navId}-st`}>
          <HomeCard title={t.stickersCardTitle} subtitle={t.stickersCardSubtitle}>
            <div className={lifeCss.chips}>
              {QQ_STICKER_TAG_CHIPS.map(chip => (
                <Button
                  key={chip.filterValue || 'all'}
                  size="sm"
                  variant={(state.stickerFilter.tag ?? '') === chip.filterValue ? 'primary' : 'outline'}
                  onClick={() => {
                    const seq = ++stickerReqSeq.current
                    const nextFilter = { ...state.stickerFilter, tag: chip.filterValue }
                    dispatch({ type: 'SET_STICKER_FILTER', patch: { tag: chip.filterValue } })
                    if (remote) {
                      void remote.listStickers(nextFilter).then((r) => {
                        if (mountedRef.current && r.ok && seq === stickerReqSeq.current) {
                          dispatch({ type: 'SET_STICKERS', stickers: r.value })
                        }
                      })
                    }
                  }}
                >
                  {t.stickerChip(chip)}
                </Button>
              ))}
            </div>
            <div className={qqCss.cardList}>
              {state.stickers.length === 0 && <p className={lifeCss.note}>{t.emptyStickersNote}</p>}
              {state.stickers.map(st => (
                <div key={st.id} className={qqCss.itemRow}>
                  <div className={qqCss.itemBody}>
                    <span className={qqCss.itemTitle}>{st.caption || t.unnamedSticker}</span>
                    <span className={lifeCss.note}>{t.stickerMeta(st.tags, st.sizeBytes, st.usageCount)}</span>
                  </div>
                  <div className={lifeCss.actions}>
                    {st.pinManual && <Tag tone="success">{t.pinnedTag}</Tag>}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        if (!remote) return
                        void remote.updateSticker(st.id, { pinManual: !st.pinManual }).then((r) => {
                          if (mountedRef.current && r.ok) dispatch({ type: 'UPSERT_STICKER', sticker: r.value })
                        })
                      }}
                    >
                      {st.pinManual ? t.unpinButton : t.pinButton}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        if (!remote) return
                        void remote.updateSticker(st.id, { noRandom: !st.noRandom }).then((r) => {
                          if (mountedRef.current && r.ok) dispatch({ type: 'UPSERT_STICKER', sticker: r.value })
                        })
                      }}
                    >
                      {st.noRandom ? t.noRandomLockedButton : t.allowRandomButton}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        if (!remote) return
                        void remote.deleteSticker(st.id).then((r) => {
                          if (mountedRef.current && r.ok) dispatch({ type: 'REMOVE_STICKER', id: st.id })
                        })
                      }}
                    >
                      {t.deleteButton}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </HomeCard>
        </div>
      )}

      {phase !== 'unavailable' && state.subTab === 'ledger' && (
        <div id={`${navId}-lg-p`} role="tabpanel" aria-labelledby={`${navId}-lg`} className={lifeCss.stack}>
          <HomeCard title={t.surfCardTitle} extra={<Tag tone="info">{t.surfLockedTag}</Tag>}>
            {ov && <p className={lifeCss.note}>{t.surfBudget(ov.surfConfig.dailyTokensUsed, ov.surfConfig.dailyTokensCap)}</p>}
            <div className={qqCss.cardList}>
              {state.surfItems.length === 0 && <p className={lifeCss.note}>{t.emptySurfNote}</p>}
              {state.surfItems.map(item => (
                <div key={item.id} className={qqCss.itemRow}>
                  <div className={qqCss.itemBody}>
                    <span className={qqCss.itemTitle}>{t.surfEntryTitle(item.platform, item.title)}</span>
                    <span className={lifeCss.note}>{item.summary}</span>
                  </div>
                  <Tag tone="outline">{item.moodTag}</Tag>
                </div>
              ))}
            </div>
          </HomeCard>

          <HomeCard title={t.socialCardTitle} extra={<Tag tone="success">{t.socialIsolatedTag}</Tag>}>
            <div className={qqCss.cardList}>
              {state.peerProfiles.length === 0 && <p className={lifeCss.note}>{t.emptyPeersNote}</p>}
              {state.peerProfiles.map(peer => (
                <div key={peer.scopeKey} className={qqCss.itemRow}>
                  <div className={qqCss.itemBody}>
                    <span className={qqCss.itemTitle}>{t.peerHeader(peer.displayName, peer.maskedPeerId)}</span>
                    <span className={lifeCss.note}>{t.peerMeta(peer.scopeType, peer.interactionCount, peer.summaryNote)}</span>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      if (!remote) return
                      void remote.clearSocialScope(peer.scopeKey).then((r) => {
                        if (mountedRef.current && r.ok) dispatch({ type: 'REMOVE_SCOPE', scopeKey: peer.scopeKey })
                      })
                    }}
                  >
                    {t.clearScopeButton}
                  </Button>
                </div>
              ))}
            </div>
          </HomeCard>
        </div>
      )}
    </div>
  )
}
