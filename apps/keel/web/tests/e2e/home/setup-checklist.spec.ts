/**
 * The setup checklist on the empty Runs page (where Keel lands): what's left before the first
 * run, each step with the one place it's done, and nothing once the workspace has runs. Against
 * the fake backend.
 */
import type { WorkspaceInfo } from '../../../src/protocol/wire'
import { expect, test, type FakeBackend } from '../../support/fake-backend'
import { hostInfo } from '../../support/fake-hosts'
import { NOW } from '../../support/fake-repos'
import { FakeRuns, runInfo } from '../../support/fake-runs'
import { setUp, URL, type Options } from '../s066/repo-setup'

const checklist = '[data-setup-checklist]'
const step = (key: string) => `[data-setup-step="${key}"]`

function workspace(backend: FakeBackend, o: Options & { host?: boolean; receiver?: boolean } = {}) {
  const r = setUp(backend, o)
  const runs = new FakeRuns(backend)
  if (o.host) r.hosts.hosts.push(hostInfo({ workspace: r.ops.id, state: 'online' }))
  if (o.receiver) addReceiver(backend, r.ops)
  return { ...r, runs }
}

function addReceiver(backend: FakeBackend, ws: WorkspaceInfo): void {
  backend.repos.receivers.push({
    id: 'receiver-1',
    workspace: ws.id,
    name: 'forgejo',
    provider: 'forgejo',
    status: 'active',
    url: 'https://keel.example.com/hooks/receiver-1',
    previous_expires_at: null,
    bindings: [ws.primary_binding ?? ''],
    created_at: NOW,
    rotated_at: null,
  })
}

test('an empty workspace shows the checklist, with the repository as the one next step', async ({ page, backend }) => {
  workspace(backend, { bound: false })
  await page.goto('/')
  await expect(page).toHaveURL(/\/runs$/)
  const box = page.locator(checklist)
  await expect(box.getByRole('heading', { name: 'Set up this workspace' })).toBeVisible()
  await expect(box.locator('[data-setup-progress]')).toHaveText('0 of 5 done')
  await expect(box.locator('[data-setup-step]')).toHaveCount(5)
  await expect(box.locator('[data-setup-next]')).toHaveCount(1)
  await expect(box.locator(step('repository'))).toHaveAttribute('data-setup-next', '')
  // The steps that need the repository wait for it; a host can come first.
  await expect(box.locator(step('sync'))).toHaveAttribute('data-state', 'blocked')
  await expect(box.locator(step('run'))).toHaveAttribute('data-state', 'blocked')
  await expect(box.locator(step('host')).getByRole('link', { name: 'Add a host' })).toHaveAttribute('href', '/hosts')
  // The plain "No runs yet" empty state is not shown as well.
  await expect(page.locator('[data-empty-page="runs"]')).toHaveCount(0)

  await box.locator(step('repository')).getByRole('link', { name: 'Set up the repository' }).click()
  await expect(page).toHaveURL(/\/repository\?tab=source/)
  await expect(page.getByRole('heading', { name: 'Primary repository' })).toBeVisible()
})

test('finished steps say what Keel found, and the next step is the first unfinished one', async ({ page, backend }) => {
  workspace(backend, { host: true })
  await page.goto('/runs')
  const box = page.locator(checklist)
  await expect(box.locator('[data-setup-progress]')).toHaveText('3 of 5 done')
  await expect(box.locator(step('repository'))).toHaveAttribute('data-state', 'done')
  await expect(box.locator(step('repository')).locator('[data-setup-found]')).toHaveText(`${URL} on main`)
  await expect(box.locator(step('sync')).locator('[data-setup-found]')).toContainText('7 playbooks')
  await expect(box.locator(step('host')).locator('[data-setup-found]')).toHaveText('1 host')
  // The receiver is optional: it doesn't hold up the first run.
  await expect(box.locator(step('receiver'))).toHaveAttribute('data-state', 'todo')
  await expect(box.locator(step('receiver'))).toContainText('every 5 minutes')
  await expect(box.locator(step('run'))).toHaveAttribute('data-setup-next', '')
  await box.locator(step('run')).getByRole('link', { name: 'Start a run' }).click()
  await expect(page).toHaveURL(/\/repository\?tab=jobs/)
})

test('a sync that failed is stuck, in words, and points at the source', async ({ page, backend }) => {
  workspace(backend, { synced: false })
  const b = backend.repos.bindings[0]
  if (b) b.last_sync_error = 'branch_not_found'
  await page.goto('/runs')
  const sync = page.locator(checklist).locator(step('sync'))
  await expect(sync).toHaveAttribute('data-state', 'stuck')
  await expect(sync).toContainText('That branch doesn’t exist on the remote.')
  await expect(sync).toHaveAttribute('data-setup-next', '')
  await expect(sync.getByRole('link', { name: 'Fix the repository' })).toHaveAttribute('href', '/repository?tab=source')
})

test('a viewer sees where setup stands and who can do each step, with nothing to click', async ({ page, backend }) => {
  workspace(backend, { bound: false, role: 'viewer' })
  await page.goto('/runs')
  const box = page.locator(checklist)
  await expect(box.locator('[data-setup-step]')).toHaveCount(5)
  await expect(box.locator('[data-setup-next]')).toHaveCount(0)
  await expect(box.getByRole('button')).toHaveCount(0)
  await expect(box.locator('[data-setup-step] a')).toHaveCount(0)
  await expect(box.locator(step('repository')).locator('[data-who-can]')).toHaveText('A workspace admin can set up the repository.')
  await expect(box.locator(step('host')).locator('[data-who-can]')).toHaveText('An operator or workspace admin can add a host.')
})

test('a workspace with runs lists them and never shows the checklist', async ({ page, backend }) => {
  const { ops, runs } = workspace(backend, { host: true, receiver: true })
  runs.add(runInfo({ workspace: ops.id, state: 'succeeded' }))
  await page.goto('/runs')
  await expect(page.getByRole('table', { name: 'Runs' })).toBeVisible()
  await expect(page.locator(checklist)).toHaveCount(0)
  // Nothing set-up related is even asked for.
  expect(backend.received.some((c) => c.type === 'ListReceivers')).toBe(false)
})

test('with everything set up but a run, only the run is left', async ({ page, backend }) => {
  workspace(backend, { host: true, receiver: true })
  await page.goto('/runs')
  const box = page.locator(checklist)
  await expect(box.locator('[data-setup-progress]')).toHaveText('4 of 5 done')
  await expect(box.locator(step('receiver')).locator('[data-setup-found]')).toHaveText('forgejo')
  await expect(box.locator('[data-setup-next]')).toHaveAttribute('data-setup-step', 'run')
})
