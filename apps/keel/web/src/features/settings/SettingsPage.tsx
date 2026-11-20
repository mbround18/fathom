/**
 * Settings (spec 060, spec 066 R10), at `/settings/:tab`: only what is instance-wide (`tabs.ts`).
 * Owners and admins see Tokens, Identity, Enrollment and System; the System tab is shaped by role
 * (spec 061 FR-024). An unknown or forbidden tab is
 * replaced by Tokens; anyone else is told the page is for admins (the server refuses its reads anyway).
 *
 * Changes go through the governance confirm dialog; a Roll from Tokens opens the Enroll dialog's
 * result step, so both are mounted here.
 */
import { CertificateIcon, GearSixIcon, IdentificationCardIcon, KeyIcon, ShieldStarIcon } from '@phosphor-icons/react'
import { useEffect, type ReactNode } from 'react'
import { EmptyState, navigate, Page, PageHeader, Tabs, type Params } from '@companion/ui/kit'

import { useSession } from '@/app/session-store'
import { EnrollDialog } from '@/features/hosts/EnrollDialog'

import { EnrollmentTab } from './EnrollmentTab'
import { IdentityTab } from './IdentityTab'
import { SystemTab } from './SystemTab'
import { resolveTab, settingsPath, TAB_LABEL, visibleTabs, type SettingsTab } from './tabs'
import { TokensTab } from './TokensTab'


const ICON: Record<SettingsTab, ReactNode> = {
  tokens: <KeyIcon aria-hidden />,
  identity: <IdentificationCardIcon aria-hidden />,
  enrollment: <CertificateIcon aria-hidden />,
  system: <ShieldStarIcon aria-hidden />,
}

/** Workspace tabs that moved out of Settings, so old links and bookmarks still land. */
const MOVED: Record<string, string> = {
  workspace: '/teams',
  hosts: '/hosts?tab=enrollment',
  relays: '/hosts?tab=relays',
}

function Panel({ tab }: { tab: SettingsTab }) {
  switch (tab) {
    case 'tokens':
      return <TokensTab />
    case 'identity':
      return <IdentityTab />
    case 'enrollment':
      return <EnrollmentTab />
    case 'system':
      return <SystemTab />
  }
}

export default function SettingsPage({ params }: { params: Params }) {
  const me = useSession((s) => s.me)
  const role = me?.instance_role
  const asked = params.tab
  const tab = resolveTab(asked, role)
  const tabs = visibleTabs(role)

  // A workspace tab that moved to the Hosts page goes there; an unknown, forbidden or missing tab is
  // replaced, so the address says what is shown.
  const moved = asked === undefined ? undefined : MOVED[asked]
  useEffect(() => {
    if (moved) navigate(moved, { replace: true })
    else if (tabs.length > 0 && asked !== tab) navigate(settingsPath(tab), { replace: true })
  }, [asked, moved, tab, tabs.length])

  return (
    <Page name="settings" labelledBy="settings-title">
      <PageHeader
        id="settings-title"
        title="Settings"
        description="Instance-wide: every token, how roles come from your identity provider, how hosts enroll, and this Keel's build."
      />
      {tabs.length === 0 ? (
        <EmptyState icon={<GearSixIcon aria-hidden />} title="For admins">
          Settings are managed by the instance&apos;s owners and admins.
        </EmptyState>
      ) : (
        <Tabs
          label="Settings"
          items={tabs.map((t) => ({ value: t, label: TAB_LABEL[t], icon: ICON[t] }))}
          value={tab}
          onChange={(t) => {
            navigate(settingsPath(t))
          }}
        >
          <Panel tab={tab} />
        </Tabs>
      )}
      <EnrollDialog />
    </Page>
  )
}
