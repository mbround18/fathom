# Implementation Plan: Keel bulk enrolment

**Branch**: `070-keel-bulk-enroll` | **Date**: 2026-11-19 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/070-keel-bulk-enroll/spec.md`

## Summary

Two ways to enrol a fleet without accepting hosts one at a time:

1. **Bulk accept.** The Join requests tab gets row selection and **Accept selected**, which opens
   one editable preview table. Profiles are prefilled from the repository's `groups:` mapping
   for each inventory name (new: today the prefill is the token's profiles only), then capped by
   the host's `allowed_profiles`. One Preview → Confirm with one step-up accepts the batch in one
   transaction. Rows that fail are listed and skipped only when the operator chose "accept the
   rest".
2. **Pre-approved join tokens.** These are rows in the same `join_tokens` table, marked
   `preapproved`, with a child table of names. They are signed exactly like today's tokens
   (`typ: keel-join+jwt`), plus one advisory claim, `keel.preapproved`, listing the names. A
   runner joining under a listed, unclaimed name is enrolled on its first attempt. Any other join
   with the token becomes an ordinary pending request, flagged with the reason.

No runner change and no playbook change are needed. The ansible peer may later use the claim to
wait for the certificate (contracts/join.md §Token).

## Technical Context

**Language/Version**: Rust (edition 2024, toolchain from `rust-toolchain.toml`); TypeScript 5 / React 19

**Primary Dependencies**: Axum/Tower, sqlx (PostgreSQL 18), ts-rs bindings from `keel-protocol`; Vite, Vitest, Playwright

**Storage**: PostgreSQL. Migration `0022_bulk_enroll.sql`: additive, plus one partial index replaced (research R2)

**Testing**:
- `cargo test -p keel-core -p keel-protocol -p keel-exec -p keel-server` (the DB tests run against the throwaway PostgreSQL);
- Vitest for `join.ts`;
- Playwright `tests/e2e/s070/` against the fake backend.

**Target Platform**: Keel server (Linux container), Keel web

**Project Type**: web service + SPA (existing Keel app)

**Performance Goals**: A 100-row batch previews and commits in under 2 s on the dev box. A claim adds one row lock and two inserts to the join path.

**Constraints**:
- Profiles never exceed the host's `allowed_profiles`.
- Suggestions never assign without a person's confirmation; a pre-approved token *is* that confirmation, made in advance.
- The token keeps its current shape, since keel_runner's role asserts `alg`, `typ` and the 3-segment form.
- The first frame stays ≤ 64 KiB, so a token is capped at 48 KiB.

**Scale/Scope**: up to 100 requests per batch; up to 100 names per pre-approved token; at most 5 unexpired pre-approved tokens per workspace

## Constitution Check

*Pre-research and post-design: both pass. No Complexity Tracking entries.*

| Principle | How this plan complies |
|---|---|
| I. Explicit mutation | Batch accept, token creation and retirement each go through Preview → Confirm with step-up. The batch preview lists every row, its profiles and their origin, and the rows it will skip. Creating a pre-approved token states the risk in the preview summary and in the dialog. A claim is the execution of a decision the admin confirmed in advance. It is audited, and the host is marked with it. |
| II. One contract | New commands, events and fields live in `keel-protocol` with ts-rs bindings (contracts/protocol.md). The suggestion for a new host is one pure function in `keel-core::converge`, used by the request list, the batch preview and the token dialog. |
| III. Tested at boundaries | <ul><li>Core: unit tests for the suggestion-for-a-new-host function and the batch row checks.</li><li>DB tests: the batch (partial, all-or-nothing, races), claims (listed, unlisted, claimed, name taken, two concurrent claims, ceiling narrowing), the ordinary-token rotate leaving pre-approved tokens alone, and signing-key rotation retiring both.</li><li>Protocol round-trip tests.</li><li>keel-exec: a token with `keel.preapproved` parses, and the runner's checks still pass.</li><li>Playwright `s070` for both flows.</li></ul> |
| IV. Density | The batch preview is a table that becomes stacked cards under 640 px. The selection checkbox column is 2.5 rem. The pre-approved token list shares one card with the ordinary token. Everything is keyboard-operable. |
| V. Fast and quiet | Updates ride the existing `JoinRequested` / `JoinRequestDecided` pushes, plus one new `PreapprovedTokenChanged` push. There is no polling. |
| VI. User data | Each audit entry is written in the same transaction as its change. Only the token's hash is stored, and it is shown once. Retiring a token keeps its rows; nothing is deleted. |
| Keel server rules | The server still executes nothing. Accept and claim create the same `hosts` row and the same certificate as today. |
| Keel host runner rules | Unchanged. The runner already handles `Enrolled` as a reply to its first `JoinRequest`. |
| Stack | Nothing added or replaced. |
| Global rules | **Agnostic core + adapters:** the suggestion and the batch checks are pure in `keel-core`. **OTel:** spans `join.batch_accept` (rows, accepted, skipped) and `join.preapproved_claim` (outcome: enrolled, not_listed, claimed, name_taken, disabled). **Flag:** runtime `KEEL_PREAPPROVED_JOIN` (`--preapproved-join`), default on. When it is off, creating a pre-approved token is refused and every claim falls back to a flagged request (`preapproval_disabled`), so the owner has a kill switch. Bulk accept needs no flag. |

## Architecture: agnostic core + adapters

**Core (`crates/keel-core/src/converge.rs`, pure)**

- `profiles_for_new_host(groups: &[String], m: &Manifest) -> Vec<String>`: the `Add` suggestions of `suggest(groups, &[], m)`, sorted.
- `crates/keel-core/src/join.rs` (new):
  - `narrow(profiles, allowed) -> (kept, dropped)`;
  - `check_batch(rows, taken_names) -> Vec<RowProblem>`, which flags a duplicate name in the batch, a name already a host, or a profile outside the host's allowed profiles.

**Server adapters (`apps/keel/server/src/join.rs`, plus new `join_batch.rs` and `join_preapproved.rs`)**

- `group_profiles(app, ws, names)` gathers group membership from each workspace binding's inventories, using `stored_manifest` and `inventory::pin_latest`, the same way `sync::refresh_suggestions` does. It then calls the core function. With `cfg.converge` off it returns nothing.
- `RequestRow::info` now fills `suggested_profiles` and the new `suggested_from` from `group_profiles` when there is a suggestion, and from the token otherwise.
- Batch:
  - `PreviewJoinAcceptBatch` runs the per-row checks and builds a `Draft` listing every row.
  - The pending op re-checks inside one transaction, under `for update` on every request. It reuses an `accept_in_tx` helper split out of `decide`, writes one `join_batch_accepted` audit entry, and runs converge after commit for each host.
- Pre-approved:
  - `mint` gains `Mint::Preapproved { names, hours, auto_converge }`.
  - `join_admitted`, after the existing `active` check, branches for a token whose row is `preapproved` (contracts/join.md §Claim).
  - The ordinary-token queries (`has_active`, `pending_for_active`, rotate, disable) add `and not preapproved`.
  - `rotate_key` already retires every token.

**Web (`apps/keel/web/src/features/hosts/`)**

- `join.ts`: `batchPrefill`, `rowProblems` and `narrow`, as pure functions with Vitest tests.
- `JoinRequestsTab.tsx`: a selection column, "Select all pending", Accept selected, and fallback badges.
- `BulkAcceptDialog.tsx`: the editable preview table, a problem column, and "Accept the other N".
- `PreapprovedTokens.tsx`: the create dialog (names typed or picked from the inventory, suggested profiles, lifetime, the warning), the list with per-name claim state, and Retire.
- `HostsPage.tsx`: a "pre-approved by X" note on the host row and the host page.

## Dependencies (outside this spec)

- **068 converge.** Group suggestions exist only when converge is on (`KEEL_CONVERGE`); otherwise token profiles are used.
- **Ansible peer (optional, not blocking).** keel_runner can wait for the certificate when the `keel.preapproved` claim lists its `inventory_hostname`. The claim shape is pinned in contracts/join.md for that.

## Phasing (story order for tasks.md)

1. **Foundational:**
   - migration 0022;
   - protocol types and bindings;
   - core `narrow` / `profiles_for_new_host` / `check_batch`;
   - the `group_profiles` adapter;
   - `suggested_from` on requests.
2. **US1 (P1), bulk accept:**
   - server batch command and `accept_in_tx` refactor;
   - DB tests;
   - web selection and dialog;
   - Playwright `s070/bulk-accept.spec.ts`.
3. **US2 (P2), pre-approved tokens:**
   - the claim in keel-exec;
   - mint, claim branch, fallback flags, retire, list, and the flag;
   - DB tests;
   - web create, list and retire;
   - Hosts "pre-approved by";
   - Playwright `s070/preapproved.spec.ts`.
4. **US3 (P3), review:**
   - claim details (fingerprint, source, time, host link);
   - fallback badge linking to the token;
   - audit context;
   - Playwright additions.
5. **Polish:**
   - guide `docs/guides/keel/hosts.md` (bulk accept, pre-approved tokens and the risk);
   - pointer in `specs/055…/contracts/join.md`;
   - impeccable pass on the new screens;
   - hygiene.

## Project Structure

### Documentation (this feature)

```text
specs/070-keel-bulk-enroll/
├── spec.md
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/
│   ├── protocol.md      # web commands, events, types
│   └── join.md          # token claim, claim algorithm, fallback reasons (for the ansible peer)
└── checklists/requirements.md
```

### Source Code (repository root)

```text
crates/keel-core/src/{converge.rs,join.rs}           # pure: suggestion for a new host, narrow, batch checks
crates/keel-protocol/src/{cmd.rs,event.rs,host.rs}   # new commands, events, fields
crates/keel-exec/src/join_token.rs                   # optional keel.preapproved claim
apps/keel/server/migrations/0022_bulk_enroll.sql
apps/keel/server/src/{join.rs,join_batch.rs,join_preapproved.rs,config.rs,hosts.rs}
apps/keel/server/tests/{join.rs,join_batch.rs,join_preapproved.rs}
apps/keel/web/src/features/hosts/{join.ts,JoinRequestsTab.tsx,BulkAcceptDialog.tsx,PreapprovedTokens.tsx,HostsPage.tsx,join-store.ts}
apps/keel/web/tests/unit/join.test.ts
apps/keel/web/tests/support/fake-hosts.ts
apps/keel/web/tests/e2e/s070/{bulk-accept.spec.ts,preapproved.spec.ts}
docs/guides/keel/hosts.md
```

**Structure Decision**: This extends the existing Keel app in place. Batch and pre-approved logic go into two new server modules, so `join.rs` (1,900 lines) doesn't grow further.

## Complexity Tracking

None.
