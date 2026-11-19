/** Shared setup for the spec 070 stories: a workspace, its hosts and its join side. */
import { fixtures, type FakeBackend } from '../../support/fake-backend'
import { FakeHosts, FakeJoin } from '../../support/fake-hosts'
import { WORKSPACE } from '../../support/fake-repos'
import type { TeamRole } from '../../../src/protocol/wire'

export function workspace(backend: FakeBackend, role: TeamRole = 'ws_admin'): { hosts: FakeHosts; join: FakeJoin } {
  backend.me = fixtures.me({
    instance_role: 'user',
    grants: [{ workspace: WORKSPACE, workspace_slug: 'ops', role, profiles: [] }],
    verification: fixtures.verification({ verified: true }),
  })
  backend.on('ListWorkspaces', () => [
    {
      type: 'Workspaces',
      data: {
        items: [
          { id: WORKSPACE, slug: 'ops', name: 'Ops', created: '2026-10-27T12:00:00Z', archived: false, projects: [], system: false, primary_binding: null },
        ],
      },
    },
  ])
  const hosts = new FakeHosts(backend)
  return { hosts, join: new FakeJoin(backend, hosts) }
}
