import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { announce, onChange, SETTLE_MS, type Change } from '@/app/live'

import { resetSession, signIn } from './session-helpers'

describe('live changes', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetSession()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('delivers changes that arrive close together once, as a batch', () => {
    const heard: (readonly Change[])[] = []
    const off = onChange((changes) => heard.push(changes))
    announce({ action: 'host_enroll', workspace: 'ws-1' })
    announce({ action: 'host_revoke', workspace: 'ws-1' })
    expect(heard).toEqual([])
    vi.advanceTimersByTime(SETTLE_MS)
    off()
    expect(heard).toEqual([[
      { action: 'host_enroll', workspace: 'ws-1' },
      { action: 'host_revoke', workspace: 'ws-1' },
    ]])
  })

  it('a pushed Changed is announced; a reply of that type is not', () => {
    const s = signIn()
    const heard: Change[] = []
    const off = onChange((changes) => heard.push(...changes))
    s.serverSend({ event: { type: 'Changed', data: { action: 'team_create', workspace: null } } })
    s.serverSend({ reply_to: 7, event: { type: 'Changed', data: { action: 'ignored', workspace: null } } })
    vi.advanceTimersByTime(SETTLE_MS)
    off()
    expect(heard).toEqual([{ action: 'team_create', workspace: null }])
  })

  it('an unsubscribed listener hears nothing', () => {
    const listener = vi.fn()
    onChange(listener)()
    announce({ action: 'team_create', workspace: null })
    vi.advanceTimersByTime(SETTLE_MS)
    expect(listener).not.toHaveBeenCalled()
  })
})
