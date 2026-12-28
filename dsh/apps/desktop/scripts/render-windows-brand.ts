/** Rasterize the application, Windows tray and installer artwork from the Avenlo vectors. */
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import sharp from 'sharp'
import { packIco, renderTrayIconEntries, TRAY_ICON_PATHS } from './render-tray-icon.ts'

const APPLICATION_ICONS = ['icon', 'icon-windows', 'icon-macos'] as const
const WELCOME_WORDMARK = new URL('../renderer/assets/welcome-brand.svg', import.meta.url)
const INSTALLER_ASSETS = new URL('../installer/assets/', import.meta.url)

/**
 * Render the existing Avenlo mark and letter outlines at the installer's fixed artwork dimensions.
 * @param wordmark - The welcome SVG, containing the Avenlo mark followed by six letter paths.
 * @param dark - Select the existing installer theme.
 * @param scale - Raster scale for the native page's normal and high-DPI assets.
 * @returns PNG bytes with an alpha channel.
 */
export async function renderInstallerBrand(wordmark: string, dark: boolean, scale: 1 | 2): Promise<Buffer> {
  const paths = [...wordmark.matchAll(/<path\b[^>]*\sd="([\w\s.,-]+)"[^>]*\/>/gu)].map(match => match[1] ?? '')
  if (paths.length !== 7 || paths.includes('')) throw new Error('The Avenlo welcome SVG must supply the mark and six letters')
  const outlines = (data: readonly string[]) => data.map(d => `<path d="${d}" fill-rule="evenodd"/>`).join('')
  const palette = dark
    ? { ink: '#f4f6fa', top: '#30333b', bottom: '#22242b' }
    : { ink: '#0f1115', top: '#fbfbfc', bottom: '#e9edf4' }

  const svg = `<svg width="600" height="196" viewBox="0 0 600 196" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="tile" x2="0" y2="1">
        <stop stop-color="${palette.top}"/><stop offset="1" stop-color="${palette.bottom}"/>
      </linearGradient>
      <filter id="shadow" x="-30%" y="-30%" width="160%" height="180%">
        <feDropShadow dx="0" dy="6" stdDeviation="7" flood-color="#0f1115" flood-opacity="0.14"/>
      </filter>
    </defs>
    <circle cx="300" cy="76" r="60" fill="url(#tile)" filter="url(#shadow)"/>
    <g transform="translate(300 76) scale(4.6) translate(-11.58 -8.52)" fill="${palette.ink}">
      ${outlines(paths.slice(0, 1))}
    </g>
    <g transform="translate(300 174) scale(1.8) translate(-82.7 -12)" fill="${palette.ink}">
      ${outlines(paths.slice(1))}
    </g>
  </svg>`
  return sharp(Buffer.from(svg), { density: 72 * scale }).png().toBuffer()
}

async function main(): Promise<void> {
  const [icon, wordmark] = await Promise.all([
    readFile(TRAY_ICON_PATHS.source),
    readFile(WELCOME_WORDMARK, 'utf8'),
  ])
  await Promise.all([
    ...APPLICATION_ICONS.map(async (name) => {
      const vector = await readFile(new URL(`../resources/${name}.svg`, import.meta.url))
      const bitmap = await sharp(vector).png().toBuffer()
      await writeFile(new URL(`../resources/${name}.png`, import.meta.url), bitmap)
    }),
    renderTrayIconEntries(icon).then(entries => writeFile(TRAY_ICON_PATHS.output, packIco(entries))),
    writeUninstallerSidebar(icon),
    writeInstallerBrand(wordmark, 'brand', false, 1),
    writeInstallerBrand(wordmark, 'brand-2x', false, 2),
    writeInstallerBrand(wordmark, 'brand-dark', true, 1),
    writeInstallerBrand(wordmark, 'brand-dark-2x', true, 2),
  ])
}

async function writeUninstallerSidebar(icon: Buffer): Promise<void> {
  const tile = await sharp(icon).resize(128, 128).png().toBuffer()
  const sidebar = await sharp({ create: { width: 164, height: 314, channels: 3, background: '#f0f1f3' } })
    .composite([{ input: tile, gravity: 'centre' }]).png().toBuffer()
  await writeFile(new URL('uninstaller-sidebar.png', INSTALLER_ASSETS), sidebar)
}

async function writeInstallerBrand(wordmark: string, name: string, dark: boolean, scale: 1 | 2): Promise<void> {
  await writeFile(new URL(`${name}.png`, INSTALLER_ASSETS), await renderInstallerBrand(wordmark, dark, scale))
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) await main()
