# Implementation Plan: Keel linked sign-in identities

**Branch**: `069-keel-linked-identities` | **Date**: 2026-11-19 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/069-keel-linked-identities/spec.md`

## Summary

Today a Keel user *is* one sign-in identity: `users.issuer` + `users.subject`, unique. This plan
splits the two:

1. **Sign-in methods.** A new `user_identities` table holds one row per provider account, each
   belonging to one user. Migration 0023 backfills one row per existing user from
   `users.issuer/subject`, so every sign-in reaches the same user as before (FR-003, SC-002).
   `identity::sign_in` and `find_user` look up `user_identities` instead of `users`.
2. **Owner merge.** `PreviewUserMerge { keep, merge }` → Confirm with step-up moves the
   merged-away user's identities, passkeys, team memberships, API tokens and trusted-signer keys
   to the kept user in one transaction. The kept user's role becomes the higher of the two. The
   merged-away user stays as a row with `merged_into` set and `disabled_at` set, so every existing
   "disabled" check already blocks them.
3. **Self-service link.** `PreviewIdentityLink { provider }` → Confirm with step-up creates a
   10-minute, one-use `link_attempts` row and returns a ticket URL. The browser follows
   `/auth/link/{ticket}`, which starts the provider's ordinary authorize with a `link:<attempt>`
   return marker. The existing callback sees the marker and links instead of signing in. It never
   opens a new session.
4. **Remove a method.** `PreviewIdentityRemove { identity }` → Confirm with step-up marks the row
   removed and ends the sessions that started through it. The last method can't be removed.

The account area gets a **Sign-in methods** page. The People page shows each user's providers as
chips, and owners get **Merge**.

## Technical Context

**Language/Version**: Rust (edition 2024, toolchain from `rust-toolchain.toml`); TypeScript 5 / React 19

**Primary Dependencies**: Axum/Tower, sqlx (PostgreSQL 18), `web-auth` (login store, providers), ts-rs bindings from `keel-protocol`; Vite, Vitest, Playwright

**Storage**: PostgreSQL. Migration `0023_linked_identities.sql`: new tables and columns, a backfill, and one unique constraint relaxed (research R2)

**Testing**:
- `cargo test -p keel-core -p keel-protocol -p keel-server` (DB tests against the throwaway PostgreSQL);
- Vitest for `identities.ts` (pure helpers);
- Playwright `tests/e2e/s069/` against the fake backend.

**Target Platform**: Keel server (Linux container), Keel web

**Project Type**: web service + SPA (existing Keel app)

**Performance Goals**: Sign-in adds no extra round trip: one indexed lookup replaces the old one, plus an update of `last_used_at`. A merge of users with 100 team memberships and 50 tokens commits in under 1 s.

**Constraints**:
- Never link or merge by email (FR-006).
- A link attaches only to the user who started it, within 10 minutes, once (FR-008, SC-004).
- Provider tokens never reach the database or the audit log.
- The provider callback URLs stay as they are; no provider re-registration is needed.

**Scale/Scope**: a handful of methods per user; merges are rare, owner-only operations

## Constitution Check

*Pre-research and post-design: both pass. No Complexity Tracking entries.*

| Principle | How this plan complies |
|---|---|
| I. Explicit mutation | Link, remove and merge each go through Preview → Confirm with step-up. The merge preview lists every identity, passkey, team, token and signing key that moves, and the role before and after; confirm refuses `changed_since_preview` if any of that changed. |
| II. One contract | New commands, events and types live in `keel-protocol` with ts-rs bindings (contracts/protocol.md). The merge plan (what moves, the resulting role, the refusals) is one pure function in `keel-core::identity_merge`, used by both preview and confirm. |
| III. Tested at boundaries | <ul><li>Core: unit tests for the merge plan (role max, owner rules, passkey name collisions, refusals).</li><li>DB tests: backfill keeps every sign-in on its user; sign-in through a linked identity; link refusals (other user's account, expired, reused, other session, other user, mapping required); remove (last method, session end); merge (moves, dedupe, role, sessions end, last owner, already merged, changed since preview).</li><li>Protocol round-trips.</li><li>Playwright `s069` for the account page, link, remove and merge.</li></ul> |
| IV. Density | The Sign-in methods list is a table that becomes stacked cards under 640 px. The merge preview is a two-column summary that stacks on narrow screens. Provider chips on People take one line. |
| V. Fast and quiet | Changes push `Identities` to the owner of the methods and `Users` to admins, over the existing socket. No polling. |
| VI. User data | Nothing is deleted. Removed identities keep their row (`removed_at`); merged users keep theirs. Each audit entry is written in the same transaction as its change. |
| Keel server rules | Unchanged: the server still executes nothing. |
| Stack | Nothing added or replaced. |
| Global rules | **Agnostic core + adapters:** the merge plan is pure in `keel-core`; the server binds it to sqlx. **OTel:** spans `identity.sign_in` (method found or new), `identity.link` (outcome), `identity.remove`, `identity.merge` (moved counts). **Flag:** runtime `KEEL_IDENTITY_LINKING` (`--identity-linking`), default on. Off refuses new links (`link_disabled`); remove, merge and the list keep working. |

## Architecture: agnostic core + adapters

**Core (`crates/keel-core/src/identity_merge.rs`, pure)**

- `plan_merge(keep: &MergeSide, merge: &MergeSide, active_owners: usize) -> Result<MergePlan, MergeRefusal>`:
  - refusals: `self_merge`, `keep_not_active`, `already_merged`, `no_owner_left`;
  - the resulting role (the higher of the two);
  - passkey renames on a name collision (`"<name> (<merged display name>)"`, cut to 64 characters, then numbered);
  - team memberships to add (B's teams minus A's).
- `MergePlan::fingerprint()`: a stable digest of what moves, which confirm compares with the preview's.

**Server (`apps/keel/server/src/`)**

- `identity.rs`:
  - `sign_in` looks up `user_identities` (active rows) by `(issuer, subject)`. If found, it signs in as that row's user and refreshes `account_name`, `email`, `last_used_at`. If not, it creates the user *and* its identity.
  - The OIDC role mapping is applied only when the identity used is the OIDC one (unchanged rule, research R5).
  - `find_user` moves to `user_identities` too.
  - `open_session` records the identity on the session row.
- `identities.rs` (new): list, link start (`/auth/link/{ticket}`), link completion (called from `signin::callback`), remove, and the `KEEL_IDENTITY_LINKING` flag check.
- `user_merge.rs` (new): preview and confirm, binding `plan_merge` to the database.
- `signin.rs`: `callback` branches on the `link:` return marker before `establish`.
- `governance.rs`: `UserInfo` gains `sign_in` (providers) and `merged_into`; the user list hides merged users from the main list (research R6).
- History: the audit, run and review readers add `merged_into` (display name) next to a user's name (research R7).

**Web (`apps/keel/web/src/features/`)**

- `account/SignInMethodsPage.tsx` (new route `/account/sign-in`): the list, Add a sign-in method (provider picker → step-up → redirect), Remove, and the link outcome banner read from `?link=`.
- `account/identities.ts`: pure helpers (provider label, removable, outcome copy) with Vitest tests.
- `users/UsersPage.tsx`: provider chips, the "Merged" disclosure, and Merge for owners.
- `users/MergeDialog.tsx` (new): pick the user to keep, the preview, then confirm.
- Shell account menu: a **Sign-in methods** entry next to Passkeys.

## Dependencies (outside this spec)

- **054 passkeys / step-up.** Link, remove and merge all need a recent passkey check.
- **060 role mapping.** The `required` mapping keeps refusing non-OIDC sign-ins (research R5).

## Phasing (story order for tasks.md)

1. **Foundational:**
   - migration 0023 and its backfill;
   - sign-in and `find_user` through `user_identities`, with the session's identity recorded;
   - protocol types and bindings;
   - the core merge plan.
2. **US1 (P1), see how I sign in:**
   - `ListIdentities` and the `Identities` event;
   - provider chips on People;
   - the Sign-in methods page;
   - Playwright `s069/methods.spec.ts`.
3. **US2 (P1), merge:**
   - server preview and confirm;
   - DB tests;
   - history `merged_into`;
   - Merge dialog and the Merged disclosure;
   - Playwright `s069/merge.spec.ts`.
4. **US3 (P2), add a method:**
   - `link_attempts`, the ticket route, and the callback branch;
   - the flag;
   - DB and HTTP tests for every refusal;
   - web add flow and outcome banner;
   - Playwright `s069/link.spec.ts`.
5. **US4 (P3), remove a method:**
   - server remove and session end;
   - DB tests;
   - web Remove;
   - Playwright additions.
6. **Polish:**
   - new guide `docs/guides/keel/sign-in.md` (sign-in methods, linking, merge), linked from `docs/guides/keel/README.md` and `oidc-roles.md`;
   - impeccable pass on the new screens;
   - hygiene.

## Project Structure

### Documentation (this feature)

```text
specs/069-keel-linked-identities/
├── spec.md
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/
│   ├── protocol.md      # web commands, events, types
│   └── http.md          # /auth/link/{ticket} and the callback's link branch
└── checklists/requirements.md
```

### Source Code (repository root)

```text
crates/keel-core/src/identity_merge.rs                 # pure: merge plan and refusals
crates/keel-protocol/src/{cmd.rs,event.rs,governance.rs,types.rs}
apps/keel/server/migrations/0023_linked_identities.sql
apps/keel/server/src/{identity.rs,identities.rs,user_merge.rs,signin.rs,governance.rs,config.rs,serve.rs}
apps/keel/server/tests/{identities.rs,user_merge.rs,signin.rs}
apps/keel/web/src/features/account/{SignInMethodsPage.tsx,identities.ts,store.ts}
apps/keel/web/src/features/users/{UsersPage.tsx,MergeDialog.tsx}
apps/keel/web/tests/unit/identities.test.ts
apps/keel/web/tests/support/fake-identities.ts
apps/keel/web/tests/e2e/s069/{methods.spec.ts,merge.spec.ts,link.spec.ts}
docs/guides/keel/{sign-in.md,README.md,oidc-roles.md}
```

**Structure Decision**: This extends the existing Keel app in place. Linking and merging get their own server modules, so `identity.rs` and `governance.rs` (1,600 lines) don't grow further.

## Complexity Tracking

None. The one non-additive schema change (dropping `users (issuer, subject)` uniqueness) only relaxes a constraint and deletes no data. research R2 explains why.
