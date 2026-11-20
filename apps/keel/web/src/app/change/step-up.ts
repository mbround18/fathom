/**
 * When Confirm needs a passkey from this browser first, for every change in Keel: the preview
 * asks for one, this session's check is not fresh, and the person has a passkey to use. A person
 * with none sends Confirm as it is and Keel answers `PasskeyEnrolmentRequired`, which opens the
 * enrol dialog; a prompt here could only fail.
 */
import type { Refusal } from '@/app/load'
import { useSession } from '@/app/session-store'

/** Keel answered `PasskeyEnrolmentRequired`: the change needs a passkey the person does not have. */
export const ENROL_FIRST: Refusal = {
  kind: 'error',
  code: 'passkey_required',
  message: 'This change needs a passkey. Register one, then confirm again.',
}

export function needsStepUp(preview: { step_up: boolean }): boolean {
  const verification = useSession.getState().me?.verification
  return preview.step_up && verification?.verified !== true && verification?.enrolled === true
}
