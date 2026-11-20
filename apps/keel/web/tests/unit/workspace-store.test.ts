/**
 * Spec 066 T030 (R1): the current workspace. `?ws=<slug>` first, then `localStorage["keel.workspace"]`,
 * then the first visible workspace. Archived and vanished ones are skipped, and the address and the
 * stored choice follow whatever was resolved, replacing the history entry rather than pushing one.
 */
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  isWorkspacePath,
  linkSwitch,
  resolveWorkspace,
  SLUG_PATTERN,
  slugFromName,
  STORAGE_KEY,
  useCurrentWorkspace,
  useWorkspaceStore,
  useWorkspaceSync,
  visibleWorkspaces,
  withWorkspace,
} from '@/app/workspace-store'
import { useGovernance } from '@/features/teams/store'
import type { WorkspaceInfo } from '@/protocol/wire'

function ws(slug: string, over: Partial<WorkspaceInfo> = {}): WorkspaceInfo {
  return {
    id: `id-${slug}`,
    slug,
    name: slug.toUpperCase(),
    created: '2026-11-01T00:00:00Z',
    archived: false,
    projects: [],
    system: false,
    primary_binding: null,
    ...over,
  }
}

const OPS = ws('ops')
const PAYMENTS = ws('payments')
const ARCHIVED = ws('attic', { archived: true })
const SYSTEM = ws('a-system', { system: true })

describe('visibleWorkspaces', () => {
  it('drops archived ones and orders by slug, the System workspace last', () => {
    expect(visibleWorkspaces([PAYMENTS, SYSTEM, ARCHIVED, OPS]).map((w) => w.slug)).toEqual([
      'ops',
      'payments',
      'a-system',
    ])
  })
})

describe('resolveWorkspace', () => {
  const all = [PAYMENTS, OPS, ARCHIVED]

  it('is nothing while the list loads, or when there is none', () => {
    expect(resolveWorkspace(null, 'ops', 'ops')).toBeNull()
    expect(resolveWorkspace([], 'ops', 'ops')).toBeNull()
  })

  it('takes the address first', () => {
    expect(resolveWorkspace(all, 'payments', 'ops')?.slug).toBe('payments')
  })

  it('then the stored choice', () => {
    expect(resolveWorkspace(all, null, 'payments')?.slug).toBe('payments')
  })

  it('then the first visible workspace', () => {
    expect(resolveWorkspace(all, null, null)?.slug).toBe('ops')
  })

  it('skips an archived or vanished workspace at either step', () => {
    expect(resolveWorkspace(all, 'attic', 'payments')?.slug).toBe('payments')
    expect(resolveWorkspace(all, 'gone', 'attic')?.slug).toBe('ops')
    expect(resolveWorkspace(all, 'gone', 'also-gone')?.slug).toBe('ops')
  })
})

describe('isWorkspacePath', () => {
  it('is true for the workspace sections and the pages under them', () => {
    for (const path of ['/runs', '/runs/run-1', '/reviews', '/bindings', '/repository', '/receivers', '/inventory', '/hosts']) {
      expect(isWorkspacePath(path), path).toBe(true)
    }
  })

  it('is false for instance-wide and personal pages, and for look-alikes', () => {
    for (const path of ['/', '/teams', '/users', '/settings/system', '/audit', '/migration', '/account/tokens', '/help', '/runsx']) {
      expect(isWorkspacePath(path), path).toBe(false)
    }
  })
})

describe('linkSwitch', () => {
  it('is the move from the stored workspace to the one the address chose', () => {
    expect(linkSwitch([OPS, PAYMENTS], 'ops', PAYMENTS)).toEqual({ from: OPS, to: PAYMENTS })
  })

  it('is nothing while loading, with nothing stored, or when nothing changed', () => {
    expect(linkSwitch(null, 'ops', PAYMENTS)).toBeNull()
    expect(linkSwitch([OPS, PAYMENTS], null, PAYMENTS)).toBeNull()
    expect(linkSwitch([OPS, PAYMENTS], 'ops', OPS)).toBeNull()
    expect(linkSwitch([OPS, PAYMENTS], 'ops', null)).toBeNull()
  })

  it('is a fallback, not a switch, when the stored one is archived or gone', () => {
    expect(linkSwitch([{ ...OPS, archived: true }, PAYMENTS], 'ops', PAYMENTS)).toBeNull()
    expect(linkSwitch([PAYMENTS], 'ops', PAYMENTS)).toBeNull()
  })
})

describe('withWorkspace', () => {
  it('sets ws and keeps the path, the other params and the fragment', () => {
    expect(withWorkspace('/runs?state=pending_approval#top', 'ops')).toBe('/runs?state=pending_approval&ws=ops#top')
    expect(withWorkspace('/runs?ws=old', 'ops')).toBe('/runs?ws=ops')
  })

  it('drops ws for no workspace', () => {
    expect(withWorkspace('/runs?ws=old&state=x', null)).toBe('/runs?state=x')
    expect(withWorkspace('/runs?ws=old', null)).toBe('/runs')
  })
})

describe('the store and the address', () => {
  beforeEach(() => {
    localStorage.clear()
    history.replaceState(null, '', '/runs')
    useWorkspaceStore.setState({ stored: null, pending: null, switched: null })
    useGovernance.setState({ workspaces: null, refused: {} })
    // The sync asks for the list; the test supplies it.
    vi.spyOn(useGovernance.getState(), 'load').mockImplementation(() => undefined)
  })

  function mount() {
    return renderHook(() => {
      useWorkspaceSync()
      return useCurrentWorkspace()
    })
  }

  it('resolves to the first visible workspace and writes it to the address and storage', () => {
    const view = mount()
    expect(view.result.current).toBeNull()
    act(() => {
      useGovernance.setState({ workspaces: [PAYMENTS, OPS] })
    })
    expect(view.result.current?.slug).toBe('ops')
    expect(location.search).toBe('?ws=ops')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('ops')
  })

  it('follows the address on load and remembers it', () => {
    history.replaceState(null, '', '/hosts?ws=payments')
    useGovernance.setState({ workspaces: [PAYMENTS, OPS] })
    const view = mount()
    expect(view.result.current?.slug).toBe('payments')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('payments')
  })

  it('a reload with no ws stays on the stored workspace', () => {
    localStorage.setItem(STORAGE_KEY, 'payments')
    useWorkspaceStore.setState({ stored: 'payments' })
    useGovernance.setState({ workspaces: [PAYMENTS, OPS] })
    const view = mount()
    expect(view.result.current?.slug).toBe('payments')
    expect(location.search).toBe('?ws=payments')
  })

  it('choosing replaces the history entry instead of pushing one', () => {
    useGovernance.setState({ workspaces: [PAYMENTS, OPS] })
    const view = mount()
    const before = history.length
    act(() => {
      useWorkspaceStore.getState().choose('payments')
    })
    expect(view.result.current?.slug).toBe('payments')
    expect(location.search).toBe('?ws=payments')
    expect(history.length).toBe(before)
    expect(localStorage.getItem(STORAGE_KEY)).toBe('payments')
  })

  it('puts ws back after a navigation drops it', () => {
    useGovernance.setState({ workspaces: [PAYMENTS, OPS] })
    mount()
    act(() => {
      history.pushState(null, '', '/hosts')
      dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(location.pathname).toBe('/hosts')
    expect(location.search).toBe('?ws=ops')
  })

  it('falls back when the current workspace is archived or vanishes', () => {
    useGovernance.setState({ workspaces: [PAYMENTS, OPS] })
    history.replaceState(null, '', '/runs?ws=payments')
    const view = mount()
    expect(view.result.current?.slug).toBe('payments')
    act(() => {
      useGovernance.setState({ workspaces: [{ ...PAYMENTS, archived: true }, OPS] })
    })
    expect(view.result.current?.slug).toBe('ops')
    expect(location.search).toBe('?ws=ops')
    act(() => {
      useGovernance.setState({ workspaces: [PAYMENTS] })
    })
    // ops vanished: the list is asked for once more (the answer is the same) before falling back.
    act(() => {
      useGovernance.setState({ workspaces: [PAYMENTS] })
    })
    expect(view.result.current?.slug).toBe('payments')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('payments')
  })

  it('a new workspace becomes current once the list holds it, not before', () => {
    useGovernance.setState({ workspaces: [OPS] })
    const view = mount()
    act(() => {
      useWorkspaceStore.getState().chooseWhenListed('payments')
    })
    expect(view.result.current?.slug).toBe('ops')
    expect(location.search).toBe('?ws=ops')
    act(() => {
      useGovernance.setState({ workspaces: [OPS, PAYMENTS] })
    })
    expect(view.result.current?.slug).toBe('payments')
    expect(location.search).toBe('?ws=payments')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('payments')
    expect(useWorkspaceStore.getState().pending).toBeNull()
  })

  it('a link to another workspace records the switch; choosing in the switcher does not', () => {
    localStorage.setItem(STORAGE_KEY, 'ops')
    useWorkspaceStore.setState({ stored: 'ops' })
    history.replaceState(null, '', '/repository?tab=source&ws=payments')
    useGovernance.setState({ workspaces: [PAYMENTS, OPS] })
    const view = mount()
    expect(view.result.current?.slug).toBe('payments')
    expect(useWorkspaceStore.getState().switched).toEqual({ from: 'ops', to: 'payments', path: '/repository' })
    act(() => {
      useWorkspaceStore.getState().choose('ops')
    })
    expect(useWorkspaceStore.getState().switched).toBeNull()
    expect(location.search).toBe('?tab=source&ws=ops')
  })

  it('an instance-wide page drops ws and keeps the stored workspace', () => {
    history.replaceState(null, '', '/settings/system?ws=payments')
    useGovernance.setState({ workspaces: [PAYMENTS, OPS] })
    const view = mount()
    expect(view.result.current?.slug).toBe('payments')
    expect(location.search).toBe('')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('payments')
    act(() => {
      useWorkspaceStore.getState().choose('ops')
    })
    expect(location.search).toBe('')
    act(() => {
      history.pushState(null, '', '/hosts')
      dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(location.search).toBe('?ws=ops')
  })

  it('clears ws when there is no workspace at all', () => {
    history.replaceState(null, '', '/runs?ws=gone')
    useGovernance.setState({ workspaces: [] })
    const view = mount()
    // An unknown slug asks for the list again first; the address holds until the answer lands.
    expect(location.search).toBe('?ws=gone')
    act(() => {
      useGovernance.setState({ workspaces: [] })
    })
    expect(view.result.current).toBeNull()
    expect(location.search).toBe('')
  })

  it('a link to a workspace made since the list loaded waits for the list, then opens it', () => {
    useGovernance.setState({ workspaces: [OPS] })
    history.replaceState(null, '', '/runs?ws=payments')
    const view = mount()
    expect(location.search).toBe('?ws=payments')
    act(() => {
      useGovernance.setState({ workspaces: [OPS, PAYMENTS] })
    })
    expect(view.result.current?.slug).toBe('payments')
    expect(location.search).toBe('?ws=payments')
  })
})

describe('slugFromName', () => {
  it('derives a valid slug from a name', () => {
    expect(slugFromName('Payments Prod')).toBe('payments-prod')
    expect(SLUG_PATTERN.test(slugFromName('Payments Prod'))).toBe(true)
    expect(slugFromName('x'.repeat(80))).toHaveLength(63)
  })

  it('the pattern refuses upper case and a leading dash', () => {
    expect(SLUG_PATTERN.test('Ops')).toBe(false)
    expect(SLUG_PATTERN.test('-ops')).toBe(false)
  })
})
