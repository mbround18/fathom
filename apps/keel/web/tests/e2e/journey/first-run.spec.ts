/**
 * A new owner's first run, end to end through the UI: create a workspace, set up its repository,
 * create a receiver, add a host, start a job and converge the host, landing on each run.
 *
 * Unlike the per-page specs, nothing is seeded but the signed-in owner. Every step is reached the
 * way a person would reach it (navigation, buttons, links); only the first load is a `goto`. The
 * fakes stand in for what happens off screen: the repository's first sync finishing
 * (`BindingSynced`) and the runner enrolling with its token (`hosts.connect`).
 */
import type { Page } from '@playwright/test'

import { expect, fixtures, test } from '../../support/fake-backend'
import { catalog } from '../../support/fake-catalog'
import { FakeConverge } from '../../support/fake-converge'
import { FakeForge } from '../../support/fake-forge'
import { governance } from '../../support/fake-governance'
import { FakeHosts } from '../../support/fake-hosts'
import { HEAD } from '../../support/fake-repos'
import { FakeRuns } from '../../support/fake-runs'
import { FakeRuns068 } from '../../support/fake-runs-068'
import { workspaceRepo } from '../../support/fake-workspace-repo'

const URL = 'https://git.example.com/ops/ansible.git'

const WIDTHS = [
  { name: 'phone', width: 360, height: 800 },
  { name: 'desktop', width: 1280, height: 900 },
] as const

/** Goes to `label` in the sections navigation (a scrolling strip on a phone). */
async function nav(page: Page, label: string): Promise<void> {
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: label }).click()
  await expect(page.getByRole('heading', { level: 1, name: label })).toBeVisible()
}

/** Confirms the open change dialog titled `title` and closes it. */
async function confirm(page: Page, title: string): Promise<void> {
  const dialog = page.getByRole('dialog', { name: title })
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(dialog).toHaveAttribute('data-change-dialog', 'done')
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(dialog).toBeHidden()
}

for (const size of WIDTHS) {
  test.describe(size.name, () => {
    test.use({ viewport: { width: size.width, height: size.height } })

    test('a new owner goes from nothing to a converged host', async ({ page, backend }) => {
      backend.me = fixtures.me({
        instance_role: 'owner',
        verification: fixtures.verification({ verified: true, enrolled: true, at: '2026-10-27T11:59:00Z' }),
      })
      // FakeRuns installs `Confirm` outright; the others chain in front of it.
      const runs = new FakeRuns(backend)
      const g = governance(backend)
      const forge = new FakeForge(workspaceRepo(backend, g))
      const cat = catalog(backend, g, forge)
      const hosts = new FakeHosts(backend)
      new FakeRuns068(backend, runs)

      // 1. No workspace: the first page sends the owner to create one.
      await page.goto('/')
      const none = page.locator('[data-empty-page="workspace-picker"]')
      await none.getByRole('link', { name: 'Create a workspace', exact: true }).click()
      await expect(page.getByRole('heading', { level: 1, name: 'Teams' })).toBeVisible()
      await page.getByRole('button', { name: 'Create a workspace' }).click()
      const wsForm = page.getByRole('form', { name: 'Create workspace' })
      await wsForm.getByLabel('Name').fill('Ops')
      // Preview is in the dialog's footer, outside the form.
      await page.getByRole('dialog', { name: 'Create workspace' }).getByRole('button', { name: 'Preview' }).click()
      await confirm(page, 'New workspace')
      const ws = g.workspaces[0]
      if (!ws) throw new Error('no workspace was created')
      // Teams is instance-wide, so its address carries no ?ws=; the new workspace is current.
      await expect(page.locator('[data-current-workspace]')).toHaveAttribute('data-current-workspace', 'ops')

      // 2. Repository: with nothing set up, an owner gets the form right on the page.
      await nav(page, 'Repository')
      const form = page.getByRole('form', { name: 'Set up repository' })
      await form.getByLabel('Repository URL').fill(URL)
      await form.getByRole('button', { name: 'Preview repository' }).click()
      await confirm(page, 'Set up repository')
      expect(ws.primary_binding).not.toBeNull()
      await expect(page.locator('[data-repository-url]')).toHaveText(URL)
      // The server's first sync finishes; the catalog follows without a reload.
      cat.synced(ws)
      backend.push({
        type: 'BindingSynced',
        data: { binding: ws.primary_binding ?? '', commit: HEAD, jobs_changed: true, inventories_changed: true },
      })

      // 3. A receiver, so pushes sync the repository.
      await nav(page, 'Receivers')
      await page.getByRole('button', { name: 'Create a receiver' }).click()
      const receiver = page.getByRole('form', { name: 'New receiver' })
      await receiver.getByLabel('Name').fill('forge-main')
      await receiver.getByRole('button', { name: 'Preview receiver' }).click()
      await confirm(page, 'New receiver')
      const secret = page.getByRole('region', { name: 'Receiver secret' })
      await secret.getByRole('button', { name: 'I have copied it' }).click()
      await expect(secret).toBeHidden()
      const item = page.getByRole('listitem', { name: 'Receiver forge-main' })
      await item.getByLabel('Bind to').selectOption({ label: `${URL} @ main` })
      await item.getByRole('button', { name: 'Bind', exact: true }).click()
      await confirm(page, 'Bind forge-main')
      await expect(item.getByRole('list', { name: 'Bound bindings' })).toContainText(URL)

      // 4. A host: added to the inventory with its token, then its runner enrolls.
      await nav(page, 'Hosts')
      await page.getByTestId('add-host').first().click()
      const add = page.getByRole('dialog', { name: 'Add host' })
      await add.getByLabel('Inventory name').fill('web-1')
      await add.getByRole('button', { name: 'Review' }).click()
      await confirm(page, 'Add host web-1')
      const added = page.getByRole('dialog', { name: 'Host added' })
      await expect(added.locator('[data-copy-block="enroll-snippet"]')).toContainText('keel-enroll-web-1')
      await added.getByRole('button', { name: 'Done' }).click()
      hosts.connect('web-1', ws.id)
      await expect(page.getByRole('button', { name: 'Show web-1' })).toBeVisible()

      // 5. Start a job from the repository and land on its run.
      await nav(page, 'Repository')
      await page.getByRole('tab', { name: 'Jobs' }).click()
      await page.getByRole('button', { name: 'debian', exact: true }).click()
      await page.getByRole('button', { name: 'Run', exact: true }).click()
      await page.getByRole('dialog', { name: 'Run debian' }).getByRole('button', { name: 'Review run' }).click()
      await page.getByRole('dialog', { name: 'Run debian' }).getByRole('button', { name: 'Confirm' }).click()
      await expect(page).toHaveURL(/\/runs\/run-start-\d+(\?|$)/)

      // 6. Converge the host from its panel and land on the converge.
      const converge = new FakeConverge(backend, runs, hosts, ws.id)
      await nav(page, 'Hosts')
      await page.getByRole('button', { name: 'Show web-1' }).click()
      const panel = page.getByRole('region', { name: 'Host web-1' })
      await panel.getByRole('button', { name: 'Run profiles…' }).click()
      const preview = page.getByRole('dialog', { name: 'Run profiles' })
      await preview.locator('[data-converge-confirm]').click()
      await expect(page).toHaveURL(/\/runs\/conv-/)
      await expect(page.getByRole('heading', { level: 1, name: 'Converge' })).toBeVisible()
      expect(converge.previewed).toHaveLength(1)
    })
  })
}
