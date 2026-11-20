/**
 * Spec 070 US2 and US3 (T029, T038): pre-approved join tokens, against the fake backend.
 *
 * - A workspace admin creates one under the full warning: names prefill their profiles from the
 *   repository's groups, the lifetime stays within 1 to 168 hours, and the token is shown once.
 * - The list shows each name's state; a claimed name shows its key, where it came from and when,
 *   and links to the host, which says it was pre-approved.
 * - Retiring asks for a passkey when the check has lapsed.
 * - A request that came with a pre-approved token but was not let in says why and opens the token.
 * - An operator sees the tokens but cannot create or retire one.
 */
import { expect, fixtures, test } from '../../support/fake-backend'
import { hostInfo, joinRequest, RISK } from '../../support/fake-hosts'
import { virtualAuthenticator } from '../../support/webauthn'
import { registerPasskey } from '../s061/support'
import { workspace } from './support'

const WARNING =
  'Anyone holding this token can enrol a machine under a listed name before the real host does, and no one checks its key first.'

test('an admin creates a token under the warning, and sees it once', async ({ page, backend }) => {
  const { join } = workspace(backend)
  join.suggestions = { 'web-5': ['base', 'web'] }
  await page.goto('/hosts?tab=enrollment')
  await page.getByRole('button', { name: 'Create pre-approved token' }).click()

  const create = page.getByRole('dialog', { name: 'Create a pre-approved token' })
  await expect(create.locator('[data-preapproved-warning]')).toHaveText(WARNING)
  await create.getByRole('textbox', { name: 'Host names' }).fill('web-5\nweb-6, web-5')
  await expect(create.getByRole('textbox', { name: 'Profiles for web-5' })).toHaveValue('base, web')
  await expect(create.getByRole('textbox', { name: 'Profiles for web-6' })).toHaveValue('base')
  await expect(create).toContainText('Listed once: web-5.')

  const hours = create.getByRole('spinbutton', { name: 'Lifetime (hours)' })
  await expect(hours).toHaveValue('24')
  await hours.fill('500')
  await hours.blur()
  await expect(hours).toHaveValue('168')
  await hours.fill('0')
  await hours.blur()
  await expect(hours).toHaveValue('1')
  await hours.fill('48')
  await create.getByRole('button', { name: 'Preview' }).click()

  const change = page.getByRole('dialog', { name: 'Pre-approve 2 hosts' })
  await expect(change).toContainText(RISK)
  const sent = await backend.waitForCmd('PreviewJoinTokenPreapprove')
  expect(sent.data.expires_in_hours).toBe(48)
  expect(sent.data.names).toEqual([
    { name: 'web-5', profiles: ['base', 'web'] },
    { name: 'web-6', profiles: ['base'] },
  ])
  await change.getByRole('button', { name: 'Confirm' }).click()
  await change.getByRole('button', { name: 'Done' }).click()

  const secret = page.locator('[data-preapproved-secret]')
  await expect(secret).toBeVisible()
  await expect(secret.locator('[data-copy="preapproved-token"]')).toBeVisible()
  await expect(page.locator('[data-preapproved-token]')).toHaveCount(1)
  await expect(page.locator('[data-preapproved-name]')).toHaveCount(2)
  await secret.getByRole('button', { name: 'Done' }).click()
  await expect(secret).toBeHidden()
})

test('a claimed name shows its key and links to the host, which says it was pre-approved', async ({ page, backend }) => {
  const { hosts, join } = workspace(backend)
  join.seedToken()
  hosts.hosts = [hostInfo({ id: 'host-pre-1', inventory_name: 'web-1', preapproved_by: 'Ana' })]
  await page.goto('/hosts?tab=enrollment')

  const token = page.locator('[data-preapproved-token="pre-1"]')
  await expect(token).toContainText('1 of 2 names claimed')
  await expect(token.locator('[data-preapproved-name="web-2"]')).toHaveAttribute('data-name-state', 'waiting')
  const claimed = token.locator('[data-preapproved-name="web-1"]')
  await expect(claimed).toHaveAttribute('data-name-state', 'claimed')
  await expect(claimed.locator('[data-claim-fingerprint]')).toHaveText('SHA256:claimedweb1key000000000000000000000000000')
  await expect(claimed.locator('[data-claim-source]')).toHaveText('192.0.2.21')
  await expect(claimed.locator('[data-claim-at] time')).toHaveAttribute('datetime', /^2026-11-19T09:00:00/)
  await expect(claimed).toContainText('db')

  await claimed.getByRole('button', { name: 'Show host web-1' }).click()
  await expect(page).not.toHaveURL(/tab=enrollment/)
  const panel = page.getByRole('region', { name: 'Host web-1' })
  await expect(panel.locator('[data-preapproved-by]')).toHaveText('pre-approved by Ana')
  await expect(page.getByRole('table').locator('[data-preapproved-by="Ana"]')).toBeVisible()
})

test('retiring asks for a passkey when the check has lapsed', async ({ page, backend }) => {
  await virtualAuthenticator(page)
  const { join } = workspace(backend)
  join.seedToken()
  await page.goto('/hosts?tab=enrollment')
  await registerPasskey(page)
  const verification = fixtures.verification({ enrolled: true, verified: false })
  backend.me = { ...(backend.me ?? fixtures.me()), verification }
  backend.push({ type: 'Verification', data: verification })

  await page.getByRole('button', { name: 'Retire pre-1' }).click()
  const change = page.getByRole('dialog', { name: 'Retire pre-approved token' })
  await expect(change).toContainText('1 unclaimed names can no longer join.')
  await change.getByRole('button', { name: 'Confirm' }).click()
  const stepUp = page.getByRole('dialog', { name: 'Verify it’s you' })
  await stepUp.getByRole('button', { name: 'Use passkey' }).click()
  expect((await backend.waitForCmd('Confirm')).data.step_up).toBeTruthy()
  await change.getByRole('button', { name: 'Done' }).click()

  await expect(page.locator('[data-preapproved-token="pre-1"]')).toHaveCount(0)
  await page.getByRole('checkbox', { name: 'Show retired' }).click()
  await expect(page.locator('[data-preapproved-token="pre-1"]')).toHaveAttribute('data-token-state', 'retired')
  await expect(page.locator('[data-preapproved-name="web-2"]')).toHaveAttribute('data-name-state', 'retired')
})

test('a request that missed its pre-approval says why and opens the token', async ({ page, backend }) => {
  const { join } = workspace(backend)
  join.seedToken()
  join.requests = [joinRequest({ id: 'jr-9', hostname: 'web-1-imposter', inventory_name: 'web-1', jti: 'pre-1', preapproval_miss: 'claimed' })]
  await page.goto('/hosts?tab=join')

  const badge = page.locator('[data-join-request="jr-9"] [data-preapproval-miss]')
  await expect(badge).toHaveText('Pre-approved token: Name already claimed by another key')
  await badge.click()
  await expect(page).toHaveURL(/tab=enrollment/)
  const token = page.locator('[data-preapproved-token="pre-1"]')
  await expect(token).toHaveAttribute('data-focused', 'true')
  await expect(token).toBeFocused()
})

test('an operator sees the tokens but cannot create or retire one', async ({ page, backend }) => {
  const { join } = workspace(backend, 'operator')
  join.seedToken()
  await page.goto('/hosts?tab=enrollment')
  await expect(page.locator('[data-preapproved-token="pre-1"]')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create pre-approved token' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Retire pre-1' })).toHaveCount(0)
})
