/**
 * Spec 070 US1 (T018): accept many join requests in one batch, against the fake backend.
 *
 * - Selecting four of five pending requests opens an editable batch prefilled from the repository's
 *   groups or the token, each row saying which. Renaming one to an existing host flags it at once;
 *   Keel lists the problem on Preview, and "Accept the other 3" accepts the rest.
 * - "Select all pending" takes at most 100 and says so.
 * - Someone who may only observe sees no selection at all.
 * - On a phone the rows are stacked cards.
 */
import { expect, test } from '../../support/fake-backend'
import { hostInfo, joinRequest } from '../../support/fake-hosts'
import { workspace } from './support'

function five() {
  return [
    joinRequest({ id: 'jr-1', inventory_name: 'edge-01', hostname: 'edge-01.lan', suggested_profiles: ['web'], suggested_from: 'groups' }),
    joinRequest({ id: 'jr-2', inventory_name: 'edge-02', hostname: 'edge-02.lan', suggested_profiles: ['base'], suggested_from: 'token' }),
    joinRequest({ id: 'jr-3', inventory_name: 'edge-03', hostname: 'edge-03.lan', suggested_profiles: [], suggested_from: 'none' }),
    joinRequest({ id: 'jr-4', inventory_name: 'edge-04', hostname: 'edge-04.lan', suggested_profiles: ['web'], suggested_from: 'groups' }),
    joinRequest({ id: 'jr-5', inventory_name: 'edge-05', hostname: 'edge-05.lan' }),
  ]
}

test('four of five are batched; a taken name is flagged and the other three accepted', async ({ page, backend }) => {
  const { hosts, join } = workspace(backend)
  hosts.hosts = [hostInfo({ id: 'host-db', inventory_name: 'db-01' })]
  join.requests = five()
  await page.goto('/hosts?tab=join')

  for (const n of [1, 2, 3, 4]) await page.getByRole('checkbox', { name: `Select edge-0${String(n)}.lan` }).click()
  await page.getByRole('button', { name: 'Accept selected (4)' }).click()

  const dialog = page.getByRole('dialog', { name: 'Accept 4 hosts' })
  await expect(dialog).toHaveAttribute('data-bulk-accept', 'editing')
  const rows = dialog.locator('[data-batch-row]')
  await expect(rows).toHaveCount(4)
  await expect(dialog.locator('[data-batch-row="jr-1"] [data-origin]')).toHaveText('From repository groups')
  await expect(dialog.locator('[data-batch-row="jr-2"] [data-origin]')).toHaveText('From the join token')
  await expect(dialog.locator('[data-batch-row="jr-3"] [data-origin]')).toHaveText('No suggestion')
  // Only the host's own profiles are offered, with the suggestion ticked.
  await expect(dialog.getByRole('checkbox', { name: 'web for edge-01' })).toBeChecked()
  await expect(dialog.getByRole('checkbox', { name: 'base for edge-01' })).not.toBeChecked()
  await expect(dialog.locator('[data-batch-row="jr-1"]').getByRole('checkbox')).toHaveCount(2)

  await dialog.getByRole('textbox', { name: 'Inventory name' }).nth(3).fill('db-01')
  await expect(dialog.locator('[data-batch-row="jr-4"]')).toHaveAttribute('data-batch-problem', 'name_taken')

  await dialog.getByRole('button', { name: 'Preview 4' }).click()
  await expect(dialog).toHaveAttribute('data-bulk-accept', 'problems')
  await expect(dialog.getByRole('list', { name: 'Problems' })).toContainText('db-01: A host already has this name')
  expect((await backend.waitForCmd('PreviewJoinAcceptBatch')).data.skip_failing).toBe(false)

  await dialog.getByRole('button', { name: 'Accept the other 3' }).click()
  await expect(dialog).toHaveAttribute('data-bulk-accept', 'preview')
  await expect(dialog).toContainText('Accept 3 hosts into Ops, skipping 1.')
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(dialog).toHaveAttribute('data-bulk-accept', 'done')
  await expect(dialog).toContainText('Accepted 3 hosts, skipped 1.')
  await dialog.getByRole('button', { name: 'Done' }).click()

  await expect(page.locator('[data-join-request]')).toHaveCount(2)
  await expect(page.locator('[data-join-request="jr-4"]')).toBeVisible()
  await expect(page.locator('[data-join-request="jr-5"]')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Accept selected (0)' })).toBeDisabled()
})

test('a request decided between preview and confirm is listed again, not accepted', async ({ page, backend }) => {
  const { join } = workspace(backend)
  join.requests = five()
  await page.goto('/hosts?tab=join')
  await page.getByRole('checkbox', { name: 'Select edge-01.lan' }).click()
  await page.getByRole('checkbox', { name: 'Select edge-02.lan' }).click()
  await page.getByRole('button', { name: 'Accept selected (2)' }).click()
  const dialog = page.getByRole('dialog', { name: 'Accept 2 hosts' })
  await dialog.getByRole('button', { name: 'Preview 2' }).click()
  await expect(dialog).toHaveAttribute('data-bulk-accept', 'preview')
  join.decideBefore = 'jr-2'
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(dialog).toHaveAttribute('data-bulk-accept', 'problems')
  await expect(dialog.getByRole('list', { name: 'Problems' })).toContainText('edge-02: No longer pending')
  await expect(dialog.getByRole('button', { name: 'Accept the other 1' })).toBeEnabled()
})

test('"Select all pending" takes at most 100 and says so', async ({ page, backend }) => {
  const { join } = workspace(backend)
  join.requests = Array.from({ length: 105 }, (_, i) =>
    joinRequest({ id: `jr-${String(i)}`, inventory_name: `edge-${String(i)}`, hostname: `edge-${String(i)}.lan` }),
  )
  await page.goto('/hosts?tab=join')
  await page.getByRole('button', { name: 'Select all pending' }).click()
  await expect(page.getByRole('button', { name: 'Accept selected (100)' })).toBeEnabled()
  await expect(page.locator('[data-selection-capped]')).toHaveText(
    'Selected the first 100 of 105 pending requests. A batch takes at most 100.',
  )
  await expect(page.getByRole('checkbox', { name: 'Select edge-104.lan' })).toBeDisabled()
})

test('someone who may only observe sees no selection', async ({ page, backend }) => {
  const { join } = workspace(backend, 'viewer')
  join.requests = five()
  await page.goto('/hosts?tab=join')
  await expect(page.locator('[data-join-request]')).toHaveCount(5)
  await expect(page.locator('[data-join-select]')).toHaveCount(0)
  await expect(page.locator('[data-join-selection]')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Accept / })).toHaveCount(0)
})

test('a single accept says where its profiles came from', async ({ page, backend }) => {
  const { join } = workspace(backend, 'operator')
  join.requests = five()
  await page.goto('/hosts?tab=join')
  await page.getByRole('button', { name: 'Accept edge-01.lan' }).click()
  const form = page.getByRole('form', { name: 'Accept join request' })
  await expect(form.locator('[data-origin]')).toHaveText('Profiles: from repository groups.')
  await expect(form.getByRole('textbox', { name: 'Profiles' })).toHaveValue('web')
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('the batch rows are stacked cards', async ({ page, backend }) => {
    const { join } = workspace(backend)
    join.requests = five()
    await page.goto('/hosts?tab=join')
    await page.getByRole('checkbox', { name: 'Select edge-01.lan' }).click()
    await page.getByRole('checkbox', { name: 'Select edge-02.lan' }).click()
    await page.getByRole('button', { name: 'Accept selected (2)' }).click()
    const dialog = page.getByRole('dialog', { name: 'Accept 2 hosts' })
    await expect(dialog.locator('[data-batch-head]')).toBeHidden()
    const first = dialog.locator('[data-batch-row="jr-1"]')
    await expect(first.getByText('Inventory name', { exact: true })).toBeVisible()
    await expect(first.getByText('Profiles', { exact: true })).toBeVisible()
    // Stacked: the name field sits above the profiles, full width.
    const name = await first.getByRole('textbox', { name: 'Inventory name' }).boundingBox()
    const profile = await first.getByRole('checkbox', { name: 'web for edge-01' }).boundingBox()
    expect(name && profile && profile.y > name.y + name.height).toBeTruthy()
    const doc = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth])
    expect(doc[0]).toBeLessThanOrEqual(doc[1] ?? 0)
  })
})
