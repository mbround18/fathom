/** Spec 073 US3: YOLO says plainly what it is, at 360 px and 1280 px against the fake backend. */
import { signOff } from '../../support/fake-automations'
import { expect, test } from '../../support/fake-backend'
import { automatic, press, sound, WIDTHS } from './setup'

for (const size of WIDTHS) {
  test.describe(size.name, () => {
    test.use({ viewport: { width: size.width, height: size.height } })

    test('choosing it, saving it and signing it all carry the warning', async ({ page, backend }) => {
      const { auto } = automatic(backend, { role: 'ws_admin' })
      await page.goto('/automatic-runs/new')
      const form = page.getByRole('form', { name: 'New automatic run' })
      await form.getByLabel('Name', { exact: true }).fill('rollout')
      await form.getByLabel('Repository').selectOption('binding-ops')
      await expect(form.locator('[data-yolo-warning]')).toHaveCount(0)
      await form.getByRole('radio', { name: 'YOLO' }).check()
      await expect(form.locator('[data-yolo-warning]')).toContainText('anyone who can push', { ignoreCase: true })
      await press(page, form.getByRole('button', { name: 'Preview' }))
      const dialog = page.getByRole('dialog')
      await expect(dialog.locator('[data-yolo-warning]')).toContainText('no further approval')
      await expect(dialog).toContainText('2 needed')
      await expect(dialog).toContainText('The schedule only checks.')
      await sound(page)
      await press(page, dialog.getByRole('button', { name: /^(Save|Make)/ }))
      await expect(page.getByRole('heading', { level: 1, name: 'rollout' })).toBeVisible()

      await press(page, page.getByRole('button', { name: 'Review and sign off' }))
      await expect(dialog.locator('[data-yolo-warning]')).toBeVisible()
      await press(page, dialog.getByRole('button', { name: 'Sign off' }))
      // One of two: it still does not run.
      await expect(page.locator('[data-signoffs="1/2"]')).toBeVisible()
      await expect(page.locator('[data-automation-state="awaiting_signoff"]')).toBeVisible()
      await expect(page.locator('[data-stopped]')).toContainText('1 of the 2 sign-offs')
      expect(auto.entries[0]?.automation.signoffs).toHaveLength(1)
      await sound(page)
    })

    test('someone who isn’t an admin is told why they can’t sign it off', async ({ page, backend }) => {
      const { auto } = automatic(backend, { role: 'operator' })
      const a = auto.add({ name: 'rollout', mode: 'yolo' }, { signoffs: [signOff('Grace')], cannot_sign: 'not_allowed' })
      await page.goto(`/automatic-runs/${a.id}`)
      await expect(page.locator('[data-cannot-sign="not_allowed"]')).toBeVisible()
      await expect(page.getByRole('button', { name: 'Review and sign off' })).toHaveCount(0)
    })

    test('its page shows the last commit rolled out, and its turn by hand is a check', async ({ page, backend }) => {
      const { auto } = automatic(backend)
      const a = auto.add(
        { name: 'rollout', mode: 'yolo' },
        { signoffs: [signOff('Ada'), signOff('Grace')], rolled_commit: 'feedbee'.padEnd(40, '0') },
      )
      await page.goto(`/automatic-runs/${a.id}`)
      await expect(page.getByText('feedbee')).toBeVisible()
      await press(page, page.getByRole('button', { name: 'Check now' }))
      await press(page, page.getByRole('dialog').getByRole('button', { name: 'Check now' }))
      await expect(page).toHaveURL(/\/runs\/conv-/)
    })
  })
}
