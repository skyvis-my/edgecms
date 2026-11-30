import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { installSmokeGuards } from './smoke-guards'

installSmokeGuards()

test.skip(process.env.E2E_LIVE_PERSISTED !== '1', 'Requires E2E_LIVE_PERSISTED=1')

async function uploadFile(page: Page, file: { name: string; mimeType: string; buffer: Buffer }) {
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Upload files' }).click()
  await (await chooser).setFiles(file)
}

test('live persisted smoke: publish an entry and upload media through the admin app', async ({ page, request }) => {
  const email = process.env.E2E_ADMIN_EMAIL || 'smoke.admin@example.com'
  const password = process.env.E2E_ADMIN_PASSWORD || 'SmokePassw0rd!'
  const tenantSlug = process.env.E2E_TENANT_SLUG || 'smoke'
  const collectionSlug = process.env.E2E_COLLECTION_SLUG || 'smoke-posts'
  const slug = `smoke-${randomUUID()}`
  const title = `Smoke ${slug}`
  const tenantPath = `/tenants/${tenantSlug}`
  const publicPath = `/api${tenantPath}/api/public`
  const publicEntryPath = `${publicPath}/${collectionSlug}/${slug}`

  await test.step('Sign in and open the tenant collection', async () => {
    await page.goto('/sign-in')
    await page.getByLabel('Email', { exact: true }).fill(email)
    await page.getByLabel('Password', { exact: true }).fill(password)
    const signInResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/auth/sign-in/email' &&
      response.request().method() === 'POST'
    )
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    expect((await signInResponse).status()).toBe(200)
    const tenantSwitcher = page.getByRole('button', { name: /EdgeCMS Super Admin/ })
    await tenantSwitcher.click()
    await page.getByRole('menuitem').filter({ hasText: tenantSlug }).click()
    await expect(page.getByRole('heading', { name: 'Content Manager' })).toBeVisible()

    const collection = page.getByRole('row').filter({
      has: page.getByRole('cell', { name: collectionSlug, exact: true }),
    })
    await collection.getByRole('button', { name: 'Open menu' }).click()
    await page.getByRole('menuitem', { name: 'Entries' }).click()
    await expect(page.getByRole('link', { name: 'Create new entry' })).toBeVisible()
  })

  await test.step('Save a draft and verify it is private', async () => {
    await page.getByRole('link', { name: 'Create new entry' }).click()
    await page.getByLabel(/^title\b/i).fill(title)
    await page.getByRole('textbox', { name: 'Slug' }).fill(slug)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('Entry created successfully')).toBeVisible()
    await page.getByRole('link', { name: 'Back to Entries' }).click()
    const entryRow = page.getByRole('row').filter({ hasText: slug })
    await expect(entryRow.getByText('Draft', { exact: true })).toBeVisible()
    // The standalone request fixture does not share the browser's sign-in cookies.
    expect((await request.get(publicEntryPath)).status()).toBe(404)
    await entryRow.getByRole('link', { name: 'Edit', exact: true }).click()
    await expect(page.getByLabel(/^title\b/i)).toHaveValue(title)
  })

  await test.step('Publish and verify anonymous delivery', async () => {
    await page.getByRole('button', { name: 'Publish', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Unpublish', exact: true })).toBeVisible()
    const published = await request.get(publicEntryPath)
    await expect(published).toBeOK()
    expect(await published.json()).toMatchObject({
      collection: { slug: collectionSlug },
      entry: { slug, data: { title } },
    })
  })

  await test.step('Upload media and verify stored content', async () => {
    await page.getByRole('link', { name: 'Media', exact: true }).click()
    const filename = `${slug}.txt`
    const content = `EdgeCMS media upload for ${slug}`
    const uploadResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api${tenantPath}/admin/assets/upload` &&
      response.request().method() === 'POST'
    )
    await uploadFile(page, { name: filename, mimeType: 'text/plain', buffer: Buffer.from(content) })
    const uploaded = await uploadResponse
    expect(uploaded.ok()).toBe(true)
    const uploadBody = await uploaded.json() as { data: { id: string; filename: string } }
    expect(uploadBody.data.filename).toBe(filename)
    await expect(page.getByText(filename, { exact: true })).toBeVisible()
    await page.reload()
    await expect(page.getByText(filename, { exact: true })).toBeVisible()

    const stored = await request.get(`${publicPath}/assets/${uploadBody.data.id}`)
    await expect(stored).toBeOK()
    expect(await stored.text()).toBe(content)
  })

  await test.step('Explain a blocked file upload', async () => {
    const filename = `${slug}.html`
    await uploadFile(page, { name: filename, mimeType: 'text/html', buffer: Buffer.from('Smoke fixture') })
    await expect(page.getByText('No files uploaded. 1 blocked by tenant file policy.')).toBeVisible()
    await expect(page.getByText(filename, { exact: true })).toBeHidden()
  })
})
