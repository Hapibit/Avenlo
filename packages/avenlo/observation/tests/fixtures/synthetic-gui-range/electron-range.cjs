const { app, BrowserWindow, screen } = require('electron')
const { join } = require('node:path')

app.commandLine.appendSwitch('force-renderer-accessibility')
app.commandLine.appendSwitch('no-sandbox')

let mainWindow = null
let secondaryWindow = null

function handleToDecimal(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return '0'
  return buf.length >= 8 ? buf.readBigUInt64LE(0).toString() : String(buf.readUInt32LE(0))
}

app.whenReady().then(async () => {
  const displays = screen.getAllDisplays()
  const primary = screen.getPrimaryDisplay()
  const secondary = displays.find(d => d.id !== primary.id)

  mainWindow = new BrowserWindow({
    x: primary.workArea.x + 80,
    y: primary.workArea.y + 80,
    width: 860,
    height: 580,
    title: 'Avenlo Electron DOM 测试台 - 第3季度财务报表',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  secondaryWindow = new BrowserWindow({
    x: secondary ? secondary.workArea.x + 80 : primary.workArea.x + 960,
    y: secondary ? secondary.workArea.y + 80 : primary.workArea.y + 80,
    width: 400,
    height: 220,
    title: 'Avenlo Electron 副屏窗口 - 监控面板',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  await mainWindow.loadFile(join(__dirname, 'electron-range.html'))
  await secondaryWindow.loadURL('data:text/html;charset=utf-8,<h3 style="font-family:sans-serif">副屏监控面板</h3><button>副屏确认</button>')
  mainWindow.show()
  secondaryWindow.showInactive()

  const payload = {
    ready: true,
    kind: 'electron',
    pid: process.pid,
    primaryHwnd: handleToDecimal(mainWindow.getNativeWindowHandle()),
    secondaryHwnd: handleToDecimal(secondaryWindow.getNativeWindowHandle()),
    primaryTitle: mainWindow.getTitle(),
    secondaryTitle: secondaryWindow.getTitle(),
    displayCount: displays.length,
    hasSecondaryDisplay: secondary !== undefined,
    screens: displays.map(d => ({
      deviceName: String(d.id),
      primary: d.id === primary.id,
      x: d.bounds.x,
      y: d.bounds.y,
      width: d.bounds.width,
      height: d.bounds.height,
    })),
    primaryBounds: mainWindow.getBounds(),
    secondaryBounds: secondaryWindow.getBounds(),
    deepDepth: 24,
    deepLeafCount: 105,
  }

  process.stdout.write(`${JSON.stringify(payload)}\n`)
})

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  if (chunk.includes('QUIT')) {
    app.quit()
  }
})

app.on('window-all-closed', () => {
  app.quit()
})
