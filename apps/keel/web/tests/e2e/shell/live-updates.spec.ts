/**
 * Live lists: a change shows up without a reload, in the tab that made it, in another tab, and
 * when someone else made it. The fake backend pushes `Changed` after every confirmed change, as
 * the server does.
 */
import { expect, fixtures, test } from '../../support/fake-backend'
import { governance, people } from '../../support/fake-governance'

const verified = fixtures.verification({ verified: true, enrolled: true, at: '2026-10-27T11:59:00Z' })

test.beforeEach(({ backend }) => {
  backend.me = fixtures.me({ instance_role: 'owner', verification: verified })
})

test('a team made in one tab appears in the other without a reload', async ({ page, backend, baseURL }) => {
  governance(backend, (g) => g.workspace('payments'))
  const other = await page.context().newPage()
  await backend.attach(other, baseURL ?? 'http://localhost')
  await other.goto('/teams')
  await page.goto('/teams')
  await expect(other.locator('[data-team="Platform"]')).toHaveCount(0)

  await page.getByRole('button', { name: 'Create a team' }).click()
  const form = page.getByRole('form', { name: 'New team' })
  await form.getByLabel('Team name').fill('Platform')
  await form.getByRole('button', { name: 'Preview' }).click()
  const dialog = page.getByRole('dialog', { name: 'New team' })
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await dialog.getByRole('button', { name: 'Done' }).click()

  await expect(page.locator('[data-team="Platform"]')).toBeVisible()
  await expect(other.locator('[data-team="Platform"]')).toBeVisible()
  await other.close()
})

test("someone else's change appears without a reload", async ({ page, backend }) => {
  const gov = governance(backend, (g) => g.workspace('payments'))
  await page.goto('/teams')
  await expect(page.locator('[data-team="Ops"]')).toHaveCount(0)

  gov.team('Ops', [people.grace()])
  backend.push({ type: 'Changed', data: { action: 'team_create', workspace: null } })

  await expect(page.locator('[data-team="Ops"]')).toContainText('1 member')
})
