/** Crash report persistence, operation-journal worker draining, and fatal recovery for Electron main. */

import { resetCredentialsDocument } from '@deepseek-ai/dsh-credentials-local/document-recovery'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { app, dialog, shell } from 'electron'
import { RendererConsoleTail, writeCrashReport, type CrashReportSource } from './crash-report.ts'
import { DesktopFatalRecovery, relaunchArguments } from './fatal-recovery.ts'
import { DesktopHostFatalError } from './host-process.ts'
import type { DesktopLocale } from './locale.ts'
import { resolveRuntimeResources } from './main-helpers.ts'
import { OperationJournal } from './operation-journal.ts'
import { runOperationReportJob, type OperationReportJobResult } from './operation-report-job.ts'
import { resolveDesktopPaths } from './paths.ts'
import { DesktopProjectManager } from './project-manager.ts'

/** Collaborators supplied by Electron main to the fatal-recovery controller. */
export interface MainRecoveryControllerDeps {
  readonly currentDesktopLocale: () => DesktopLocale
  readonly isShuttingDown: () => boolean
  readonly setShuttingDown: (value: boolean) => void
  readonly isBackendReady: () => boolean
  readonly quitWithoutConfirmation: () => void
  readonly getDismissPetForRecovery: () => () => void
  readonly getStopForRecovery: () => () => Promise<void>
}

/** Crash-report, operation-journal, and fatal-recovery runtime owned by Electron main. */
export interface MainRecoveryController {
  readonly recovery: DesktopFatalRecovery
  readonly rendererConsole: RendererConsoleTail
  readonly enqueuePluginOperation: (record: unknown) => void
  readonly drainOperationJournal: (timeoutMs: number) => Promise<void>
  readonly stopOperationReports: () => Promise<void>
  readonly resetOperationReportStop: (stopping: boolean) => void
  readonly persistCrashReport: (error: unknown, source: CrashReportSource) => Promise<string | undefined>
  readonly reportFatal: (error: unknown, source: CrashReportSource) => void
}

/** Create the crash-report, operation-journal, and fatal-recovery controller. */
export function createMainRecoveryController(deps: MainRecoveryControllerDeps): MainRecoveryController {
  const rendererConsole = new RendererConsoleTail()
  let operationJournal: OperationJournal | undefined
  let operationReportJob: Promise<OperationReportJobResult> | undefined
  let operationReportAbort: AbortController | undefined
  let operationReportsStopping = false
  let operationReportStop: Promise<void> | undefined

  const waitForOperationReports = async (): Promise<void> => {
    operationReportsStopping = true
    operationReportAbort?.abort()
    const job = operationReportJob
    if (job === undefined) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const exited = await Promise.race([job.then(() => true), new Promise<false>((resolve) => {
        timer = setTimeout(() => { resolve(false) }, 500)
      })])
      if (!exited) console.error('dsh desktop: operation report Worker has not exited; continuing shutdown')
    } finally { clearTimeout(timer) }
  }

  /** Bound application shutdown waiting without claiming that an unresponsive Worker has exited. */
  const stopOperationReports = (): Promise<void> => {
    operationReportStop ??= waitForOperationReports()
    return operationReportStop
  }

  const persistCrashReport = (error: unknown, source: CrashReportSource): Promise<string | undefined> => {
    const directory = app.getPath('logs')
    const report = writeCrashReport(directory, {
      operationHistoryPlanned: !deps.isShuttingDown() && !operationReportsStopping,
      source,
      phase: deps.isBackendReady() ? 'running' : 'startup',
      error,
      ...(error instanceof DesktopHostFatalError && error.diagnostic !== undefined ? { hostDiagnostic: error.diagnostic } : {}),
      rendererConsole: rendererConsole.snapshot(),
      app: {
        name: app.name,
        version: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        electron: process.versions.electron,
        node: process.versions.node,
        locale: deps.currentDesktopLocale().id,
      },
      time: new Date(),
    })
    void report.then((path) => {
      if (path !== undefined && operationReportJob === undefined && !deps.isShuttingDown() && !operationReportsStopping) {
        operationReportAbort = new AbortController()
        operationReportJob = runOperationReportJob({
          reportPath: path,
          directory: join(app.getPath('userData'), 'plugin-operations'),
          limits: { bytes: 64 * 1024, recordBytes: 4096, records: 100, outputBytes: 64 * 1024 },
          journal: operationJournal?.status() ?? null,
        }, { timeoutMs: 500, cancellationGraceMs: 100 }, operationReportAbort.signal)
        void operationReportJob.finally(() => { operationReportJob = undefined; operationReportAbort = undefined })
      }
    }).catch((reportError: unknown) => {
      console.warn('desktop crash report: background operation report skipped', reportError)
    })
    return report
  }

  const recovery = new DesktopFatalRecovery({
    messages: () => deps.currentDesktopLocale().messages,
    show: options => dialog.showMessageBox(options),
    stop: () => { deps.setShuttingDown(true); return deps.getStopForRecovery()() },
    disablePlugins: async () => {
      const manager = new DesktopProjectManager(resolveDesktopPaths(), resolveRuntimeResources())
      const backupPath = await manager.disableAllPlugins()
      console.info('Desktop profile recovery completed:', { profilePatchBackup: backupPath ?? null, homePatch: 'unchanged' })
    },
    exit: () => { deps.quitWithoutConfirmation() },
    restart: (notice) => {
      app.relaunch({ args: relaunchArguments(process.argv, notice) })
      deps.quitWithoutConfirmation()
    },
    writeReport: (error, source) => persistCrashReport(error, source),
    revealReport: async (path) => { await access(path); shell.showItemInFolder(path) },
    revealCredentialsDocument: async (path) => { await access(path); shell.showItemInFolder(path) },
    resetCredentials: async (path) => {
      const backup = await resetCredentialsDocument(path)
      console.info('Desktop credentials recovery completed:', { credentialsBackup: backup ?? null })
      return backup
    },
  })

  const reportFatal = (error: unknown, source: CrashReportSource): void => {
    console.error(error)
    if (deps.isShuttingDown()) {
      // No dialog during shutdown, but the report still records what failed on the way out.
      void persistCrashReport(error, source)
      return
    }
    deps.getDismissPetForRecovery()()
    void recovery.report(error, source).catch(async (failure: unknown) => {
      console.error(failure)
      deps.setShuttingDown(true)
      await stopOperationReports()
      app.exit(1)
    })
  }

  return {
    recovery,
    rendererConsole,
    enqueuePluginOperation(record: unknown): void {
      operationJournal ??= new OperationJournal(join(app.getPath('userData'), 'plugin-operations'), {
        segmentBytes: 256 * 1024,
        recordBytes: 4096,
        queuedBytes: 64 * 1024,
      })
      operationJournal.enqueue(JSON.stringify(record))
    },
    async drainOperationJournal(timeoutMs: number): Promise<void> {
      await operationJournal?.drain(timeoutMs)
    },
    stopOperationReports,
    resetOperationReportStop(stopping: boolean): void {
      operationReportsStopping = stopping
      operationReportStop = undefined
    },
    persistCrashReport,
    reportFatal,
  }
}
