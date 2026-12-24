/**
 * Coordinator orchestrating managed/external NapCat QQ login (install, start, QR SVG/PNG,
 * quick-login, OneBot auto-wiring) and Bilibili Passport QR login.
 * Adapted from `xingzhu/dsh-dafeiyu-home/lib/bridge.mjs` (MIT).
 *
 * @module packages/avenlo/qq/src/login-coordinator.ts
 */

import { BiliQrLoginService } from './bili-qr-login.ts'
import {
  errorMessageOf,
  extractUinAndNick,
  formatMirrorValidationMessage,
  isTerminalWebuiPollError,
  maskUin,
  parseUrlPort,
  resolveAuthenticatedOneBotEndpoint,
  resolveSetModeConfigPatch,
  VALID_UIN_RE,
  waitWebuiReady,
  type QqAuthenticatedPayload,
  type QqLoginConfigPatch,
  type QqLoginConfigView,
  type QqLoginCoordinatorOptions,
} from './login-coordinator-helpers.ts'
import {
  NapCatInstallError,
  NapCatProvisioner,
  validateMirrorBaseUrl,
  type DetectedManagedNapcat,
  type DetectedQqInfo,
} from './napcat-provisioner.ts'
import { NapCatWebUI, normalizeLoopbackWebuiUrl } from './napcat-webui.ts'
import { renderQrSvgDataUrl } from './qr-svg.ts'
import type {
  LoggerLike,
  QqInstallJobState,
  QqLocalNapCatImportInput,
  QqLoginActionInput,
  QqLoginController,
  QqLoginPhase,
  QqLoginStateSnapshot,
  QqQuickLoginItem,
  RpcResult,
} from './types.ts'

export {
  DEFAULT_WEBUI_READY_TIMEOUT_MS,
  DEFAULT_WEBUI_RETRY_INTERVAL_MS,
  isTransientWebuiStartupError,
  waitWebuiReady,
  type QqAuthenticatedPayload,
  type QqLoginConfigPatch,
  type QqLoginConfigView,
  type QqLoginCoordinatorOptions,
} from './login-coordinator-helpers.ts'

const LOCAL_IMPORT_VALIDATION_CODES: ReadonlySet<string> = new Set([
  'LOCAL_PATH_EMPTY',
  'LOCAL_PATH_UNSAFE',
  'LOCAL_PATH_NOT_FOUND',
  'INVALID_ZIP_MAGIC',
  'INVALID_NAPCAT_LAYOUT',
  'UNSAFE_SYMLINK',
  'ZIP_BOMB_LIMIT',
])

/** Orchestrates managed/external QQ NapCat login and Bilibili Passport QR login. */
export class QqLoginCoordinator implements QqLoginController {
  /** Managed NapCat installer and process provisioner. */
  readonly provisioner: NapCatProvisioner
  /** Bilibili Passport QR login service backed by SQLite `companion_kv`. */
  readonly bili: BiliQrLoginService

  private readonly getConfig: () => QqLoginConfigView
  private readonly updateConfig: (patch: QqLoginConfigPatch) => void
  private readonly onQqAuthenticated: (payload: QqAuthenticatedPayload) => void
  private readonly onDisconnectGateway: (() => void) | undefined
  private readonly isGatewayConnected: (() => boolean) | undefined
  private readonly createWebui: (opts: { readonly baseUrl: string; readonly token: string }) => NapCatWebUI
  private readonly platform: string
  private readonly nowMs: () => number
  private readonly webuiReadyTimeoutMs: number | undefined
  private readonly webuiRetryIntervalMs: number | undefined
  private readonly log: LoggerLike | undefined

  private webui: NapCatWebUI | null = null
  private installAbort: AbortController | null = null
  private installEpoch = 0
  private startAbort: AbortController | null = null
  private startEpoch = 0
  private startingManaged = false
  private installJob: { state: QqInstallJobState; stage: string; percent: number; log: string } = {
    state: 'idle', stage: '', percent: 0, log: '',
  }
  private napcatLastError = ''
  private napcatLastErrorCode = ''
  private loginPhase: QqLoginPhase = 'idle'
  private loginIsLogin = false
  private loginQrDataUrl = ''
  private loginQrText = ''
  private loginError = ''
  private authenticatedUin = ''
  private authenticatedNickname = ''
  private lastAuthenticatedSignature = ''
  private switchingAccount = false
  private quickList: QqQuickLoginItem[] = []
  private disposed = false

  constructor(options: QqLoginCoordinatorOptions) {
    this.platform = options.platform ?? process.platform
    this.nowMs = options.nowMs ?? Date.now
    this.webuiReadyTimeoutMs = options.webuiReadyTimeoutMs
    this.webuiRetryIntervalMs = options.webuiRetryIntervalMs
    this.log = options.log
    this.getConfig = options.getConfig
    this.updateConfig = options.updateConfig
    this.onQqAuthenticated = options.onQqAuthenticated
    this.onDisconnectGateway = options.onDisconnectGateway
    this.isGatewayConnected = options.isGatewayConnected
    this.provisioner = options.provisioner ?? new NapCatProvisioner({
      stateDir: options.stateDir,
      platform: this.platform,
      now: this.nowMs,
      log: this.log,
    })
    this.bili = options.bili ?? new BiliQrLoginService(options.sql, { nowMs: this.nowMs, log: this.log })
    this.createWebui = options.createWebui ?? (opts => new NapCatWebUI({ ...opts, log: this.log, now: this.nowMs }))
  }

  /** Return the current read-only masked login state snapshot. */
  async getLoginState(): Promise<QqLoginStateSnapshot> {
    const cfg = this.getConfig()
    const mode = cfg.onebotMode
    const effectiveUin = this.authenticatedUin || (this.switchingAccount ? '' : cfg.botQq)
    let qq: DetectedQqInfo | null = null
    let managed: DetectedManagedNapcat | null = null
    if (mode === 'managed') {
      const [detectedQq, detectedManaged] = await Promise.all([
        this.provisioner.detectQQ(),
        this.provisioner.detectManaged({ uin: effectiveUin }),
      ])
      qq = detectedQq
      managed = detectedManaged
    }
    const gwConnected = this.isGatewayConnected?.() === true
    const isLogin = this.loginIsLogin
    const phase: QqLoginPhase = isLogin ? 'ready' : this.loginPhase
    const webuiPort = mode === 'managed' ? (managed?.webuiPort ?? 0) : parseUrlPort(cfg.webuiUrl)
    const onebotPort = mode === 'managed' ? (managed?.onebotPort ?? 0) : parseUrlPort(cfg.wsUrl)
    const webuiUrl = mode === 'managed'
      ? (webuiPort > 0 ? `http://127.0.0.1:${webuiPort}` : '')
      : cfg.webuiUrl
    const hasWebuiToken = mode === 'managed' ? Boolean(managed?.webuiToken) : Boolean(cfg.webuiToken)

    return {
      safetyAcknowledged: cfg.safetyAcknowledged,
      mode,
      platformSupported: this.platform === 'win32',
      qq: { installed: qq?.installed ?? false, running: qq ? qq.running : null },
      napcat: {
        installed: mode === 'managed' ? Boolean(managed?.installed) : Boolean(cfg.wsUrl || cfg.webuiUrl),
        running: mode === 'managed' ? Boolean(managed?.running) : (gwConnected || this.loginIsLogin),
        version: managed?.version ?? '',
        ...(managed?.installed ? { assetKind: managed.assetKind } : {}),
        webuiPort,
        onebotPort,
        webuiUrl,
        mirrorBase: (cfg.mirrorBase ?? '').trim(),
        hasWebuiToken,
        lastError: this.napcatLastError || this.provisioner.lastError,
        lastErrorCode: this.napcatLastErrorCode,
      },
      installJob: { ...this.installJob },
      login: {
        phase,
        isLogin,
        qrDataUrl: isLogin ? '' : this.loginQrDataUrl,
        error: this.loginError,
        maskedUin: maskUin(effectiveUin),
        nickname: this.authenticatedNickname,
        quickList: this.quickList,
      },
      bili: this.bili.getSnapshot(),
    }
  }

  /** Execute one owner-triggered QQ or Bilibili login action and return the updated snapshot. */
  async performLoginAction(
    input: QqLoginActionInput,
  ): Promise<RpcResult<QqLoginStateSnapshot, 'SAFETY_REQUIRED' | 'VALIDATION_ERROR' | 'UNAVAILABLE'>> {
    if (this.disposed) return { ok: false, code: 'UNAVAILABLE', message: '登录协调器已释放' }
    switch (input.action) {
      case 'ack_safety':
        this.updateConfig({ safetyAcknowledged: input.acknowledged !== false })
        return { ok: true, value: await this.getLoginState() }
      case 'qq_set_mode': return this.handleSetMode(input)
      case 'qq_install_cancel': {
        this.installEpoch += 1
        if (this.installAbort) { this.installAbort.abort(); this.installAbort = null }
        this.napcatLastError = ''
        this.napcatLastErrorCode = ''
        this.provisioner.lastError = ''
        if (this.installJob.state === 'running') {
          this.installJob = { ...this.installJob, state: 'cancelled', stage: '已取消' }
        }
        return { ok: true, value: await this.getLoginState() }
      }
      case 'qq_stop': {
        this.cancelPendingStart()
        this.onDisconnectGateway?.()
        this.disposeWebui()
        if (this.getConfig().onebotMode === 'managed') {
          const stopRes = await this.provisioner.stop()
          if (!stopRes.ok) {
            const msg = stopRes.error ?? '停止 NapCat 失败，请检查后台进程后重试'
            this.napcatLastError = msg
            this.napcatLastErrorCode = 'stop-failed'
            return { ok: false, code: 'UNAVAILABLE', message: msg }
          }
        }
        this.napcatLastError = ''
        this.napcatLastErrorCode = ''
        this.resetLoginVisualState('idle')
        this.lastAuthenticatedSignature = ''
        return { ok: true, value: await this.getLoginState() }
      }
      case 'qq_connect': return this.handleQqConnect(input)
      case 'qq_start': return this.handleQqStart()
      case 'qq_kill_and_start': return this.handleQqKillAndStart()
      case 'qq_switch_account': return this.handleSwitchAccount()
      case 'qq_qr_refresh': return this.handleQrRefresh()
      case 'qq_poll':
        if (this.getConfig().safetyAcknowledged) await this.pollQqInternal()
        return { ok: true, value: await this.getLoginState() }
      case 'qq_quick_login': return this.handleQuickLogin(input)
      case 'bili_qr_start':
        await this.bili.generateQr()
        return { ok: true, value: await this.getLoginState() }
      case 'bili_qr_poll': {
        const key = (input.qrKey ?? this.bili.activeQrKey).trim()
        if (!key) return { ok: false, code: 'VALIDATION_ERROR', message: '缺少 B 站二维码 key，请先点击生成二维码' }
        await this.bili.pollQr(key)
        return { ok: true, value: await this.getLoginState() }
      }
      case 'bili_logout':
        this.bili.logout()
        return { ok: true, value: await this.getLoginState() }
    }
  }

  /**
   * Import a local NapCat `.zip` package or already-extracted NapCat directory, update managed state,
   * and immediately start NapCat + fetch QR when safety is acknowledged on Windows.
   * @param input - Local source path input payload.
   * @returns Updated login snapshot or structured validation error.
   */
  async importLocalNapCat(
    input: QqLocalNapCatImportInput,
  ): Promise<RpcResult<QqLoginStateSnapshot, 'VALIDATION_ERROR' | 'UNAVAILABLE'>> {
    if (this.disposed) return { ok: false, code: 'UNAVAILABLE', message: '登录协调器已释放' }
    const epoch = ++this.installEpoch
    if (this.installAbort) {
      this.installAbort.abort()
      this.installAbort = null
    }
    this.napcatLastError = ''
    this.napcatLastErrorCode = ''
    this.loginError = ''
    try {
      await this.provisioner.importLocal(input.sourcePath)
    } catch (err) {
      if (this.isDisposed() || this.installEpoch !== epoch) {
        return { ok: false, code: 'UNAVAILABLE', message: '已有更新的安装操作在进行' }
      }
      const msg = errorMessageOf(err)
      const isValidation = err instanceof NapCatInstallError
        && (LOCAL_IMPORT_VALIDATION_CODES.has(err.code) || err.stage === 'prepare' || err.stage === 'extract')
      this.installJob = this.provisioner.installJobSnapshot()
      if (isValidation) {
        return { ok: false, code: 'VALIDATION_ERROR', message: msg, fieldErrors: { sourcePath: msg } }
      }
      this.napcatLastError = msg
      this.napcatLastErrorCode = 'install-failed'
      return { ok: false, code: 'UNAVAILABLE', message: msg }
    }
    if (this.isDisposed() || this.installEpoch !== epoch) {
      return { ok: true, value: await this.getLoginState() }
    }
    if (this.getConfig().onebotMode !== 'managed') {
      this.updateConfig({ onebotMode: 'managed' })
    }
    this.disposeWebui()
    this.installJob = { ...this.provisioner.installJobSnapshot(), state: 'done', stage: '本地导入完成', percent: 100 }
    this.napcatLastError = ''
    this.napcatLastErrorCode = ''
    this.loginError = ''
    if (this.platform === 'win32' && this.getConfig().safetyAcknowledged) {
      try {
        await this.startManagedAndFetchQr(false)
      } catch (startErr) {
        const msg = errorMessageOf(startErr)
        this.napcatLastError = msg
        this.napcatLastErrorCode = 'start-failed'
        this.loginPhase = 'idle'
        this.log?.warn?.(`[avenlo-qq/login] post-local-import start failed: ${msg}`)
      }
    } else {
      this.loginPhase = 'idle'
    }
    return { ok: true, value: await this.getLoginState() }
  }

  private requireSafety(): RpcResult<QqLoginStateSnapshot, 'SAFETY_REQUIRED'> | null {
    if (this.getConfig().safetyAcknowledged) return null
    return {
      ok: false,
      code: 'SAFETY_REQUIRED',
      message: '请先勾选风险确认（已知建议使用 QQ 小号及潜在风控风险）后再继续操作',
    }
  }

  private async handleSetMode(
    input: QqLoginActionInput,
  ): Promise<RpcResult<QqLoginStateSnapshot, 'VALIDATION_ERROR'>> {
    const resolved = resolveSetModeConfigPatch(this.getConfig(), input)
    if (!resolved.ok) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: resolved.message,
        ...(resolved.fieldErrors ? { fieldErrors: resolved.fieldErrors } : {}),
      }
    }
    this.updateConfig(resolved.patch)
    this.disposeWebui()
    this.napcatLastError = ''
    this.napcatLastErrorCode = ''
    this.loginError = ''
    return { ok: true, value: await this.getLoginState() }
  }

  private async handleQqConnect(
    input: QqLoginActionInput,
  ): Promise<RpcResult<QqLoginStateSnapshot, 'SAFETY_REQUIRED' | 'VALIDATION_ERROR' | 'UNAVAILABLE'>> {
    const blocked = this.requireSafety()
    if (blocked) return blocked
    const cfg = this.getConfig()
    if (cfg.onebotMode === 'external') {
      const webui = await this.ensureWebui()
      if (webui) {
        await this.fetchQrAndQuickList(webui, false)
      } else {
        this.loginIsLogin = false
        this.loginPhase = 'idle'
        this.loginError = '外部模式未配置本机 WebUI 地址或 Token，请在外部 NapCat 完成登录或填入本机 WebUI 凭据'
      }
      return { ok: true, value: await this.getLoginState() }
    }

    const managed = await this.provisioner.detectManaged({ force: true })
    const forceReinstall = input.forceReinstall === true
      || (managed.installed && managed.assetKind === 'shell' && input.asset === 'node')
    if (!managed.installed || forceReinstall) {
      if (this.platform !== 'win32') {
        this.loginPhase = 'need_provision'
        this.napcatLastError = '一键托管安装仅支持 Windows，请切换至外部 NapCat 模式'
        this.napcatLastErrorCode = 'unsupported-platform'
        return { ok: false, code: 'UNAVAILABLE', message: this.napcatLastError }
      }
      const rawMirror = input.mirrorBase?.trim() || cfg.mirrorBase?.trim() || ''
      let effectiveMirror = ''
      if (rawMirror) {
        try {
          effectiveMirror = validateMirrorBaseUrl(rawMirror)
        } catch (err) {
          const msg = formatMirrorValidationMessage(err)
          return { ok: false, code: 'VALIDATION_ERROR', message: msg, fieldErrors: { mirrorBase: msg } }
        }
      }
      if (forceReinstall) {
        if (this.installJob.state === 'running') {
          return { ok: true, value: await this.getLoginState() }
        }
        this.cancelPendingStart()
        this.onDisconnectGateway?.()
        this.disposeWebui()
        const stopRes = await this.provisioner.stop()
        if (!stopRes.ok) {
          const msg = stopRes.error ?? '重装前停止 NapCat 失败，请手动关闭后台进程后重试'
          this.napcatLastError = msg
          this.napcatLastErrorCode = 'stop-failed'
          return { ok: false, code: 'UNAVAILABLE', message: msg }
        }
        await this.provisioner.clearStaleQr()
        this.resetLoginVisualState('need_provision')
        this.napcatLastError = ''
        this.napcatLastErrorCode = ''
        this.provisioner.lastError = ''
      }
      this.startBackgroundInstall(
        forceReinstall ? (input.asset ?? 'node') : input.asset,
        effectiveMirror || undefined,
        forceReinstall,
      )
      return { ok: true, value: await this.getLoginState() }
    }
    if (!managed.running) {
      await this.startManagedAndFetchQr(false)
      return { ok: true, value: await this.getLoginState() }
    }
    const webui = await this.ensureWebui()
    if (webui) await this.fetchQrAndQuickList(webui, true)
    return { ok: true, value: await this.getLoginState() }
  }

  private async handleQqStart(): Promise<RpcResult<QqLoginStateSnapshot, 'SAFETY_REQUIRED'>> {
    const blocked = this.requireSafety()
    if (blocked) return blocked
    if (this.getConfig().onebotMode === 'managed') {
      await this.startManagedAndFetchQr(false)
    }
    return { ok: true, value: await this.getLoginState() }
  }

  private async handleQqKillAndStart(): Promise<RpcResult<QqLoginStateSnapshot, 'SAFETY_REQUIRED' | 'VALIDATION_ERROR'>> {
    const blocked = this.requireSafety()
    if (blocked) return blocked
    if (this.getConfig().onebotMode === 'external') {
      return { ok: false, code: 'VALIDATION_ERROR', message: '外部模式不会关闭本机 QQ 进程' }
    }
    const killed = await this.provisioner.killQQForNapcat()
    if (!killed.ok) {
      this.napcatLastError = killed.message
      this.napcatLastErrorCode = 'kill-qq-failed'
      return { ok: true, value: await this.getLoginState() }
    }
    await this.startManagedAndFetchQr(false)
    return { ok: true, value: await this.getLoginState() }
  }

  private applyWebuiError(err: unknown): void {
    this.loginError = errorMessageOf(err)
    if (isTerminalWebuiPollError(err)) {
      this.loginPhase = 'idle'
      this.loginIsLogin = false
    }
  }

  private setQrSvgReady(qrUrl: string): void {
    this.loginQrText = qrUrl
    this.loginQrDataUrl = renderQrSvgDataUrl(qrUrl)
    this.loginPhase = 'waiting_qrcode'
    this.loginIsLogin = false
    this.loginError = ''
  }

  private async handleSwitchAccount(): Promise<RpcResult<QqLoginStateSnapshot, 'SAFETY_REQUIRED' | 'UNAVAILABLE'>> {
    const blocked = this.requireSafety()
    if (blocked) return blocked
    this.onDisconnectGateway?.()
    this.switchingAccount = true
    this.authenticatedUin = ''
    this.authenticatedNickname = ''
    this.lastAuthenticatedSignature = ''
    this.quickList = []
    this.napcatLastError = ''
    this.napcatLastErrorCode = ''
    this.resetLoginVisualState('generating_qrcode')
    if (this.getConfig().onebotMode === 'managed') {
      if (this.webui) { await this.webui.logout(); this.disposeWebui() }
      const stopRes = await this.provisioner.stop()
      if (!stopRes.ok) {
        const msg = stopRes.error ?? '切换账号前停止 NapCat 失败，请手动关闭后台进程后重试'
        this.napcatLastError = msg
        this.napcatLastErrorCode = 'stop-failed'
        this.loginPhase = 'idle'
        return { ok: false, code: 'UNAVAILABLE', message: msg }
      }
      await this.provisioner.clearStaleQr()
      await this.startManagedAndFetchQr(false)
      return { ok: true, value: await this.getLoginState() }
    }
    let webui: NapCatWebUI | null = null
    try { webui = await this.ensureWebui(true) } catch (err) {
      this.loginError = errorMessageOf(err)
      this.loginPhase = 'idle'
      return { ok: true, value: await this.getLoginState() }
    }
    if (!webui) {
      this.loginPhase = 'idle'
      return { ok: false, code: 'UNAVAILABLE', message: '外部模式未配置本机 WebUI 凭据，请在外部 NapCat 中切换账号后重连' }
    }
    const stillLoggedInMsg = '外部 NapCat 仍保持原账号登录，请先在外部 NapCat 中退出当前账号后再获取新二维码'
    try {
      const refreshed = await webui.refreshQr()
      if (refreshed.restarting) {
        this.loginPhase = 'reconnecting'
        this.loginError = 'NapCat 正在后台重启以切换账号，请稍等十几秒后再试'
        return { ok: true, value: await this.getLoginState() }
      }
      if (refreshed.qrcodeurl) {
        this.setQrSvgReady(refreshed.qrcodeurl)
        await this.refreshQuickListBestEffort(webui)
        return { ok: true, value: await this.getLoginState() }
      }
      const st = await webui.checkStatus()
      if (st.isLogin) {
        this.loginPhase = 'idle'
        this.loginError = stillLoggedInMsg
        return { ok: true, value: await this.getLoginState() }
      }
      this.setQrSvgReady(st.qrcodeurl || (await webui.getQr()).qrcode)
      await this.refreshQuickListBestEffort(webui)
    } catch (err) {
      const msg = errorMessageOf(err)
      this.loginPhase = 'idle'
      this.loginError = /QQ Is Logined|已经登录/iu.test(msg) ? stillLoggedInMsg : msg
    }
    return { ok: true, value: await this.getLoginState() }
  }

  private async handleQrRefresh(): Promise<RpcResult<QqLoginStateSnapshot, 'SAFETY_REQUIRED' | 'UNAVAILABLE'>> {
    const blocked = this.requireSafety()
    if (blocked) return blocked
    const webui = await this.ensureWebui()
    if (!webui) return { ok: false, code: 'UNAVAILABLE', message: 'NapCat WebUI 尚未就绪，请先启动 NapCat' }
    const isManaged = this.getConfig().onebotMode === 'managed'
    const refreshStartedAt = this.nowMs()
    if (isManaged) await this.provisioner.clearStaleQr()
    try {
      const refreshed = await webui.refreshQr()
      if (refreshed.restarting) {
        this.loginPhase = 'reconnecting'
        this.loginError = 'NapCat 正在后台重启，请稍等十几秒后再试'
        return { ok: true, value: await this.getLoginState() }
      }
      if (refreshed.qrcodeurl) {
        this.loginQrText = refreshed.qrcodeurl
        this.loginQrDataUrl = renderQrSvgDataUrl(refreshed.qrcodeurl)
      }
      if (isManaged) {
        const png = await this.provisioner.readQrPng(refreshStartedAt)
        if (png) this.loginQrDataUrl = png
      }
      if (!this.loginQrDataUrl) await this.fetchQrAndQuickList(webui, isManaged)
      else { this.loginPhase = 'waiting_qrcode'; this.loginError = '' }
    } catch (err) {
      this.applyWebuiError(err)
    }
    return { ok: true, value: await this.getLoginState() }
  }

  private async handleQuickLogin(
    input: QqLoginActionInput,
  ): Promise<RpcResult<QqLoginStateSnapshot, 'SAFETY_REQUIRED' | 'VALIDATION_ERROR' | 'UNAVAILABLE'>> {
    const blocked = this.requireSafety()
    if (blocked) return blocked
    const uin = (input.uin ?? '').replace(/\D/gu, '')
    if (!VALID_UIN_RE.test(uin)) {
      return { ok: false, code: 'VALIDATION_ERROR', message: '快速登录需要有效的 QQ 号', fieldErrors: { uin: '无效 QQ 号' } }
    }
    const webui = await this.ensureWebui()
    if (!webui) return { ok: false, code: 'UNAVAILABLE', message: 'NapCat WebUI 尚未就绪，无法快速登录' }
    try {
      await webui.quickLogin(uin)
      this.loginPhase = 'initializing'
      this.loginError = ''
      await this.pollQqInternal()
    } catch (err) {
      this.applyWebuiError(err)
    }
    return { ok: true, value: await this.getLoginState() }
  }

  private isDisposed(): boolean { return this.disposed }

  private startBackgroundInstall(asset?: 'shell' | 'node', mirrorBase?: string, force = false): void {
    if (this.installJob.state === 'running') return
    const epoch = ++this.installEpoch
    const controller = new AbortController()
    this.installAbort = controller
    this.loginPhase = 'need_provision'
    this.napcatLastError = ''
    this.napcatLastErrorCode = ''
    this.installJob = { state: 'running', stage: '准备下载', percent: 0, log: '' }

    const isCurrent = (): boolean => this.installEpoch === epoch && this.installAbort === controller
    void this.provisioner.install({
      asset,
      mirrorBase,
      ...(force ? { force: true } : {}),
      signal: controller.signal,
      onProgress: () => {
        if (controller.signal.aborted || this.isDisposed() || !isCurrent()) return
        this.installJob = this.provisioner.installJobSnapshot()
      },
    }).then(
      async () => {
        if (controller.signal.aborted || this.isDisposed() || !isCurrent()) return
        this.installJob = { ...this.provisioner.installJobSnapshot(), state: 'done', stage: '安装完成', percent: 100 }
        try {
          await this.startManagedAndFetchQr(false)
        } catch (startErr) {
          if (this.isDisposed() || this.installEpoch !== epoch) return
          const msg = errorMessageOf(startErr)
          this.napcatLastError = msg
          this.napcatLastErrorCode = 'start-failed'
          this.loginPhase = 'idle'
          this.log?.warn?.(`[avenlo-qq/login] post-install start failed: ${msg}`)
        }
      },
      (err: unknown) => {
        if (this.isDisposed() || this.installEpoch !== epoch) return
        const msg = errorMessageOf(err)
        if (controller.signal.aborted) {
          this.napcatLastError = ''
          this.napcatLastErrorCode = ''
          this.provisioner.lastError = ''
          this.installJob = { ...this.installJob, state: 'cancelled', stage: '已取消' }
        } else {
          const snap = this.provisioner.installJobSnapshot()
          const failedStage = snap.stage && snap.stage !== '安装失败' ? snap.stage : (this.installJob.stage || '安装中断')
          this.installJob = { ...snap, state: 'failed', stage: failedStage }
          this.napcatLastError = msg
          this.napcatLastErrorCode = 'install-failed'
          this.log?.warn?.(`[avenlo-qq/login] managed NapCat install failed: ${msg}`)
        }
      },
    ).catch((err: unknown) => {
      if (this.isDisposed() || this.installEpoch !== epoch) return
      const msg = errorMessageOf(err)
      this.napcatLastError = msg
      this.napcatLastErrorCode = 'install-failed'
      this.log?.warn?.(`[avenlo-qq/login] background install handler error: ${msg}`)
    }).finally(() => {
      if (this.installAbort === controller) this.installAbort = null
    })
  }

  private cancelPendingStart(): void {
    this.startEpoch += 1
    if (this.startAbort) {
      this.startAbort.abort()
      this.startAbort = null
    }
    this.startingManaged = false
  }

  private async startManagedAndFetchQr(allowQqRunning: boolean): Promise<void> {
    const epoch = ++this.startEpoch
    if (this.startAbort) this.startAbort.abort()
    const startCtrl = new AbortController()
    this.startAbort = startCtrl
    this.startingManaged = true
    this.napcatLastError = ''
    this.napcatLastErrorCode = ''
    this.loginError = ''
    this.loginPhase = 'generating_qrcode'
    const isAborted = (): boolean => startCtrl.signal.aborted || this.disposed || this.startEpoch !== epoch
    try {
      const res = await this.provisioner.start({ allowQqRunning })
      if (isAborted() || res.cancelled) return
      if (!res.ok) {
        this.napcatLastError = res.error ?? '启动 NapCat 失败'
        this.napcatLastErrorCode = res.needsQqStop
          ? 'qq-running'
          : (res.needsUac ? 'uac-required' : (res.needsInstall ? 'need-provision' : 'start-failed'))
        this.loginPhase = res.needsInstall ? 'need_provision' : 'idle'
        return
      }
      let webui: NapCatWebUI | null = null
      try { webui = await this.ensureWebui(true) } catch (err) {
        if (!isAborted()) { this.loginError = errorMessageOf(err); this.loginPhase = 'idle' }
        return
      }
      if (isAborted()) return
      if (!webui) { this.loginError = '无法读取托管 NapCat WebUI 配置，请检查安装目录'; this.loginPhase = 'idle'; return }
      const ready = await waitWebuiReady({
        webui,
        provisioner: this.provisioner,
        timeoutMs: this.webuiReadyTimeoutMs,
        retryIntervalMs: this.webuiRetryIntervalMs,
        nowMs: this.nowMs,
        isAborted,
        signal: startCtrl.signal,
      })
      if (isAborted() || ready.kind === 'aborted') return
      if (ready.kind === 'logged_in') { await this.pollQqInternal(true); return }
      if (ready.kind === 'qr') {
        this.setQrSvgReady(ready.qrcode)
        const png = await this.provisioner.readQrPng(ready.startedAt)
        if (png && !isAborted()) this.loginQrDataUrl = png
      } else if (ready.kind === 'fallback_qr') {
        if (ready.qrUrl) this.setQrSvgReady(ready.qrUrl)
        else if (ready.qrPng) { this.loginQrDataUrl = ready.qrPng; this.loginPhase = 'waiting_qrcode'; this.loginIsLogin = false; this.loginError = '' }
      } else {
        this.applyWebuiError(ready.error)
        return
      }
      if (!isAborted()) await this.refreshQuickListBestEffort(webui)
    } finally {
      if (this.startEpoch === epoch) {
        this.startingManaged = false
        if (this.startAbort === startCtrl) this.startAbort = null
      }
    }
  }

  private async applyManagedQrFallback(): Promise<boolean> {
    const observed = this.provisioner.getObservedQrUrl()
    if (observed) { this.loginQrText = observed; this.loginQrDataUrl = renderQrSvgDataUrl(observed); return true }
    const png = await this.provisioner.readQrPng(0)
    if (png) { this.loginQrDataUrl = png; return true }
    return false
  }

  private async fetchQrAndQuickList(webui: NapCatWebUI, isManaged: boolean): Promise<void> {
    const startedAt = this.nowMs()
    this.loginPhase = 'generating_qrcode'
    this.loginError = ''
    try {
      const qr = await webui.getQr()
      if (qr.qrcode) {
        this.loginQrText = qr.qrcode
        this.loginQrDataUrl = renderQrSvgDataUrl(qr.qrcode)
      }
      if (isManaged) {
        const png = await this.provisioner.readQrPng(startedAt)
        if (png) this.loginQrDataUrl = png
      }
      this.loginPhase = 'waiting_qrcode'
      this.loginIsLogin = false
    } catch (err) {
      const msg = errorMessageOf(err)
      if (/QQ Is Logined|已经登录/iu.test(msg)) {
        await this.pollQqInternal()
        return
      }
      if (isTerminalWebuiPollError(err)) {
        this.loginPhase = 'idle'
        this.loginIsLogin = false
        this.loginError = msg
        return
      }
      if (isManaged && !this.loginQrDataUrl && await this.applyManagedQrFallback()) {
        this.loginPhase = 'waiting_qrcode'
      } else {
        this.loginError = msg
      }
    }
    await this.refreshQuickListBestEffort(webui)
  }

  private async refreshQuickListBestEffort(webui: NapCatWebUI): Promise<void> {
    try {
      const list = await webui.quickList()
      this.quickList = list.map(item => ({
        uin: item.uin,
        maskedUin: maskUin(item.uin),
        nickname: item.nickname,
      }))
    } catch (err) {
      this.log?.warn?.(`[avenlo-qq/login] quickList skipped: ${errorMessageOf(err)}`)
    }
  }

  private async pollQqInternal(allowWhileStarting = false): Promise<void> {
    if (this.startingManaged && !allowWhileStarting) return
    const cfg = this.getConfig()
    let webui: NapCatWebUI | null
    try { webui = await this.ensureWebui() } catch (err) { this.applyWebuiError(err); return }
    if (!webui) return
    let status
    try { status = await webui.checkStatus() } catch (err) { this.applyWebuiError(err); return }
    if (status.isLogin) {
      this.loginIsLogin = true
      this.loginPhase = 'ready'
      this.loginQrDataUrl = ''
      this.loginQrText = ''
      this.loginError = ''
      await this.finalizeQqLogin(webui)
      return
    }
    this.loginIsLogin = false
    this.loginError = status.loginError
    if (status.isOffline || status.loginPhase === 'offline') {
      this.loginPhase = 'offline'
    } else if (
      status.loginPhase === 'qrcode_scanned' || status.loginPhase === 'initializing'
      || status.loginPhase === 'reconnecting' || status.loginPhase === 'generating_qrcode'
      || status.loginPhase === 'ready'
    ) {
      this.loginPhase = status.loginPhase
    } else {
      this.loginPhase = 'waiting_qrcode'
    }
    if (status.qrcodeurl && status.qrcodeurl !== this.loginQrText) {
      this.loginQrText = status.qrcodeurl
      this.loginQrDataUrl = renderQrSvgDataUrl(status.qrcodeurl)
    } else if (!this.loginQrDataUrl && cfg.onebotMode === 'managed') {
      await this.applyManagedQrFallback()
    }
    if (this.quickList.length === 0) await this.refreshQuickListBestEffort(webui)
  }

  private async finalizeQqLogin(webui: NapCatWebUI): Promise<void> {
    this.switchingAccount = false
    const cfg = this.getConfig()
    let uin = this.authenticatedUin || cfg.botQq
    let nickname = this.authenticatedNickname
    try {
      const info = await webui.getLoginInfo()
      const extracted = extractUinAndNick(info)
      if (extracted.uin) uin = extracted.uin
      if (extracted.nickname) nickname = extracted.nickname
    } catch (err) {
      this.log?.warn?.(`[avenlo-qq/login] getLoginInfo warning: ${errorMessageOf(err)}`)
    }
    if (uin) this.authenticatedUin = uin
    if (nickname) this.authenticatedNickname = nickname

    const { wsUrl, oneBotToken } = await resolveAuthenticatedOneBotEndpoint({
      cfg,
      uin,
      provisioner: this.provisioner,
      webui,
      log: this.log,
    })

    const sig = `${wsUrl}|${oneBotToken ?? ''}|${uin}`
    if (uin && wsUrl && sig !== this.lastAuthenticatedSignature) {
      this.lastAuthenticatedSignature = sig
      this.onQqAuthenticated({ wsUrl, oneBotToken, botQq: uin, nickname })
    }
  }

  private async ensureWebui(force = false): Promise<NapCatWebUI | null> {
    const cfg = this.getConfig()
    let baseUrl = ''
    let token = ''
    if (cfg.onebotMode === 'external') {
      baseUrl = cfg.webuiUrl.trim()
      token = (cfg.webuiToken ?? '').trim()
    } else {
      const managed = await this.provisioner.detectManaged({ force })
      if (managed.webuiPort > 0) baseUrl = `http://127.0.0.1:${managed.webuiPort}`
      token = managed.webuiToken
    }
    if (!baseUrl || !token) return null
    const normalized = normalizeLoopbackWebuiUrl(baseUrl)
    if (!this.webui || force || this.webui.baseUrl !== normalized || this.webui.token !== token || this.webui.disposed) {
      this.disposeWebui()
      this.webui = this.createWebui({ baseUrl: normalized, token })
    }
    return this.webui
  }

  private disposeWebui(): void {
    if (this.webui) { this.webui.dispose(); this.webui = null }
  }

  private resetLoginVisualState(phase: QqLoginPhase): void {
    this.loginPhase = phase
    this.loginIsLogin = false
    this.loginQrDataUrl = ''
    this.loginQrText = ''
    this.loginError = ''
  }

  /** Abort in-flight install/start, dispose WebUI client, and stop any spawned managed NapCat child. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelPendingStart()
    if (this.installAbort) { this.installAbort.abort(); this.installAbort = null }
    this.disposeWebui()
    if (this.provisioner.hasOwnedProcess()) {
      void this.provisioner.stop(3_000)
        .then(undefined, (err: unknown) => {
          this.log?.warn?.(`[avenlo-qq/login] stop managed NapCat on dispose failed: ${errorMessageOf(err)}`)
        })
        .finally(() => { this.provisioner.dispose() })
    } else {
      this.provisioner.dispose()
    }
  }
}
