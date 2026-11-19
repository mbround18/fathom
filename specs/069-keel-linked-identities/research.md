# Research: Keel linked sign-in identities

## R1. Where identities live

- **Decision**: A new `user_identities` table, one row per provider account. Migration 0023 backfills one row per existing user from `users.issuer/subject/display_name/email/created_at`. `users.issuer/subject` stay as they are and record the identity a user was *created* from (the audit `Actor` keeps using them).
- **Rationale**: Every lookup moves to one table with one partial unique index. The backfill makes FR-003 and SC-002 hold by construction: each existing `(issuer, subject)` maps to the same user id.
- **Alternatives**:
  - Arrays of identities on `users`: no unique index across rows, and races at sign-in.
  - Rewriting `users.issuer/subject` on merge: this loses who the row was created as, and audit actors embed it.

## R2. The `users (issuer, subject)` unique constraint

- **Decision**: Drop it in 0023. Uniqueness of a *live* sign-in moves to `user_identities`: `unique (issuer, subject) where removed_at is null`.
- **Rationale**:
  - After a method is removed (US4 scenario 2), the same provider account signing in again must create a new user, whose `users.issuer/subject` equal the old user's.
  - The constraint would refuse that. Dropping it deletes no data and widens what is accepted.
  - The sign-in lock (`SIGN_IN_LOCK`) still serialises user creation.
- **Alternatives**:
  - Placeholder `users.issuer` values for new users: these break the audit actor.
  - Reviving the old user on re-sign-in: this contradicts the spec ("treated as a new person").

## R3. Which sessions a method started

- **Decision**: Add a nullable `sessions.identity_id`, set by `open_session` from now on. Removing identity X deletes sessions where `identity_id = X`. Pre-upgrade sessions have a null `identity_id`; those are deleted too when X is the user's backfilled identity, the only identity they could have come from.
- **Rationale**: This ends exactly the sessions FR-011 names. The remover's own session survives when they sign in through another method.
- **Alternatives**: Bumping the user's epoch would end *every* session, including the one doing the removal.

## R4. Merged users

- **Decision**: Add `users.merged_into` (an FK to users) and `users.merged_at`. A merge also sets `disabled_at` (if not already set), bumps the epoch and deletes sessions.
- **Rationale**: `load_session`, `load_token` and `sign_in` already refuse disabled users, so no new check is needed anywhere. `merged_into` distinguishes "merged" from "removed" for display and refusals (FR-016 `already_merged`).
- **Alternatives**: Deleting the merged user would break history (FR-015), and every `created_by`/`requested_by` FK.

## R5. Roles across providers (FR-019, FR-020)

- **Decision**:
  - The role mapping runs only when the identity used is the `oidc` provider's, as `mapped()` does today.
  - A sign-in through GitHub or Discord leaves the role alone.
  - With `required: true`, non-OIDC sign-ins stay refused, linked or not.
  - Linking a non-OIDC method while a `required` mapping is configured is refused (`mapping_required`).
  - After a merge, `role_source`/`idp_role` are kept from whichever user had `role_source = 'idp'` (A's when both do). The next OIDC sign-in recomputes the role through `apply_mapped_role`, which keeps the last-owner guard.
- **Rationale**:
  - A `required` mapping makes the identity provider the admission gate. Letting a linked GitHub login in would bypass de-provisioning at the IdP.
  - The People page "role from the identity provider" badge follows `role_source`, as today.
- **Alternatives**: Admitting linked non-OIDC sign-ins under `required` would be convenient, but it is a de-provisioning hole.

## R6. People page after a merge

- **Decision**: Users with `merged_into` are left out of the main list and shown in a collapsed **Merged** disclosure: "B, merged into A on <date>". Removed users stay where they are today.
- **Rationale**: SC-001 says the person is listed once. The disclosure keeps them findable.

## R7. History still names the merged user (FR-015)

- **Decision**: Readers that resolve a user id to a name (the audit list actor, run `requested_by`/approvals, review approvers) also return `merged_into_name` when that user has `merged_into`. The UI renders "B (merged into A)".
- **Rationale**: The rows already point at B's id, and B's row keeps its name. Only the note is new.
- **Alternatives**: Rewriting history to A would falsify the audit log.

## R8. The link flow

- **Decision**:
  1. `PreviewIdentityLink { provider }` → Confirm (step-up). This inserts a `link_attempts` row: a random 32-byte ticket stored as its SHA-256, plus the user, the session, the provider, and `expires_at = now + 10 min`. It replies `IdentityLinkReady { url: "/auth/link/<ticket>" }`.
  2. `GET /auth/link/{ticket}`:
     - requires a live session cookie of the same user *and* the same session;
     - the attempt must be unexpired and not yet started;
     - it sets `started_at`, then starts the provider's normal authorize with return marker `link:<attempt id>` in the login store.
  3. `signin::callback`, on a `link:` marker:
     - completes the provider exchange as usual;
     - re-checks the attempt (started, not completed, unexpired, and the request's session cookie is the attempt's session);
     - sets `completed_at`, and links or refuses;
     - redirects to `/account/sign-in?link=<outcome>`;
     - never calls `establish`, so no session is opened and the current one is untouched.
- **Outcomes**: `linked`, `already_yours`, `belongs_to_other_user`, `mapping_required`, `link_disabled`, `expired`, `invalid`. Each is audited (`identity_link`, allowed or denied) with the provider and account name, never tokens.
- **Rationale**:
  - The provider callback URL is unchanged, so the login store's single-use, cookie-bound state still protects the round trip.
  - The attempt ties it to one user and one session (FR-008, SC-004).
  - Step-up happens before any redirect (US3 scenario 1).
- **Alternatives**:
  - A separate link callback URL per provider: every deployment would have to re-register redirect URIs.
  - Keeping link intent only in the in-memory login store: then no audit trail of started-but-abandoned attempts, and no way to bind the attempt to a session across a restart.

## R9. Concurrency

- **Decision**:
  - Merge confirm locks both user rows (`for update`, in id order) and the active owners, then re-runs `plan_merge` and compares fingerprints.
  - Link completion inserts the identity under the partial unique index. A unique violation means another user won the race, and it maps to `belongs_to_other_user`.
  - Sign-in keeps `SIGN_IN_LOCK`.
- **Rationale**: Every refusal path is decided inside the transaction that would have made the change.

## R10. Passkeys and recovery on merge

- **Decision**:
  - B's passkeys move to A. A name clash is renamed per the core plan, and the preview shows the new name.
  - B's `passkey_recovery` row is left alone; B is disabled, so it can never be used.
  - Trusted-signer keys with `user_id = B` move to A, so four-eyes checks treat them as one person from then on.
- **Rationale**: The person keeps every passkey that works for them. Four-eyes must not count one person twice.
