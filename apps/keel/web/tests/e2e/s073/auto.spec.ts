/** Spec 073 US2: Auto under a standing sign-off, at 360 px and 1280 px against the fake backend. */
import { signOff } from '../../support/fake-automations'
import { expect, test } from '../../support/fake-backend'
import { runInfo } from '../../support/fake-runs'
import { automatic, press, sound, WIDTHS } from './setup'

const OLD = 'a1b2c3d'.padEnd(40, '0')

for (const size of WIDTHS) {
  test.describe(size.name, () => {
    test.use({ viewport: { width: size.width, height: size.height } })

    test('it waits for a sign-off, which shows exactly what it covers', async ({ page, backend }) => {
      const { auto } = automatic(backend, { role: 'ws_admin' })
      const a = auto.add({ mode: 'auto' })
      await page.goto(`/automatic-runs/${a.id}`)
      await expect(page.locator('[data-stopped="awaiting_signoff"]')).toContainText('0 of the 1 sign-off')
      await expect(page.locator('[data-stopped]')).toContainText('someone who may approve runs here')
      // The server refuses to pause what is not running yet.
      await expect(page.getByRole('button', { name: 'Edit' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Pause' })).toHaveCount(0)
      await sound(page)

      await press(page, page.getByRole('button', { name: 'Review and sign off' }))
      const plan = page.getByRole('dialog').locator('[data-automation-plan]')
      for (const text of ['alpha', 'bravo', 'charlie', 'debian', 'keel-node', 'Every day', 'Yours expires', 'Next run'])
        await expect(plan).toContainText(text)
      await expect(plan.locator('[data-yolo-warning]')).toHaveCount(0)
      await sound(page)
      await press(page, page.getByRole('dialog').getByRole('button', { name: 'Sign off' }))
      await expect(page.locator('[data-automation-state="active"]')).toBeVisible()
      await expect(page.locator('[data-signoffs]')).toHaveAttribute('data-signoffs', '1/1')
    })

    test('a new commit pauses it, naming both commits, until it is signed off again', async ({ page, backend }) => {
      const { auto } = automatic(backend, { role: 'ws_admin' })
      const a = auto.add({ mode: 'auto' }, { signoffs: [signOff('Grace', OLD)] })
      await page.goto(`/automatic-runs/${a.id}`)
      await expect(page.locator('[data-automation-state="active"]')).toBeVisible()
      auto.change(a.id, { state: 'paused', pause: { reason: 'commit_changed', at: '2026-12-02T00:00:00Z', run_id: null } })
      const why = page.locator('[data-stopped="commit_changed"]')
      await expect(why).toContainText(OLD.slice(0, 7))
      await expect(why).toContainText((a.commit ?? '').slice(0, 7))
      await press(page, page.getByRole('button', { name: 'Review and sign off' }))
      await press(page, page.getByRole('dialog').getByRole('button', { name: 'Sign off' }))
      await expect(page.locator('[data-automation-state="active"]')).toBeVisible()
    })

    test('a changed plan and a failed run each say so; the failed run is linked and resuming continues', async ({ page, backend }) => {
      const { auto } = automatic(backend)
      const signoffs = [signOff('Grace')]
      const plan = auto.add({ name: 'moved', mode: 'auto' }, { signoffs, state: 'paused', pause: { reason: 'plan_changed', at: '2026-12-02T00:00:00Z', run_id: null } })
      const failed = auto.add({ name: 'broken', mode: 'auto' }, { signoffs, state: 'paused', pause: { reason: 'run_failed', at: '2026-12-02T00:00:00Z', run_id: 'run-9' } })
      await page.goto(`/automatic-runs/${plan.id}`)
      await expect(page.locator('[data-stopped="plan_changed"]')).toContainText('no longer what was signed off')
      await page.goto(`/automatic-runs/${failed.id}`)
      await expect(page.locator('[data-stopped="run_failed"]').getByRole('link')).toHaveAttribute('href', '/runs/run-9')
      await expect(page.getByRole('button', { name: 'Run now' })).toHaveCount(0)
      await press(page, page.getByRole('button', { name: 'Resume' }))
      await press(page, page.getByRole('dialog').getByRole('button', { name: 'Resume' }))
      await expect(page.locator('[data-automation-state="active"]')).toBeVisible()
      await expect(page.locator('[data-stopped]')).toHaveCount(0)
    })

    test('a run says which automatic run started it and who signed it off', async ({ page, backend }) => {
      const { runs, ops } = automatic(backend)
      const automation = (signed_by: string[]) => ({ id: 'auto-1', name: 'nightly', signed_by })
      runs.add(runInfo({ id: 'run-signed', workspace: ops.id, trigger: 'automatic', automation: automation(['Ada', 'Grace']) }))
      runs.add(runInfo({ id: 'run-check', workspace: ops.id, trigger: 'automatic', automation: automation([]) }))
      await page.goto('/runs/run-signed')
      await expect(page.locator('[data-started-by]')).toHaveText('Started by the automatic run nightly, signed off by Ada and Grace.')
      await expect(page.locator('[data-started-by]').getByRole('link')).toHaveAttribute('href', '/automatic-runs/auto-1')
      await sound(page)
      await page.goto('/runs/run-check')
      await expect(page.locator('[data-started-by]')).toHaveText('Started by the automatic run nightly.')
      await page.goto('/runs')
      await expect(page.getByRole('link', { name: 'nightly' }).first()).toBeVisible()
      await sound(page)
    })
  })
}
