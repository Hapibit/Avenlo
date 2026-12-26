import type React from 'react'
import { Button, SegmentedTabs, type SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { QqGatewayCopy } from './locales/gateway.ts'
import type { QqSubTab } from './qq-ui-controller.ts'
import qqCss from './QqCompanionPane.module.css'

/** One sub-tab descriptor rendered by {@link QqSubTabs}. */
export interface QqSubTabItem {
  readonly value: QqSubTab
  readonly label: string
  readonly id: string
  readonly panelId: string
  readonly dirty?: boolean | undefined
}

/**
 * Render the QQ Companion sub-navigation bar backed by `@deepseek-ai/dsh-client-ui-primitives` `SegmentedTabs`.
 * @param props - Accessible tablist label, active tab value, non-empty tab items tuple, and change callback.
 * @returns Controlled `SegmentedTabs` bar.
 */
export function QqSubTabs(props: {
  readonly label: string
  readonly value: QqSubTab
  readonly items: readonly [QqSubTabItem, ...QqSubTabItem[]]
  readonly onChange: (value: QqSubTab) => void
}): React.JSX.Element {
  const { label, value, items, onChange } = props
  const mapTab = (item: QqSubTabItem): SegmentedTab<QqSubTab> => ({
    value: item.value,
    id: item.id,
    panelId: item.panelId,
    label: (
      <span
        title={item.label}
        className={item.dirty === true ? qqCss.subTabDirty : undefined}
      >
        {item.label}
      </span>
    ),
  })
  const tabs: readonly [SegmentedTab<QqSubTab>, ...SegmentedTab<QqSubTab>[]] = [
    mapTab(items[0]),
    ...items.slice(1).map(mapTab),
  ]
  return (
    <SegmentedTabs<QqSubTab>
      label={label}
      value={value}
      items={tabs}
      onChange={onChange}
      className={qqCss.subTabBar}
    />
  )
}

/**
 * Render a non-blocking post-QR inline callout guiding the user to enter their Owner QQ number.
 * @param props - Gateway copy dictionary and click handler that focuses the Owner QQ input.
 * @returns Flush left-accent `role="status"` callout element.
 */
export function OwnerQqCallout(props: {
  readonly copy: QqGatewayCopy
  readonly onFocusOwnerQq: () => void
}): React.JSX.Element {
  const { copy, onFocusOwnerQq } = props
  return (
    <div role="status" className={qqCss.ownerQqCallout}>
      <div className={qqCss.ownerQqCalloutBody}>
        <strong className={qqCss.ownerQqCalloutTitle}>{copy.ownerQqCalloutTitle}</strong>
        <p className={qqCss.ownerQqCalloutText}>{copy.ownerQqCalloutBody}</p>
      </div>
      <Button size="sm" variant="outline" onClick={onFocusOwnerQq}>
        {copy.ownerQqCalloutButton}
      </Button>
    </div>
  )
}
