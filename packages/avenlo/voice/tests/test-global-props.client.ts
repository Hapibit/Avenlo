import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'

const unusedHook = (): never => {
  throw new Error('LiveVoiceSettings does not read this global runtime source')
}

/**
 * Provide unused stubs for framework-injected `GlobalStandardProps` hooks across both standalone
 * package builds and the client aggregate typecheck where additional UI packages merge into `GlobalStandardProps`.
 */
export function unusedVoiceGlobalStandardProps(): GlobalStandardProps {
  const stubs = {
    usePanelInfo: unusedHook,
    useRemoteAccess: unusedHook,
    useSessions: unusedHook,
    useSessionStatus: unusedHook,
    useSessionRetainInfo: unusedHook,
    useSessionAccess: unusedHook,
    useWorkspaces: unusedHook,
    useWorkspaceAccess: unusedHook,
    useResource: unusedHook,
    useContextMenu: unusedHook,
    useDocumentPortal: unusedHook,
    useDocumentViewport: unusedHook,
    useMediaQuery: unusedHook,
    useMobile: unusedHook,
    useTheme: unusedHook,
  }
  return stubs
}
