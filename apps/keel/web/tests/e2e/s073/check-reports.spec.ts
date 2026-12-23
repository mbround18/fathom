/**
 * Spec 073 US1: a Dry run on a schedule, its report, applying what it found, and drift on hosts,
 * at 360 px and 1280 px against the fake backend.
 */
import { checkReport, hostCheck, turn, type FakeAutomations } from '../../support/fake-automations'
import { expect, test } from '../../support/fake-backend'
import { convergePlan, hostPlan } from '../../support/fake-converge'
import { automatic, press, sound, WIDTHS } from './setup'

const change = (job: string, task: string, run_id: string) => ({ job, task, run_id })

/** bravo drifted, charlie couldn't be checked, alpha is in sync. */
function drifted(auto: FakeAutomations, outdated = false) {
  auto.report(
    checkReport(
      'run-check',
      [
        hostCheck('alpha', 'in_sync'),
        hostCheck('bravo', 'drifted', {
          changes: [
            change('debian', 'Install base packages', 'run-debian'),
            change('debian', 'Write sshd_config', 'run-debian'),
            change('keel-node', 'Restart the runner', 'run-node'),
          ],
          more: 2,
        }),
        hostCheck('charlie', 'unchecked', { failed_job: 'debian' }),
      ],
      { outdated },
    ),
  )
  const t = turn({ drift: { in_sync: 1, drifted: 1, unchecked: 1 } })
  return auto.add({}, {}, { turns: [t], report: 'run-check' })
}

test('the section is absent and its page says why while the flag is off', async ({ page, backend }) => {
  automatic(backend)
  backend.updates.status.running.flags = []
  await page.goto('/automatic-runs')
  await expect(page.getByText('Automatic runs are off on this Keel')).toBeVisible()
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Automatic runs' })).toHaveCount(0)
})

for (const size of WIDTHS) {
  test.describe(size.name, () => {
    test.use({ viewport: { width: size.width, height: size.height }, timezoneId: 'Europe/Oslo' })

    test('an operator makes a dry run, seeing the plan and the next turn before confirming', async ({ page, backend }) => {
      const { auto } = automatic(backend)
      await page.goto('/automatic-runs')
      for (const mode of ['Dry run', 'Auto', 'YOLO'])
        await expect(page.getByLabel('The three modes').getByText(mode, { exact: true })).toBeVisible()
      await sound(page)
      await press(page, page.getByRole('button', { name: 'New automatic run' }))

      const form = page.getByRole('form', { name: 'New automatic run' })
      await expect(form.getByRole('radio', { name: 'Dry run' })).toBeChecked()
      await press(page, form.getByRole('button', { name: 'Preview' }))
      await expect(form.getByRole('alert')).toHaveText('Give it a name.')
      await expect(form.getByLabel('Name', { exact: true })).toBeFocused()

      await form.getByLabel('Name', { exact: true }).fill('Nightly check')
      await form.getByLabel('Repository').selectOption('binding-ops')
      await form.getByRole('radio', { name: 'Chosen hosts' }).check()
      await press(page, form.getByRole('checkbox', { name: 'alpha' }), 'Space')
      await press(page, form.getByRole('checkbox', { name: 'Every profile each host has' }), 'Space')
      await press(page, form.getByRole('checkbox', { name: 'keel-node' }), 'Space')
      await form.getByRole('radio', { name: 'On chosen days' }).check()
      await expect(form.getByLabel('Time zone')).toHaveValue('Europe/Oslo')
      await form.getByLabel('Time', { exact: true }).fill('03:15')
      await sound(page)
      await press(page, form.getByRole('button', { name: 'Preview' }))

      const dialog = page.getByRole('dialog')
      await expect(dialog.locator('[data-automation-plan]')).toContainText('alpha')
      await expect(dialog.locator('[data-automation-plan]')).toContainText('03:15 (Europe/Oslo)')
      await expect(dialog.getByText('Next check')).toBeVisible()
      await expect(dialog.locator('[data-automation-plan]')).toContainText('None needed')
      await sound(page)
      expect(auto.entries).toHaveLength(0)
      await press(page, dialog.getByRole('button', { name: /^(Save|Make)/ }))

      await expect(page.getByRole('heading', { level: 1, name: 'Nightly check' })).toBeVisible()
      await expect(page.locator('[data-automation-state="active"]')).toBeVisible()
      expect(auto.entries[0]?.automation.spec).toMatchObject({
        name: 'Nightly check',
        hosts: { kind: 'hosts', ids: ['host-alpha'] },
        profiles: ['keel-node'],
        mode: 'dry_run',
        schedule: { kind: 'weekly', hour: 3, minute: 15, timezone: 'Europe/Oslo' },
      })
    })

    test('a refused save keeps the form and says why', async ({ page, backend }) => {
      const { auto } = automatic(backend)
      await page.goto('/automatic-runs/new')
      await page.getByLabel('Name', { exact: true }).fill('nightly')
      await page.getByLabel('Repository').selectOption('binding-ops')
      auto.refuse = { code: 'name_taken', message: 'Another automatic run here has that name.' }
      await press(page, page.getByRole('button', { name: 'Preview' }))
      await expect(page.getByText('Another automatic run here has that name.')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.getByLabel('Name', { exact: true })).toHaveValue('nightly')
    })

    test('the report puts drift first, groups tasks by job, and leads to a run on the drifted hosts', async ({ page, backend }) => {
      const { auto, converge } = automatic(backend)
      const a = drifted(auto)
      await page.goto(`/automatic-runs/${a.id}`)
      const report = page.locator('[data-check-report]')
      await expect(report.locator('[data-check-host]')).toHaveCount(3)
      expect(await report.locator('[data-check-host]').evaluateAll((els) => els.map((e) => e.getAttribute('data-check-host')))).toEqual([
        'bravo',
        'charlie',
        'alpha',
      ])
      const bravo = report.locator('[data-check-host="bravo"]')
      await expect(bravo).toContainText('Drifted: 5 tasks would change it')
      await expect(bravo.locator('[data-check-job="debian"] li')).toHaveText(['Install base packages', 'Write sshd_config'])
      await expect(bravo.getByRole('link', { name: 'Log of debian on bravo' })).toHaveAttribute('href', '/runs/run-debian?host=bravo')
      await expect(bravo.locator('[data-more]')).toHaveText('And 2 more tasks, in the logs.')
      await expect(report.locator('[data-check-host="charlie"]')).toContainText('broke off in debian')
      await expect(report).toContainText('can’t foresee every task')
      await sound(page)

      await press(page, report.locator('[data-apply-changes]'))
      const dialog = page.getByRole('dialog', { name: 'Run profiles' })
      await expect(dialog).toHaveAttribute('data-converge-preview', 'plan')
      expect(converge.previewed.at(-1)).toMatchObject({
        check: false,
        hosts: { kind: 'hosts', ids: ['host-bravo'] },
        profiles: null,
        expect_commit: auto.reports.get('run-check')?.commit,
      })
      await press(page, dialog.locator('[data-converge-confirm]'))
      await expect(page).toHaveURL(/\/runs\/conv-/)
    })

    test('an out-of-date report offers a new check instead', async ({ page, backend }) => {
      const { auto, converge } = automatic(backend)
      const a = drifted(auto, true)
      await page.goto(`/automatic-runs/${a.id}`)
      await expect(page.locator('[data-apply-changes]')).toHaveCount(0)
      await press(page, page.locator('[data-outdated]').getByRole('button', { name: 'Check again' }))
      await expect(page.getByRole('dialog')).toHaveAttribute('data-converge-preview', 'plan')
      expect(converge.previewed.at(-1)).toMatchObject({ check: true })
    })

    test('the repository moving between report and plan offers a new check in the dialog', async ({ page, backend }) => {
      const { auto, converge } = automatic(backend)
      const a = drifted(auto)
      await page.goto(`/automatic-runs/${a.id}`)
      await expect(page.locator('[data-apply-changes]')).toBeVisible()
      let refused = false
      backend.chain('PreviewConverge', () => {
        if (refused) return undefined
        refused = true
        return [{ type: 'OpError', data: { code: 'check_outdated', message: 'The repository has moved on since that check.' } }]
      })
      await press(page, page.locator('[data-apply-changes]'))
      await expect(page.getByRole('dialog')).toContainText('The repository has moved on since that check.')
      await sound(page)
      await press(page, page.locator('[data-check-again]'))
      await expect(page.getByRole('dialog')).toHaveAttribute('data-converge-preview', 'plan')
      expect(converge.previewed).toEqual([
        { binding_id: 'binding-ops', check: true, hosts: { kind: 'hosts', ids: ['host-bravo'] }, profiles: null },
      ])
    })

    test('a check started by hand shows its report on its own page', async ({ page, backend }) => {
      const { auto, converge } = automatic(backend)
      const id = converge.begin(convergePlan({ check: true, hosts: [hostPlan('host-alpha', 'alpha', [{ job: 'debian' }])] }))
      auto.report(checkReport(id, [hostCheck('alpha', 'in_sync')]))
      await page.goto(`/runs/${id}`)
      await expect(page.locator('[data-check-report]')).toHaveCount(0)
      converge.step(id, 'alpha', 1, 'succeeded')
      await expect(page.locator('[data-check-report]')).toContainText('In sync')
      await expect(page.locator('[data-apply-changes]')).toHaveCount(0)
      await sound(page)
    })

    test('a drifted host is marked, can be filtered for, and says when it was checked', async ({ page, backend }) => {
      const { hosts } = automatic(backend)
      const [alpha, bravo] = hosts.hosts
      if (!alpha || !bravo) throw new Error('no hosts')
      alpha.drift = { drifted: false, checked_at: '2026-12-01T02:30:00Z', run_id: 'run-check' }
      bravo.drift = { drifted: true, checked_at: '2026-12-01T02:30:00Z', run_id: 'run-check' }
      await page.goto('/hosts')
      await expect(page.locator('[data-drifted]')).toHaveCount(1)
      await press(page, page.getByRole('checkbox', { name: 'Only drifted hosts' }), 'Space')
      await expect(page.getByRole('checkbox', { name: 'Select bravo' })).toBeVisible()
      await expect(page.getByRole('checkbox', { name: 'Select alpha' })).toHaveCount(0)
      await sound(page)
      await page.goto('/hosts?host=host-bravo')
      const card = page.locator('[data-host-drift="drifted"]')
      await expect(card).toContainText('The repository would change something on this host.')
      await expect(card.getByRole('link')).toHaveAttribute('href', '/runs/run-check')
      await sound(page)
    })
  })
}
