/** When Confirm asks for a passkey first: the one rule every change in Keel shares. */
import { beforeEach, describe, expect, it } from 'vitest'

import { needsStepUp } from '@/app/change/step-up'
import { useSession } from '@/app/session-store'

import { ME } from './session-helpers'

function as(verified: boolean, enrolled: boolean): void {
  useSession.setState({ me: { ...ME, verification: { ...ME.verification, verified, enrolled } } })
}

describe('needsStepUp', () => {
  beforeEach(() => as(false, true))

  it('asks when the preview needs it and the check is stale', () => {
    expect(needsStepUp({ step_up: true })).toBe(true)
  })

  it('does not ask when the preview does not need it', () => {
    expect(needsStepUp({ step_up: false })).toBe(false)
  })

  it('does not ask inside the step-up window', () => {
    as(true, true)
    expect(needsStepUp({ step_up: true })).toBe(false)
  })

  it('does not ask a person with no passkey: Keel answers PasskeyEnrolmentRequired instead', () => {
    as(false, false)
    expect(needsStepUp({ step_up: true })).toBe(false)
  })

  it('does not ask while signed out', () => {
    useSession.setState({ me: null })
    expect(needsStepUp({ step_up: true })).toBe(false)
  })
})
