# Data model: Keel linked sign-in identities

Migration `apps/keel/server/migrations/0023_linked_identities.sql`. Grants go to `keel_app`, as in every migration.

## `user_identities` (new)

| Column | Type | Notes |
|---|---|---|
| id | uuid pk | `uuid_generate_v7`-style, set by the server (backfill: `gen_random_uuid()`) |
| user_id | uuid not null → users(id) | the user this method signs in as |
| provider | text not null | `github`, `discord` or `oidc` (check `char_length between 1 and 32`) |
| issuer | text not null | as `users.issuer` |
| subject | text not null | as `users.subject` |
| account_name | text not null | what the provider last reported (`char_length between 1 and 256`) |
| email | text | what the provider last reported |
| linked_at | timestamptz not null default now() | backfill: `users.created_at` |
| last_used_at | timestamptz | backfill: the user's latest `sessions.created_at`, else null |
| linked_via | text not null default 'sign_in' | `sign_in` (created with the user), `link`, `merge`, `backfill` |
| removed_at | timestamptz | set by remove; the row is never deleted |

Indexes:
- `unique (issuer, subject) where removed_at is null`: one live owner per provider account;
- `(user_id)`.

The backfill takes `provider` from the issuer: `https://github.com` maps to `github`, `https://discord.com` to `discord`, and anything else to `oidc`. It inserts one row per `users` row, including disabled ones, so the history of who could sign in stays intact.

## `users` (changed)

- `merged_into uuid references users(id)`, null unless merged.
- `merged_at timestamptz`.
- Check: `merged_into is null or merged_into <> id`.
- Constraint `users_issuer_subject_key` is **dropped** (research R2).

A merged user always has `disabled_at` set too.

## `sessions` (changed)

- `identity_id uuid references user_identities(id)`. It is nullable; sessions from before 0023 have none.

## `link_attempts` (new)

| Column | Type | Notes |
|---|---|---|
| id | uuid pk | the `link:<id>` return marker |
| ticket_sha256 | bytea not null unique | the ticket itself is shown once, in the URL |
| user_id | uuid not null → users(id) | who started it |
| session_id | text not null | the web-auth session id (as `sessions.id`) that started it |
| provider | text not null | the provider chosen |
| created_at | timestamptz not null default now() | |
| expires_at | timestamptz not null | `created_at + 10 minutes` |
| started_at | timestamptz | set by `/auth/link/{ticket}` |
| completed_at | timestamptz | set by the callback |
| outcome | text | one of the outcomes in research R8 |
| identity_id | uuid → user_identities(id) | when linked |

State: `created → started → completed(outcome)`. Expired or abandoned attempts stay as rows (they are a few bytes each). Every transition is one `update … where <previous state> and expires_at > now()`, which makes each step usable once.

## Audit actions (new)

| action | target | reasons |
|---|---|---|
| `identity_link` | `{ user, provider, account_name, identity? }` | denied: `belongs_to_other_user`, `already_yours`, `mapping_required`, `link_disabled`, `expired`, `invalid` |
| `identity_remove` | `{ user, identity, provider, account_name, sessions_ended }` | denied: `last_method`, `not_found` |
| `user_merge` | `{ keep, merge, identities, passkeys (with renames), teams_added, teams_dropped_duplicate, tokens, signing_keys, role_before: {keep, merge}, role_after, sessions_ended }` | denied: `owner_only`, `self_merge`, `keep_not_active`, `already_merged`, `no_owner_left`, `changed_since_preview` |

`sign_in` gains `identity` and `provider` in its context.

## Validation rules

- An identity belongs to exactly one user; a live `(issuer, subject)` is unique.
- A user keeps at least one live identity. Remove refuses the last one. A merge moves identities, never drops them.
- `merged_into` points to a user whose `merged_into` is null at merge time. Chains are not created; merging into a merged user is `keep_not_active`.
- Role after a merge = max(owner > admin > user) of the two.
