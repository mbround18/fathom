/**
 * Guard: no unexplained dead ends. A button that is off because something is missing (no primary
 * repository, no hosts, no zone, no credential, no selection) must say why, in visible text the
 * button names with `aria-describedby`. This visits the main pages in empty and partial states, as
 * an owner, an operator and a viewer, and fails on any visible disabled button without a
 * description.
 */
import type { Page } from '@playwright/test'

import { expect, test, type FakeBackend } from '../../support/fake-backend'
import { hostInfo } from '../../support/fake-hosts'
import { FakeReviews } from '../../support/fake-reviews'
import { FakeRuns } from '../../support/fake-runs'
import { setUp, type Options } from '../s066/repo-setup'

const PAGES = [
  '/runs',
  '/reviews',
  '/bindings',
  '/repository',
  '/repository?tab=jobs',
  '/repository?tab=inventory',
  '/repository?tab=source',
  '/receivers',
  '/inventory',
  '/hosts',
  '/teams',
  '/users',
  '/settings',
] as const

const STATES: { name: string; options: Options; hosts: boolean }[] = [
  { name: 'an empty workspace', options: { bound: false }, hosts: false },
  { name: 'a repository and no hosts', options: { bound: true, synced: true }, hosts: false },
  { name: 'a repository and a host', options: { bound: true, synced: true }, hosts: true },
]

const ROLES = ['owner', 'operator', 'viewer'] as const

function seed(backend: FakeBackend, role: (typeof ROLES)[number], state: (typeof STATES)[number]): void {
  const repo = setUp(backend, { ...state.options, role })
  if (state.hosts) {
    repo.hosts.hosts = [
      hostInfo({ id: 'host-web-1', workspace: repo.ops.id, inventory_name: 'web-1', state: 'online', profiles: ['debian'] }),
    ]
  }
  new FakeRuns(backend)
  new FakeReviews(backend).reviews = []
}

/** Visible disabled buttons whose `aria-describedby` names no element with text. */
async function unexplained(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const buttons = [...document.querySelectorAll<HTMLElement>('button, [role="button"], input[type="submit"]')]
    return buttons
      .filter((b) => (b as HTMLButtonElement).disabled || b.getAttribute('aria-disabled') === 'true')
      .filter((b) => b.getClientRects().length > 0 && getComputedStyle(b).visibility !== 'hidden')
      .filter((b) => {
        if ((b.getAttribute('aria-description') ?? '').trim() !== '') return false
        const ids = (b.getAttribute('aria-describedby') ?? '').split(/\s+/).filter((id) => id !== '')
        return !ids.some((id) => (document.getElementById(id)?.textContent ?? '').trim() !== '')
      })
      .map((b) => (b.getAttribute('aria-label') ?? b.textContent).trim() || b.outerHTML.slice(0, 80))
  })
}

for (const state of STATES) {
  for (const role of ROLES) {
    test.describe(`${role}, ${state.name}`, () => {
      test.beforeEach(({ backend }) => {
        seed(backend, role, state)
      })

      for (const path of PAGES) {
        test(`${path}: every disabled button says why`, async ({ page }) => {
          await page.goto(path)
          await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible()
          // Wait for lists to load: a disabled control while loading is not a dead end.
          await expect(page.getByText(/^Loading/)).toHaveCount(0)
          expect(await unexplained(page), `unexplained disabled buttons on ${path}`).toEqual([])
        })
      }
    })
  }
}
