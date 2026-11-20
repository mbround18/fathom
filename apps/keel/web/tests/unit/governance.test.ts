import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useChange } from '@/app/change/store'
import { SETTLE_MS } from '@/app/live'
import { usePasskeys } from '@/features/passkeys/store'
import { useGovernance } from '@/features/teams/store'
import type { Cmd, PasskeyAssertion, Preview } from '@/protocol/wire'

import type { FakeSocket } from './fake-socket'
import { frames, lastCmd, ME, resetSession, signIn } from './session-helpers'

function answer(s: FakeSocket, type: string, ...events: unknown[]) {
  const cmd = lastCmd(s, type)
  if (!cmd) throw new Error(`no ${type} was sent`)
  for (const event of events) s.serverSend({ reply_to: cmd.id, event })
}

const preview = (over: Partial<Preview> = {}): Preview => ({
  preview_id: 'p-1',
  action: 'grant_add',
  summary: 'Give Platform operator on payments',
  affected: ['Ada Lovelace', 'Grace Hopper'],
  step_up: false,
  expires_at: '2026-10-27T12:15:00Z',
  ...over,
})

const ASSERTION = {
  ceremony: 'c-1',
  credential: {
    id: 'Bw',
    rawId: 'Bw',
    response: { authenticatorData: 'BA', clientDataJSON: 'BQ', signature: 'Bg', userHandle: null },
    type: 'public-key',
  },
} as unknown as PasskeyAssertion

const GRANT_DATA = { team: 't-1', workspace: 'w-1', role: 'operator' as const, profiles: [] }
const GRANT: Cmd = { type: 'PreviewGrantAdd', data: GRANT_DATA }

beforeEach(() => {
  resetSession()
  useChange.getState().dismiss()
  useGovernance.setState({ workspaces: null, teams: null, users: null, tokens: null, refused: {} })
  usePasskeys.getState().close()
})

describe('lists', () => {
  it('keeps each list, and a refusal verbatim in its place', () => {
    const s = signIn()
    const g = useGovernance.getState()
    g.load('teams')
    g.load('users')
    answer(s, 'ListTeams', { type: 'Teams', data: { items: [] } })
    answer(s, 'ListUsers', { type: 'Denied', data: { action: 'list_users', reason: 'instance_admin_only' } })
    expect(useGovernance.getState().teams).toEqual([])
    expect(useGovernance.getState().users).toBeNull()
    expect(useGovernance.getState().refused.users).toEqual({
      kind: 'denied',
      action: 'list_users',
      reason: 'instance_admin_only',
    })
  })
})

describe('changes', () => {
  it('previews, confirms, and reloads the lists on show', () => {
    const s = signIn()
    useGovernance.getState().load('teams')
    answer(s, 'ListTeams', { type: 'Teams', data: { items: [] } })

    useChange.getState().propose('Add grant', GRANT)
    expect(lastCmd(s, 'PreviewGrantAdd')?.cmd?.data).toEqual(GRANT_DATA)
    expect(useChange.getState().change?.phase).toBe('asking')

    answer(s, 'PreviewGrantAdd', { type: 'Preview', data: preview() })
    expect(useChange.getState().change?.preview?.affected).toEqual(['Ada Lovelace', 'Grace Hopper'])

    void useChange.getState().confirm()
    expect(lastCmd(s, 'Confirm')?.cmd?.data).toEqual({ preview_id: 'p-1' })
    const before = frames(s).filter((f) => f.cmd?.type === 'ListTeams').length
    answer(s, 'Confirm', { type: 'Confirmed', data: { preview_id: 'p-1' } })
    expect(useChange.getState().change?.phase).toBe('done')
    // The list reloads on the server's Changed push, not on the reply.
    expect(frames(s).filter((f) => f.cmd?.type === 'ListTeams').length).toBe(before)
  })

  it('shows a Denied preview verbatim and confirms nothing', () => {
    const s = signIn()
    useChange.getState().propose('Add grant', GRANT)
    answer(s, 'PreviewGrantAdd', { type: 'Denied', data: { action: 'preview_grant_add', reason: 'no_grant' } })
    const c = useChange.getState().change
    expect(c?.phase).toBe('refused')
    expect(c?.refusal).toEqual({ kind: 'denied', action: 'preview_grant_add', reason: 'no_grant' })
    void useChange.getState().confirm()
    expect(lastCmd(s, 'Confirm')).toBeUndefined()
  })

  it('asks for a passkey when the preview needs step-up and the session has not verified', async () => {
    const s = signIn({ ...ME, verification: { ...ME.verification, enrolled: true } })
    const requestStepUp = vi.fn().mockResolvedValue(ASSERTION)
    usePasskeys.setState({ requestStepUp })
    useChange.getState().propose('Add grant', GRANT)
    answer(s, 'PreviewGrantAdd', { type: 'Preview', data: preview({ step_up: true }) })

    await useChange.getState().confirm()
    expect(requestStepUp).toHaveBeenCalledWith('Give Platform operator on payments')
    expect(lastCmd(s, 'Confirm')?.cmd?.data).toEqual({ preview_id: 'p-1', step_up: ASSERTION })
  })

  it('a cancelled passkey prompt goes back to the preview without confirming', async () => {
    const s = signIn({ ...ME, verification: { ...ME.verification, enrolled: true } })
    usePasskeys.setState({ requestStepUp: vi.fn().mockResolvedValue(null) })
    useChange.getState().propose('Add grant', GRANT)
    answer(s, 'PreviewGrantAdd', { type: 'Preview', data: preview({ step_up: true }) })
    await useChange.getState().confirm()
    expect(useChange.getState().change?.phase).toBe('preview')
    expect(lastCmd(s, 'Confirm')).toBeUndefined()
  })

  it('a session verified within its window confirms without a new assertion', async () => {
    const s = signIn({ ...ME, verification: { ...ME.verification, enrolled: true, verified: true } })
    const requestStepUp = vi.fn()
    usePasskeys.setState({ requestStepUp })
    useChange.getState().propose('Add grant', GRANT)
    answer(s, 'PreviewGrantAdd', { type: 'Preview', data: preview({ step_up: true }) })
    await useChange.getState().confirm()
    expect(requestStepUp).not.toHaveBeenCalled()
    expect(lastCmd(s, 'Confirm')?.cmd?.data).toEqual({ preview_id: 'p-1' })
  })

  it('no passkey enrolled: the refusal says so and opens enrolment', async () => {
    const s = signIn()
    useChange.getState().propose('Add grant', GRANT)
    answer(s, 'PreviewGrantAdd', { type: 'Preview', data: preview({ step_up: true }) })
    await useChange.getState().confirm()
    answer(s, 'Confirm', { type: 'PasskeyEnrolmentRequired' })
    expect(useChange.getState().change?.refusal).toMatchObject({ code: 'passkey_required' })
    expect(usePasskeys.getState().dialog).toEqual({ kind: 'enrol', required: true })
  })

  it('keeps a new token secret only until the dialog closes', async () => {
    const s = signIn({ ...ME, verification: { ...ME.verification, verified: true } })
    useChange.getState().propose('New API token', {
      type: 'PreviewApiTokenCreate',
      data: { name: 'ci', workspace: 'w-1', actions: ['list_teams'], expires_in_days: 30 },
    })
    answer(s, 'PreviewApiTokenCreate', { type: 'Preview', data: preview({ action: 'api_token_create', step_up: true }) })
    await useChange.getState().confirm()
    const token = {
      id: 'k-1',
      name: 'ci',
      owner: 'u-1',
      workspace: 'w-1',
      workspace_slug: 'payments',
      actions: ['list_teams'],
      expires_at: '2026-11-26T12:00:00Z',
      last_used_at: null,
      revoked: false,
    }
    answer(
      s,
      'Confirm',
      { type: 'Confirmed', data: { preview_id: 'p-1' } },
      { type: 'ApiTokenCreated', data: { token, secret: 'kt_secret' } },
    )
    expect(useChange.getState().change?.created?.secret).toBe('kt_secret')
    useChange.getState().dismiss()
    expect(useChange.getState().change).toBeNull()
  })

  it('ignores a reply for a change that was dismissed', () => {
    const s = signIn()
    useChange.getState().propose('Add grant', GRANT)
    useChange.getState().dismiss()
    answer(s, 'PreviewGrantAdd', { type: 'Preview', data: preview() })
    expect(useChange.getState().change).toBeNull()
  })

  it('a pushed Changed reloads the lists that are loaded', () => {
    vi.useFakeTimers()
    try {
      const s = signIn()
      useGovernance.getState().load('teams')
      answer(s, 'ListTeams', { type: 'Teams', data: { items: [] } })
      const before = frames(s).filter((f) => f.cmd?.type === 'ListTeams').length
      s.serverSend({ event: { type: 'Changed', data: { action: 'team_create', workspace: null } } })
      s.serverSend({ event: { type: 'Changed', data: { action: 'team_member_add', workspace: null } } })
      vi.advanceTimersByTime(SETTLE_MS)
      // Two changes close together reload once.
      expect(frames(s).filter((f) => f.cmd?.type === 'ListTeams').length).toBe(before + 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a refusal reaches onRefusal and the explainer, and stays in the dialog', () => {
    const s = signIn()
    const onRefusal = vi.fn()
    useChange.getState().propose('Add grant', GRANT, undefined, { onRefusal, explain: () => 'Ask an admin.' })
    answer(s, 'PreviewGrantAdd', { type: 'OpError', data: { code: 'checks_unsupported', message: 'No.' } })
    expect(onRefusal).toHaveBeenCalledWith({ kind: 'error', code: 'checks_unsupported', message: 'No.' })
    expect(useChange.getState().change).toMatchObject({ phase: 'refused', hint: 'Ask an admin.' })
  })

  it('offline: the change is refused at once, in plain words', () => {
    useChange.getState().propose('Add grant', GRANT)
    expect(useChange.getState().change?.refusal).toMatchObject({ code: 'offline' })
  })
})
