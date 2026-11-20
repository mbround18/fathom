/**
 * Spec 060 US7 (T046): System Settings → System, owners only. An owner sets the System workspace
 * up, changes its profiles, follows its links into the System workspace (Repository, Hosts, Runs:
 * the address switches workspace and the shell says so) and removes it; an admin sees the build
 * without the System workspace. Against the fake backend
 * (tests/support/fake-settings.ts; bindings from tests/support/fake-repos.ts).
 */
import { expect, fixtures, test, type FakeBackend } from '../support/fake-backend'
import { governance, type FakeGovernance } from '../support/fake-governance'
import { FakeHosts } from '../support/fake-hosts'
import { NOW, PROJECT } from '../support/fake-repos'
import { FakeSettings, SYSTEM_WORKSPACE } from '../support/fake-settings'


function signIn(backend: FakeBackend, instance_role: 'owner' | 'admin'): { g: FakeGovernance; settings: FakeSettings } {
  backend.me = fixtures.me({ instance_role, grants: [], verification: fixtures.verification({ verified: true }) })
  const g = governance(backend, (gov) => {
    gov.workspace('ops')
  })
  new FakeHosts(backend)
  return { g, settings: new FakeSettings(backend) }
}

test('an owner sets up the System workspace, opens its repository in it and removes it', async ({ page, backend }) => {
  const { g, settings } = signIn(backend, 'owner')
  await page.goto('/hosts')
  await page.getByRole('navigation').getByRole('link', { name: 'Settings' }).click()
  // Settings is instance-wide: no workspace in the address, none named in the header.
  await expect(page).toHaveURL(/\/settings\/tokens$/)
  await expect(page.locator('[data-workspace-mark]')).toHaveCount(0)
  await page.getByRole('tab', { name: 'System' }).click()
  await expect(page).toHaveURL(/\/settings\/system$/)

  // Not configured yet: Set up creates it allowing `base`, through the confirm dialog.
  await expect(page.getByText('No System workspace')).toBeVisible()
  await page.getByRole('button', { name: 'Set up' }).click()
  expect((await backend.waitForCmd('PreviewSystemConfigure')).data).toEqual({ allowed_profiles: ['base'], version: 0 })
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('[data-step-up]')).toBeVisible()
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await dialog.getByRole('button', { name: 'Done' }).click()
  const configured = page.locator('[data-system="configured"]')
  await expect(configured).toBeVisible()
  expect(settings.system.configured).toBe(true)

  // Profiles: saved with the version they were edited from.
  const profiles = configured.getByRole('form', { name: 'System profiles' })
  await expect(profiles.getByLabel('Allowed profiles')).toHaveValue('base')
  await profiles.getByLabel('Allowed profiles').fill('base, monitoring base')
  await profiles.getByRole('button', { name: 'Save' }).click()
  expect((await backend.waitForCmd('PreviewSystemConfigure')).data).toEqual({ allowed_profiles: ['base', 'monitoring'], version: 1 })
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(profiles.getByLabel('Allowed profiles')).toHaveValue('base, monitoring')

  // The repository holding Keel's own playbooks is set up on Repository, in the System workspace.
  backend.repos.workspace = SYSTEM_WORKSPACE
  g.workspaces.push({
    id: SYSTEM_WORKSPACE,
    slug: 'keel-system',
    name: 'Keel system',
    created: NOW,
    archived: false,
    projects: [{ id: PROJECT, slug: 'keel', name: 'Keel' }],
    system: true,
    primary_binding: null,
  })
  // Its repository, hosts and runs live on the workspace pages; Settings only links there.
  const contents = configured.getByRole('region', { name: 'System workspace contents' })
  await expect(contents.locator('[data-system-hosts]')).toHaveText('0')
  await expect(contents.getByRole('button')).toHaveCount(0)
  await expect(contents.getByRole('link', { name: 'Repository' })).toHaveAttribute('href', /\/repository\?tab=source&ws=keel-system$/)
  await expect(contents.getByRole('link', { name: /^Hosts/ })).toHaveAttribute('href', /\/hosts\?ws=keel-system$/)
  await expect(contents.getByRole('link', { name: 'Runs' })).toHaveAttribute('href', /\/runs\?ws=keel-system$/)

  // Following one switches workspace, visibly: the notice, the header mark, and the way back.
  await contents.getByRole('link', { name: 'Repository' }).click()
  await expect(page).toHaveURL(/\/repository\?tab=source&ws=keel-system$/)
  const notice = page.locator('[data-notice="workspace-switch"]')
  await expect(notice).toContainText('Switched to Keel system (System).')
  await expect(page.locator('[data-workspace-mark]')).toHaveAttribute('data-workspace-mark', 'keel-system')
  await notice.getByRole('button', { name: 'Back to ops' }).click()
  await expect(notice).toHaveCount(0)
  await expect(page).toHaveURL(/\/repository\?tab=source&ws=ops$/)
  await expect(page.locator('[data-workspace-mark]')).toHaveAttribute('data-workspace-mark', 'ops')

  await page.goto('/settings/system')
  // Remove: held back until the workspace's name is typed.
  const remove = configured.getByRole('form', { name: 'Remove the System workspace' })
  const button = remove.getByRole('button', { name: 'Remove' })
  await expect(button).toBeDisabled()
  await remove.getByLabel('Type keel-system to confirm').fill('keel-sys')
  await expect(button).toBeDisabled()
  await remove.getByLabel('Type keel-system to confirm').fill('keel-system')
  await button.click()
  await backend.waitForCmd('PreviewSystemRemove')
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByText('No System workspace')).toBeVisible()
  expect(settings.system.configured).toBe(false)
})

test('a profiles save after someone else changed it shows the conflict banner', async ({ page, backend }) => {
  const { settings } = signIn(backend, 'owner')
  settings.system = { configured: true, workspace: SYSTEM_WORKSPACE, allowed_profiles: ['base'], version: 3, bindings: [], hosts: ['host-1'] }
  await page.goto('/settings/system')
  const configured = page.locator('[data-system="configured"]')
  await expect(configured.locator('[data-system-hosts]')).toHaveText('1')

  settings.systemChangedElsewhere()
  const profiles = configured.getByRole('form', { name: 'System profiles' })
  await profiles.getByLabel('Allowed profiles').fill('base web')
  await profiles.getByRole('button', { name: 'Save' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await dialog.getByRole('button', { name: 'Dismiss' }).click()
  await expect(page.locator('[data-conflict]')).toContainText('the System workspace')
  expect(settings.system.allowed_profiles).toEqual(['base'])
})

test('an admin sees the System tab without the System workspace', async ({ page, backend }) => {
  signIn(backend, 'admin')
  await page.goto('/settings/system')
  // Spec 061 FR-024: the tab opens to admins, with the running build and nothing of spec 060's.
  await expect(page).toHaveURL(/\/settings\/system$/)
  const tabs = page.getByRole('tablist', { name: 'Settings' }).getByRole('tab')
  await expect(tabs).toHaveText(['Tokens', 'Identity', 'Enrollment', 'System'])
  await expect(page.locator('[data-build-panel]')).toBeVisible()
  await expect(page.locator('[data-system]')).toHaveCount(0)
  expect(backend.received.some((c) => c.type === 'GetSystem')).toBe(false)
})
