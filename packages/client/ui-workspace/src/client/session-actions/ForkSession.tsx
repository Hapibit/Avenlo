/** The fork action: one `sidebar.workspaces.session.menu.item` row. */
import { useCallback } from 'react'
import { IconBranchOutlineRegular, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ForkSessionInjected, SessionMenuItemProps } from '../contract/slots.ts'

/**
 * Menu row (order 300): fork at the Session's last completed turn; the child
 * arrives through the Host list beside its source. Absent when the access
 * snapshot excludes `session/fork` for this Session.
 * @param props - owner share, menu open state, access Hook, and the fork share.
 * @returns the row, or nothing when the caller may not fork this Session.
 */
export function ForkSessionMenuItem({
  sessionId, useMenuOpenState, useShortcuts, useSessionAccess, forkSession, t,
}: SessionMenuItemProps<ForkSessionInjected>) {
  const [, setMenuOpen] = useMenuOpenState()
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'session.fork'))
  const forkAllowed = useSessionAccess(sessionId, 'session/fork')
  const select = useCallback((): void => {
    setMenuOpen(false)
    forkSession(sessionId)
  }, [forkSession, sessionId, setMenuOpen])
  if (!forkAllowed) return null
  return (
    <MenuItemButton
      shortcut={shortcut}
      icon={<IconBranchOutlineRegular />}
      onSelect={select}
    >
      {t('menu.fork')}
    </MenuItemButton>
  )
}
