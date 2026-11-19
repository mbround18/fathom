-- Linked sign-in identities (spec 069, data-model.md).
--
-- A user is no longer one sign-in identity. `user_identities` holds one row per provider account,
-- each belonging to one user; sign-in looks it up by `(issuer, subject)`. Every existing user gets
-- exactly one backfilled identity from `users.issuer/subject`, so every sign-in reaches the same
-- user as before. `users.issuer/subject` stay and record the identity a user was created from
-- (audit actors keep using them).
--
-- Additive, with one exception: the unique constraint `users_issuer_subject_key` is dropped
-- (research R2). Uniqueness of a *live* sign-in moves to `user_identities` (a partial unique index
-- that ignores removed rows). After a method is removed, the same provider account signing in
-- again is a new person, whose `users.issuer/subject` equal the old user's; the old constraint
-- would refuse that. Dropping it deletes no data and only widens what is accepted. `SIGN_IN_LOCK`
-- still serialises user creation.

create table user_identities (
    id uuid primary key,
    user_id uuid not null references users (id),
    provider text not null check (char_length(provider) between 1 and 32),
    issuer text not null,
    subject text not null,
    account_name text not null check (char_length(account_name) between 1 and 256),
    email text,
    linked_at timestamptz not null default now(),
    last_used_at timestamptz,
    linked_via text not null default 'sign_in'
        check (linked_via in ('sign_in', 'link', 'merge', 'backfill')),
    removed_at timestamptz
);
create unique index user_identities_live on user_identities (issuer, subject)
    where removed_at is null;
create index user_identities_user on user_identities (user_id);

-- One identity per existing user, disabled ones included, so the history of who could sign in
-- stays intact. `left(..., 256)` and the `'?'` fallback only guard the checks: display names are
-- never empty in practice.
insert into user_identities
    (id, user_id, provider, issuer, subject, account_name, email, linked_at, last_used_at,
     linked_via)
select
    gen_random_uuid(),
    u.id,
    case u.issuer
        when 'https://github.com' then 'github'
        when 'https://discord.com' then 'discord'
        else 'oidc'
    end,
    u.issuer,
    u.subject,
    coalesce(nullif(left(u.display_name, 256), ''), '?'),
    u.email,
    u.created_at,
    (select max(s.created_at) from sessions s where s.user_id = u.id),
    'backfill'
from users u;

alter table users
    add column merged_into uuid references users (id),
    add column merged_at timestamptz,
    add constraint users_not_merged_into_self check (merged_into is null or merged_into <> id),
    drop constraint users_issuer_subject_key;

-- The method a session signed in through (research R3). Null for sessions from before 0023.
alter table sessions
    add column identity_id uuid references user_identities (id);

-- One "add a sign-in method" round trip (research R8): created by the confirmed preview, started
-- by `/auth/link/{ticket}`, completed by the provider callback. The ticket is stored only as its
-- SHA-256; rows are never deleted.
create table link_attempts (
    id uuid primary key,
    ticket_sha256 bytea not null unique,
    user_id uuid not null references users (id),
    session_id text not null,
    provider text not null,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    started_at timestamptz,
    completed_at timestamptz,
    outcome text,
    identity_id uuid references user_identities (id)
);

grant select, insert, update on user_identities, link_attempts to keel_app;
revoke delete, truncate on user_identities, link_attempts from keel_app;
