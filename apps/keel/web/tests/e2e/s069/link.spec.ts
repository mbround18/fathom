/**
 * Spec 069 US3: adding a sign-in method. The confirmed preview sends the browser to the
 * provider's link URL; the provider round trip is collapsed here into a redirect back to
 * `/account/sign-in?link=<outcome>`, as the server's callback does.
 */
import { expect, fixtures, test } from '../../support/fake-backend'
import { identities, methods } from '../../support/fake-identities'

const verified = fixtures.verification({ verified: true, enrolled: true, at: '2026-10-27T11:59:00Z' })

test('adds a Discord account: preview, step-up, the provider, then the banner names it', async ({ page, backend }) => {
  backend.me = fixtures.me({ verification: verified })
  const f = identities(backend)
  const left: string[] = []
  await page.route('**/auth/link/**', async (route) => {
    left.push(new URL(route.request().url()).pathname)
    f.items = [...f.items, methods.discord({ linked_at: '2026-10-27T12:01:00Z' })]
    await route.fulfill({ status: 302, headers: { location: '/account/sign-in?link=linked' } })
  })

  await page.goto('/account/sign-in')
  await page.getByRole('button', { name: 'Add a sign-in method' }).click()
  await page.getByRole('menuitem', { name: 'Discord' }).click()
  expect((await backend.waitForCmd('PreviewIdentityLink')).data).toEqual({ provider: 'discord' })
  const dialog = page.getByRole('dialog', { name: 'Add Discord sign-in' })
  await expect(dialog.locator('[data-step-up]')).toBeVisible()
  await dialog.getByRole('button', { name: 'Confirm' }).click()

  await expect(page.locator('[data-link-banner="ok"]')).toHaveText(/Discord account ada#1815 added\. You can sign in with it now\./)
  expect(left).toEqual(['/auth/link/fake-ticket'])
  await expect(page).toHaveURL(/\/account\/sign-in$/)
  await expect(page.locator('[data-identity="ident-discord"]')).toBeVisible()

  await page.reload()
  await expect(page.locator('[data-identity="ident-discord"]')).toBeVisible()
  await expect(page.locator('[data-link-banner]')).toHaveCount(0)
})

const OUTCOMES = [
  { outcome: 'already_yours', tone: 'info', text: 'is already one of your sign-in methods' },
  { outcome: 'belongs_to_other_user', tone: 'warn', text: 'another' },
  { outcome: 'mapping_required', tone: 'warn', text: '' },
  { outcome: 'link_disabled', tone: 'warn', text: '' },
  { outcome: 'expired', tone: 'warn', text: '' },
] as const

for (const { outcome, tone, text } of OUTCOMES) {
  test(`?link=${outcome} shows a ${tone} banner, once`, async ({ page, backend }) => {
    backend.me = fixtures.me({ verification: verified })
    identities(backend)
    await page.goto(`/account/sign-in?link=${outcome}`)
    const banner = page.locator(`[data-link-banner="${tone}"]`)
    await expect(banner).toBeVisible()
    if (text) await expect(banner).toContainText(text)
    await expect(page).toHaveURL(/\/account\/sign-in$/)
    await banner.getByRole('button', { name: 'Dismiss' }).click()
    await expect(page.locator('[data-link-banner]')).toHaveCount(0)
  })
}

test('an unknown ?link= value shows nothing', async ({ page, backend }) => {
  backend.me = fixtures.me({ verification: verified })
  identities(backend)
  await page.goto('/account/sign-in?link=nonsense')
  await expect(page.locator('[data-identity]')).toHaveCount(1)
  await expect(page.locator('[data-link-banner]')).toHaveCount(0)
})

test('without a passkey: adding is off and the page points to Passkeys', async ({ page, backend }) => {
  backend.me = fixtures.me({ verification: fixtures.verification({ verified: false, enrolled: false }) })
  identities(backend)
  await page.goto('/account/sign-in')
  await expect(page.getByRole('button', { name: 'Add a sign-in method' })).toBeDisabled()
  const notice = page.locator('[data-notice="passkey-first"]')
  await expect(notice).toContainText('Add a passkey first')
  await notice.getByRole('link', { name: 'Go to Passkeys' }).click()
  await expect(page).toHaveURL(/\/account\/passkeys$/)
})

test('a no_passkey refusal is explained in the dialog', async ({ page, backend }) => {
  backend.me = fixtures.me({ verification: verified })
  identities(backend, null, (f) => f.deny.set('PreviewIdentityLink', 'no_passkey'))
  await page.goto('/account/sign-in')
  await page.getByRole('button', { name: 'Add a sign-in method' }).click()
  await page.getByRole('menuitem', { name: 'GitHub' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add GitHub sign-in' })
  await expect(dialog.locator('[data-refusal-hint]')).toContainText('Add a passkey first')
})
