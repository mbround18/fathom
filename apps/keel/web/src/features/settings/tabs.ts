/**
 * Settings' tabs and who sees them (spec 060, contracts/web-ui.md "Navigation"; spec 066 R10).
 * Owners and admins see Tokens, Identity and System. Archiving a workspace is a row action on
 * Teams → Workspaces, and its repository and forge are under Repository → Source, so a `ws_admin`
 * has no Settings tab of their own. The System tab is owner and admin since
 * spec 061 (FR-024), with sections shaped by role. The join token, enrolment snippet and relays
 * moved to the Hosts page's Enrollment and Relays tabs (`features/hosts/EnrollmentTab.tsx`). An unknown or forbidden tab goes to
 * Tokens. The server decides again on every command; this only decides what to draw.
 */
import type { InstanceRole } from '@/protocol/wire'

export type SettingsTab = 'tokens' | 'identity' | 'system'

export const DEFAULT_TAB: SettingsTab = 'tokens'

export const TAB_LABEL: Record<SettingsTab, string> = {
  tokens: 'Tokens',
  identity: 'Identity',
  system: 'System',
}

/** Whether `role` sees the instance-wide settings (and may create a workspace). */
export function canSeeSettings(role: InstanceRole | null | undefined): boolean {
  return role === 'owner' || role === 'admin'
}

/** The tabs this person sees, in order. */
export function visibleTabs(role: InstanceRole | null | undefined): SettingsTab[] {
  return canSeeSettings(role) ? ['tokens', 'identity', 'system'] : []
}

/** Whether the nav shows Settings: whenever any tab is visible. */
export function showsSettings(role: InstanceRole | null | undefined): boolean {
  return visibleTabs(role).length > 0
}

/** `tab` when it is visible, else the default tab. */
export function resolveTab(tab: string | null | undefined, role: InstanceRole | null | undefined): SettingsTab {
  return visibleTabs(role).find((t) => t === tab) ?? DEFAULT_TAB
}

export function settingsPath(tab: SettingsTab): string {
  return `/settings/${tab}`
}
