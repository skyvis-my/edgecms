import { expect, test } from '@playwright/test'
import { captureSnapshot } from './e2e-helpers'
import { fulfillJson } from './mock-api'
import { installSmokeGuards } from './smoke-guards'
import { installVisualWorkspace } from './visual-workspace'

installSmokeGuards()

test.beforeEach(async ({ page }) => {
  await installVisualWorkspace(page)
})

test('visual: authentication sign-in renders login card and credentials form', async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.removeItem('edgecms:auth-session-cache')
      localStorage.removeItem('edgecms:active-tenant')
    } catch {
    }
  })
  await page.route('**://*/api/auth/**', async (route) => {
    await fulfillJson(route, null)
  })

  await page.goto('/sign-in')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'EdgeCMS' })).toBeVisible()
  await expect(page.getByText('Sign in').first()).toBeVisible()
  await expect(page.getByLabel('Email')).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Password' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()

  await captureSnapshot(page, '00-sign-in.png')
})

test('visual: collections management view renders sidebar, header, and collection cards', async ({ page }) => {
  await page.goto('/tenants/acme/collections')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Content Manager' })).toBeVisible()
  await expect(page.getByText('Posts').first()).toBeVisible()
  await expect(page.getByText('Site Settings').first()).toBeVisible()

  await captureSnapshot(page, '01-collections-dashboard.png')
})

test('visual: entries list view displays posts table, status badges, and action buttons', async ({ page }) => {
  await page.goto('/tenants/acme/collections/posts/entries')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Posts' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Hello World' })).toBeVisible()
  const status = page.getByText('Scheduled', { exact: true })
  await expect(status).toBeVisible()
  expect(await status.evaluate(el => {
    const box = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(box.right - 3, box.top + box.height / 2))
  })).toBe(true)

  await captureSnapshot(page, '02-entry-list.png')
})

test('visual: entry create form renders all input fields, slug generator, and action bar', async ({ page }) => {
  await page.goto('/tenants/acme/collections/posts/entries/create')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('textbox', { name: /^title/i })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Slug' })).toBeHidden()
  await expect(page.getByRole('button', { name: 'Save' })).toBeVisible()

  await page.getByRole('textbox', { name: /^title/i }).fill('Modern Edge Publishing Guide')
  await page.getByRole('textbox', { name: /^body/i }).fill(
    'When a reader opens your article in Kuala Lumpur, where does the page come from?\n\nWith edge publishing, a nearby server can deliver the story. Let’s follow a single post from the moment you publish it to the moment a reader sees it.'
  )
  const details = page.getByText('Entry details', { exact: true })
  await details.click()
  await expect(page.getByRole('textbox', { name: 'Slug' })).toHaveValue('modern-edge-publishing-guide')
  await details.click()
  await page.getByRole('main').click({ position: { x: 4, y: 120 } })

  await captureSnapshot(page, '03-entry-editor.png')
})

test('visual: media manager displays asset grid, breadcrumb navigation, and upload tools', async ({ page }) => {
  await page.goto('/tenants/acme/media')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByText('cover-image.jpg').first()).toBeVisible()
  await expect(page.getByText('docs').first()).toBeVisible()

  await captureSnapshot(page, '04-media-manager.png')
})

test('visual: publishing schedule overview renders scheduled timeline and status controls', async ({ page }) => {
  await page.goto('/tenants/acme/publishing')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Publishing Schedule' })).toBeVisible()
  await expect(page.getByText('Launch Post')).toBeVisible()

  await captureSnapshot(page, '05-publishing-schedule.png')
})

test('visual: user management admin view renders user directory and permission roles', async ({ page }) => {
  await page.goto('/tenants/acme/users')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'User List' })).toBeVisible()
  await expect(page.getByText('editor_user').first()).toBeVisible()

  await captureSnapshot(page, '06-users-admin.png')
})

test('visual: responsive mobile viewport cleanly scales navigation and workspace', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tenants/acme/collections')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Content Manager' })).toBeVisible()

  await captureSnapshot(page, '07-mobile-workspace.png')
})

test('visual: webhooks management view renders endpoint list and subscription details', async ({ page }) => {
  await page.goto('/tenants/acme/webhooks')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Webhooks' })).toBeVisible()
  await expect(page.getByText('https://example.com/edgecms-webhook')).toBeVisible()

  await captureSnapshot(page, '08-webhooks-management.png')
})

test('visual: schema builder view renders collection configuration and field setup', async ({ page }) => {
  await page.goto('/tenants/acme/collections/create')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Create Collection' })).toBeVisible()
  await expect(page.getByLabel(/name/i).first()).toBeVisible()

  await captureSnapshot(page, '09-collection-builder.png')
})

test('visual: superadmin tenants view renders tenant directory and workspace controls', async ({ page }) => {
  await page.goto('/admin/tenants')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Tenants' })).toBeVisible()
  await expect(page.getByText('Acme Inc').first()).toBeVisible()

  await captureSnapshot(page, '10-tenants-admin.png')
})

test('visual: dark theme mode properly styles workspace and high-contrast components', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.addInitScript(() => {
    try {
      document.cookie = 'vite-ui-theme=dark; path=/; max-age=31536000'
    } catch {
    }
  })
  await page.goto('/tenants/acme/collections')
  await page.waitForLoadState('domcontentloaded')

  await expect(page.getByRole('heading', { name: 'Content Manager' })).toBeVisible()
  await expect(page.getByText('Posts').first()).toBeVisible()

  await captureSnapshot(page, '11-dark-mode-workspace.png')
})
test('writing hides desktop navigation without changing the workspace preference', async ({ page }) => {
  await page.goto('/tenants/acme/collections/posts/entries/create')
  await expect(page.getByRole('textbox', { name: /^title/i })).toBeVisible()
  const sidebar = page.locator('[data-slot=sidebar]')
  await expect(sidebar).toHaveAttribute('data-collapsible', 'offcanvas', { timeout: 2000 })
  await expect(page.getByRole('searchbox')).toHaveCount(0)
  const toggle = page.getByRole('main').getByRole('button', { name: 'Toggle Sidebar' })
  await toggle.click()
  await expect(sidebar).toHaveAttribute('data-state', 'expanded')
  await toggle.click()
  await page.getByRole('main').getByRole('link', { name: 'Posts', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Posts' })).toBeVisible()
  await expect(sidebar).toHaveAttribute('data-state', 'expanded')
})

test('mobile authoring keeps titles readable and row actions reachable', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/tenants/acme/collections/posts/entries')
  const actions = page.getByRole('button', { name: 'Actions for launch-post' })
  await actions.click()
  await expect(page.getByRole('menuitem', { name: /cancel schedule/i })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('link', { name: 'New entry' }).click()
  const title = page.getByRole('textbox', { name: /^title/i })
  await title.fill('A practical guide to publishing articles for readers around the world')
  expect(await title.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true)
  const body = page.getByRole('textbox', { name: /^body/i })
  const position = await body.evaluate(el => el.offsetTop)
  await title.press('Tab')
  await expect(page.getByRole('button', { name: 'AI tools for title' })).toBeFocused()
  await body.focus()
  expect(await body.evaluate(el => el.offsetTop)).toBe(position)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)
})

test('hidden slug errors reopen details and manual slugs survive title changes', async ({ page }) => {
  await page.goto('/tenants/acme/collections/posts/entries/create')
  const title = page.getByRole('textbox', { name: /^title/i })
  await title.pressSequentially('My story')
  const details = page.getByText('Entry details', { exact: true })
  await details.click()
  const slug = page.getByRole('textbox', { name: 'Slug' })
  await expect(slug).toHaveValue('my-story')
  await slug.fill('custom')
  await title.fill('Another story')
  await expect(slug).toHaveValue('custom')
  await slug.clear()
  await details.click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(slug).toBeVisible()
  await expect(slug).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByText('Slug is required')).toBeVisible()
})

test('field suggestion uses only the requested text and requires acceptance', async ({ page }) => {
  const requests: Array<{ dryRun: boolean; prompt: string }> = []
  await page.route('**/admin/ai/command', async route => {
    requests.push(route.request().postDataJSON())
    await route.fulfill({ json: { success: true, data: {
      commands: [{ type: 'createEntry', payload: { data: { title: 'Revised headline' } } }],
    } } })
  })
  await page.goto('/tenants/acme/collections/posts/entries/create')
  await page.getByRole('textbox', { name: /^body/i }).fill('Unrelated field')
  const title = page.getByRole('textbox', { name: /^title/i })
  await title.fill('Original headline')
  await page.getByRole('button', { name: 'AI tools for title' }).press('Enter')
  await expect(page.getByText('Revised headline')).toBeVisible()
  expect(requests).toHaveLength(1)
  expect(requests[0].dryRun).toBe(true)
  expect(requests[0].prompt).toContain('Original headline')
  expect(requests[0].prompt).not.toContain('Unrelated field')
  await expect(title).toHaveValue('Original headline')
  await page.getByTitle('Accept suggestion').click()
  await expect(title).toHaveValue('Revised headline')
})


test('headline Enter continues writing without saving', async ({ page }) => {
  const writes: string[] = []
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/admin/commands')) writes.push(request.url())
  })
  await page.goto('/tenants/acme/collections/posts/entries/create')
  const title = page.getByRole('textbox', { name: /^title/i })
  await title.fill('The coastal path')
  await title.press('Enter')
  await expect(page.getByRole('textbox', { name: /^body/i })).toBeFocused({ timeout: 2000 })
  expect(writes).toEqual([])
})

test('saving stays reachable when a long draft moves between phone and desktop', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 660 })
  await page.addInitScript(() => { document.cookie = 'vite-ui-theme=dark; path=/' })
  await page.goto('/tenants/acme/collections/posts/entries')
  const row = page.getByRole('row').filter({ hasText: 'Launch Post' })
  await expect(row.getByRole('button', { name: /actions for/i })).toBeInViewport({ ratio: 1 })
  await expect(row.getByText('Scheduled')).toBeVisible()
  await captureSnapshot(page, '12-mobile-list.png')
  await page.getByRole('link', { name: 'Hello World' }).click()
  await expect(page.getByRole('textbox', { name: /^title/i })).toHaveValue('Hello World')
  await expect(page.getByText('Unsaved', { exact: true })).toHaveCount(0)
  await captureSnapshot(page, '13-mobile-editor.png')

  const body = page.getByRole('textbox', { name: /^body/i })
  const article = 'A long article with many paragraphs.\n\n'.repeat(50)
  await body.fill(article)
  const save = page.getByRole('button', { name: 'Save', exact: true })
  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({ width, height: 660 })
    await page.evaluate(() => window.scrollTo({ top: 850, behavior: 'instant' }))
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(500)
    await expect(save).toBeInViewport({ ratio: 1 })
    await save.click({ trial: true })
    await expect(body).toHaveValue(article)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  }
})
