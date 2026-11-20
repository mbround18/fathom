---
description: "Tasks for 070 Keel bulk enrolment"
---

# Tasks: Keel bulk enrolment

**Input**: Design documents in `specs/070-keel-bulk-enroll/`: plan.md, spec.md, research.md,
data-model.md, contracts/join.md, contracts/protocol.md and quickstart.md.

**Tests**: Requested. Write the tests first, and see them fail before the implementation.

**Gate rule for agents**:
- Run targeted tests only: `CARGO_BUILD_JOBS=4 cargo test -p <crate> [--test <file>]`,
  `pnpm --filter keel-web test -- <file>`, or one Playwright spec file at a time.
- Never run `scripts/ci.sh`, `paws`, `dagger` or the full Playwright suite. The main session runs
  the full gate once.
- Brochure screenshots are deferred.

**Owner decisions:**
- Each pre-approved name is claimed at most once.
- Every pre-approved token has an expiry of 1–168 hours (default 24).
- There is no "N uses, any name" token.

## Phase 1: Setup

- [x] T001 Add the runtime flag `preapproved_join: bool` (default `true`, env `KEEL_PREAPPROVED_JOIN`, flag `--preapproved-join`) beside `converge` in `apps/keel/server/src/config.rs`, with a config unit test for the default and for `false`.
- [x] T002 Write migration `apps/keel/server/migrations/0022_bulk_enroll.sql`, exactly per `data-model.md`:
  - Header comment explaining the index swap (research R2).
  - `join_tokens`:
    - add `preapproved boolean not null default false` and `auto_converge boolean not null default true`;
    - drop `join_tokens_one_active` and create `join_tokens_one_active_ordinary on join_tokens (workspace_id) where retired_at is null and not preapproved`;
    - create `join_tokens_preapproved on join_tokens (workspace_id) where preapproved and retired_at is null`.
  - New table `join_preapproved_names`:
    - `jti text not null references join_tokens (jti)`
    - `inventory_name text not null check (char_length(inventory_name) between 1 and 253)`
    - `profiles text[] not null default '{}'`
    - `position smallint not null check (position between 0 and 99)`
    - `claimed_at timestamptz`
    - `claimed_fingerprint text check (char_length(claimed_fingerprint) <= 128)`
    - `claimed_source text check (char_length(claimed_source) <= 300)`
    - `host_id uuid references hosts (id) on delete set null`
    - `join_request_id uuid references join_requests (id)`
    - `dropped_profiles text[] not null default '{}'`
    - `primary key (jti, inventory_name)`
    - `check ((claimed_at is null) = (claimed_fingerprint is null))`
  - `join_requests`:
    - add `via_preapproval boolean not null default false`;
    - add `preapproval_miss text check (preapproval_miss in ('not_listed','claimed','name_taken','preapproval_disabled'))`.
  - Grants: `select, insert, update` to `keel_app`, as in 0018. No delete.

## Phase 2: Foundational (blocks every story)

### Tests first

- [x] T003 [P] Unit tests for `profiles_for_new_host` in `crates/keel-core/src/converge.rs`:
  - a host in two groups gets the union, sorted;
  - a host in no group gets `[]`;
  - it matches the `Add` set of `suggest(groups, &[], m)`.
- [x] T004 [P] Unit tests in new `crates/keel-core/src/join.rs`:
  - `narrow(profiles, allowed)` returns `(kept, dropped)`, preserving order;
  - `check_batch(rows, taken_names)` flags `name_repeated` (both rows), `name_taken`, and `profile_not_allowed`, and passes a clean batch.
- [x] T005 [P] Round-trip tests in `crates/keel-protocol` for every new and changed type in `contracts/protocol.md`, including:
  - old JSON without the new `JoinRequestInfo` and `HostInfo` fields still parses (`serde(default)`);
  - `JoinTokenSecret` and the new secret reply never print the token in `Debug`.
- [x] T006 [P] Tests in `crates/keel-exec/src/join_token.rs`:
  - a token whose claims include `keel.preapproved: [{name, profiles}]` verifies and exposes the list;
  - a token without the claim is unchanged;
  - header `typ` is still `keel-join+jwt` and `alg` is still `EdDSA`;
  - the string still matches `^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$`.

### Implementation

- [x] T007 Implement `pub fn profiles_for_new_host(groups: &[String], m: &Manifest) -> Vec<String>` in `crates/keel-core/src/converge.rs`.
- [x] T008 Implement `narrow` and `check_batch` (`RowProblem` enum: `NotPending`, `NameTaken`, `NameRepeated`, `ProfileNotAllowed`, `KeyKnown`, `NotFound`) in `crates/keel-core/src/join.rs`, and export it from `crates/keel-core/src/lib.rs`.
- [x] T009 Protocol additions per `contracts/protocol.md`, plus ts-rs bindings.
  - New commands, each with a command name and capability-class entries alongside the existing join commands:
    - `PreviewJoinAcceptBatch`
    - `SuggestJoinProfiles`
    - `PreviewJoinTokenPreapprove`
    - `ListPreapprovedTokens`
    - `PreviewPreapprovedTokenRetire`
  - Events and replies in `crates/keel-protocol/src/event.rs`:
    - `JoinBatchProblems`
    - `JoinBatchAccepted`
    - `JoinProfileSuggestions`
    - `PreapprovedTokenSecret`
    - `PreapprovedTokens`
    - `PreapprovedTokenChanged`
  - Types in `crates/keel-protocol/src/host.rs`:
    - `PreapprovedTokenInfo` and `PreapprovedName`;
    - `JoinRequestInfo.{suggested_from, preapproval_miss, via_preapproval}`;
    - `HostInfo.preapproved_by` and `HostDetail.preapproved_by`.
  - Limit constants: `MAX_BATCH = 100`, `MAX_PREAPPROVED_NAMES = 100`, `MAX_PREAPPROVED_HOURS = 168`, `MAX_PREAPPROVED_TOKENS = 5`.
  - Regenerate bindings into `apps/keel/web/src/bindings/`.
- [x] T010 Add `preapproved: Option<Vec<PreapprovedClaim>>` (serde rename `keel.preapproved`, skip if none) to `JoinClaims` in `crates/keel-exec/src/join_token.rs`, and a `MAX_TOKEN_BYTES = 48 * 1024` check helper for minting.
- [x] T011 Server adapter `group_profiles(app, ws, names) -> HashMap<String, Vec<String>>` in `apps/keel/server/src/join.rs`, built like `sync::refresh_suggestions`:
  - for each binding of the workspace, take `repo_catalog::stored_manifest`, then `inventory::pin_latest` for each job inventory, to get host → groups;
  - pass the result to `keel_core::converge::profiles_for_new_host`;
  - return nothing when `!app.cfg.converge`.
- [x] T012 Make the ordinary-token queries skip pre-approved tokens by adding `and not preapproved` in `apps/keel/server/src/join.rs`:
  - `has_active`, `pending_for_active` and `token_info`;
  - the rotate and disable `update join_tokens … where retired_at is null`.

  Leave `rotate_key`, which retires all tokens, unchanged.
- [x] T013 In `apps/keel/server/src/join.rs`, set the new `JoinRequestInfo` fields from `RequestRow::info`:
  - `suggested_profiles` comes from `group_profiles` when non-empty (`suggested_from = groups`), otherwise from the token (`token`), otherwise none (`none`), always passed through `narrow` against `allowed_profiles`;
  - `preapproval_miss` and `via_preapproval` come from their columns.

  Compute group profiles once per list call.
- [x] T014 DB test in `apps/keel/server/tests/join.rs`:
  - with a workspace whose manifest maps `web-1` into a group, a pending request named `web-1` reports `suggested_from = groups` with the narrowed group profiles;
  - with converge off it reports `token`.

**Checkpoint:** `cargo test -p keel-core -p keel-protocol -p keel-exec` and `cargo test -p keel-server --test join` pass.

## Phase 3: User Story 1, bulk accept (P1) 🎯 MVP

**Goal:** select many pending requests, preview them in one table, and accept them with one step-up.

**Independent test:** with five pending requests, bulk-accept four. The audit log then has four `join_accepted` entries and one `join_batch_accepted`, and the fifth request is still pending.

### Tests first

- [x] T015 [P] [US1] DB tests in new `apps/keel/server/tests/join_batch.rs`:
  - a clean batch of 4 creates 4 hosts with the previewed profiles, writes 4 `join_accepted` entries (context `batch`) and 1 `join_batch_accepted` (`requests`, `accepted`, `skipped`, `auto_converge`);
  - with a problem row and `skip_failing=false`, the preview replies `JoinBatchProblems` and creates no pending op;
  - with `skip_failing=true`, the bad row is skipped and the rest are accepted;
  - a request decided singly between preview and confirm is skipped, or rolls the batch back when `skip_failing=false`;
  - a profile outside `allowed_profiles` is refused;
  - 101 rows are refused with `batch_too_large`;
  - an `Observe`-only caller is refused;
  - step-up is required.
- [x] T016 [P] [US1] Vitest in `apps/keel/web/tests/unit/join.test.ts` for `batchPrefill(requests)`, `rowProblems(rows, hostNames)` and `narrow` in `join.ts`:
  - origin labels;
  - repeated names within the batch;
  - names already taken;
  - narrowing.
- [x] T017 [P] [US1] Fake backend support in `apps/keel/web/tests/support/fake-hosts.ts`: handlers for `PreviewJoinAcceptBatch` (problems, preview, confirm) and `SuggestJoinProfiles`, plus seeded requests carrying `suggested_from`.
- [x] T018 [P] [US1] Playwright `apps/keel/web/tests/e2e/s070/bulk-accept.spec.ts`:
  - select 4 of 5;
  - preview rows show origin badges;
  - renaming a row to a taken name flags it;
  - confirming lists the problem, and "Accept the other 3" completes;
  - "Select all pending" caps at 100 and says so;
  - an `Observe`-only user sees no checkboxes;
  - at mobile width, rows render as cards.

### Implementation

- [x] T019 [US1] Move the accept body of `decide` into `pub(crate) async fn accept_in_tx(tx, app, caller, req, name, profiles, auto_converge, batch: Option<Uuid>) -> Result<HostId>` in `apps/keel/server/src/join.rs`, and keep single accept's behaviour and audit identical. The existing join DB tests must stay green.
- [x] T020 [US1] New module `apps/keel/server/src/join_batch.rs` implementing `PreviewJoinAcceptBatch`:
  - checks: `Operate`, workspace, 1..=100 rows;
  - per-row checks reuse `check_accept` plus `keel_core::join::check_batch`;
  - `Draft { step_up: true }` with every row's name, fingerprint, profiles and origin in `affected`.
  - The pending op runs in one transaction:
    - `select … for update` on every request, ordered by id;
    - re-check every row;
    - skip or roll back per `skip_failing`;
    - call `accept_in_tx` for each row;
    - write one `join_batch_accepted` audit entry.
  - After commit: `converge::on_enrolled` for each host when `auto_converge` is set, and a `JoinRequestDecided` push for each. Reply `JoinBatchAccepted`.
  - OTel span `join.batch_accept` with `rows`, `accepted` and `skipped`.
- [x] T021 [US1] Implement `SuggestJoinProfiles` (`Operate`, at most 100 names) via `group_profiles` in `apps/keel/server/src/join_batch.rs`, and wire both commands into the dispatcher next to `PreviewJoinAccept`.
- [x] T022 [P] [US1] Pure helpers `batchPrefill`, `rowProblems` and `narrow` in `apps/keel/web/src/features/hosts/join.ts`.
- [x] T023 [US1] Selection state, batch preview and confirm calls in `apps/keel/web/src/features/hosts/join-store.ts`.
- [x] T024 [US1] In `apps/keel/web/src/features/hosts/JoinRequestsTab.tsx`:
  - a selection checkbox column (2.5 rem), visible only to Operate+ users;
  - "Select all pending" (first 100, with a note when capped);
  - an **Accept selected (N)** button;
  - an origin badge on the existing single accept form's profiles.
- [x] T025 [US1] New `apps/keel/web/src/features/hosts/BulkAcceptDialog.tsx`:
  - an editable table (name, fingerprint, hostname/OS/arch, a profile picker limited to `allowed_profiles`, origin, problem, remove row);
  - stacked cards under 640 px;
  - the converge checkbox;
  - Preview → problem list with "Accept the other N" → step-up confirm;
  - keyboard operable;
  - code-split with `React.lazy`.

**Checkpoint:** `cargo test -p keel-server --test join_batch --test join`, the Vitest join test, and the Playwright `s070/bulk-accept.spec.ts` pass.

## Phase 4: User Story 2, pre-approved tokens (P2)

**Goal:** an admin pre-approves names; a listed host is enrolled on its first join; any other join with the token falls back, flagged.

**Independent test:** a token for `web-1` and `web-2`; both enrol at once. `db-9` falls back as `not_listed`, and a second key as `web-1` falls back as `claimed`.

### Tests first

- [x] T026 [P] [US2] DB tests in new `apps/keel/server/tests/join_preapproved.rs`.
  - Mint:
    - Administer and step-up are required;
    - 1–100 unique, valid names;
    - a name that is already a host is refused (`name_is_host`);
    - lifetime 1–168 hours, otherwise `bad_lifetime`;
    - a sixth unexpired token is refused (`preapproved_limit`);
    - an oversized token is refused (`token_too_large`);
    - an unknown profile is refused (`unknown_profile`);
    - with the flag off, minting is refused (`preapproved_join_disabled`).
  - Claim:
    - a listed name yields `Enrolled` on the first attempt, the host gets `profiles ∩ allowed` with dropped profiles recorded, the request is `accepted` with `via_preapproval`, and `join_preapproved_claimed` is audited with `approved_by`, `jti`, `fingerprint`, `source` and `dropped`;
    - an unlisted name falls back as `not_listed`;
    - a second key on the same name falls back as `claimed`;
    - a name that became a host falls back as `name_taken`;
    - with the flag off, a claim falls back as `preapproval_disabled`;
    - `two_claims_one_name` runs two concurrent transactions and leaves exactly one host;
    - the same host retrying gets its certificate again.
  - Lifecycle:
    - a retired or expired token is refused (`token_retired`);
    - an ordinary issue, rotate or disable leaves pre-approved tokens active;
    - `rotate_key` retires both kinds;
    - the ordinary token and a pre-approved token coexist.
- [x] T027 [P] [US2] Vitest cases in `apps/keel/web/tests/unit/join.test.ts` for `preapprovedNames(text)` (one name per line or comma-separated, trimmed, deduplicated, validated) and `tokenState(info)`.
- [x] T028 [P] [US2] Fake backend in `apps/keel/web/tests/support/fake-hosts.ts`:
  - `PreviewJoinTokenPreapprove`, `ListPreapprovedTokens` and `PreviewPreapprovedTokenRetire`;
  - a seeded token with one claimed name and one waiting name;
  - seeded requests with `preapproval_miss`;
  - a host with `preapproved_by`.
- [x] T029 [P] [US2] Playwright `apps/keel/web/tests/e2e/s070/preapproved.spec.ts`:
  - the create dialog shows the warning sentence from spec US2 scenario 2;
  - names prefill profiles;
  - the lifetime is clamped to 1–168;
  - the token is shown once;
  - the list shows each name's state;
  - retire needs step-up;
  - fallback requests show their flag;
  - Hosts shows "pre-approved by".

### Implementation

- [x] T030 [US2] Mint in new `apps/keel/server/src/join_preapproved.rs` (`PreviewJoinTokenPreapprove`):
  - Administer and step-up, under the join advisory lock;
  - validate the names (via `hosts::check_enroll` rules) and profiles;
  - count unexpired, unretired pre-approved tokens (at most 5);
  - sign with the current join key, with claim `keel.preapproved`, `exp = now + hours` and no `keel.inventory_name` or `keel.profiles`;
  - refuse tokens over 48 KiB;
  - insert the `join_tokens` row with `preapproved = true` and `auto_converge`, plus the name rows (`position`);
  - audit `join_preapproved_token_issued` (`names`, `expires_at`, `auto_converge`);
  - reply `PreapprovedTokenSecret`, and push `PreapprovedTokenChanged`.
- [x] T031 [US2] Claim branch in `apps/keel/server/src/join.rs` `join_admitted`: after the active-token check, when the token row is `preapproved`, call `join_preapproved::claim(tx, …)`, which follows contracts/join.md §Claim steps 1–7.
  - It locks the name row `for update`.
  - On success it creates the host and the accepted request (`decided_by` = creator, `via_preapproval`), marks the name claimed, audits, then returns to `enrol_accepted`, which replies `Enrolled`. After commit it converges when `auto_converge` is set.
  - Otherwise it upserts a pending request with `preapproval_miss` and adds `preapproval_miss` to the `join_requested` audit context.
  - OTel span `join.preapproved_claim` with `outcome`.
- [x] T032 [US2] Add `ListPreapprovedTokens` (`Operate`) and `PreviewPreapprovedTokenRetire` (Administer, step-up; audit `join_preapproved_token_retired` with `unclaimed`) in `apps/keel/server/src/join_preapproved.rs`. Derive token and name states (`active|spent|expired|retired`, `waiting|claimed|expired|retired`), and wire both into the dispatcher.
- [x] T033 [US2] `HostInfo.preapproved_by` and `HostDetail.preapproved_by`: the display name of the accepted request's `decided_by` when `via_preapproval`, set in the host list and detail queries in `apps/keel/server/src/hosts.rs`.
- [x] T034 [P] [US2] Add pure helpers `preapprovedNames` and `tokenState` to `apps/keel/web/src/features/hosts/join.ts`, and the store calls to `join-store.ts`.
- [x] T035 [US2] New `apps/keel/web/src/features/hosts/PreapprovedTokens.tsx` (lazy):
  - The create dialog:
    - a names textarea plus a picker from the repository inventory;
    - per-name profiles prefilled through `SuggestJoinProfiles` and editable;
    - a lifetime in hours (default 24, maximum 168);
    - a converge checkbox;
    - the warning: "Anyone holding this token can enrol a machine under a listed name before the real host does, and no one checks its key first.";
    - step-up confirm;
    - a show-once secret panel with copy.
  - The list card, sharing the card with the ordinary token in `JoinRequestsTab.tsx`.
  - Retire.
- [x] T036 [US2] Fallback badge on requests with `preapproval_miss` in `apps/keel/web/src/features/hosts/JoinRequestsTab.tsx`, with plain text for each reason. The "pre-approved by X" note goes on the host row and the host page in `apps/keel/web/src/features/hosts/HostsPage.tsx`.

**Checkpoint:** `cargo test -p keel-server --test join_preapproved --test join` and `-p keel-exec`, the Vitest join test, and Playwright `s070/preapproved.spec.ts` pass.

## Phase 5: User Story 3, review (P3)

**Goal:** after a rollout, see what each pre-approved token did.

**Independent test:** after US2's test, the token view and the audit log show both claims (fingerprint, source, time) and both fallbacks.

- [x] T037 [P] [US3] DB test additions in `apps/keel/server/tests/join_preapproved.rs`:
  - `ListPreapprovedTokens` returns `claimed_at`, `fingerprint`, `source`, `host` and `dropped` per claimed name;
  - the fallback request carries `preapproval_miss` and the token's `jti`.
- [x] T038 [P] [US3] Playwright additions in `apps/keel/web/tests/e2e/s070/preapproved.spec.ts`:
  - a claimed name shows its fingerprint, source and time, and links to the host;
  - a fallback badge links to and opens the token.
- [x] T039 [US3] Claim details (fingerprint in mono, source, relative time with an absolute title, host link) and the "Show retired" toggle in `apps/keel/web/src/features/hosts/PreapprovedTokens.tsx`. The fallback badge in `JoinRequestsTab.tsx` links to the token by `jti`.
- [X] T040 [US3] (Done with the audit log view: `apps/keel/web/src/features/audit/sentences.ts`, one sentence per kind in `keel_protocol::AUDIT_KINDS`.) Audit rendering for `join_batch_accepted`, `join_preapproved_token_issued`, `join_preapproved_token_retired` and `join_preapproved_claimed` (actor System with "approved by <name>") in the audit log feature, in the same file that renders `join_accepted` today (find it with grep in `apps/keel/web/src/features/`).

## Phase 6: Polish

- [x] T041 [P] Guide sections "Accept many requests at once" and "Pre-approved join tokens" in `docs/guides/keel/hosts.md`:
  - include the risk sentence, the 1–168-hour lifetime, that each name is claimed once, the limit of 5 tokens, and the `KEEL_PREAPPROVED_JOIN` kill switch;
  - add the flag to the server configuration guide where `KEEL_CONVERGE` is documented.
- [x] T042 [P] Add a pointer section to `specs/055-ansible-repo-control-plane/contracts/join.md` naming the optional `keel.preapproved` claim and linking `specs/070-keel-bulk-enroll/contracts/join.md`.
- [X] T043 Run the impeccable polish pass on `BulkAcceptDialog.tsx`, `PreapprovedTokens.tsx` and the changed `JoinRequestsTab.tsx` and `HostsPage.tsx`, desktop and mobile in one batch.
- [x] T044 Main session only: the full gate (`scripts/ci.sh`) once on the combined branch. Report wall time, the slowest steps, the delta against the last pass, and one idea for speeding it up.
- [x] T045 Run `scripts/hygiene.sh`; remove the agent worktrees and branches after merging, and prune build cache if images were built.

## Dependencies

- Setup (T001–T002) → Foundational (T003–T014) → US1, US2 and US3.
- **US1** (T015–T025) needs only Foundational.
- **US2** (T026–T036):
  - needs Foundational;
  - shares no files with US1 except `join.ts`, `join-store.ts`, `JoinRequestsTab.tsx` and `fake-hosts.ts`, so merge US1's web changes first or rebase US2's.
  - T031 edits `join.rs` after T019 (also in `join.rs`), so run it after T019.
- **US3** (T037–T040) needs US2.
- Polish comes last.

## Parallel examples

- **Foundational tests:** T003, T004, T005 and T006 run together (different crates).
- **US1:** T015 (server tests), T016 + T022 (web pure logic), and T017 + T018 (fake and e2e) run in parallel; then T019 → T020 → T021 run in sequence on the server.
- **Two agents:**
  - **Agent A:** server work, US1 T019–T021, then US2 T030–T033.
  - **Agent B:** web work, US1 T022–T025, then US2 T034–T036.

  Each agent gates on its own targeted tests.

## Implementation strategy

1. **MVP:** Setup, Foundational and US1. This alone removes the owner's ten-prompt pain.
2. **Then US2:** pre-approved tokens, behind `KEEL_PREAPPROVED_JOIN`, which defaults to on.
3. **Then US3** and Polish.
4. Commit each task group signed as it lands. Fast-forward main after each green story. Push only when asked.
