/** Empty-canvas quick-start template strip and status footer for `GraphTab`. */
import type * as React from 'react'
import { GRAPH_TEMPLATES, type GraphTemplateId } from './graph-templates.ts'
import { TemplateIcon } from './icons.tsx'
import type { GraphKey } from './locales.ts'
import css from './GraphTab.module.css'

export interface GraphTabEmptyStageProps {
  readonly t: (key: GraphKey) => string
  readonly nodeCount: number
  readonly edgeCount: number
  readonly firstNodeId?: string | undefined
  readonly onApplyQuickTemplate: (templateId: GraphTemplateId) => void
}

export function GraphTabEmptyStage({
  t,
  nodeCount,
  edgeCount,
  firstNodeId,
  onApplyQuickTemplate,
}: GraphTabEmptyStageProps): React.JSX.Element | null {
  if (nodeCount === 0) {
    return (
      <div
        className={css.emptyStage}
        role="region"
        aria-label={t('quickStartTemplatesTitle')}
        data-avenlo-empty-templates=""
      >
        <p className={css.emptyLead}>{t('empty')}</p>
        <div className={css.emptyTemplateStrip}>
          <span className={css.emptyTemplateHeading}>{t('quickStartTemplatesTitle')}</span>
          <div className={css.emptyTemplateGrid}>
            {GRAPH_TEMPLATES.map(template => (
              <button
                key={template.id}
                type="button"
                className={css.emptyTemplateBtn}
                title={t(template.descriptionKey)}
                data-quick-template={template.id}
                onClick={() => { onApplyQuickTemplate(template.id) }}
              >
                <span className={css.emptyTemplateIcon} aria-hidden="true"><TemplateIcon size={14} /></span>
                <span className={css.emptyTemplateTitle}>{t(template.titleKey)}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    )
  }
  if (nodeCount === 1 && edgeCount === 0 && firstNodeId === 'start') {
    return <p className={css.empty}>{t('empty')}</p>
  }
  return null
}

export interface GraphTabFooterProps {
  readonly t: (key: GraphKey) => string
  readonly activeNotice?: string | undefined
  readonly statusIsError: boolean
  readonly statusIsWarning: boolean
  readonly showDeleteUndo: boolean
  readonly dirty: boolean
  readonly onUndoDelete: () => void
}

export function GraphTabFooter({
  t,
  activeNotice,
  statusIsError,
  statusIsWarning,
  showDeleteUndo,
  dirty,
  onUndoDelete,
}: GraphTabFooterProps): React.JSX.Element {
  const isIdle = activeNotice === undefined && !showDeleteUndo && !dirty
  return (
    <footer className={css.footer} data-idle={isIdle ? '' : undefined}>
      <span
        role={activeNotice === undefined ? undefined : 'status'}
        aria-live={activeNotice === undefined ? undefined : 'polite'}
        data-static-hint={activeNotice === undefined ? '' : undefined}
        className={statusIsError ? css.statusError : statusIsWarning ? css.statusWarning : undefined}
      >{activeNotice ?? t('help')}</span>
      {showDeleteUndo && (
        <button type="button" className={css.footerUndoBtn} onClick={onUndoDelete}>
          {t('undo')}
        </button>
      )}
      {dirty && <span className={css.dirty}>{t('unsaved')}</span>}
    </footer>
  )
}
