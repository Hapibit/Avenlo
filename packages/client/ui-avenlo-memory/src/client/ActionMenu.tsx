import { useEffect, useState } from 'react'
import { IconChevronDownOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './MemoryEntry.module.css'

/** Keep infrequent actions in a keyboard-accessible, viewport-aware menu. */
export function ActionMenu({ label, disabled, actions }: {
  label: string
  disabled: boolean
  actions: readonly { id: string; label: string; disabled?: boolean; run: () => void }[]
}) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])
  return <Menu
    portal
    autoFocus
    align="end"
    open={open && !disabled}
    items={actions.map(({ id, label, disabled = false }) => ({ id, label, disabled }))}
    onClose={() => { setOpen(false) }}
    onSelect={(id) => {
      setOpen(false)
      const action = actions.find(item => item.id === id)
      if (action && !disabled && !action.disabled) action.run()
    }}
    anchor={<button
      type="button"
      className={css.menuTrigger}
      aria-haspopup="menu"
      aria-expanded={open && !disabled}
      disabled={disabled}
      onClick={() => { setOpen(value => !value) }}
    >
      {label}<IconChevronDownOutlineRegular size={14} aria-hidden="true" />
    </button>}
  />
}
