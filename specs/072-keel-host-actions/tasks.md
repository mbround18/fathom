# Tasks: Keel host actions

**Input**: [spec.md](./spec.md), [plan.md](./plan.md)

## Phase 1: Server

- [ ] T001 [US2] Strictest approval for a limited run, tests first: `crates/keel-core/src/policy.rs`, used by `apps/keel/server/src/runs.rs` (FR-014)
- [ ] T002 [US1] `ConvergeTarget.profiles`, round-trip test, regenerated bindings: `crates/keel-protocol` (FR-004, FR-008)
- [ ] T003 [US1] Narrowed planning, `no_profiles`, summary and audit: `apps/keel/server/src/converge.rs`, tests in `tests/converge.rs` (FR-004–FR-007)
- [ ] T004 [US1] Migration `0024_converge_profiles.sql`; the retry keeps the choice (FR-007)

## Phase 2: Web

- [ ] T005 [US1] Store: profile choice, options kept, latest reply only: `features/converge/store.ts` (FR-003, FR-005)
- [ ] T006 [US1] "Run profiles" wording and the chooser: `HostConverge.tsx`, `ConvergePreview.tsx`, `derive.ts` (FR-001–FR-003, FR-006)
- [ ] T007 [US2] Host picker in `runs/StartRunDialog.tsx` with its rules in a tested module (FR-011–FR-013)
- [ ] T008 [US2] Upgrade on a host and on a selection (FR-009, FR-010)
- [ ] T009 [US3] Sync line on Hosts and Jobs (FR-015, FR-016)
- [ ] T010 e2e `tests/e2e/s072`, updated s068 and first-run specs, one screenshot review at 360 and 1280 px

## Phase 3: Finish

- [ ] T011 Guides: `docs/guides/keel` (run profiles, upgrade, sync now)
- [ ] T012 `shared` and `keel` gates, merge, one image
