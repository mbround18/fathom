import { defineConfig, devices } from '@playwright/test'

import { autoWorkers } from '../../../ui/tests/support/workers.js'

/**
 * One project per user story (spec 055 tasks.md T010), plus `shell` for the sign-in gate and
 * transport. Every story runs against the fake backend; nothing here talks to a real server.
 *
 * Run one story: `pnpm --filter @companion/keel-web e2e --project us1`. Spec 060's specs are the
 * `s060` project, spec 061's `s061`, spec 063's `s063`, spec 064's `s064`, spec 066's `s066`,
 * spec 067's `s067`, spec 068's `s068`, spec 069's `s069`,
 * spec 072's `s072`, spec 073's `s073`.
 */
const STORIES = ['shell', 'us1', 'us2', 'us3', 'us4', 'us5', 'us6', 'us7', 'us8', 'us9', 'us10'] as const

/** `KEEL_E2E_PORT` moves the preview, so several worktrees can run a story at once. */
const PORT = Number(process.env.KEEL_E2E_PORT ?? 4184)
const ORIGIN = `http://localhost:${String(PORT)}`

const workers = autoWorkers()

export default defineConfig({
  fullyParallel: true,
  // Sized from the machine's current load and free memory (CLAUDE.md: one shared box);
  // `PLAYWRIGHT_WORKERS=<n>` overrides.
  ...(workers === undefined ? {} : { workers }),
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: [['list'], ...(process.env.CI ? [['html', { open: 'never' }] as const] : [])],
  use: {
    baseURL: ORIGIN,
    trace: 'retain-on-failure',
  },
  projects: [
    ...STORIES.map((story) => ({
      name: story,
      testDir: `./tests/e2e/${story}`,
      use: { ...devices['Desktop Chrome'] },
    })),
    // Spec 060 (enrolment and System Settings): its specs sit at the top of tests/e2e.
    {
      name: 's060',
      testDir: './tests/e2e',
      testMatch: /\/(enroll|settings-[a-z]+|polish-screens)\.spec\.ts$/,
      use: { ...devices['Desktop Chrome'] },
    },
    // Spec 061 (update notice and self-update). Name its specs `update-*.spec.ts`: the `s060`
    // match above would also pick up an `s061/settings-*.spec.ts`.
    {
      name: 's061',
      testDir: './tests/e2e/s061',
      use: { ...devices['Desktop Chrome'] },
    },
    // Spec 063 (guided UI and in-app help). Never name its specs `enroll.spec.ts` or
    // `settings-*.spec.ts`: the `s060` match above would run them too.
    {
      name: 's063',
      testDir: './tests/e2e/s063',
      use: { ...devices['Desktop Chrome'] },
    },
    // Spec 064 (run approval). The same naming rule as `s063`.
    {
      name: 's064',
      testDir: './tests/e2e/s064',
      use: { ...devices['Desktop Chrome'] },
    },
    // Spec 066 (workspaces, the repository catalog and hosts). The same naming rule as `s063`.
    {
      name: 's066',
      testDir: './tests/e2e/s066',
      use: { ...devices['Desktop Chrome'] },
    },
    // Spec 067 (relays and zones). The same naming rule as `s063`.
    {
      name: 's067',
      testDir: './tests/e2e/s067',
      use: { ...devices['Desktop Chrome'] },
    },
    // Spec 068 (converge). The same naming rule as `s063`.
    {
      name: 's068',
      testDir: './tests/e2e/s068',
      use: { ...devices['Desktop Chrome'] },
    },
    // Spec 069 (linked sign-in identities). The same naming rule as `s063`.
    {
      name: 's069',
      testDir: './tests/e2e/s069',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 's070',
      testDir: './tests/e2e/s070',
      use: { ...devices['Desktop Chrome'] },
    },
    // Spec 072 (host actions). The same naming rule as `s063`.
    {
      name: 's072',
      testDir: './tests/e2e/s072',
      use: { ...devices['Desktop Chrome'] },
    },
    // Spec 073 (automatic runs). The same naming rule as `s063`.
    {
      name: 's073',
      testDir: './tests/e2e/s073',
      use: { ...devices['Desktop Chrome'] },
    },
    // The workspace setup checklist and the first sync's progress. The same naming rule as `s063`.
    {
      name: 'home',
      testDir: './tests/e2e/home',
      use: { ...devices['Desktop Chrome'] },
    },
    // Cross-page journeys: a person's path through several pages, from an empty instance.
    {
      name: 'journey',
      testDir: './tests/e2e/journey',
      use: { ...devices['Desktop Chrome'] },
    },
    // Spec 065: screenshot goldens taken before the shared kit move. Opt in with KEEL_GOLDENS=1:
    // they were made on the dev box, and another machine's rendering would not match them.
    ...(process.env.KEEL_GOLDENS
      ? [{ name: 's065', testDir: './tests/e2e/s065', use: { ...devices['Desktop Chrome'] } }]
      : []),
  ],
  webServer: {
    // The production bundle, as the server ships it. Built rather than served by the dev server.
    command:
      'pnpm exec vite build --outDir dist-e2e && ' +
      `pnpm exec vite preview --outDir dist-e2e --port ${String(PORT)} --strictPort`,
    url: ORIGIN,
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
