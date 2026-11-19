# Data model: Keel bulk enrolment

Migration `apps/keel/server/migrations/0022_bulk_enroll.sql`. Additive, plus one partial unique index replaced (research R2). Grants follow 0018: `select, insert, update` to `keel_app`, and no delete or truncate.

## join_tokens (changed)

| Column | Type | Rule |
|---|---|---|
| `preapproved` | `boolean not null default false` | new |
| `auto_converge` | `boolean not null default true` | new. Applies to claims only; ignored for ordinary tokens. |

- Index `join_tokens_one_active` is dropped and replaced by `join_tokens_one_active_ordinary on join_tokens (workspace_id) where retired_at is null and not preapproved`.
- New index `join_tokens_preapproved on join_tokens (workspace_id) where preapproved and retired_at is null`.
- There is no constraint for "at most 5 unexpired", because expiry is time-based. It is checked at mint under the advisory lock.

## join_preapproved_names (new)

| Column | Type | Rule |
|---|---|---|
| `jti` | `text not null references join_tokens (jti)` | |
| `inventory_name` | `text not null check (char_length(inventory_name) between 1 and 253)` | valid inventory name, checked in code like `hosts::check_enroll` |
| `profiles` | `text[] not null default '{}'` | names of the workspace's profiles at creation |
| `position` | `smallint not null check (position between 0 and 99)` | display order |
| `claimed_at` | `timestamptz` | null while waiting |
| `claimed_fingerprint` | `text check (char_length(claimed_fingerprint) <= 128)` | |
| `claimed_source` | `text check (char_length(claimed_source) <= 300)` | |
| `host_id` | `uuid references hosts (id) on delete set null` | |
| `join_request_id` | `uuid references join_requests (id)` | the accepted request row |
| `dropped_profiles` | `text[] not null default '{}'` | listed profiles the host did not allow |

- Primary key `(jti, inventory_name)`.
- `check ((claimed_at is null) = (claimed_fingerprint is null))`.

**State:** `waiting` → `claimed`, once. A name is shown as `expired` when its token expired unclaimed, and as `retired` when its token was retired unclaimed. Those two are derived, not stored.

## join_requests (changed)

| Column | Type | Rule |
|---|---|---|
| `via_preapproval` | `boolean not null default false` | true when accepted by a claim |
| `preapproval_miss` | `text check (preapproval_miss in ('not_listed','claimed','name_taken','preapproval_disabled'))` | set on a fallback request from a pre-approved token; cleared if the row is later re-requested with an ordinary token |

## Audit actions (no table change)

| Action | Actor | Target | Context |
|---|---|---|---|
| `join_accepted` | operator | request, host | as today, plus `batch` when part of one |
| `join_batch_accepted` | operator | `{ workspace }` | `batch` (uuid), `requests`, `accepted`, `skipped` (with reason), `auto_converge` |
| `join_preapproved_token_issued` | admin | `{ jti }` | `names`, `expires_at`, `auto_converge` |
| `join_preapproved_token_retired` | admin | `{ jti }` | `unclaimed` names |
| `join_preapproved_claimed` | System | request, host | `approved_by`, `jti`, `inventory_name`, `fingerprint`, `source`, `profiles`, `dropped` |
| `join_requested` | System | as today | plus `preapproval_miss` when set |

## Derived for the web

- `JoinRequestInfo`:
  - `suggested_from: "groups" | "token" | "none"`;
  - `preapproval_miss`;
  - `via_preapproval`.
- `HostInfo.preapproved_by: Option<String>`: the display name of the accepted request's `decided_by`, set when `via_preapproval`.
