import type { ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './LiveSettings.module.css'

/** 阿里云百炼高级连接参数折叠抽屉（默认收起，隐藏底层业务空间与接入地址细节）。 */
export function LiveAdvancedConnectionDrawer(props: {
  readonly open: boolean
  readonly locked: boolean
  readonly toggleLabel: string
  readonly hint: string
  readonly onToggle: () => void
  readonly children: ReactNode
}) {
  return (
    <div className={css.advancedDrawer} data-voice-advanced-connection="">
      <div className={css.advancedToggleRow}>
        <Button
          variant="outline"
          size="sm"
          className={css.advancedToggleBtn}
          aria-expanded={props.open}
          aria-controls="live-connection-advanced-panel"
          data-voice-advanced-toggle=""
          disabled={props.locked}
          onClick={props.onToggle}
        >
          <span>{props.toggleLabel}</span>
          <svg
            className={css.disclosureChevron}
            data-open={props.open ? 'true' : undefined}
            viewBox="0 0 16 16"
            width="12"
            height="12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4.5 6.25 8 9.75l3.5-3.5" />
          </svg>
        </Button>
        <span className={css.fieldHint}>{props.hint}</span>
      </div>
      {props.open && (
        <div id="live-connection-advanced-panel" className={css.advancedDrawerBody} data-voice-advanced-panel="">
          {props.children}
        </div>
      )}
    </div>
  )
}

/** 语音服务连接配置卡片外壳，始终平铺展示标题、密钥状态与连接表单。 */
export function LiveSettingsConnectionShell(props: {
  readonly configured: boolean
  readonly dirty: boolean
  readonly loading: boolean
  readonly title: string
  readonly keyBadgeText: string
  readonly keyBadgePositive: boolean
  readonly children: ReactNode
}) {
  const { configured, dirty, loading, title, keyBadgeText, keyBadgePositive, children } = props
  const badge = keyBadgeText.length > 0 ? (
    <span className={css.badge} data-tone={keyBadgePositive ? 'success' : 'neutral'} role="status">
      {keyBadgeText}
    </span>
  ) : null

  return (
    <section
      className={css.section}
      data-voice-card="connection"
      data-connection-configured={configured ? 'true' : undefined}
      data-connection-dirty={dirty ? 'true' : undefined}
      aria-busy={loading ? 'true' : undefined}
    >
      <div className={css.sectionHead}>
        <div className={css.sectionHeading}>
          <div className={css.sectionTitle}>{title}</div>
        </div>
        {!loading && badge}
      </div>
      {loading ? <div className={css.skeletonBlock} aria-hidden="true" /> : children}
    </section>
  )
}
