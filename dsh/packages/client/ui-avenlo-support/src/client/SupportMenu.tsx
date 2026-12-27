/** Sidebar launcher for Settings, API key setup, Help, Feedback, and About Avenlo. */
import { useCallback, useMemo, useRef, useState, type ChangeEvent } from 'react'
import {
  Button,
  Checkbox,
  IconInfoOutlineMedium,
  IconPaperPlaneOutlineMedium,
  IconQuestionOutlineMedium,
  IconSettingsOutlineMedium,
  IconWarningOutlineMedium,
  Menu,
  Modal,
  Toast,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './SupportMenu.module.css'

/** Optional reactive app locale hook supplied by the plugin entry. */
export interface SupportMenuInjected {
  readonly hooks: {
    readonly activeLocale: HostObservable<string | undefined>
  }
}

/** Sidebar launcher composed by the settings shell. */
export type SupportMenuProps = PropsRuntime<'settings.launcher'>
  & PropsLocale<'avenlo.support'>
  & Partial<InjectFace<SupportMenuInjected>>

type ActiveModal = 'help' | 'feedback' | 'about' | null

interface ToastState {
  id: number
  tone?: 'success'
  copy: string
}

function resolveClientVersion(fallback: string): string {
  const version = process.env.DSH_CLIENT_VERSION
  if (typeof version !== 'string' || version.trim() === '') return fallback
  const commit = process.env.DSH_CLIENT_COMMIT_HASH
  return version.trim()
    + (typeof commit === 'string' && commit.trim() !== '' ? `-${commit.trim()}` : '')
    + (process.env.DSH_CLIENT_GIT_DIRTY === 'true' ? '-dirty' : '')
}

function formatShortcutKeys(keys: readonly string[]): string {
  return keys.includes('+') ? keys.join(' ') : keys.join(' + ')
}

function resolveActiveLocale(activeLocale: string | undefined, fallbackLocale: string): string {
  const appLocale = activeLocale?.trim() ?? ''
  if (appLocale !== '') return appLocale
  const documentLocale = typeof document !== 'undefined' ? document.documentElement.lang.trim() : ''
  if (documentLocale !== '') return documentLocale
  const navigatorLocale = typeof navigator !== 'undefined' && typeof navigator.language === 'string'
    ? navigator.language.trim()
    : ''
  if (navigatorLocale !== '') return navigatorLocale
  return fallbackLocale
}

function buildDiagnosticsBlock(t: SupportMenuProps['t'], activeLocale: string | undefined): string {
  const version = resolveClientVersion(t('versionFallback'))
  const userAgent = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
    ? navigator.userAgent
    : ''
  const screenMetrics = typeof window !== 'undefined'
    ? `${String(window.screen.width)}x${String(window.screen.height)}@${String(window.devicePixelRatio)}`
    : ''
  const locale = resolveActiveLocale(activeLocale, t('localeTag'))
  return [
    `[${t('diagnosticsHeading')}]`,
    `${t('diagnosticsVersion')}: ${version}`,
    `${t('diagnosticsUserAgent')}: ${userAgent}`,
    `${t('diagnosticsScreen')}: ${screenMetrics}`,
    `${t('diagnosticsLocale')}: ${locale}`,
  ].join('\n')
}

function buildFeedbackPayload(
  body: string,
  includeDiagnostics: boolean,
  t: SupportMenuProps['t'],
  activeLocale: string | undefined,
): string {
  const trimmed = body.trim()
  if (!includeDiagnostics) return trimmed
  const diagnostics = buildDiagnosticsBlock(t, activeLocale)
  if (trimmed === '') return diagnostics
  return `${t('feedbackBodyHeading')}:\n${trimmed}\n\n${diagnostics}`
}

const useAbsentLocale: NonNullable<SupportMenuProps['useActiveLocale']> = selector => selector(undefined)

/**
 * Local-only sidebar launcher replacing the DeepSeek account menu with
 * Settings, API key onboarding, Help, offline Feedback copy, and About Avenlo.
 * @param props - sidebar geometry, settings navigation callbacks, and localized `t`.
 * @returns launcher menu, local modals, and clipboard toast.
 */
export function SupportMenu({
  wide,
  settingsShortcut,
  openSettings,
  openOnboarding,
  t,
  useActiveLocale = useAbsentLocale,
}: SupportMenuProps) {
  const activeLocale = useActiveLocale(locale => locale)
  const [menuOpen, setMenuOpen] = useState(false)
  const [activeModal, setActiveModal] = useState<ActiveModal>(null)
  const [feedbackDraft, setFeedbackDraft] = useState('')
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true)
  const [copying, setCopying] = useState(false)
  const [toast, setToast] = useState<ToastState | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const toastCounter = useRef(0)
  const feedbackSession = useRef(0)

  const showToast = useCallback((copy: string, tone?: 'success'): void => {
    toastCounter.current += 1
    setToast({ id: toastCounter.current, copy, ...(tone === undefined ? {} : { tone }) })
  }, [])

  const closeModal = useCallback((): void => {
    feedbackSession.current += 1
    setCopying(false)
    setActiveModal(null)
  }, [])

  const openModelSettings = useCallback((): void => {
    feedbackSession.current += 1
    setCopying(false)
    setMenuOpen(false)
    setActiveModal(null)
    trigger.current?.focus()
    openOnboarding('models')
  }, [openOnboarding])

  const hasFeedbackBody = feedbackDraft.trim().length > 0
  const diagnosticsOnly = !hasFeedbackBody && includeDiagnostics

  const copyFeedback = useCallback(async (): Promise<void> => {
    if (copying || (!hasFeedbackBody && !includeDiagnostics)) return
    const session = feedbackSession.current
    const isDiagnosticsOnly = !hasFeedbackBody && includeDiagnostics
    const payload = buildFeedbackPayload(feedbackDraft, includeDiagnostics, t, activeLocale)
    setCopying(true)
    const copied = await writeClipboard(payload)
    if (feedbackSession.current !== session) return
    setCopying(false)
    if (!copied) {
      showToast(t('feedbackCopyFailed'))
      return
    }
    setFeedbackDraft('')
    setActiveModal(null)
    showToast(isDiagnosticsOnly ? t('feedbackDiagnosticsCopied') : t('feedbackCopied'), 'success')
  }, [activeLocale, copying, feedbackDraft, hasFeedbackBody, includeDiagnostics, showToast, t])

  const handleCopyFeedbackClick = useCallback((): void => {
    void copyFeedback()
  }, [copyFeedback])

  const handleToastDone = useCallback((): void => {
    setToast(null)
  }, [])

  const handleMenuClose = useCallback((): void => {
    setMenuOpen(false)
  }, [])

  const handleMenuSelect = useCallback((id: string): void => {
    setMenuOpen(false)
    // Return focus to the sidebar trigger before opening another dialog/modal layer
    // so useModalLayer never captures document.body from the unmounting menuitem.
    trigger.current?.focus()
    if (id === 'settings') {
      openSettings()
    } else if (id === 'help' || id === 'feedback' || id === 'about') {
      if (id === 'feedback') {
        feedbackSession.current += 1
        setCopying(false)
      }
      setActiveModal(id)
    }
  }, [openSettings])

  const diagnosticsPreview = useMemo(
    () => (activeModal === 'feedback' && includeDiagnostics ? buildDiagnosticsBlock(t, activeLocale) : ''),
    [activeLocale, activeModal, includeDiagnostics, t],
  )

  const menuItems = useMemo(() => [
    {
      id: 'settings',
      label: t('settings'),
      icon: <IconSettingsOutlineMedium size={16} />,
      ...(settingsShortcut === undefined ? {} : { shortcut: settingsShortcut }),
    },
    {
      id: 'help',
      label: t('help'),
      icon: <IconQuestionOutlineMedium size={16} />,
    },
    {
      id: 'feedback',
      label: t('feedback'),
      icon: <IconPaperPlaneOutlineMedium size={16} />,
    },
    {
      id: 'about',
      label: t('about'),
      icon: <IconInfoOutlineMedium size={16} />,
    },
  ], [settingsShortcut, t])

  const handleToggleMenu = useCallback((): void => {
    setMenuOpen(value => !value)
  }, [])

  const handleFeedbackChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>): void => {
    setFeedbackDraft(event.target.value)
  }, [])

  return (
    <div className={css.root}>
      {toast !== null && (
        <Toast
          key={toast.id}
          {...(toast.tone === 'success'
            ? { tone: 'success' as const }
            : { icon: <IconWarningOutlineMedium size={16} /> })}
          text={toast.copy}
          onDone={handleToastDone}
        />
      )}
      <Menu
        open={menuOpen}
        side="top"
        portal
        autoFocus
        className={css.anchor}
        listClassName={css.menu}
        anchor={(
          <button
            ref={trigger}
            type="button"
            className={css.trigger}
            data-collapsed={!wide}
            aria-label={t('trigger')}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={handleToggleMenu}
          >
            <IconSettingsOutlineMedium size={16} />
            {wide && <span className={css.label}>{t('trigger')}</span>}
          </button>
        )}
        items={menuItems}
        onClose={handleMenuClose}
        onSelect={handleMenuSelect}
      />

      <Modal
        open={activeModal === 'help'}
        onClose={closeModal}
        title={t('helpTitle')}
        closeLabel={t('close')}
        {...(css.dialog === undefined ? {} : { className: css.dialog })}
        footer={<Button variant="outline" onClick={closeModal}>{t('close')}</Button>}
      >
        <div className={css.sections}>
          <section className={css.sectionCard}>
            <h3 className={css.sectionTitle}>{t('helpFirstRunTitle')}</h3>
            <p className={css.sectionCopy}>{t('helpFirstRunBody')}</p>
            <Button
              variant="outline"
              size="sm"
              className={css.inlineAction}
              onClick={openModelSettings}
            >
              {t('apiKey')}
            </Button>
          </section>
          {settingsShortcut !== undefined && (
            <section className={css.sectionCard}>
              <h3 className={css.sectionTitle}>{t('helpShortcutTitle')}</h3>
              <p className={css.sectionCopy}>
                {t('helpShortcutBody', { shortcut: formatShortcutKeys(settingsShortcut.keys) })}
              </p>
            </section>
          )}
          <section className={css.sectionCard}>
            <h3 className={css.sectionTitle}>{t('helpLocalTitle')}</h3>
            <p className={css.sectionCopy}>{t('helpLocalBody')}</p>
          </section>
        </div>
      </Modal>

      <Modal
        open={activeModal === 'feedback'}
        onClose={closeModal}
        title={t('feedbackTitle')}
        description={t('feedbackDescription')}
        closeLabel={t('close')}
        {...(css.dialog === undefined ? {} : { className: css.dialog })}
        footer={(
          <>
            <Button variant="outline" onClick={closeModal}>{t('cancel')}</Button>
            <Button
              variant="primary"
              disabled={copying || (!includeDiagnostics && !hasFeedbackBody)}
              onClick={handleCopyFeedbackClick}
            >
              {diagnosticsOnly ? t('feedbackCopyDiagnosticsOnly') : t('feedbackCopy')}
            </Button>
          </>
        )}
      >
        <div className={css.feedbackForm}>
          <textarea
            data-modal-autofocus
            className={css.textarea}
            aria-label={t('feedbackTextareaAria')}
            placeholder={t('feedbackPlaceholder')}
            value={feedbackDraft}
            onChange={handleFeedbackChange}
          />
          <Checkbox
            checked={includeDiagnostics}
            onChange={setIncludeDiagnostics}
            label={t('feedbackIncludeDiagnostics')}
          />
          {includeDiagnostics && (
            <pre className={css.diagnosticsPreview}>{diagnosticsPreview}</pre>
          )}
        </div>
      </Modal>

      <Modal
        open={activeModal === 'about'}
        onClose={closeModal}
        title={t('aboutTitle')}
        closeLabel={t('close')}
        footer={<Button variant="outline" onClick={closeModal}>{t('close')}</Button>}
      >
        <div className={css.aboutBody}>
          <p className={css.metaText}>{`${t('diagnosticsVersion')}: ${resolveClientVersion(t('versionFallback'))}`}</p>
          <p className={css.tagline}>{t('aboutTagline')}</p>
          <p className={css.metaText}>{t('aboutAttribution')}</p>
          <p className={css.metaText}>{t('aboutPrivacy')}</p>
        </div>
      </Modal>
    </div>
  )
}
