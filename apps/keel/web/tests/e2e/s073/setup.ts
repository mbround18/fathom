/** What the spec 073 stories share: a converging workspace with automatic runs on. */
import { expect, type Page } from '@playwright/test'

import { FakeAutomations } from '../../support/fake-automations'
import type { FakeBackend } from '../../support/fake-backend'
import { converging, type Converge } from '../s068/setup'

export { press, WIDTHS } from '../s068/setup'

export interface Automatic extends Converge {
  auto: FakeAutomations
}

export function automatic(backend: FakeBackend, o: Parameters<typeof converging>[1] = {}): Automatic {
  const c = converging(backend, o)
  return { ...c, auto: new FakeAutomations(backend, c.converge, c.ops.id) }
}

/** Nothing on the page is wider than the window, and every control has a name. */
export async function sound(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await expect(page.getByRole('button', { name: /^$/ })).toHaveCount(0)
  await expect(page.getByRole('link', { name: /^$/ })).toHaveCount(0)
}
