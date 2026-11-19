/**
 * Spec 069 US2: an owner merges a duplicate person into the account to keep (fake backend:
 * tests/support/fake-identities.ts on top of fake-governance.ts).
 */
import { expect, fixtures, test } from '../../support/fake-backend'
import { governance, people } from '../../support/fake-governance'
import { identities } from '../../support/fake-identities'

const verified = fixtures.verification({ verified: true, enrolled: true, at: '2026-10-27T11:59:00Z' })

function setup(backend: Parameters<typeof governance>[0]) {
  const gov = governance(backend, (g) => {
    g.users = [people.ada(), { ...people.grace(), sign_in: ['github'] }, { ...people.linus(), sign_in: ['discord'] }]
  })
  return { gov, ids: identities(backend, gov) }
}

test('an owner merges B into A; B moves under Merged and A gains the provider', async ({ page, backend }) => {
  backend.me = fixtures.me({ instance_role: 'owner', verification: verified })
  setup(backend)
  await page.goto('/users')
  await page.getByRole('button', { name: 'Merge Linus Torvalds' }).click()

  const picker = page.getByRole('dialog', { name: 'Merge Linus Torvalds' })
  await expect(picker.locator('[data-merge-target]')).toHaveCount(2)
  await picker.getByRole('searchbox', { name: 'Find a person' }).fill('grace')
  await expect(picker.locator('[data-merge-target]')).toHaveCount(1)
  await picker.getByRole('radio', { name: /Grace Hopper/ }).check()
  await picker.getByRole('button', { name: 'Preview merge into Grace Hopper' }).click()

  expect((await backend.waitForCmd('PreviewUserMerge')).data).toEqual({
    keep: people.grace().id,
    merge: people.linus().id,
  })
  const dialog = page.getByRole('dialog', { name: 'Merge users' })
  await expect(dialog.locator('[data-summary]')).toHaveText('Merge Linus Torvalds into Grace Hopper')
  await expect(dialog).toContainText('Sign-in method: Discord')
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(dialog).toHaveAttribute('data-change-dialog', 'done')
  await dialog.getByRole('button', { name: 'Done' }).click()

  const list = page.getByRole('list', { name: 'People' })
  await expect(list.locator('[data-user="Linus Torvalds"]')).toHaveCount(0)
  await expect(list.locator('[data-user="Grace Hopper"] [data-provider-chip]')).toHaveText(['Discord', 'GitHub'])
  const merged = page.locator('[data-merged]')
  await merged.getByText('Merged (1)').click()
  await expect(merged.locator('[data-merged-user="Linus Torvalds"]')).toContainText('merged into Grace Hopper')
})

test('the picker is keyboard operable', async ({ page, backend }) => {
  backend.me = fixtures.me({ instance_role: 'owner', verification: verified })
  setup(backend)
  await page.goto('/users')
  await page.getByRole('button', { name: 'Merge Linus Torvalds' }).focus()
  await page.keyboard.press('Enter')
  const picker = page.getByRole('dialog', { name: 'Merge Linus Torvalds' })
  await picker.getByRole('radio', { name: /Ada Lovelace/ }).focus()
  await page.keyboard.press('Space')
  await expect(picker.getByRole('radio', { name: /Ada Lovelace/ })).toBeChecked()
  await page.keyboard.press('Escape')
  await expect(picker).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Merge Linus Torvalds' })).toBeFocused()
})

test('an admin sees no Merge', async ({ page, backend }) => {
  backend.me = fixtures.me({ instance_role: 'admin', verification: verified })
  setup(backend)
  await page.goto('/users')
  await expect(page.locator('[data-user="Linus Torvalds"]')).toBeVisible()
  await expect(page.getByRole('button', { name: /^Merge / })).toHaveCount(0)
})

test('a change since the preview merges nothing and says so', async ({ page, backend }) => {
  backend.me = fixtures.me({ instance_role: 'owner', verification: verified })
  const { gov, ids } = setup(backend)
  ids.confirmError = { code: 'changed_since_preview', message: 'a user changed since the preview' }
  await page.goto('/users')
  await page.getByRole('button', { name: 'Merge Linus Torvalds' }).click()
  const picker = page.getByRole('dialog', { name: 'Merge Linus Torvalds' })
  await picker.getByRole('radio', { name: /Grace Hopper/ }).check()
  await picker.getByRole('button', { name: 'Preview merge into Grace Hopper' }).click()
  const dialog = page.getByRole('dialog', { name: 'Merge users' })
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(dialog.locator('[data-refusal-hint]')).toContainText('Nothing was merged')
  expect(gov.users.find((u) => u.id === people.linus().id)?.merged_into).toBeNull()
})
