import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FiberState } from '@deepseek-ai/cordis'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { launchWebScaffold, SCAFFOLD_DEFAULTS_BUNDLE } from './scaffold.ts'
import { newEnglishPage, openSettings, PLUGIN_TOGGLE_SETTLE_MS, REPO_ROOT } from './support.ts'

const bundle = '@deepseek-ai/dsh-avenlo-knowledge'
const manifest = fileURLToPath(new URL('../../../packages/avenlo/knowledge/package.json', import.meta.url))
const expectedEntries = {
  'avenlo-knowledge': `${bundle}/raglite`,
  'ui-avenlo-knowledge': '@deepseek-ai/dsh-client-ui-avenlo-knowledge',
}

it('offers the shipped RAGFlow switch offline on an old profile and keeps it available after stopping', async (test) => {
  const scaffold = await launchWebScaffold({ knowledgeBackend: 'disabled', profile: { packages: [] }, extraInstallAnchors: [manifest] })
  test.onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  try {
    const manager = scaffold.ctx.get('pluginManager')!
    expect(manager).toBeDefined()
    const entries = () => [...scaffold.ctx.loader.entries()]
      .filter(entry => Object.hasOwn(expectedEntries, entry.options.id ?? ''))
      .map(entry => ({ id: entry.options.id, name: entry.options.name, state: entry.fiber?.state }))
    const selected = async () => (await manager.listBundles()).find(item => item.name === bundle)
    const expectActive = async () => {
      await expect.poll(entries, { timeout: PLUGIN_TOGGLE_SETTLE_MS }).toEqual(Object.entries(expectedEntries)
        .map(([id, name]) => ({ id, name, state: FiberState.ACTIVE })))
      expect(await selected()).toMatchObject({ enabled: true, removable: false })
    }
    expect(scaffold.ctx.profileContext.startedBundles.filter(name => name !== SCAFFOLD_DEFAULTS_BUNDLE))
      .toEqual(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@agents-anywhere/dsh-bridge-next'])
    expect(await selected()).toMatchObject({ enabled: false, availability: 'installation', installed: false, official: false })
    await expect.poll(entries).toEqual([])
    const page = await newEnglishPage(browser)
    await page.goto(scaffold.authenticatedUrl)
    await page.getByRole('navigation', { name: 'Global panels' }).getByRole('button', { name: 'Plugins', exact: true }).click()
    const panel = page.locator('[data-plugin-panel]')
    const card = panel.locator(`[data-plugin-package="${bundle}"]`)
    await card.waitFor({ timeout: 8_000 })
    expect(await panel.locator('[data-plugin-package="@deepseek-ai/dsh-base"]').count()).toBe(0)
    await card.getByRole('button', { name: 'View Avenlo Workspace Knowledge Base', exact: true }).click()
    await panel.locator('[data-plugin-source]').getByText('Built in', { exact: true }).waitFor()
    await panel.getByRole('button', { name: 'Back to plugins', exact: true }).click()
    const toggle = card.getByRole('switch')
    expect(await toggle.getAttribute('aria-checked')).toBe('false')
    await toggle.click()
    await expectActive()
    await expect.poll(() => toggle.getAttribute('aria-checked'), { timeout: PLUGIN_TOGGLE_SETTLE_MS }).toBe('true')
    await openSettings(page, 'en')
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    await settings.getByRole('button', { name: 'Knowledge Base', exact: true }).waitFor()
    await settings.getByRole('button', { name: 'Close settings', exact: true }).click()

    const directory = join(scaffold.workspaceCwd, '.avenlo', 'knowledge')
    await mkdir(directory, { recursive: true })
    const source = join(directory, 'retained.txt')
    const original = Buffer.from('Original attached to the test workspace.\n', 'utf8')
    await writeFile(source, original)
    await toggle.click()
    await expect.poll(entries, { timeout: PLUGIN_TOGGLE_SETTLE_MS }).toEqual([])
    await expect.poll(() => toggle.getAttribute('aria-checked'), { timeout: PLUGIN_TOGGLE_SETTLE_MS }).toBe('false')
    expect(await selected()).toMatchObject({ enabled: false, removable: false })
    expect(await readFile(source)).toEqual(original)

    expect(await manager.removeBundle(bundle)).toMatchObject({ application: 'failed', error: { code: 'not-removable' } })
    expect(await readFile(source)).toEqual(original)
    await toggle.click()
    await expectActive()
    expect(await readFile(source)).toEqual(original)
  } finally {
    await browser.close()
  }
})

const portableTarball = process.env.AVENLO_RAGFLOW_PLUGIN_TARBALL

it.skipIf(portableTarball === undefined)('installs one local tarball offline and removes the profile package without deleting originals', async () => {
  const tarball = resolve(portableTarball!).replaceAll('\\', '/')
  const temporary = await mkdtemp(join(resolve(tmpdir()), 'dsh-ragflow-bundle-install-'))
  try {
    const cliDirectory = join(REPO_ROOT, 'apps', 'cli')
    const installation = JSON.parse(await readFile(join(cliDirectory, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    installation.dependencies = Object.fromEntries(Object.entries(installation.dependencies).filter(([name]) => name !== bundle))
    const installAnchor = join(temporary, 'package.json')
    await writeFile(installAnchor, JSON.stringify(installation))
    for (const name of Object.keys(installation.dependencies)) {
      const linked = join(temporary, 'node_modules', name)
      await mkdir(dirname(linked), { recursive: true })
      await symlink(await realpath(join(cliDirectory, 'node_modules', name)), linked, 'junction')
    }
    const userConfig = join(temporary, 'empty.npmrc')
    await writeFile(userConfig, '')

    const scaffold = await launchWebScaffold({
      knowledgeBackend: 'disabled',
      profile: {
        packages: [], installAnchor,
        packageManager: {
          command: 'pnpm', args: [],
          env: {
            npm_config_userconfig: userConfig,
            pnpm_config_offline: 'true',
            pnpm_config_store_dir: join(temporary, 'store'),
            pnpm_config_cache_dir: join(temporary, 'cache'),
          },
        },
      },
    })
    try {
      const manager = scaffold.ctx.get('pluginManager')!
      const selected = async () => (await manager.listBundles()).find(item => item.name === bundle)
      const entries = () => [...scaffold.ctx.loader.entries()]
        .filter(entry => Object.hasOwn(expectedEntries, entry.options.id ?? '') && entry.fiber?.state === FiberState.ACTIVE)
        .map(entry => entry.options.name)
      expect(await selected()).toBeUndefined()
      expect(entries()).toEqual([])

      const directory = join(scaffold.workspaceCwd, '.avenlo', 'knowledge')
      await mkdir(directory, { recursive: true })
      const source = join(directory, 'offline-original.txt')
      await writeFile(source, 'Original survives profile package removal.\n')
      const runtime = join(scaffold.harnessHome, 'avenlo', 'knowledge', 'ragflow-runtime-v1.0.0')
      await mkdir(runtime, { recursive: true })
      const runtimeArtifact = join(runtime, 'retained-marker.txt')
      await writeFile(runtimeArtifact, 'Managed backend directory survives profile package removal.\n')

      const installed = await manager.installBundle(`file:${tarball}`, { enabled: false })
      expect(installed, JSON.stringify(installed)).toMatchObject({ application: 'applied' })
      expect(await selected()).toMatchObject({ enabled: false, installed: true, removable: true })
      const profile = join(scaffold.harnessHome, 'profiles', 'scaffold')
      const packagedClient = join(profile, 'node_modules', bundle, 'node_modules', '@deepseek-ai', 'dsh-client-ui-avenlo-knowledge', 'lib', 'client.js')
      expect((await readFile(packagedClient)).byteLength).toBeGreaterThan(0)
      await expect.poll(entries).toEqual([])
      expect(await manager.setBundleEnabled(bundle, true)).toMatchObject({ application: 'applied' })
      await expect.poll(entries).toEqual(Object.values(expectedEntries))
      const actualClient = scaffold.ctx.clientModules.clientPath(expectedEntries['ui-avenlo-knowledge'])
      expect(actualClient).toBeDefined()
      expect(await realpath(actualClient!)).toBe(await realpath(packagedClient))
      expect(await manager.setBundleEnabled(bundle, false)).toMatchObject({ application: 'applied' })
      await expect.poll(entries).toEqual([])
      expect(await manager.setBundleEnabled(bundle, true)).toMatchObject({ application: 'applied' })
      await expect.poll(entries).toEqual(Object.values(expectedEntries))

      const removed = await manager.removeBundle(bundle)
      expect(removed, JSON.stringify(removed)).toMatchObject({ application: 'applied' })
      await expect.poll(entries).toEqual([])
      expect(await selected()).toBeUndefined()
      await expect(readFile(packagedClient)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(source, 'utf8')).toBe('Original survives profile package removal.\n')
      expect(await readFile(runtimeArtifact, 'utf8')).toBe('Managed backend directory survives profile package removal.\n')
    } finally {
      await scaffold.close()
    }
  } finally {
    assertTempParent(temporary)
    await rm(temporary, { recursive: true })
  }
})

function assertTempParent(path: string): void {
  expect(dirname(resolve(path))).toBe(resolve(tmpdir()))
}
