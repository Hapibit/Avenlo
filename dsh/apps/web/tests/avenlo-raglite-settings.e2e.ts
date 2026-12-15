/** RAGLite file revision and exact PDF page preview through the real settings UI. */
import { createHash } from 'node:crypto'
import { chromium, type Locator, type Page } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { buildTestPdf } from '../../../packages/avenlo/knowledge/tests/fixtures.ts'
import { launchWebScaffold, webSnapshotMode } from './scaffold.ts'
import { newEnglishPage, openSettings } from './support.ts'

const NAME = 'travel-policy.pdf'
const PATH = `.avenlo/knowledge/${NAME}`
const QUERY = 'travel reimbursement'
const REVISION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u
const SKIP = webSnapshotMode() === 'record'

function pdf(amount: number): Buffer {
  return Buffer.from(buildTestPdf(['', `The travel reimbursement ceiling is ${amount} units per night.`]))
}

async function upload(page: Page, button: Locator, buffer: Buffer): Promise<URL> {
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), button.click()])
  const [response] = await Promise.all([
    page.waitForResponse(candidate => new URL(candidate.url()).pathname.endsWith('/api/avenlo/knowledge/upload')),
    picker.setFiles({ name: NAME, mimeType: 'application/pdf', buffer }),
  ])
  expect(response.ok()).toBe(true)
  return new URL(response.url())
}

it.skipIf(SKIP)('updates a same-name PDF in RAGLite settings, previews its physical page, and confirms removal', async () => {
  const scaffold = await launchWebScaffold({ firstUse: true, knowledgeBackend: 'raglite' })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  await page.goto(scaffold.authenticatedUrl)
  await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor()
  await openSettings(page, 'en')
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  await settings.getByRole('button', { name: 'Knowledge Base', exact: true }).click()
  const files = settings.getByRole('region', { name: 'File details', exact: true })

  const [workspace] = scaffold.ctx.workspaceRegistry.list()
  if (workspace === undefined) throw new Error('Expected the default workspace to be registered')
  const original = pdf(460)
  const oldSha = createHash('sha256').update(original).digest('hex')
  const originalUpload = await upload(page, settings.getByRole('button', { name: 'Upload files', exact: true }), original)
  expect(originalUpload.searchParams.has('expectedSha256')).toBe(false)
  expect(originalUpload.searchParams.has('expectedRevisionId')).toBe(false)
  expect(originalUpload.searchParams.get('workspaceId')).toBe(workspace.id)
  const libraryId = originalUpload.searchParams.get('libraryId')
  expect(libraryId).toMatch(REVISION_ID)
  const row = files.getByRole('listitem').filter({ hasText: NAME })
  await row.getByText(/^Indexed ·/u).waitFor()
  const replacement = pdf(620)
  const newSha = createHash('sha256').update(replacement).digest('hex')
  const update = row.getByRole('button', { name: 'Update version', exact: true })
  const [invalidPicker] = await Promise.all([page.waitForEvent('filechooser'), update.click()])
  await invalidPicker.setFiles({ name: 'another.pdf', mimeType: 'application/pdf', buffer: replacement })
  await row.getByRole('alert').filter({ hasText: 'Choose a file with the same name' }).waitFor()
  const replacementUpload = await upload(page, update, replacement)
  expect(replacementUpload.searchParams.get('expectedSha256')).toBe(oldSha)
  const oldRevisionId = replacementUpload.searchParams.get('expectedRevisionId')
  expect(oldRevisionId).toMatch(REVISION_ID)
  expect(replacementUpload.searchParams.get('libraryId')).toBe(libraryId)
  expect(await row.count()).toBe(1)

  const search = settings.getByRole('region', { name: 'Test index search', exact: true })
  await search.getByRole('button', { name: 'Test search', exact: true }).click()
  await search.getByRole('searchbox', { name: 'Search terms', exact: true }).fill(QUERY)
  await search.getByRole('button', { name: 'Test index search', exact: true }).click()
  await search.getByText(/reimbursement ceiling is 620/u).waitFor()
  expect(await search.getByText(/reimbursement ceiling is 460/u).count()).toBe(0)
  const [response] = await Promise.all([
    page.waitForResponse(candidate => new URL(candidate.url()).pathname.endsWith('/api/avenlo/knowledge/original')),
    search.getByRole('button', { name: `${NAME} · Page 2`, exact: true }).click(),
  ])
  const params = new URL(response.url()).searchParams
  const revisionId = params.get('revisionId')
  expect(revisionId).toMatch(REVISION_ID)
  expect(revisionId).not.toBe(oldRevisionId)
  expect(Object.fromEntries(params)).toEqual({ workspaceId: workspace.id, libraryId, path: PATH, sha256: newSha, revisionId })
  expect(response.status()).toBe(200)
  expect(await response.body()).toEqual(replacement)

  const preview = page.getByRole('dialog', { name: `${NAME} · Original page 2`, exact: true })
  const canvas = preview.locator('canvas[data-knowledge-pdf-page="2"]:not([hidden])')
  await canvas.waitFor({ state: 'visible' })
  const darkPixels = await canvas.evaluate((element: HTMLCanvasElement) => {
    const ctx = element.getContext('2d')
    if (ctx === null) throw new Error('The PDF preview has no Canvas 2D output')
    const pixels = ctx.getImageData(0, 0, element.width, element.height).data
    let dark = 0
    for (let offset = 0; offset < pixels.length; offset += 4) {
      if (pixels[offset]! < 140 && pixels[offset + 1]! < 140 && pixels[offset + 2]! < 140 && pixels[offset + 3]! > 128) dark += 1
    }
    return dark
  })
  expect(darkPixels).toBeGreaterThan(10)
  await preview.getByRole('button', { name: 'Close original', exact: true }).click()
  await preview.waitFor({ state: 'hidden' })

  await row.getByRole('button', { name: 'Remove', exact: true }).click()
  await row.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(await row.count()).toBe(1)
  await row.getByRole('button', { name: 'Remove', exact: true }).click()
  await row.getByRole('button', { name: 'Confirm removal', exact: true }).click()
  await files.getByText('The current index has no file details.', { exact: true }).waitFor()
}, 120_000)
