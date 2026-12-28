/**
 * Extension provider assembly (dual-layer OCR, CDP browser lane, vision grounder, L1 connectors,
 * and replayable desktop skill store) extracted from `index.ts`.
 * @module @deepseek-ai/dsh-avenlo-observation/src/runtime-extensions
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ExtendedObservationBackend } from './backend.ts'
import { createBrowserLaneProvider } from './browser-lane.ts'
import type { ObservationConsentManager } from './consent.ts'
import { createWin11McpL1Connector, createWinComL1Connector } from './l1-connectors.ts'
import { createDualLayerOcrService } from './ocr-pipeline.ts'
import { resolveObservationFeatureSettings, type ObservationSettingsDocument } from './settings-store.ts'
import { createDesktopSkillStore } from './skill-store.ts'
import type { ObservationExtensionHub } from './tools-extensions.ts'
import type { ObservationBackend } from './types.ts'
import { createVisionGrounderProvider } from './vision-grounder.ts'

function hasBrowserTool(
  backend: ObservationBackend,
): backend is ObservationBackend & Pick<ExtendedObservationBackend, 'browserTool'> {
  return 'browserTool' in backend && typeof backend.browserTool === 'function'
}

/** 已挂载的观测扩展实例及其统一回收句柄。 */
export interface ObservationRuntimeExtensionsBundle {
  /** 更新视觉定位端点与模型配置。 */
  readonly updateVisionGrounderConfig: (patch: { readonly groundingEndpoint?: string; readonly groundingModel?: string }) => void
  /** 使内置本地 OCR 服务进入休眠以回收内存。 */
  readonly hibernateOcr: () => void
  /** 按会话清理 CDP 浏览器通道缓存状态。 */
  readonly clearBrowserSession: (sessionId: SessionId) => void
  /** 注销并释放全部扩展实例。 */
  readonly dispose: () => void
}

/**
 * 初始化并向 {@link ObservationExtensionHub} 注册本地 OCR、CDP 浏览器通道、视觉定位器、
 * L1 结构化连接器与桌面技能存储。
 * @param options - 宿主上下文、扩展中心、授权管理器、持久化初始配置与后端解析器。
 * @returns 扩展配置更新与释放句柄。
 */
export function mountObservationRuntimeExtensions(options: {
  readonly ctx: Context
  readonly extensions: ObservationExtensionHub
  readonly consent: ObservationConsentManager
  readonly initialSettings: ObservationSettingsDocument
  readonly resolveBackend: () => ObservationBackend
}): ObservationRuntimeExtensionsBundle {
  const { ctx, extensions, consent, initialSettings, resolveBackend } = options
  const initialFeatures = resolveObservationFeatureSettings(initialSettings)
  const ocrService = createDualLayerOcrService(
    process.env.VITEST !== undefined
      ? {
        layer1Recognize: () => Promise.resolve({ ok: false, reason: 'vitest_unmocked' }),
        layer2Recognize: () => Promise.resolve({ ok: false, reason: 'vitest_unmocked' }),
      }
      : { primaryEngine: 'paddle_ocr_v5_onnx' },
  )
  const disposeOcr = extensions.registerOcrProvider(ocrService)
  const browserLane = createBrowserLaneProvider({
    ctx,
    consent,
    resolveBackend: () => {
      const active = resolveBackend()
      return hasBrowserTool(active) ? active : undefined
    },
  })
  const disposeBrowserLane = extensions.registerBrowserLane(browserLane)
  const visionGrounder = createVisionGrounderProvider({
    groundingEndpoint: initialFeatures.groundingEndpoint,
    groundingModel: initialFeatures.groundingModel,
  })
  const disposeGrounder = extensions.registerVisionGrounder(visionGrounder)
  const winComConnector = createWinComL1Connector()
  const win11McpConnector = createWin11McpL1Connector()
  const disposeWinCom = extensions.registerL1Connector(winComConnector)
  const disposeWin11Mcp = extensions.registerL1Connector(win11McpConnector)
  const skillStoreBackendProxy: ExtendedObservationBackend = {
    listWindows: signal => resolveBackend().listWindows(signal),
    inspectScreen: (request, signal) => resolveBackend().inspectScreen(request, signal),
    get performAction() {
      return resolveBackend().performAction
    },
    get performExtendedAction() {
      const active: ObservationBackend & Partial<ExtendedObservationBackend> = resolveBackend()
      return active.performExtendedAction
    },
    verifyState: (input, signal) => {
      const active: ObservationBackend & Partial<ExtendedObservationBackend> = resolveBackend()
      return active.verifyState?.(input, signal)
        ?? Promise.resolve({ ok: true, status: 0, stable: true, elapsedMs: 0, samples: 0 })
    },
  }
  const skillStore = createDesktopSkillStore({
    defaultReplayRuntime: {
      backend: skillStoreBackendProxy,
      ocrProvider: ocrService,
      consent,
    },
  })
  const disposeSkillStore = extensions.registerSkillStore(skillStore)

  return {
    updateVisionGrounderConfig: (patch) => {
      visionGrounder.updateConfig(patch)
    },
    hibernateOcr: () => {
      ocrService.hibernate()
    },
    clearBrowserSession: (sessionId) => {
      browserLane.clearSession(sessionId)
    },
    dispose: () => {
      disposeSkillStore()
      disposeWin11Mcp()
      disposeWinCom()
      disposeGrounder()
      disposeBrowserLane()
      browserLane.dispose()
      disposeOcr()
      ocrService.dispose()
    },
  }
}
