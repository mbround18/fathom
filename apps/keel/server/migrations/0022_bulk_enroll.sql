-- Bulk enrolment: pre-approved join tokens and fallback flags (spec 070, data-model.md).
--
-- Additive, with one exception: the partial unique index `join_tokens_one_active` (one
-- unretired token per workspace) is replaced by `join_tokens_one_active_ordinary`, which applies
-- the same rule to ordinary tokens only (research R2). Pre-approved tokens live in the same
-- `join_tokens` table, so join requests keep one foreign key and verification, refusal auditing
-- and signing-key rotation work unchanged; a workspace may hold one ordinary token beside up to
-- five pre-approved ones (that ceiling is time-based and checked at mint). Swapping the index
-- loses no data: every existing row is ordinary and already satisfies the narrower index.

alter table join_tokens
    add column preapproved boolean not null default false,
    add column auto_converge boolean not null default true;

drop index join_tokens_one_active;
create unique index join_tokens_one_active_ordinary on join_tokens (workspace_id)
    where retired_at is null and not preapproved;
create index join_tokens_preapproved on join_tokens (workspace_id)
    where preapproved and retired_at is null;

-- The names a pre-approved token enrols without an operator, each claimed at most once.
-- `waiting` until claimed; `expired` and `retired` are derived from the token, not stored.
create table join_preapproved_names (
    jti text not null references join_tokens (jti),
    inventory_name text not null check (char_length(inventory_name) between 1 and 253),
    profiles text[] not null default '{}',
    position smallint not null check (position between 0 and 99),
    claimed_at timestamptz,
    claimed_fingerprint text check (char_length(claimed_fingerprint) <= 128),
    claimed_source text check (char_length(claimed_source) <= 300),
    host_id uuid references hosts (id) on delete set null,
    join_request_id uuid references join_requests (id),
    dropped_profiles text[] not null default '{}',
    primary key (jti, inventory_name),
    check ((claimed_at is null) = (claimed_fingerprint is null))
);

-- `via_preapproval`: accepted by a claim. `preapproval_miss`: why a join with a pre-approved
-- token fell back to an ordinary pending request.
alter table join_requests
    add column via_preapproval boolean not null default false,
    add column preapproval_miss text
        check (preapproval_miss in ('not_listed', 'claimed', 'name_taken', 'preapproval_disabled'));

grant select, insert, update on join_preapproved_names to keel_app;
revoke delete, truncate on join_preapproved_names from keel_app;
