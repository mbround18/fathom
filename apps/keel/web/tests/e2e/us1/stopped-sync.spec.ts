/**
 * A binding that stopped syncing, and the way back (specs 055, 068): the page says sync stopped,
 * why and since when; signed mode turns on while it is stopped; the refused credential's value is
 * replaced in place.
 */
import type { CredentialInfo } from '../../../src/protocol/wire'
import { expect, test, type FakeBackend } from '../../support/fake-backend'
import { NOW } from '../../support/fake-repos'
import { confirmChange, setUp, URL } from '../s066/repo-setup'

const VALUE = 'git-token-new'

function stopped(backend: FakeBackend, role: 'owner' | 'viewer' = 'owner') {
  const { ops } = setUp(backend, { role })
  const binding = backend.repos.bindings[0]
  if (!binding) throw new Error('no binding')
  const credential: CredentialInfo = {
    id: 'credential-1',
    workspace: ops.id,
    name: 'github',
    kind: 'git_https_token',
    fingerprint: 'sha256:old',
    created_at: NOW,
    rotated_at: null,
    grants: [],
  }
  backend.repos.credentials.push(credential)
  Object.assign(binding, { credential: credential.id, last_sync_error: 'credential_rejected' })
  return binding
}

for (const width of [1280, 360]) {
  test(`a stopped sync is obvious and can be fixed from the page (${String(width)} px)`, async ({ page, backend }) => {
    await page.setViewportSize({ width, height: 900 })
    const binding = stopped(backend)
    await page.goto('/bindings')
    await expect(page.locator('[data-sync-fault]')).toContainText('Sync stopped: credential refused, last synced')
    await page.getByRole('button', { name: URL }).click()
    const detail = page.getByRole('region', { name: `Binding ${URL}` })
    const notice = detail.locator('[data-sync-error="credential_rejected"]')
    await expect(notice).toContainText('The repository refused access.')
    await expect(notice.locator('[data-last-good-sync]')).toContainText('later pushes are not picked up')

    // Signed mode first, while sync is still stopped.
    await expect(detail.locator('[data-signed-mode]')).toHaveAttribute('data-signed-mode', 'off')
    await detail.getByRole('button', { name: 'Turn on' }).click()
    await confirmChange(page, 'Turn signed mode on')
    await expect(detail.locator('[data-signed-mode]')).toHaveAttribute('data-signed-mode', 'on')
    expect(binding.signed_mode).toBe(true)
    await expect(notice).toBeVisible()

    // Then the credential's value, which leaves the page once sent.
    await notice.getByRole('button', { name: 'Replace the credential’s value' }).click()
    const form = page.getByRole('form', { name: 'Replace the value of github' })
    await expect(form.getByLabel('New value')).toBeFocused()
    await form.getByLabel('New value').fill(VALUE)
    await form.getByRole('button', { name: 'Preview new value' }).click()
    await expect(page.getByRole('dialog', { name: 'Replace github' })).toContainText('Needs your passkey')
    await expect(form).toHaveCount(0)
    await confirmChange(page, 'Replace github')
    expect(backend.repos.rotated).toEqual([VALUE])
    expect(await page.content()).not.toContain(VALUE)

    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  })
}

test('a page left open shows the sync stopping, and recovering, without a reload', async ({ page, backend }) => {
  const { ops } = setUp(backend)
  const binding = backend.repos.bindings[0]
  if (!binding) throw new Error('no binding')
  await page.goto('/bindings')
  await page.getByRole('button', { name: URL }).click()
  const detail = page.getByRole('region', { name: `Binding ${URL}` })
  await expect(detail).toBeVisible()
  await expect(page.locator('[data-sync-fault]')).toHaveCount(0)

  binding.last_sync_error = 'fetch_failed'
  backend.push({ type: 'Changed', data: { action: 'binding_sync_failed', workspace: ops.id } })
  await expect(detail.locator('[data-sync-error="fetch_failed"]')).toContainText('Keel couldn’t fetch the repository.')
  await expect(detail.getByRole('button', { name: 'Replace the credential’s value' })).toHaveCount(0)

  binding.last_sync_error = null
  backend.push({ type: 'Changed', data: { action: 'binding_synced', workspace: ops.id } })
  await expect(detail.locator('[data-sync-error]')).toHaveCount(0)
})

test('the primary repository’s summary says its sync stopped', async ({ page, backend }) => {
  stopped(backend)
  await page.goto('/repository?tab=source')
  await expect(page.locator('[data-repository] [data-sync-error]')).toContainText('The repository refused access.')
})

test('a viewer sees the fault and signed mode, with nothing to change them', async ({ page, backend }) => {
  stopped(backend, 'viewer')
  await page.goto('/bindings')
  await page.getByRole('button', { name: URL }).click()
  const detail = page.getByRole('region', { name: `Binding ${URL}` })
  await expect(detail.locator('[data-sync-error]')).toBeVisible()
  await expect(detail.locator('[data-signed-mode]')).toHaveText('off')
  await expect(page.getByRole('button', { name: /Turn on|Replace/ })).toHaveCount(0)
})

test('with no credential to grant, the form leads to Credentials', async ({ page, backend }) => {
  setUp(backend)
  await page.setViewportSize({ width: 360, height: 640 })
  await page.goto('/bindings')
  await page.getByRole('button', { name: URL }).click()
  await page.getByRole('button', { name: 'Add one under Credentials' }).click()
  const section = page.getByRole('region', { name: 'Credentials' })
  await expect(section).toBeFocused()
  await expect(section.getByRole('heading', { name: 'Credentials' })).toBeInViewport()
})
