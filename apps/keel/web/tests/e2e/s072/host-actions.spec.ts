/**
 * Spec 072: running a choice of a host's profiles, Upgrade on a host and a selection, the start
 * dialog's hosts, and the sync line, at 360 px and 1280 px against the fake backend.
 */
import type { Page } from '@playwright/test'

import { expect, test, type FakeBackend } from '../../support/fake-backend'
import { hostInfo } from '../../support/fake-hosts'
import { converging, press, WIDTHS } from '../s068/setup'
import { openStart, running, type Runs068 } from '../s068/runs-setup'

/** alpha and bravo take the `upgrade` job (profile debian); charlie doesn't. */
function upgradable(backend: FakeBackend, role: 'operator' | 'viewer' = 'operator'): Runs068 {
  const c = running(backend, { role })
  const ws = c.ops.id
  c.hosts.hosts = [
    hostInfo({ id: 'host-alpha', workspace: ws, inventory_name: 'alpha', state: 'online', profiles: ['base', 'debian'] }),
    hostInfo({ id: 'host-bravo', workspace: ws, inventory_name: 'bravo', state: 'offline', profiles: ['debian'] }),
    hostInfo({ id: 'host-charlie', workspace: ws, inventory_name: 'charlie', state: 'online', profiles: ['base'] }),
  ]
  return c
}

async function fits(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
}

for (const size of WIDTHS) {
  test.describe(size.name, () => {
    test.use({ viewport: { width: size.width, height: size.height } })

    test('one profile of two runs, and only its plan can be confirmed', async ({ page, backend }) => {
      const { converge } = converging(backend)
      await page.goto('/hosts')
      await press(page, page.getByRole('checkbox', { name: 'Select alpha' }), 'Space')
      await press(page, page.getByRole('checkbox', { name: 'Select charlie' }), 'Space')
      await press(page, page.locator('[data-converge-selected]'))
      const dialog = page.getByRole('dialog', { name: 'Run profiles' })
      await expect(dialog).toHaveAttribute('data-converge-preview', 'plan')

      await press(page, dialog.getByRole('checkbox', { name: 'base' }), 'Space')
      await expect(dialog.locator('[data-converge-confirm]')).toContainText('Run profiles on 1 host')
      // charlie has only the profile left out.
      await expect(dialog).toContainText('nothing to run from the chosen profiles')
      await expect(dialog.getByRole('checkbox', { name: 'keel-node' })).toBeDisabled()
      expect(converge.previewed.at(-1)).toMatchObject({ profiles: ['keel-node'] })
      await fits(page)

      await press(page, dialog.locator('[data-converge-confirm]'))
      await expect(page).toHaveURL(/\/runs\/conv-/)
      await expect(page.locator('[data-only-profiles]')).toHaveText('Only profile keel-node.')
    })

    test('Upgrade on a selection starts the upgrade job on those hosts, naming the one left out', async ({ page, backend }) => {
      upgradable(backend)
      await page.goto('/hosts')
      for (const h of ['alpha', 'bravo', 'charlie']) await press(page, page.getByRole('checkbox', { name: `Select ${h}` }), 'Space')
      await press(page, page.locator('[data-upgrade-hosts]'))
      const dialog = page.getByRole('dialog', { name: 'Run upgrade' })
      await expect(dialog.getByRole('radio', { name: 'Chosen hosts' })).toBeChecked()
      await expect(dialog.getByRole('checkbox', { name: 'alpha' })).toBeChecked()
      await expect(dialog.getByRole('checkbox', { name: 'bravo' })).toBeChecked()
      await expect(dialog.locator('[data-left-out]')).toContainText('charlie')
      await fits(page)
      await press(page, dialog.locator('button[type="submit"]'))
      expect(await backend.waitForCmd('PreviewRunStart')).toMatchObject({ data: { job: 'job-upgrade', limit: 'alpha,bravo' } })
    })

    test('Upgrade in a host’s panel chooses that host; a host the job doesn’t cover has none', async ({ page, backend }) => {
      upgradable(backend)
      await page.goto('/hosts?host=host-charlie')
      await expect(page.locator('[data-converge-host]')).toBeVisible()
      await expect(page.locator('[data-upgrade-hosts]')).toHaveCount(0)
      await page.goto('/hosts?host=host-alpha')
      await press(page, page.locator('[data-upgrade-hosts]'))
      const dialog = page.getByRole('dialog', { name: 'Run upgrade' })
      await expect(dialog.getByRole('checkbox', { name: 'alpha' })).toBeChecked()
      await expect(dialog.getByRole('checkbox', { name: 'bravo' })).not.toBeChecked()
    })

    test('a run from Jobs covers all hosts unless some are chosen; none chosen never becomes all', async ({ page, backend }) => {
      upgradable(backend)
      const dialog = await openStart(page, 'upgrade')
      await expect(dialog.getByRole('radio', { name: 'All hosts the job covers (2)' })).toBeChecked()
      const start = dialog.locator('button[type="submit"]')
      await expect(start).toBeEnabled()
      await dialog.getByRole('radio', { name: 'Chosen hosts' }).check()
      await expect(start).toBeDisabled()
      await expect(dialog.locator('[data-hosts-problem]')).toHaveText('Choose at least one host.')
      await press(page, dialog.getByRole('checkbox', { name: 'bravo' }), 'Space')
      await press(page, start)
      expect(await backend.waitForCmd('PreviewRunStart')).toMatchObject({ data: { limit: 'bravo' } })
    })

    test('Sync now sits with the last sync on Hosts and Jobs', async ({ page, backend }) => {
      upgradable(backend)
      await page.goto('/hosts')
      await expect(page.locator('[data-sync-line]')).toContainText('Repository synced')
      await press(page, page.locator('[data-sync-now]'))
      expect(await backend.waitForCmd('SyncBinding')).toMatchObject({ data: { binding: 'binding-ops' } })
      await expect(page.locator('[data-sync-line]')).toContainText('Repository synced')
      await page.goto('/repository?tab=jobs')
      await expect(page.locator('[data-sync-line]')).toContainText('Repository synced')
      await expect(page.locator('[data-sync-now]')).toBeVisible()
    })
  })
}

test('a viewer sees the last sync, and no Sync now or Upgrade', async ({ page, backend }) => {
  upgradable(backend, 'viewer')
  await page.goto('/hosts?host=host-alpha')
  await expect(page.locator('[data-sync-line]')).toContainText('Repository synced')
  await expect(page.getByRole('region', { name: 'Profile runs' })).toBeVisible()
  await expect(page.locator('[data-sync-now]')).toHaveCount(0)
  await expect(page.locator('[data-upgrade-hosts]')).toHaveCount(0)
})
