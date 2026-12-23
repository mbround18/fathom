# Implementation Plan: Keel automatic runs

**Branch**: `keel-automatic-runs` | **Date**: 2026-12-22 | **Spec**: [spec.md](./spec.md)

## Summary

An automation is a stored converge target with a mode, a schedule and sign-offs. A loop in the server
takes due turns through the converge planner and maker that people use. Pure rules (schedule bounds, whether
sign-offs still hold, a host's check result) live in `keel-core`.

## Technical Context

Rust (axum, sqlx) in `apps/keel/server`, `crates/keel-core`, `crates/keel-protocol`; React/TypeScript in
`apps/keel/web`; PostgreSQL. No new dependency: PostgreSQL computes local times. New runtime switch
`KEEL_AUTOMATIC_RUNS` (off by default; needs `KEEL_CONVERGE`).

## Constitution Check

- **I Explicit mutation**: every action previews and confirms; an unattended run stands on a previewed,
  passkey-confirmed sign-off whose scope is re-checked at every turn. Pass.
- **II One contract**: types once in `keel-protocol`, round-trip tests, bindings regenerated. Pass.
- **III Tested at the boundaries**: core rules, server turns against fake runners and an injected clock, e2e per
  story. Pass.
- **IV Density scales with width**: 360 and 1280 px in the e2e specs. Pass.
- **Signed mode**: hosts still refuse unsigned work; a sign-off never stands in for a review. Pass.

## Decisions

1. **Runs are converges.** A turn calls `converge::plan` and `converge::create` with an `Origin` (trigger,
   automation). Approval terms are dropped only once the sign-offs hold; required checks and signed-mode review stay.
2. **One sign-off mechanism.** Needed = `max(approvals needed by policy, 1)` for Auto and YOLO; for Dry run, what
   the policies ask for check runs, often 0. Four-eyes excludes the last person who changed what it does. Always a passkey.
3. **What a sign-off covers.** Auto: a hash of commit, inventory revision and each runnable host's steps. YOLO and Dry run:
   the stored target. Changing the target or mode voids sign-offs in both.
4. **Authority is re-derived each turn** from the signers' current roles, the policies now and the expiry, never from a
   stored "approved" flag. Too few left: pause, with the reason.
5. **Two causes for a turn.** The schedule (`next_at`), and for YOLO `last_commit <> rolled_commit`, set to the
   commit at the completing sign-off. Both are read from the database every 15 s, so a restart loses nothing.
   A turn is claimed by compare-and-swap on `next_at` / `rolled_commit`.
6. **Never in the way.** Own run open, host busy, or a person's held converge there: skip. Skips with the same reason
   collapse into one row with a count, audited once.
7. **Reports are stored** when a check ends (`check_results`), since events are pruned. Task names only.
   Every check converge gets a report, not just automatic ones.
8. **Drift on the host**: a check marks it; a full check or a successful full run (no profile choice) clears it.
9. **Apply these changes** is the normal converge preview with `expect_commit`; refused `check_outdated` if the binding
   has moved.
10. **YOLO's schedule checks, then fixes** (owner, 2026-12-22). The poller starts one real run of the drifted hosts
   when the latest turn is a scheduled check that found drift: nothing newer, not paused, held or re-signed since,
   still drifted. No stored flag; it reads `automation_turns`, `check_results` and `hosts.drifted`. Sign-offs are
   checked against the whole plan. A check by hand only reports.
11. **A failed, cancelled or denied real run pauses** its automation (`run_failed`). Resume doesn't replay it.

## Data model: `0025_automations.sql`

```text
automations         id, workspace_id, binding_id (cascade), name (unique per workspace), host_ids uuid[]?, profiles text[]?,
                    mode, every_minutes? | (at_days smallint[], at_time time, timezone), signoff_days,
                    state (awaiting_signoff|active|paused), pause_reason?, pause_detail?, paused_at?, author, next_at?,
                    rolled_commit?, created_at, updated_at
automation_signoffs id, automation_id (cascade), user_id, signed_at, expires_at, commit, fingerprint, voided_at?
automation_turns    id, automation_id (cascade), at, last_at, kind (check|run|skipped), reason?, commit?, run_id?, count
check_results       (run_id, host_id) pk, result (in_sync|drifted|unchecked), reason?, changes jsonb
runs                + automation_id? (set null); trigger gains 'automatic'
hosts               + drifted bool?, drift_checked_at?, drift_run_id?
workspaces          + automations_held_at?, automations_held_by?
```

Additive except the widened `runs.trigger` check. An older image refuses to start on a newer schema, as before.

## Contract

```text
ListAutomations {workspace_id}                       -> Automations {workspace_id, held, automations}
GetAutomation {automation_id}                        -> Automation {automation, turns, report?}
GetCheckReport {run_id}                              -> CheckReport
PreviewAutomationSave {workspace_id, automation_id?, spec}  -> AutomationPlan {preview_token, plan, next_at, ...}, Preview
PreviewAutomationAction {automation_id, action: sign_off|pause|resume|delete|run_now} -> Preview (+ AutomationPlan for sign_off)
PreviewAutomationsHold {workspace_id, held}          -> Preview
ConfirmAutomation {preview_token, step_up?}          -> Confirmed, AutomationChanged
push: AutomationChanged {workspace_id, automation_id?}
ConvergeTarget + expect_commit?;  RunTrigger + automatic;  run summary + automation {id, name}?
```

Operate: save, pause, resume, delete, run now, hold. Approve: sign off (YOLO: workspace admin). View: the rest.

## Validation

- `cargo test -p keel-core automation`, `cargo test -p keel-protocol`, `cargo test -p keel-server --test automations`,
  `--test automations_yolo`, and the converge tests
- `pnpm --filter @companion/keel-web test`; e2e `tests/e2e/s073`
- Then the `keel` gate once on the finished branch.
