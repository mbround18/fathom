/**
 * Which workspace a page acts on is always on screen. Every workspace page names it first in its
 * header (`data-workspace-mark`), a run names its own; instance-wide pages (Teams, Users,
 * Settings) carry no `ws` and no mark, and the switcher reads as not applying there. A link that
 * opens another workspace than the stored one says so under the top bar, with the way back.
 * Against the fake backend.
 */
import type { Page } from '@playwright/test'

import { expect, fixtures, test, type FakeBackend } from '../../support/fake-backend'
import { governance, type FakeGovernance } from '../../support/fake-governance'
import { FakeRuns, runInfo } from '../../support/fake-runs'

function owner(backend: FakeBackend, slugs: [string, string][] = [['payments', 'Payments'], ['ops', 'Ops']]): FakeGovernance {
  backend.me = fixtures.me({ instance_role: 'owner', verification: fixtures.verification({ verified: true }) })
  return governance(backend, (g) => {
    for (const [slug, name] of slugs) g.workspace(slug, name)
  })
}

const switcher = (page: Page) => page.getByTestId('workspace-switcher')
const mark = (page: Page) => page.locator('[data-workspace-mark]')
const notice = (page: Page) => page.locator('[data-notice="workspace-switch"]')

test('every workspace page names its workspace in the header', async ({ page, backend }) => {
  owner(backend)
  for (const path of ['/runs', '/reviews', '/bindings', '/repository', '/receivers', '/inventory', '/hosts']) {
    await page.goto(`${path}?ws=payments`)
    await expect(mark(page), path).toHaveAttribute('data-workspace-mark', 'payments')
    await expect(mark(page), path).toContainText('Payments')
    await expect(switcher(page), path).toHaveAttribute('data-page-scope', 'workspace')
  }
})

test('instance-wide pages drop ws and name no workspace', async ({ page, backend }) => {
  owner(backend)
  await page.goto('/hosts?ws=payments')
  await expect(mark(page)).toHaveAttribute('data-workspace-mark', 'payments')
  for (const [path, url] of [
    ['/teams?ws=payments', /\/teams$/],
    ['/users?ws=payments', /\/users$/],
    ['/settings/system?ws=payments', /\/settings\/system$/],
  ] as const) {
    await page.goto(path)
    await expect(page, path).toHaveURL(url)
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(mark(page), path).toHaveCount(0)
    await expect(switcher(page), path).toHaveAttribute('data-page-scope', 'instance')
  }
  // The stored choice is untouched: back on a workspace page, it is still Payments.
  await page.getByRole('navigation').getByRole('link', { name: 'Hosts' }).click()
  await expect(page).toHaveURL(/\/hosts\?ws=payments$/)
  await expect(mark(page)).toHaveAttribute('data-workspace-mark', 'payments')
})

test('a link into another workspace says so, and Back returns to the one before', async ({ page, backend }) => {
  owner(backend)
  await page.goto('/hosts?ws=ops')
  await expect(notice(page)).toHaveCount(0)

  // A pasted or followed link with another ws.
  await page.goto('/bindings?ws=payments')
  await expect(notice(page)).toContainText('Switched to Payments.')
  await expect(switcher(page)).toHaveAttribute('data-switched', 'true')
  await expect(mark(page)).toHaveAttribute('data-workspace-mark', 'payments')
  await notice(page).getByRole('button', { name: 'Back to Ops' }).click()
  await expect(page).toHaveURL(/\/bindings\?ws=ops$/)
  await expect(mark(page)).toHaveAttribute('data-workspace-mark', 'ops')
  await expect(notice(page)).toHaveCount(0)

  // Dismissed, it stays on the new workspace; it also goes when the person moves on.
  await page.goto('/bindings?ws=payments')
  await notice(page).getByRole('button', { name: 'Dismiss' }).click()
  await expect(notice(page)).toHaveCount(0)
  await expect(mark(page)).toHaveAttribute('data-workspace-mark', 'payments')
  await page.goto('/hosts?ws=ops')
  await expect(notice(page)).toBeVisible()
  await page.getByRole('navigation').getByRole('link', { name: 'Runs' }).click()
  await expect(page).toHaveURL(/\/runs\?ws=ops$/)
  await expect(notice(page)).toHaveCount(0)
})

test('a run names its own workspace, whichever is current', async ({ page, backend }) => {
  const g = owner(backend)
  const payments = g.workspaces.find((w) => w.slug === 'payments')
  const runs = new FakeRuns(backend)
  runs.add(runInfo({ id: 'run-0001', workspace: payments?.id ?? '' }))
  await page.goto('/hosts?ws=ops')
  await page.goto('/runs/run-0001')
  await expect(mark(page)).toHaveAttribute('data-workspace-mark', 'payments')
})

test('with one workspace the header still names it', async ({ page, backend }) => {
  owner(backend, [['ops', 'Ops']])
  await page.goto('/runs')
  await expect(page).toHaveURL(/\/runs\?ws=ops$/)
  await expect(mark(page)).toHaveAttribute('data-workspace-mark', 'ops')
})

test('with no workspace a page asks for one and names none', async ({ page, backend }) => {
  owner(backend, [])
  await page.goto('/hosts')
  await expect(page).toHaveURL(/\/hosts$/)
  await expect(page.locator('[data-empty-page="workspace-picker"]')).toContainText('Create a workspace')
  await expect(mark(page)).toHaveCount(0)
  await expect(switcher(page)).toContainText('No workspace')
})

test.describe('at 360 px', () => {
  test.use({ viewport: { width: 360, height: 800 } })

  test('the switch notice and the header mark fit a phone', async ({ page, backend }) => {
    owner(backend, [['payments', 'Payments and settlements'], ['ops', 'Operations']])
    await page.goto('/hosts?ws=ops')
    await expect(mark(page)).toHaveAttribute('data-workspace-mark', 'ops')
    await page.goto('/bindings?ws=payments')
    await expect(notice(page).getByRole('button', { name: 'Back to Operations' })).toBeVisible()
    await expect(mark(page)).toBeVisible()
    const [scroll, client] = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth])
    expect(scroll).toBeLessThanOrEqual(client)
    for (const el of [notice(page), mark(page)]) {
      const box = await el.boundingBox()
      expect(box && box.x >= 0 && box.x + box.width <= 360).toBe(true)
    }
  })
})
