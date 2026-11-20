/**
 * The audit log (spec 055 T116), against ./support/fake-audit.ts.
 *
 * - A workspace member reads that workspace's log, newest first, as sentences; a host still there
 *   is a link that opens it, and bulk enrolment (spec 070 T040) reads plainly.
 * - Fifty at a time, "Show older" for the next, and the end said.
 * - A kind narrows it and stays in the address; a kind with nothing says so and clears.
 * - Owners and admins switch to every workspace, Keel's own entries included, each naming its
 *   workspace; a member is never offered it.
 * - On a phone nothing scrolls sideways.
 */
import { expect, fixtures, test, type FakeBackend } from '../../support/fake-backend'
import { FakeAudit } from '../../support/fake-audit'
import { FakeHosts, hostInfo } from '../../support/fake-hosts'
import { WORKSPACE } from '../../support/fake-repos'
import type { Me } from '../../../src/protocol/wire'

const OTHER = '01J00000000000000000000WS2'

function setup(backend: FakeBackend, instance_role: Me['instance_role'] = 'user'): FakeAudit {
  backend.me = fixtures.me({
    instance_role,
    grants: [{ workspace: WORKSPACE, workspace_slug: 'ops', role: 'ws_admin', profiles: [] }],
  })
  const ws = (id: string, slug: string, name: string) => ({
    id,
    slug,
    name,
    created: '2026-10-27T12:00:00Z',
    archived: false,
    projects: [],
    system: false,
    primary_binding: null,
  })
  // A member lists the workspaces they hold a grant in; an admin lists every one.
  const items = instance_role === 'user' ? [ws(WORKSPACE, 'ops', 'Ops')] : [ws(WORKSPACE, 'ops', 'Ops'), ws(OTHER, 'lab', 'Lab')]
  backend.on('ListWorkspaces', () => [{ type: 'Workspaces', data: { items } }])
  return new FakeAudit(backend)
}

const inOps = { workspace: WORKSPACE, workspace_name: 'Ops' }

test('a member reads the workspace log newest first, with links and bulk enrolment in words', async ({ page, backend }) => {
  const audit = setup(backend)
  const hosts = new FakeHosts(backend)
  hosts.hosts = [hostInfo({ id: 'host-1', inventory_name: 'edge-01' })]
  audit.add({ ...inOps, action: 'join_preapproved_token_issued', context: { names: ['edge-01', 'edge-02'] } })
  audit.add({ workspace: OTHER, workspace_name: 'Lab', action: 'host_revoked', names: { host: 'lab-9' } })
  audit.add({
    ...inOps,
    action: 'join_batch_accepted',
    context: { accepted: ['a', 'b', 'c'], skipped: [{ request: 'd', reason: 'not_pending' }] },
  })
  audit.add({
    ...inOps,
    action: 'join_preapproved_claimed',
    actor: 'system',
    actor_name: null,
    target: { host: 'host-1', join_request: 'jr-1' },
    context: { approved_by: 'u-grace' },
    names: { host: 'edge-01', approved_by: 'Grace Hopper' },
  })
  audit.add({ ...inOps, action: 'preview_host_revoke', decision: 'denied', reason: 'no_grant', actor_name: 'Bob' })

  await page.goto('/audit')
  await expect(page.getByRole('heading', { name: 'Audit', level: 1 })).toBeVisible()
  const log = page.getByRole('region', { name: 'Audit log' }).getByRole('listitem')
  await expect(log).toHaveCount(4)
  await expect(log.nth(0)).toContainText('refusedBob was refused preview host revoke (no grant)')
  await expect(log.nth(1)).toContainText('Keel enrolled edge-01 with a pre-approved token, approved by Grace Hopper')
  await expect(log.nth(2)).toContainText('Ada Lovelace accepted 3 join requests at once, skipping 1')
  await expect(log.nth(3)).toContainText('Ada Lovelace issued a pre-approved token for 2 hosts')
  await expect(page.getByText('lab-9')).toHaveCount(0)
  expect((await backend.waitForCmd('ListAudit')).data).toEqual({ workspace: WORKSPACE, actions: [], before: null, limit: 50 })
  // Only owners and admins choose the scope.
  await expect(page.getByRole('group', { name: 'Show entries from' })).toHaveCount(0)
  await expect(page.getByText('That is the whole log.')).toBeVisible()

  await log.nth(1).getByRole('link', { name: 'edge-01' }).click()
  await expect(page).toHaveURL(/\/hosts\?host=host-1&ws=ops$/)
  await expect(page.getByRole('region', { name: 'Host edge-01' })).toBeVisible()
})

test('fifty at a time, older on request, and the end said', async ({ page, backend }) => {
  const audit = setup(backend)
  for (let i = 1; i <= 60; i++) audit.add({ ...inOps, action: 'host_revoked', names: { host: `web-${String(i)}` } })

  await page.goto('/audit')
  const log = page.getByRole('region', { name: 'Audit log' }).getByRole('listitem')
  await expect(log).toHaveCount(50)
  await expect(log.first()).toContainText('revoked web-60')
  await expect(log.last()).toContainText('revoked web-11')
  await expect(page.getByText('That is the whole log.')).toHaveCount(0)

  await page.getByRole('button', { name: 'Show older' }).click()
  await expect(log).toHaveCount(60)
  await expect(log.last()).toContainText('revoked web-1')
  await expect(page.getByRole('button', { name: 'Show older' })).toHaveCount(0)
  await expect(page.getByText('That is the whole log.')).toBeVisible()
  const older = backend.received.filter((c) => c.type === 'ListAudit').at(-1)
  expect(older?.data).toMatchObject({ before: 11, limit: 50 })
})

test('a kind narrows the log and stays in the address', async ({ page, backend }) => {
  const audit = setup(backend)
  audit.add({ ...inOps, action: 'host_revoked', names: { host: 'web-1' } })
  audit.add({ ...inOps, action: 'join_batch_accepted', context: { accepted: ['a'], skipped: [] } })

  await page.goto('/audit')
  const log = page.getByRole('region', { name: 'Audit log' }).getByRole('listitem')
  await expect(log).toHaveCount(2)
  await page.getByLabel('Kind').selectOption('join_batch_accepted')
  await expect(page).toHaveURL(/\/audit\?kind=join_batch_accepted/)
  await expect(log).toHaveCount(1)
  await expect(log.first()).toHaveAttribute('data-audit-kind', 'join_batch_accepted')

  await page.getByLabel('Kind').selectOption('run_approved')
  await expect(page.getByText('No entries of this kind.')).toBeVisible()
  await page.getByRole('button', { name: /clear/i }).click()
  await expect(page).toHaveURL(/\/audit(\?ws=ops)?$/)
  await expect(log).toHaveCount(2)
})

test('an admin reads every workspace, Keel’s own entries included', async ({ page, backend }) => {
  const audit = setup(backend, 'admin')
  audit.add({ action: 'sign_in', actor_name: 'Grace Hopper', actor: 'user:u-grace' })
  audit.add({ workspace: OTHER, workspace_name: 'Lab', action: 'host_revoked', names: { host: 'lab-9' } })
  audit.add({ ...inOps, action: 'host_revoked', names: { host: 'web-1' } })

  await page.goto('/audit?ws=ops')
  const log = page.getByRole('region', { name: 'Audit log' }).getByRole('listitem')
  await expect(log).toHaveCount(1)
  const scope = page.getByRole('group', { name: 'Show entries from' })
  await expect(scope.getByRole('button', { name: 'Ops' })).toHaveAttribute('aria-pressed', 'true')

  await scope.getByRole('button', { name: 'All workspaces' }).click()
  await expect(page).toHaveURL(/scope=all/)
  await expect(log).toHaveCount(3)
  await expect(log.nth(0)).toContainText('Ada Lovelace revoked web-1 · Ops')
  await expect(log.nth(1)).toContainText('Ada Lovelace revoked lab-9 · Lab')
  await expect(log.nth(2)).toHaveText(/Grace Hopper signed in$/)
  const all = backend.received.filter((c) => c.type === 'ListAudit').at(-1)
  expect(all?.data).toMatchObject({ workspace: null })
})

test('a member asking for every workspace sees their own', async ({ page, backend }) => {
  const audit = setup(backend)
  audit.add({ ...inOps, action: 'host_revoked', names: { host: 'web-1' } })
  await page.goto('/audit?scope=all')
  await expect(page.getByRole('region', { name: 'Audit log' }).getByRole('listitem')).toHaveCount(1)
  expect((await backend.waitForCmd('ListAudit')).data.workspace).toBe(WORKSPACE)
})

test('an empty log points at the guide', async ({ page, backend }) => {
  setup(backend)
  await page.goto('/audit')
  await expect(page.getByText('Nothing recorded yet', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: /Learn more/ })).toHaveAttribute('href', /\/help\/audit/)
})

test('on a phone the log wraps instead of scrolling sideways', async ({ page, backend }) => {
  const audit = setup(backend, 'admin')
  audit.add({
    ...inOps,
    action: 'binding_created',
    target: { binding: 'b-1' },
    names: { binding: 'git@git.example.com:infrastructure/a-rather-long-repository-name.git @ main' },
  })
  await page.setViewportSize({ width: 375, height: 700 })
  await page.goto('/audit?ws=ops')
  await expect(page.getByRole('region', { name: 'Audit log' }).getByRole('listitem')).toHaveCount(1)
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(0)
})
