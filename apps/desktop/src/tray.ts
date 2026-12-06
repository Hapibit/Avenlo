/** Windows system tray: the always-present way back to a hidden window and the explicit quit entry. */

import { Menu, nativeImage, Tray, type MenuItemConstructorOptions } from 'electron'
import type { DesktopLocale } from './locale.ts'

const DOUBLE_CLICK_COALESCE_MS = 400

/** Login-item startup toggle surface accepted by the Windows tray menu. */
export interface DesktopTrayLoginItem {
  readonly supported: boolean
  isEnabled(): boolean
  setEnabled(enabled: boolean): boolean
}

/** Main-process actions the tray triggers; both run the same paths as the window and application menu. */
export interface DesktopTrayOptions {
  /** Multi-size ICO rendered by `scripts/render-tray-icon.ts`; Windows picks the bitmap for the display scale. */
  readonly iconPath: string
  readonly locale: () => DesktopLocale
  /** Show and focus the primary window. */
  readonly open: () => void
  /** Request quit through the same confirmation as every other quit entry. */
  readonly quit: () => void
  /** Optional quick action to show or hide the desktop pet window. */
  readonly togglePet?: () => void
  /** Optional probe reporting whether the desktop pet window is currently visible. */
  readonly isPetVisible?: () => boolean
  /** Optional Windows Launch-at-Startup controller; shown only when `supported` is `true`. */
  readonly loginItem?: DesktopTrayLoginItem
}

/** Tray icon present for the whole run, not only while the window is hidden. */
export class DesktopTray {
  private tray: Tray | undefined
  private lastOpenClickAt = Number.NEGATIVE_INFINITY

  /** @param options - Icon path, locale reader, and main-process tray actions. */
  constructor(private readonly options: DesktopTrayOptions) {
    const tray = new Tray(nativeImage.createFromPath(options.iconPath))
    this.tray = tray
    tray.on('click', () => {
      this.lastOpenClickAt = Date.now()
      options.open()
    })
    tray.on('double-click', () => {
      const now = Date.now()
      const elapsed = now - this.lastOpenClickAt
      if (elapsed >= 0 && elapsed < DOUBLE_CLICK_COALESCE_MS) return
      this.lastOpenClickAt = now
      options.open()
    })
    this.relabel()
  }

  /** Rebuild the tooltip and context menu in the current locale. */
  relabel(): void {
    const tray = this.tray
    if (tray === undefined) return
    const { messages } = this.options.locale()
    tray.setToolTip(messages.aboutProduct)
    const template: MenuItemConstructorOptions[] = [
      { label: messages.openApplication, click: () => { this.options.open() } },
    ]
    const togglePet = this.options.togglePet
    if (togglePet !== undefined) {
      const petLabel = this.options.isPetVisible === undefined
        ? messages.togglePet
        : this.options.isPetVisible()
          ? messages.hidePet
          : messages.showPet
      template.push({
        label: petLabel,
        click: () => {
          togglePet()
          this.relabel()
        },
      })
    }
    const loginItem = this.options.loginItem
    if (loginItem?.supported === true) {
      const checked = loginItem.isEnabled()
      template.push(
        { type: 'separator' },
        {
          type: 'checkbox',
          label: messages.launchAtStartup,
          checked,
          click: () => {
            loginItem.setEnabled(!loginItem.isEnabled())
            this.relabel()
          },
        },
      )
    }
    template.push(
      { type: 'separator' },
      { label: messages.quitApplication, click: () => { this.options.quit() } },
    )
    tray.setContextMenu(Menu.buildFromTemplate(template))
  }

  /** Remove the icon; called once the quit is confirmed so no dead icon outlives the process. */
  dispose(): void {
    const tray = this.tray
    this.tray = undefined
    tray?.destroy()
  }
}
