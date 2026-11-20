import { describe, expect, it } from 'vitest'

import { canConfirm, describe as describeChange, step, type Change } from '@/app/change/machine'
import type { Preview } from '@/protocol/wire'

const PREVIEW: Preview = {
  preview_id: 'p-1',
  action: 'grant_add',
  summary: 'Give Platform operator on payments',
  affected: ['Ada Lovelace'],
  step_up: false,
  expires_at: '2026-10-27T12:15:00Z',
}

const DENIED = { kind: 'denied', action: 'preview_grant_add', reason: 'no_grant' } as const

const asking = (): Change => {
  const c = step(null, { type: 'ask', title: 'Add grant' })
  if (!c) throw new Error('ask opened nothing')
  return c
}
const previewed = (): Change | null => step(asking(), { type: 'previewed', preview: PREVIEW })

describe('change machine', () => {
  it('opens asking, with the title and nothing else', () => {
    expect(asking()).toEqual({
      title: 'Add grant',
      tone: 'default',
      note: null,
      phase: 'asking',
      preview: null,
      refusal: null,
      hint: null,
      created: null,
    })
    expect(step(null, { type: 'ask', title: 'Remove', tone: 'destructive' })?.tone).toBe('destructive')
    expect(step(null, { type: 'ask', title: 'Remove', note: 'Signs out other sessions.' })?.note).toBe('Signs out other sessions.')
  })

  it('asking → preview → confirming → done', () => {
    let c = previewed()
    expect(c?.phase).toBe('preview')
    expect(c?.preview).toBe(PREVIEW)
    expect(canConfirm(c)).toBe(true)
    c = step(c, { type: 'confirm' })
    expect(c?.phase).toBe('confirming')
    expect(canConfirm(c)).toBe(false)
    c = step(c, { type: 'confirmed' })
    expect(c?.phase).toBe('done')
  })

  it('a refused preview keeps nothing to confirm', () => {
    const c = step(asking(), { type: 'refused', refusal: DENIED, hint: 'Ask an admin.' })
    expect(c).toMatchObject({ phase: 'refused', refusal: DENIED, hint: 'Ask an admin.', preview: null })
    expect(canConfirm(c)).toBe(false)
    expect(step(c, { type: 'confirm' })).toBe(c)
  })

  it('a refused confirm drops the spent preview', () => {
    const c = step(step(previewed(), { type: 'confirm' }), { type: 'refused', refusal: DENIED, hint: null })
    expect(c).toMatchObject({ phase: 'refused', preview: null })
  })

  it('step-up: preview → stepping, back to preview when cancelled, on to confirming when given', () => {
    const stepping = step(previewed(), { type: 'stepUp' })
    expect(stepping?.phase).toBe('stepping')
    expect(canConfirm(stepping)).toBe(false)
    expect(step(stepping, { type: 'stepUpCancelled' })?.phase).toBe('preview')
    expect(step(stepping, { type: 'confirm' })?.phase).toBe('confirming')
  })

  it('ignores events that do not fit the phase', () => {
    const a = asking()
    expect(step(a, { type: 'confirm' })).toBe(a)
    expect(step(a, { type: 'confirmed' })).toBe(a)
    expect(step(a, { type: 'stepUp' })).toBe(a)
    const p = previewed()
    expect(step(p, { type: 'previewed', preview: { ...PREVIEW, preview_id: 'p-2' } })).toBe(p)
    expect(step(p, { type: 'confirmed' })).toBe(p)
    expect(step(null, { type: 'previewed', preview: PREVIEW })).toBeNull()
    expect(step(null, { type: 'confirmed' })).toBeNull()
  })

  it('keeps a created secret while confirming or done, and dismiss forgets everything', () => {
    const created = {
      token: {
        id: 'k-1',
        name: 'ci',
        owner: 'u-1',
        workspace: 'w-1',
        workspace_slug: 'payments',
        actions: [],
        expires_at: '2026-11-26T12:00:00Z',
        last_used_at: null,
        revoked: false,
      },
      secret: 'kt_secret',
    }
    const done = step(step(step(previewed(), { type: 'confirm' }), { type: 'confirmed' }), { type: 'created', created })
    expect(done?.created?.secret).toBe('kt_secret')
    expect(step(asking(), { type: 'created', created })?.created).toBeNull()
    expect(step(done, { type: 'dismiss' })).toBeNull()
  })

  it('describes each phase in plain words', () => {
    expect(describeChange(asking())).toBe('Asking Keel what this changes…')
    expect(describeChange(previewed() as Change)).toBe(PREVIEW.summary)
    expect(describeChange(step(previewed(), { type: 'confirm' }) as Change)).toBe('Applying…')
    expect(describeChange(step(asking(), { type: 'refused', refusal: DENIED, hint: null }) as Change)).toBe(
      'Keel refused this change. Nothing was changed.',
    )
    const done = step(step(previewed(), { type: 'confirm' }), { type: 'confirmed' }) as Change
    expect(describeChange(done)).toBe('Done.')
  })
})
