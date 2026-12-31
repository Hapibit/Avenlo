import type { ReactNode } from 'react'
import css from './LiveSettings.module.css'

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
    <span className={css.badge} data-tone={keyBadgePositive && !configured ? 'success' : 'neutral'} role="status">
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
