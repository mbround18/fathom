/**
 * Hosts → Enrollment: what decides how a host gets into this workspace.
 *
 * - the workspace's join token, for its admins;
 * - pre-approved tokens, for anyone who may operate it (creating one is for its admins).
 *
 * The snippet every Enroll dialog shows and Keel's join signing key are instance-wide, so they
 * are on Settings → Enrollment. The server decides again on every command; this only decides
 * what to draw.
 */
import { lazy, Suspense } from 'react'
import { LoadState } from '@companion/ui/kit'

import { useSession } from '@/app/session-store'

import { canAdminister, canOperate } from './workspaces'

const JoinToken = lazy(() => import('@/features/settings/HostsTab'))
const PreapprovedTokens = lazy(() => import('./PreapprovedTokens'))

export default function EnrollmentTab({ workspace }: { workspace: string }) {
  const me = useSession((s) => s.me)
  const admin = canAdminister(me, workspace)
  return (
    <div className="flex min-w-0 flex-col gap-8">
      <Suspense fallback={<LoadState loading label="Loading…" />}>
        {admin && <JoinToken />}
        {canOperate(me, workspace) && <PreapprovedTokens workspace={workspace} canAdmin={admin} />}
      </Suspense>
    </div>
  )
}
