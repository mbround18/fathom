/**
 * A Git SSH key credential can be pasted with its line breaks, or generated in the browser: the
 * public half is shown to copy, the private half is sent once and never shown.
 */
import { expect, test } from '../../support/fake-backend'
import { running } from '../s068/runs-setup'
import { WIDTHS } from '../s068/setup'

for (const size of WIDTHS) {
  test.describe(size.name, () => {
    test.use({ viewport: { width: size.width, height: size.height } })

    test('a deploy key is generated, copied and sent', async ({ page, backend }) => {
      running(backend, { role: 'ws_admin' })
      await page.goto('/bindings')
      await page.getByRole('button', { name: 'Add a credential' }).click()
      const form = page.getByRole('form', { name: 'New credential' })
      await expect(form.getByRole('button', { name: 'Generate a key' })).toHaveCount(0)
      await form.getByLabel('Name').fill('ansible repo')
      await form.getByLabel('Kind').selectOption({ label: 'Git SSH key' })
      await form.getByRole('button', { name: 'Generate a key' }).click()

      const options = page.getByRole('dialog', { name: 'Generate an SSH key' })
      await expect(options.getByLabel('Ed25519 (recommended)')).toBeChecked()
      await expect(options.getByLabel('Comment')).toHaveValue('keel-ansible-repo')
      // Enter submits the options, and only them.
      await options.getByLabel('Comment').press('Enter')

      const made = page.getByRole('dialog', { name: 'Add the public key to your Git host' })
      await expect(made.locator('[data-copy="public-key"]')).toHaveText(/^ssh-ed25519 \S+ keel-ansible-repo$/)
      const fingerprint = await made.locator('[data-copy="key-fingerprint"]').innerText()
      await expect(page.locator('body')).not.toContainText('PRIVATE KEY')
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      expect(backend.received.filter((c) => c.type === 'PreviewCredentialCreate')).toHaveLength(0)
      await made.getByRole('button', { name: 'Use this key' }).click()

      await expect(form.locator('[data-generated-key]')).toContainText(fingerprint)
      await form.getByRole('button', { name: 'Preview credential' }).click()
      const sent = await backend.waitForCmd('PreviewCredentialCreate')
      expect(sent).toMatchObject({ data: { name: 'ansible repo', kind: 'git_ssh_key' } })
      expect((sent as { data: { value: string } }).data.value).toMatch(
        /^-----BEGIN OPENSSH PRIVATE KEY-----\n[\s\S]+\n-----END OPENSSH PRIVATE KEY-----\n$/,
      )
      await expect(form.locator('[data-generated-key]')).toHaveCount(0)
    })

    test('a pasted key keeps its line breaks', async ({ page, backend }) => {
      running(backend, { role: 'ws_admin' })
      await page.goto('/bindings')
      await page.getByRole('button', { name: 'Add a credential' }).click()
      const form = page.getByRole('form', { name: 'New credential' })
      await form.getByLabel('Name').fill('deploy')
      await form.getByLabel('Kind').selectOption({ label: 'Git SSH key' })
      const file = '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----'
      await form.getByLabel('Value').fill(file)
      await form.getByRole('button', { name: 'Preview credential' }).click()
      expect(await backend.waitForCmd('PreviewCredentialCreate')).toMatchObject({ data: { value: `${file}\n` } })
    })
  })
}
