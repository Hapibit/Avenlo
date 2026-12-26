/** Accessible keyboard shortcuts cheatsheet modal for the Avenlo Graph Workbench. */
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { useCallback, useEffect } from 'react'
import type * as React from 'react'
import type { GraphKey } from './locales.ts'
import css from './GraphTab.module.css'

/** Props for {@link GraphShortcutsModal}. */
export interface GraphShortcutsModalProps {
  /** Whether the shortcuts modal is currently open. */
  readonly open: boolean
  /** Localized dictionary lookup callback. */
  readonly t: (key: GraphKey) => string
  /** Callback invoked when closing the modal via Escape, mask click, close button, or `?`. */
  readonly onClose: () => void
}

interface ShortcutRow {
  readonly id: string
  readonly action: string
  readonly chord: string
}

interface ShortcutGroup {
  readonly id: string
  readonly heading: string
  readonly items: readonly ShortcutRow[]
}

/**
 * Modal dialog listing real Graph Workbench keyboard shortcuts and canvas gestures.
 * Uses the shared DSH `Modal` primitive for `role="dialog"`, focus trapping, and `Escape` dismissal.
 * @param props - Open state, localized copy lookup, and close handler.
 * @returns Rendered modal portal when open, or `null` when closed.
 */
export function GraphShortcutsModal(props: GraphShortcutsModalProps): React.JSX.Element | null {
  const { open, t, onClose } = props
  useEffect(() => {
    if (!open) return
    const onWindowKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isImeComposing(event)) return
      if (event.target !== window) return
      if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => { window.removeEventListener('keydown', onWindowKeyDown) }
  }, [open, onClose])

  const handleKeyDownCapture = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || isImeComposing(event)) return
    if (!event.ctrlKey && !event.metaKey && !event.altKey && (event.key === '?' || (event.key === '/' && event.shiftKey))) {
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
  }, [onClose])

  if (!open) return null

  const groups: readonly ShortcutGroup[] = [
    {
      id: 'history',
      heading: t('shortcutsGroupHistory'),
      items: [
        { id: 'undo', action: t('shortcutUndoLabel'), chord: t('shortcutUndoKey') },
        { id: 'redo', action: t('shortcutRedoLabel'), chord: t('shortcutRedoKey') },
        { id: 'delete', action: t('shortcutDeleteLabel'), chord: t('shortcutDeleteKey') },
        { id: 'paste', action: t('shortcutPasteLabel'), chord: t('shortcutPasteKey') },
      ],
    },
    {
      id: 'navigation',
      heading: t('shortcutsGroupNavigation'),
      items: [
        { id: 'search', action: t('shortcutSearchLabel'), chord: t('shortcutSearchKey') },
        { id: 'escape', action: t('shortcutEscapeLabel'), chord: t('shortcutEscapeKey') },
        { id: 'dbl-canvas', action: t('shortcutDoubleClickCanvasLabel'), chord: t('shortcutDoubleClickCanvasKey') },
        { id: 'dbl-edit', action: t('shortcutDoubleClickEditLabel'), chord: t('shortcutDoubleClickEditKey') },
      ],
    },
    {
      id: 'file',
      heading: t('shortcutsGroupFile'),
      items: [
        { id: 'save', action: t('shortcutSaveLabel'), chord: t('shortcutSaveKey') },
        { id: 'help', action: t('shortcutHelpLabel'), chord: t('shortcutHelpKey') },
      ],
    },
  ]

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('shortcutsModalTitle')}
      description={t('shortcutsModalDesc')}
      closeLabel={t('close')}
      className={css.shortcutsModal ?? ''}
      onKeyDownCapture={handleKeyDownCapture}
    >
      <div className={css.shortcutsBody} data-avenlo-shortcuts-list="">
        {groups.map(group => (
          <section key={group.id} className={css.shortcutsGroup} aria-label={group.heading}>
            <h3 className={css.shortcutsGroupHeading}>{group.heading}</h3>
            <dl className={css.shortcutsList}>
              {group.items.map(item => (
                <div key={item.id} className={css.shortcutsRow}>
                  <dt className={css.shortcutsAction}>{item.action}</dt>
                  <dd className={css.shortcutsChord}>
                    <kbd className={css.shortcutKbd}>{item.chord}</kbd>
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Modal>
  )
}
