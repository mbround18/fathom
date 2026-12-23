# Tasks: Keel automatic runs

**Input**: [spec.md](./spec.md), [plan.md](./plan.md)

## Phase 1: Contract

- [x] T001 Pure rules, tests first: `crates/keel-core/src/automation.rs` (FR-002, FR-004 to FR-010, FR-013)
- [x] T002 Wire types, commands, events, audit kinds, round-trip tests, bindings: `crates/keel-protocol`
- [x] T003 Migration `0025_automations.sql`; `KEEL_AUTOMATIC_RUNS` (FR-019)

## Phase 2: Server

- [x] T004 [US1] Check results and host drift when a converge ends (FR-013, FR-015)
- [x] T005 [US1] `expect_commit`, `Origin` on converge creation (FR-014, FR-017)
- [x] T006 [US1] Save, list, get, schedule and the dry-run turn (FR-001 to FR-003)
- [x] T007 [US2] Sign-off, Auto turns, pauses (FR-004, FR-006, FR-008 to FR-012)
- [x] T008 [US3] YOLO rollouts and checks (FR-005, FR-007)
- [x] T009 [US4] Pause, resume, delete, run now, workspace hold, audit (FR-016, FR-018)

## Phase 3: Web

- [ ] T010 [US1] Automatic runs list, editor, detail; report; Apply these changes
- [ ] T011 [US2] [US3] Sign-off dialog, states and pause reasons, YOLO warning
- [ ] T012 [US4] Pause all; drift on Hosts; origin on runs; audit sentences
- [ ] T013 e2e `tests/e2e/s073`, one screenshot review at 360 and 1280 px

## Phase 4: Finish

- [ ] T014 Guide `docs/guides/keel/automatic-runs.md`, links, configuration reference
- [ ] T015 `keel` gate, merge
