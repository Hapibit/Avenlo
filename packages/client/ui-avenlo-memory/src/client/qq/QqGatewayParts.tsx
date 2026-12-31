import type React from 'react'
import { useCallback, type KeyboardEvent } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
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
 * Render the QQ Companion sub-navigation bar as a lightweight underline tablist under the Lifestyle segmented control.
 * @param props - Accessible tablist label, active tab value, non-empty tab items tuple, and change callback.
 * @returns Controlled underline tablist element.
 */
export function QqSubTabs(props: {
  readonly label: string
  readonly value: QqSubTab
  readonly items: readonly [QqSubTabItem, ...QqSubTabItem[]]
  readonly onChange: (value: QqSubTab) => void
}): React.JSX.Element {
  const { label, value, items, onChange } = props
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let next: number
    switch (event.key) {
      case 'ArrowLeft': next = (index + items.length - 1) % items.length; break
      case 'ArrowRight': next = (index + 1) % items.length; break
      case 'Home': next = 0; break
      case 'End': next = items.length - 1; break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
    const nextItem = items[next]
    if (nextItem === undefined) return
    const tabs = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    tabs?.[next]?.focus()
    onChange(nextItem.value)
  }, [items, onChange])

  return (
    <div role="tablist" aria-label={label} className={qqCss.subTabBar}>
      {items.map((item, index) => {
        const selected = item.value === value
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            id={item.id}
            aria-controls={item.panelId}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            title={item.label}
            className={qqCss.subTabTab}
            onClick={() => { onChange(item.value) }}
            onKeyDown={(event) => { handleKeyDown(event, index) }}
          >
            <span className={item.dirty === true ? qqCss.subTabDirty : undefined}>
              {item.label}
            </span>
          </button>
        )
      })}
    </div>
  )
}

/**
 * Render a non-blocking post-QR inline callout guiding the user to enter and save their Owner QQ number.
 * @param props - Gateway copy dictionary, unsaved state, and focus/save handlers.
 * @returns Flush left-accent `role="status"` callout element.
 */
export function OwnerQqCallout(props: {
  readonly copy: QqGatewayCopy
  readonly unsaved?: boolean | undefined
  readonly saveDisabled?: boolean | undefined
  readonly onFocusOwnerQq: () => void
  readonly onSaveOwnerQq?: (() => void) | undefined
}): React.JSX.Element {
  const { copy, unsaved = false, onFocusOwnerQq } = props
  return (
    <div role="status" className={qqCss.ownerQqCallout}>
      <div className={qqCss.ownerQqCalloutBody}>
        <strong className={qqCss.ownerQqCalloutTitle}>
          {unsaved ? copy.ownerQqUnsavedCalloutTitle : copy.ownerQqCalloutTitle}
        </strong>
        <p className={qqCss.ownerQqCalloutText}>
          {unsaved ? copy.ownerQqUnsavedCalloutBody : copy.ownerQqCalloutBody}
        </p>
      </div>
      <Button size="sm" variant="outline" onClick={onFocusOwnerQq}>
        {copy.ownerQqCalloutButton}
      </Button>
    </div>
  )
}
