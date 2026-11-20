/**
 * Settings' tabs and who sees them (spec 060, contracts/web-ui.md "Navigation"; spec 066 R10).
 *
 * The rule: Settings holds only what is instance-wide. Anything that belongs to one workspace is
 * on the workspace pages (Hosts → Enrollment and Relays for its join token, pre-approved tokens,
 * zones and relays; Repository → Source for its repository and forge) or on Teams → Workspaces
 * (create, archive). So a `ws_admin` has no Settings tab of their own.
 *
 * Owners and admins see Tokens (every token on the instance), Identity (the role mapping),
 * Enrollment (the snippet every Enroll dialog shows, Keel's join signing key and relay-link key)
 * and System (the build and updates; for owners, the System workspace's switch and its profiles),
 * shaped by role since spec 061 (FR-024). An unknown or forbidden tab goes to Tokens. The server
 * decides again on every command; this only decides what to draw.
 */
import type { InstanceRole } from '@/protocol/wire'

export type SettingsTab = 'tokens' | 'identity' | 'enrollment' | 'system'

export const DEFAULT_TAB: SettingsTab = 'tokens'

export const TAB_LABEL: Record<SettingsTab, string> = {
  tokens: 'Tokens',
  identity: 'Identity',
  enrollment: 'Enrollment',
  system: 'System',
}

/** Whether `role` sees the instance-wide settings (and may create a workspace). */
export function canSeeSettings(role: InstanceRole | null | undefined): boolean {
  return role === 'owner' || role === 'admin'
}

/** The tabs this person sees, in order. */
export function visibleTabs(role: InstanceRole | null | undefined): SettingsTab[] {
  return canSeeSettings(role) ? ['tokens', 'identity', 'enrollment', 'system'] : []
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
