/**
 * The Repository page before the first catalog: the first sync as it happens (fetch, build the
 * catalog, ready), or where it stopped and the fix. Against the fake backend, which holds a
 * SyncBinding to show the fetch in progress.
 */
import type { BindingInfo, Event } from '../../../src/protocol/wire'
import { expect, test, type FakeBackend, type HandlerContext } from '../../support/fake-backend'
import { HEAD, NOW } from '../../support/fake-repos'
import { setUp } from '../s066/repo-setup'

const progress = '[data-empty-page="repository-not-synced"]'

function primary(backend: FakeBackend): BindingInfo {
  const b = backend.repos.bindings[0]
  if (!b) throw new Error('no binding')
  return b
}

/** A primary repository Keel has never fetched. */
function neverFetched(backend: FakeBackend, role: 'owner' | 'viewer' | 'operator' = 'owner') {
  const r = setUp(backend, { synced: false, role })
  Object.assign(primary(backend), { last_commit: null, last_synced_at: null })
  return r
}

test('a sync from the page shows the fetch in progress, then the catalog when it is ready', async ({ page, backend }) => {
  const { cat, ops } = neverFetched(backend)
  let held: { ctx: HandlerContext; binding: string } | null = null
  backend.on('SyncBinding', (cmd, ctx) => {
    held = { ctx, binding: cmd.data.binding }
    return []
  })
  await page.goto('/repository')
  const box = page.locator(progress)
  await expect(box).toHaveAttribute('data-sync-phase', 'waiting')
  await expect(box.getByRole('heading', { name: 'Not synced yet' })).toBeVisible()
  await expect(box.locator('[data-stage="fetch"]')).toContainText('Not fetched yet')
  await expect(box.locator('[data-stage="fetch"]')).toContainText('every 5 minutes')

  await box.getByRole('button', { name: 'Sync now' }).click()
  await expect(box).toHaveAttribute('data-sync-phase', 'fetching')
  await expect(box.locator('[data-stage="fetch"]')).toHaveAttribute('data-state', 'current')
  await expect(box.getByRole('button', { name: 'Sync now' })).toHaveCount(0)

  // The server answers once the fetch and the catalog build are over.
  Object.assign(primary(backend), { last_commit: HEAD, last_synced_at: NOW })
  cat.synced(ops)
  await expect.poll(() => held).not.toBeNull()
  const h = held as unknown as { ctx: HandlerContext; binding: string }
  const synced: Event = { type: 'BindingSynced', data: { binding: h.binding, commit: HEAD, jobs_changed: true, inventories_changed: true } }
  h.ctx.socket.send(synced, h.ctx.id)
  await expect(page.getByTestId('repo-tab-playbooks').getByTestId('catalog-item')).toHaveCount(7)
  await expect(page.locator(progress)).toHaveCount(0)
})

test('a fetch that failed says why in words, and an admin goes to the source to fix it', async ({ page, backend }) => {
  neverFetched(backend)
  primary(backend).last_sync_error = 'credential_unavailable'
  await page.goto('/repository')
  const box = page.locator(progress)
  await expect(box).toHaveAttribute('data-sync-phase', 'failed')
  const fetch = box.locator('[data-stage="fetch"]')
  await expect(fetch).toHaveAttribute('data-state', 'stuck')
  await expect(fetch).toContainText('The credential is missing')
  await expect(fetch).not.toContainText('credential_unavailable')
  // The fix is the one filled action; trying again is quieter.
  await expect(box.getByRole('button', { name: 'Try again' })).toBeVisible()
  await box.getByRole('link', { name: 'Check the source' }).click()
  await expect(page).toHaveURL(/tab=source/)
  await expect(page.getByRole('heading', { name: 'Primary repository' })).toBeVisible()
})

test('a refused Sync now shows the server’s reason', async ({ page, backend }) => {
  neverFetched(backend)
  backend.on('SyncBinding', () => [
    { type: 'OpError', data: { code: 'fetch_failed', message: 'Keel could not fetch from the repository. Check the URL, credential and host key.' } },
  ])
  await page.goto('/repository')
  const box = page.locator(progress)
  await box.getByRole('button', { name: 'Sync now' }).click()
  await expect(box).toHaveAttribute('data-sync-phase', 'failed')
  await expect(box.locator('[data-stage="fetch"]')).toContainText('Keel could not fetch from the repository.')
})

test('fetched but the catalog never built: the build is what stopped, and the log says why', async ({ page, backend }) => {
  setUp(backend, { synced: false })
  await page.goto('/repository')
  const box = page.locator(progress)
  await expect(box).toHaveAttribute('data-sync-phase', 'building')
  await expect(box.locator('[data-stage="fetch"]')).toHaveAttribute('data-state', 'done')
  await expect(box.locator('[data-stage="fetch"]')).toContainText(`Fetched ${HEAD.slice(0, 12)}`)
  await expect(box.locator('[data-stage="build"]')).toContainText('Not built yet')
  // The fake answers synced without building anything.
  await box.getByRole('button', { name: 'Sync now' }).click()
  await expect(box).toHaveAttribute('data-sync-phase', 'failed')
  await expect(box.locator('[data-stage="build"]')).toHaveAttribute('data-state', 'stuck')
  await expect(box.locator('[data-stage="build"]')).toContainText('server log')
})

test('a viewer sees the progress read-only, with who can', async ({ page, backend }) => {
  neverFetched(backend, 'viewer')
  await page.goto('/repository')
  const box = page.locator(progress)
  await expect(box).toHaveAttribute('data-sync-phase', 'waiting')
  await expect(box.getByRole('button')).toHaveCount(0)
  await expect(box.locator('[data-who-can]')).toHaveText('An operator or workspace admin can sync it.')
})
