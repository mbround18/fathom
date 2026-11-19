---
description: "Tasks for 069 Keel linked sign-in identities"
---

# Tasks: Keel linked sign-in identities

**Input**: Design documents in `specs/069-keel-linked-identities/`: plan.md, spec.md, research.md,
data-model.md, contracts/protocol.md, contracts/http.md and quickstart.md.

**Tests**: Requested. Write the tests first, and see them fail before the implementation.

**Gate rule for agents**:
- Run targeted tests only: `CARGO_BUILD_JOBS=4 cargo test -p <crate> [--test <file>]`,
  `pnpm --filter keel-web test -- <file>`, or one Playwright spec file at a time.
- Never run `scripts/ci.sh`, `paws`, `dagger` or the full Playwright suite. The main session runs
  the full gate once.
- Brochure screenshots are deferred.

**Owner decisions:**
- People link methods themselves, and an owner can merge two users.
- Never link or merge automatically by email.
- With a role mapping, only an OIDC sign-in recomputes the role.

## Phase 1: Setup

- [x] T001 Add the runtime flag `identity_linking: bool` (default `true`, env `KEEL_IDENTITY_LINKING`, flag `--identity-linking`) beside `preapproved_join` in `apps/keel/server/src/config.rs`, with a config unit test for the default and for `false`.
- [x] T002 Write migration `apps/keel/server/migrations/0023_linked_identities.sql` per `data-model.md`:
  - A header comment explaining the dropped `users_issuer_subject_key` (research R2).
  - Table `user_identities`, with the columns and checks of data-model.md:
    - `provider` `char_length between 1 and 32`;
    - `account_name` `char_length between 1 and 256`;
    - `linked_via in ('sign_in','link','merge','backfill')`;
    - `unique (issuer, subject) where removed_at is null`;
    - index on `(user_id)`.
  - Backfill one row per `users` row:
    - `linked_via = 'backfill'`;
    - `provider` from the issuer (`https://github.com` gives `github`, `https://discord.com` gives `discord`, anything else `oidc`);
    - `account_name = display_name`;
    - `linked_at = created_at`;
    - `last_used_at` = the latest `sessions.created_at`.
  - `users`:
    - add `merged_into uuid references users(id)` and `merged_at timestamptz`;
    - add check `merged_into is null or merged_into <> id`;
    - drop constraint `users_issuer_subject_key`.
  - `sessions`: add `identity_id uuid references user_identities(id)`.
  - Table `link_attempts` per data-model.md (`ticket_sha256 bytea not null unique`).
  - Grants to `keel_app`, as the earlier migrations do.

## Phase 2: Foundational (blocks every story)

- [x] T003 [P] DB test `apps/keel/server/tests/identities.rs` (new; shared helpers in `tests/identities_support/mod.rs`):
  - After migrating, every pre-existing user has exactly one live identity with their `issuer/subject`.
  - `identity::sign_in` through it returns the same user id and role (SC-002).
  - A disabled user's identity is backfilled and still refused.
- [x] T004 [P] Unit tests in `crates/keel-core/src/identity_merge.rs`:
  - The role is the max of the two.
  - Refusals: `self_merge`, `keep_not_active`, `already_merged`, and `no_owner_left` (only when the result has zero active owners; merging the only owner into a user is allowed because the kept user becomes owner).
  - A passkey name clash is renamed to `"<name> (<merged display name>)"`, cut to 64 characters, then numbered on a second clash.
  - Teams to add = B's minus A's.
  - `MergePlan::fingerprint()` is stable for the same input and changes when any moved set changes.
- [x] T005 Implement `crates/keel-core/src/identity_merge.rs` (pure; `MergeSide`, `MergePlan`, `MergeRefusal`, `plan_merge`), exported from `crates/keel-core/src/lib.rs`, until T004 passes.
- [x] T006 [P] Protocol types per `contracts/protocol.md`, with round-trip tests and regenerated ts-rs bindings:
  - `Provider`, `IdentityInfo`, `UserRef`;
  - `UserInfo.sign_in`, `UserInfo.merged_into`;
  - `Me.identities`;
  - `merged_into_name` on the audit, run and review user fields;
  - commands `ListIdentities`, `PreviewIdentityLink`, `PreviewIdentityRemove`, `PreviewUserMerge`, with `Cmd::name()` values and the three previews added to the step-up list;
  - events `Identities`, `IdentityLinkReady`.

  Files: `crates/keel-protocol/src/{cmd.rs,event.rs,governance.rs,types.rs}`.
- [x] T007 Move sign-in onto identities in `apps/keel/server/src/identity.rs`:
  - `sign_in` looks up live `user_identities` by `(issuer, subject)`, joining the user. Found: it refreshes `account_name`, `email` and `last_used_at`.
  - New user: it inserts both the `users` row and its identity (`linked_via = 'sign_in'`).
  - It returns the identity id as well.
  - The role mapping is applied only when `who.provider == "oidc"` (unchanged rule).
  - `find_user` uses `user_identities`.
  - `open_session` takes and stores `identity_id`.
  - Update callers in `signin.rs` (`establish`, `logout`) and the test helpers. T003 must pass, and the existing `cargo test -p keel-server --test signin` must still pass.

## Phase 3: User Story 1, see how I sign in (P1) 🎯 MVP

**Goal**: The account page lists the person's sign-in methods, and People shows providers per user.

**Independent test**: quickstart scenario 2.

- [x] T008 [P] [US1] DB tests in `apps/keel/server/tests/identities.rs`:
  - `ListIdentities` returns only the caller's live methods, with `current` set for the session's identity and `sets_role` for OIDC under a role mapping.
  - The user list carries `sign_in` providers.
- [x] T009 [US1] Implement `ListIdentities` and the `Identities` push in the new `apps/keel/server/src/identities.rs`, wired in `dispatch.rs`. Fill `UserInfo.sign_in` in `governance.rs::users` and `Me.identities` in `identity.rs::me`.
- [ ] T010 [P] [US1] Vitest `apps/keel/web/tests/unit/identities.test.ts` for `apps/keel/web/src/features/account/identities.ts`:
  - provider label and icon;
  - `removable` (false for the only live method);
  - the outcome banner copy for every outcome in `contracts/http.md`.
- [ ] T011 [US1] Web:
  - `features/account/identities.ts` and `features/account/store.ts`;
  - `features/account/SignInMethodsPage.tsx`, a table that becomes stacked cards under 640 px, with columns provider, account, email, linked, last used, and a "role set by your identity provider" note;
  - the only method shows "This is your only way in" instead of Remove;
  - route `ACCOUNT_SIGN_IN = '/account/sign-in'` in `app/nav.ts` and `app/routes.tsx` (`React.lazy`), and an account menu entry next to Passkeys in `app/Shell.tsx`;
  - provider chips per user in `features/users/UsersPage.tsx`.
- [ ] T012 [US1] Fake backend `apps/keel/web/tests/support/fake-identities.ts`, and Playwright `apps/keel/web/tests/e2e/s069/methods.spec.ts`: one method with no Remove, an OIDC method with the role note, provider chips on People. Add a `s069` project to `apps/keel/web/playwright.config.ts`.

## Phase 4: User Story 2, merge two users (P1)

**Goal**: An owner merges a duplicate user into the one to keep, in one audited step.

**Independent test**: quickstart scenarios 3 and 4.

- [x] T013 [P] [US2] DB tests `apps/keel/server/tests/user_merge.rs`:
  - the preview lists what moves and changes nothing;
  - confirm moves identities, passkeys (renamed on clash), team memberships (shared team once), API tokens and trusted-signer keys (`user_id`);
  - role = max;
  - B gets `merged_into`, `merged_at` and `disabled_at`, its epoch is bumped and its sessions are deleted;
  - one `user_merge` audit entry with the target of data-model.md;
  - a sign-in through B's former identity lands as A;
  - refusals `owner_only` (an admin, audited), `self_merge`, `keep_not_active`, `already_merged`, `changed_since_preview` (B joins a team between preview and confirm);
  - all or nothing (force a failure mid-transaction: nothing moved).
- [x] T014 [US2] Implement `apps/keel/server/src/user_merge.rs`:
  - `PreviewUserMerge`: owner only. It builds `MergeSide`s from the database and calls `plan_merge`. The `Draft` summary lists every moved item and the role before and after.
  - Pending op: re-check the owner, lock both users `for update` in id order and lock the active owners, rebuild the plan, and compare fingerprints. Then:
    - move rows, with team memberships via `insert … on conflict do nothing` then delete B's;
    - set the role, and `role_source`/`idp_role` per research R5;
    - mark B, bump both epochs as needed, delete B's sessions;
    - audit, commit, call `app.epoch_changed` for both, push `Users`, and push `Identities` to A.
  - Span `identity.merge`.
- [x] T015 [US2] History notes (research R7): add `merged_into_name` to the user lookups in `audit.rs` (actor), `runs.rs` (requested_by, approvals) and `review.rs` (approvers), with one DB test asserting "B" plus "A" after a merge. Hide merged users from the main `Users` list and return them with `merged_into` set.
- [ ] T016 [US2] Web:
  - `features/users/MergeDialog.tsx`: pick the user to keep (searchable list of active users other than B), the preview summary, then Confirm with step-up via the existing preview/confirm flow.
  - **Merge** in the user row menu, owners only.
  - A collapsed **Merged** disclosure on `UsersPage.tsx` ("B, merged into A on <date>").
  - Render "B (merged into A)" where the audit, run and review views show a user name.
- [ ] T017 [US2] Playwright `apps/keel/web/tests/e2e/s069/merge.spec.ts`:
  - an owner merges B into A, and A is listed once with both chips, B under Merged;
  - an admin sees no Merge;
  - `changed_since_preview` shows its message.

## Phase 5: User Story 3, add a sign-in method (P2)

**Goal**: A person links another provider account to themselves, safely.

**Independent test**: quickstart scenarios 5 and 6.

- [x] T018 [P] [US3] DB and HTTP tests in `apps/keel/server/tests/identities.rs`, driving the callback with the test provider the existing `signin` tests use:
  - **Success:** link, then sign out, then sign in through the new identity lands as the same user. The current session is unchanged, and no new session is created by the link.
  - **Refusals:**
    - `belongs_to_other_user` (nothing changes for either user);
    - `already_yours`;
    - `mapping_required` (non-OIDC with a `required` mapping);
    - `link_disabled`;
    - the ticket reused, expired (advance the test clock past 10 min), from another session of the same user, from another user's session, or with no session: each `invalid`/`expired`, nothing linked;
    - a preview without a passkey: `no_passkey`.
  - Every outcome is audited `identity_link` with the provider and account name, and no token fields.
- [x] T019 [US3] Implement link start in `apps/keel/server/src/identities.rs`:
  - `PreviewIdentityLink`: refuse `no_passkey`, `link_disabled`, `unknown_provider`, `mapping_required`.
  - Confirm with step-up: insert `link_attempts` (ticket of 32 random bytes, base64url; store its SHA-256; `expires_at = now + 10 min`) and reply `IdentityLinkReady { url: "/auth/link/<ticket>" }`.
  - Route `GET /auth/link/{ticket}` in `serve.rs` per `contracts/http.md`: one `update … returning` that checks the user, session, unused and unexpired; then `provider.authorize` with `app.logins.begin(pending, format!("link:{id}"))`.
- [x] T020 [US3] Implement the callback branch in `apps/keel/server/src/signin.rs::callback`:
  - When the return path from `logins.finish` starts with `link:`, complete the provider exchange and call `identities::complete_link`.
  - `complete_link` locks the attempt, re-checks the provider, session and expiry, decides the outcome per `contracts/http.md`, inserts the identity (`linked_via = 'link'`), mapping a unique violation to `belongs_to_other_user`, sets `completed_at`/`outcome`, and audits, all in one transaction.
  - Redirect to `/account/sign-in?link=<outcome>`, clearing the login cookie. Never call `establish`.
  - Span `identity.link`.
- [ ] T021 [US3] Web:
  - **Add a sign-in method** on `SignInMethodsPage.tsx`: a provider picker listing the configured providers, then the preview, Confirm with step-up, then `window.location.assign(url)`.
  - The `?link=` outcome banner (strip the query after showing it).
  - "Add a passkey first" with a link to Passkeys when the user has none.
- [ ] T022 [US3] Playwright `apps/keel/web/tests/e2e/s069/link.spec.ts` (fake backend): the flow up to the redirect URL, each outcome banner, and the no-passkey message.

## Phase 6: User Story 4, remove a sign-in method (P3)

**Goal**: A person removes a method they no longer use.

**Independent test**: quickstart scenario 7.

- [x] T023 [P] [US4] DB tests in `apps/keel/server/tests/identities.rs`:
  - removing one of two methods sets `removed_at`;
  - it deletes the sessions with that `identity_id`, and the null-`identity_id` sessions when it is the backfilled identity (research R3), but not the remover's other-method session;
  - it is audited `identity_remove`;
  - the last method is refused `last_method`;
  - another user's identity gives `not_found`;
  - a later sign-in through the removed account creates a new user.
- [x] T024 [US4] Implement `PreviewIdentityRemove` in `apps/keel/server/src/identities.rs`: Confirm with step-up, the transaction above, `app.epoch_changed(user)` so sockets whose session row is gone close, then push `Identities`. Span `identity.remove`.
- [ ] T025 [US4] Web: **Remove** on each removable row of `SignInMethodsPage.tsx` (preview, then Confirm with step-up). Add the remove case to `s069/methods.spec.ts`.

## Phase 7: Polish

- [ ] T026 [P] Guide `docs/guides/keel/sign-in.md` (sign-in methods, adding and removing one, owner merge and what moves, roles with an identity provider, the `KEEL_IDENTITY_LINKING` switch). Link it from `docs/guides/keel/README.md` and `docs/guides/keel/oidc-roles.md`.
- [ ] T027 Impeccable polish pass on `SignInMethodsPage.tsx`, `MergeDialog.tsx` and the People page changes, with their surroundings.
- [ ] T028 Main session only: `scripts/ci.sh` once on the merged branch, reporting wall time, the slowest steps, the delta from the last pass and one speed-up idea.
- [ ] T029 `scripts/hygiene.sh`, removing worktrees and branches.

## Dependencies

- T001–T002, then Phase 2 (T003–T007). T005 needs T004; T007 needs T002.
- US1 (T008–T012) needs Phase 2.
- US2 (T013–T017) needs Phase 2 and T005. It is independent of US1 on the server, but its web part shares `UsersPage.tsx` with T011, so do T011 first.
- US3 (T018–T022) needs Phase 2 and T009 (the `identities.rs` module and the `Identities` push).
- US4 (T023–T025) needs T009 and T011.
- Polish comes last.

## Parallel examples

- **Phase 2:** T003, T004 and T006 at once, then T005 and T007.
- **After Phase 2, one server agent:** T008–T009, then T013–T015, then T018–T020, then T023–T024. All of these touch `identities.rs`, `signin.rs` and the dispatch, so keep them in one sequence.
- **After Phase 2, one web agent:** T010–T012, then T016–T017, then T021–T022, then T025, against the fake backend and `contracts/protocol.md`.

## Implementation strategy

- MVP = Phase 2 + US1. It is safe on its own: every user has one method and nothing changes behaviour.
- Then US2: it fixes the owner's duplicate today.
- Then US3 and US4.
- Commit each story as it lands; merge to main when green.
