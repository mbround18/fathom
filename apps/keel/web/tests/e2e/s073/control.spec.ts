/** Spec 073 US4: staying in control, at 360 px and 1280 px against the fake backend. */
import { signOff, turn } from '../../support/fake-automations'
import { expect, test } from '../../support/fake-backend'
import { automatic, press, sound, WIDTHS } from './setup'

for (const size of WIDTHS) {
  test.describe(size.name, () => {
    test.use({ viewport: { width: size.width, height: size.height } })

    test('one switch pauses them all, and resumes them', async ({ page, backend }) => {
      const { auto } = automatic(backend)
      auto.add({ name: 'nightly' }, {}, { turns: [turn({ drift: { in_sync: 2, drifted: 1, unchecked: 0 } })] })
      auto.add({ name: 'weekly', mode: 'auto' })
      await page.goto('/automatic-runs')
      await expect(page.locator('[data-automation="nightly"]')).toContainText('1 drifted')
      await expect(page.locator('[data-automation="weekly"]')).toContainText('Auto')
      await sound(page)
      await press(page, page.getByRole('button', { name: 'Pause all' }))
      await press(page, page.getByRole('dialog').getByRole('button', { name: /^Pause/ }))
      await expect(page.locator('[data-held]')).toContainText('All automatic runs in this workspace are paused.')
      await expect(page.locator('[data-held]')).toContainText('YOLO rolls out any new commit right away')
      expect(auto.held).toBe(true)
      await sound(page)
      await page.keyboard.press('Escape')
      // One automatic run's own page says so too, and offers no turn by hand.
      await page.getByRole('link', { name: 'nightly' }).click()
      await expect(page.locator('[data-held]')).toBeVisible()
      await expect(page.getByRole('button', { name: 'Check now' })).toHaveCount(0)
      await page.goto('/automatic-runs')
      await press(page, page.getByRole('button', { name: 'Resume all' }))
      await press(page, page.getByRole('dialog').getByRole('button', { name: /^Resume/ }))
      await expect(page.locator('[data-held]')).toHaveCount(0)
      expect(auto.held).toBe(false)
    })

    test('an edit that changes what it covers says it voids the sign-offs; a new name doesn’t', async ({ page, backend }) => {
      const { auto } = automatic(backend)
      const a = auto.add({ mode: 'auto' }, { signoffs: [signOff('Grace')] })
      await page.goto(`/automatic-runs/${a.id}`)
      await press(page, page.getByRole('button', { name: 'Edit' }))
      const form = page.getByRole('form', { name: 'Edit automatic run' })
      const dialog = page.getByRole('dialog')
      await form.getByLabel('Name', { exact: true }).fill('renamed')
      await press(page, form.getByRole('button', { name: 'Preview' }))
      await expect(dialog.locator('[data-automation-plan]')).toBeVisible()
      await expect(dialog.locator('[data-voids-signoffs]')).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      await form.getByRole('radio', { name: 'Chosen hosts' }).check()
      await press(page, form.getByRole('checkbox', { name: 'alpha' }), 'Space')
      await press(page, form.getByRole('button', { name: 'Preview' }))
      await expect(dialog.locator('[data-voids-signoffs]')).toContainText('Saving voids the sign-offs')
      await press(page, dialog.getByRole('button', { name: /^Save/ }))
      await expect(page.getByRole('heading', { level: 1, name: 'renamed' })).toBeVisible()
      await expect(page.locator('[data-automation-state="awaiting_signoff"]')).toBeVisible()
    })

    test('lost, expired and too few sign-offs each say what to do', async ({ page, backend }) => {
      const { auto } = automatic(backend, { role: 'ws_admin' })
      const words = { signer_lost: 'may no longer approve', signoff_expired: 'expired', policy_stricter: 'asks for more' } as const
      for (const [reason, text] of Object.entries(words)) {
        const a = auto.add(
          { name: reason, mode: 'auto' },
          { state: 'paused', pause: { reason: reason as keyof typeof words, at: '2026-12-02T00:00:00Z', run_id: null } },
        )
        await page.goto(`/automatic-runs/${a.id}`)
        await expect(page.locator(`[data-stopped="${reason}"]`)).toContainText(text)
        await expect(page.getByRole('button', { name: 'Review and sign off' })).toBeVisible()
      }
    })

    test('Run now takes a turn at once; a refusal says why', async ({ page, backend }) => {
      const { auto } = automatic(backend)
      const a = auto.add({ mode: 'auto' }, { signoffs: [signOff('Grace')] })
      await page.goto(`/automatic-runs/${a.id}`)
      auto.refuse = { code: 'busy', message: 'Its hosts are busy with another run.' }
      await press(page, page.getByRole('button', { name: 'Run now' }))
      await expect(page.getByText('Its hosts are busy with another run.')).toBeVisible()
      await page.keyboard.press('Escape')
      await press(page, page.getByRole('button', { name: 'Run now' }))
      await press(page, page.getByRole('dialog').getByRole('button', { name: 'Run now' }))
      await expect(page).toHaveURL(/\/runs\/conv-/)
    })

    test('a refusal after confirming is shown, and nothing counts as done', async ({ page, backend }) => {
      const { auto } = automatic(backend, { role: 'ws_admin' })
      const a = auto.add({ mode: 'auto' })
      const message = 'What it would run changed since you looked.'
      await page.goto(`/automatic-runs/${a.id}`)
      auto.refuseLate = { code: 'plan_changed', message }
      await press(page, page.getByRole('button', { name: 'Review and sign off' }))
      await press(page, page.getByRole('dialog').getByRole('button', { name: 'Sign off' }))
      await expect(page.getByRole('dialog')).toContainText(message)
      await expect(page.getByRole('dialog')).toContainText('Preview it again')
      await page.keyboard.press('Escape')
      await expect(page.locator('[data-signoffs]')).toHaveAttribute('data-signoffs', '0/1')
      // A delete that is refused stays on the page.
      auto.refuseLate = { code: 'busy', message: 'It is starting a run.' }
      await press(page, page.getByRole('button', { name: 'Delete' }))
      await press(page, page.getByRole('dialog').getByRole('button', { name: 'Delete' }))
      await expect(page.getByRole('dialog')).toContainText('It is starting a run.')
      await expect(page).toHaveURL(new RegExp(a.id))
    })

    test('the history counts skipped turns, and deleting returns to the list', async ({ page, backend }) => {
      const { auto } = automatic(backend)
      const a = auto.add(
        {},
        {},
        { turns: [turn({ id: 't2', kind: 'skipped', reason: 'busy', count: 4, run_id: null, run_state: null }), turn()] },
      )
      await page.goto(`/automatic-runs/${a.id}`)
      await expect(page.locator('[data-turn="skipped"]')).toContainText('Skipped 4 times')
      await expect(page.locator('[data-turn="check"]').getByRole('link')).toHaveAttribute('href', '/runs/run-check')
      await sound(page)
      await press(page, page.getByRole('button', { name: 'Delete' }))
      await press(page, page.getByRole('dialog').getByRole('button', { name: 'Delete' }))
      await expect(page).toHaveURL(/\/automatic-runs(\?|$)/)
      await expect(page.getByText('Make the first automatic run', { exact: true })).toBeVisible()
    })

    test('a viewer sees everything and can change nothing', async ({ page, backend }) => {
      const { auto } = automatic(backend, { role: 'viewer' })
      const a = auto.add({ mode: 'auto' }, { cannot_sign: 'not_allowed' })
      await page.goto('/automatic-runs')
      await expect(page.locator('[data-automation="nightly"]')).toBeVisible()
      await expect(page.getByRole('button', { name: /Pause all|New automatic run/ })).toHaveCount(0)
      await page.goto(`/automatic-runs/${a.id}`)
      await expect(page.getByRole('heading', { level: 1, name: 'nightly' })).toBeVisible()
      await expect(page.getByRole('button', { name: /Run now|Pause|Edit|Delete|sign-?off/ })).toHaveCount(0)
    })
  })
}
