import { describe, expect, it } from 'vitest'

import { canSeeSettings, resolveTab, showsSettings, visibleTabs } from '@/features/settings/tabs'

const ALL = ['tokens', 'identity', 'enrollment', 'system']

describe('settings tabs', () => {
  it('owners see every tab, Tokens first and System last', () => {
    expect(visibleTabs('owner')).toEqual(ALL)
  })
  it('admins see every tab, System included (spec 061 FR-024)', () => {
    expect(visibleTabs('admin')).toEqual(ALL)
  })
  it('users and nobody see none, and no nav entry; a workspace admin archives from Teams and sets up the repository on Repository', () => {
    expect(visibleTabs('user')).toEqual([])
    expect(visibleTabs(null)).toEqual([])
    expect(canSeeSettings('user')).toBe(false)
    expect(canSeeSettings('admin')).toBe(true)
    expect(canSeeSettings('owner')).toBe(true)
    expect(showsSettings('user')).toBe(false)
    expect(showsSettings('owner')).toBe(true)
  })
  it('an unknown or forbidden tab goes to Tokens', () => {
    expect(resolveTab('system', 'owner')).toBe('system')
    expect(resolveTab('system', 'admin')).toBe('system')
    expect(resolveTab('system', 'user')).toBe('tokens')
    expect(resolveTab('workspace', 'owner')).toBe('tokens')
    expect(resolveTab('nope', 'owner')).toBe('tokens')
    expect(resolveTab(undefined, 'owner')).toBe('tokens')
  })
})
