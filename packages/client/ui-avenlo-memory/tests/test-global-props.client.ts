import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'

type ExtraGlobalStandardProps = Omit<GlobalStandardProps, 'useResource' | 'useSessions' | 'useWorkspaces'>

const unusedHook = (): never => {
  throw new Error('unused')
}

/**
 * Provide unused stubs for framework-injected `GlobalStandardProps` hooks across both standalone
 * package builds and the client aggregate typecheck where additional UI packages merge into `GlobalStandardProps`.
 */
export function unusedGlobalStandardProps(): ExtraGlobalStandardProps {
  const stubs = {
    usePanelInfo: unusedHook,
    useRemoteAccess: unusedHook,
    useSessionStatus: unusedHook,
    useSessionRetainInfo: unusedHook,
    useSessionAccess: unusedHook,
    useWorkspaceAccess: unusedHook,
    useContextMenu: unusedHook,
    useDocumentPortal: unusedHook,
    useDocumentViewport: unusedHook,
    useMediaQuery: unusedHook,
    useMobile: unusedHook,
    useTheme: unusedHook,
  }
  return stubs
}
