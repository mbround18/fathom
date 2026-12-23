/**
 * The route table. Every page is its own chunk (`React.lazy`), so the sign-in page never loads a
 * section and the sections load only when visited. Patterns are `/literal/:param`; a story adds
 * its detail routes (`/runs/:id`, ...) here.
 */
import { lazy, Suspense, useEffect, type ComponentType, type LazyExoticComponent } from 'react'
import { matchPath, navigate, PageErrorBoundary, usePath, type Params } from '@companion/ui/kit'

import { ACCOUNT_PASSKEYS, ACCOUNT_SIGN_IN, ACCOUNT_TOKENS, HOME } from './nav'

interface Route {
  pattern: string
  page: LazyExoticComponent<ComponentType<{ params: Params }>>
}

const ROUTES: readonly Route[] = [
  { pattern: '/runs', page: lazy(() => import('@/features/runs/RunsPage')) },
  { pattern: '/runs/:id', page: lazy(() => import('@/features/runs/RunPage')) },
  { pattern: '/automatic-runs', page: lazy(() => import('@/features/automations/AutomationsPage')) },
  { pattern: '/automatic-runs/new', page: lazy(() => import('@/features/automations/EditorPage')) },
  { pattern: '/automatic-runs/:id', page: lazy(() => import('@/features/automations/AutomationPage')) },
  { pattern: '/automatic-runs/:id/edit', page: lazy(() => import('@/features/automations/EditorPage')) },
  { pattern: '/reviews', page: lazy(() => import('@/features/reviews/ReviewsPage')) },
  { pattern: '/bindings', page: lazy(() => import('@/features/bindings/BindingsPage')) },
  { pattern: '/repository', page: lazy(() => import('@/features/repository/RepositoryPage')) },
  { pattern: '/receivers', page: lazy(() => import('@/features/receivers/ReceiversPage')) },
  { pattern: '/inventory', page: lazy(() => import('@/features/inventory/InventoryPage')) },
  { pattern: '/hosts', page: lazy(() => import('@/features/hosts/HostsPage')) },
  { pattern: '/teams', page: lazy(() => import('@/features/teams/TeamsPage')) },
  { pattern: '/users', page: lazy(() => import('@/features/users/UsersPage')) },
  { pattern: '/audit', page: lazy(() => import('@/features/audit/AuditPage')) },
  { pattern: '/settings', page: lazy(() => import('@/features/settings/SettingsPage')) },
  { pattern: '/settings/:tab', page: lazy(() => import('@/features/settings/SettingsPage')) },
  { pattern: '/migration', page: lazy(() => import('@/features/migration/MigrationPage')) },
  { pattern: ACCOUNT_PASSKEYS, page: lazy(() => import('@/features/passkeys/PasskeysPage')) },
  { pattern: ACCOUNT_SIGN_IN, page: lazy(() => import('@/features/account/SignInMethodsPage')) },
  { pattern: ACCOUNT_TOKENS, page: lazy(() => import('@/features/account/ApiTokensPage')) },
  { pattern: '/help', page: lazy(() => import('@/help/HelpPage')) },
  { pattern: '/help/:guide', page: lazy(() => import('@/help/HelpPage')) },
]

const NotFound = lazy(() => import('@/pages/NotFound'))

export function PageFallback() {
  return (
    <div role="status" aria-label="Loading" data-pane-state="loading" className="flex items-center gap-2 p-4 text-xs text-muted-foreground">
      <span aria-hidden className="size-1.5 animate-pulse bg-accent-neon motion-reduce:animate-none" />
      Loading…
    </div>
  )
}

function GoHome() {
  useEffect(() => {
    navigate(HOME, { replace: true })
  }, [])
  return <PageFallback />
}

function Routed({ path }: { path: string }) {
  if (path === '/') return <GoHome />
  for (const { pattern, page: Page } of ROUTES) {
    const params = matchPath(pattern, path)
    if (params)
      return (
        <Suspense fallback={<PageFallback />}>
          <Page key={pattern} params={params} />
        </Suspense>
      )
  }
  return (
    <Suspense fallback={<PageFallback />}>
      <NotFound />
    </Suspense>
  )
}

/** The page for the current path. A page that throws shows the error there; another path clears it. */
export function AppRoutes() {
  const path = usePath()
  return (
    <PageErrorBoundary key={path}>
      <Routed path={path} />
    </PageErrorBoundary>
  )
}
