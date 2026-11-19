/**
 * Spec 069 US1 and US4: Account → Sign-in methods lists the person's methods, People shows each
 * user's providers, and a method that is not the last can be removed (fake backend:
 * tests/support/fake-identities.ts).
 *
 * The person verified a passkey recently, so step-up previews confirm without a ceremony.
 */
import type { Page } from '@playwright/test'

import { expect, fixtures, test } from '../../support/fake-backend'
import { governance, people } from '../../support/fake-governance'
import { identities, methods } from '../../support/fake-identities'

const verified = fixtures.verification({ verified: true, enrolled: true, at: '2026-10-27T11:59:00Z' })

test.beforeEach(({ backend }) => {
  backend.me = fixtures.me({ verification: verified })
})

const table = (page: Page) => page.getByRole('table', { name: 'Your sign-in methods' })

test('one method: listed from the account menu, with no Remove', async ({ page, backend }) => {
  identities(backend)
  await page.goto('/runs')
  await page.getByRole('button', { name: 'Account' }).click()
  await page.getByRole('menuitem', { name: 'Sign-in methods' }).click()
  await expect(page).toHaveURL(/\/account\/sign-in$/)
  await expect(page.getByRole('heading', { name: 'Sign-in methods', level: 1 })).toBeVisible()

  const row = table(page).locator('[data-identity="ident-github"]')
  await expect(row.locator('[data-field="provider"]')).toHaveText('GitHub')
  await expect(row.locator('[data-field="account"]')).toHaveText('ada-l')
  await expect(row).toContainText('ada@example.com')
  await expect(row.locator('[data-current]')).toBeVisible()
  await expect(row.locator('[data-only-way-in]')).toHaveText('This is your only way in')
  await expect(page.getByRole('button', { name: /^Remove/ })).toHaveCount(0)
})

test('an OIDC method under a role mapping says the provider sets the role', async ({ page, backend }) => {
  identities(backend, null, (f) => {
    f.items = [methods.github(), methods.oidc()]
  })
  await page.goto('/account/sign-in')
  await expect(table(page).locator('[data-identity="ident-oidc"] [data-sets-role]')).toHaveText(
    'Role set by your identity provider',
  )
  await expect(table(page).locator('[data-identity="ident-github"] [data-sets-role]')).toHaveCount(0)
})

test('People shows each user’s sign-in providers', async ({ page, backend }) => {
  backend.me = fixtures.me({ instance_role: 'owner', verification: verified })
  governance(backend, (g) => {
    g.users = [{ ...people.ada(), sign_in: ['github', 'oidc'] }, { ...people.grace(), sign_in: ['discord', 'discord'] }]
  })
  await page.goto('/users')
  await expect(page.locator('[data-user="Ada Lovelace"] [data-provider-chip]')).toHaveText(['GitHub', 'OIDC'])
  await expect(page.locator('[data-user="Grace Hopper"] [data-provider-chip]')).toHaveText(['Discord', 'Discord'])
})

test('removes one of two methods with step-up; the last one stays', async ({ page, backend }) => {
  const f = identities(backend, null, (x) => {
    x.items = [methods.github(), methods.discord()]
  })
  await page.goto('/account/sign-in')
  await page.getByRole('button', { name: 'Remove Discord ada#1815' }).click()
  expect((await backend.waitForCmd('PreviewIdentityRemove')).data).toEqual({ identity: 'ident-discord' })
  const dialog = page.getByRole('dialog', { name: 'Remove sign-in method' })
  await expect(dialog.locator('[data-summary]')).toHaveText('Remove the sign-in method Discord ada#1815')
  await expect(dialog.locator('[data-step-up]')).toBeVisible()
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(dialog).toHaveAttribute('data-change-dialog', 'done')
  await dialog.getByRole('button', { name: 'Done' }).click()

  await expect(table(page).locator('[data-identity]')).toHaveCount(1)
  await expect(table(page).locator('[data-only-way-in]')).toBeVisible()
  expect(f.items.map((i) => i.id)).toEqual(['ident-github'])
})

test('a last_method refusal is explained', async ({ page, backend }) => {
  identities(backend, null, (x) => {
    x.items = [methods.github(), methods.discord()]
    x.deny.set('PreviewIdentityRemove', 'last_method')
  })
  await page.goto('/account/sign-in')
  await page.getByRole('button', { name: 'Remove GitHub ada-l' }).click()
  const dialog = page.getByRole('dialog', { name: 'Remove sign-in method' })
  await expect(dialog.locator('[data-refusal-hint]')).toContainText('This is your only way in')
  await expect(dialog.getByRole('alert')).toContainText('last_method')
})

test('fits a phone screen as stacked cards', async ({ page, backend }) => {
  identities(backend, null, (x) => {
    x.items = [methods.github(), methods.discord(), methods.oidc()]
  })
  await page.setViewportSize({ width: 360, height: 720 })
  await page.goto('/account/sign-in')
  const cards = page.getByRole('list', { name: 'Your sign-in methods' })
  await expect(cards.locator('[data-identity]')).toHaveCount(3)
  await expect(page.getByRole('button', { name: 'Remove Discord ada#1815' })).toBeVisible()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(0)
})
