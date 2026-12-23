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

/** Nothing on the page is cut off or wider than the window, and every control has a name. */
export async function sound(page: Page): Promise<void> {
  const spills = await page.evaluate(() => {
    const doc = document.documentElement
    const out: string[] = []
    if (doc.scrollWidth > innerWidth || doc.scrollHeight > innerHeight) out.push('the document scrolls')
    // The page scrolls inside `main`, so a control past its edge never widens the document. Tables
    // and the like may scroll sideways in a box of their own.
    for (const el of document.querySelectorAll('main :is(button, a, input, select), [role=dialog] button')) {
      let box = el.parentElement
      while (box && box.tagName !== 'MAIN' && !['auto', 'scroll'].includes(getComputedStyle(box).overflowX)) box = box.parentElement
      const boxed = box !== null && box.tagName !== 'MAIN' && !box.contains(document.querySelector('main'))
      if (!boxed && el.getBoundingClientRect().right > innerWidth) out.push(el.textContent || el.tagName)
    }
    return out
  })
  expect(spills).toEqual([])
  await expect(page.getByRole('button', { name: /^$/ })).toHaveCount(0)
  await expect(page.getByRole('link', { name: /^$/ })).toHaveCount(0)
}
