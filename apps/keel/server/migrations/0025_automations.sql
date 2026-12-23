-- Automatic runs (spec 073): stored converge targets with a mode, a schedule and standing
-- sign-offs; what checks found; and each host's drift.

create table automations (
    id uuid primary key,
    workspace_id uuid not null references workspaces (id) on delete cascade,
    binding_id uuid not null references repo_bindings (id) on delete cascade,
    name text not null check (length(name) between 1 and 80),
    -- Null: every host of the workspace, as it is at each turn.
    host_ids uuid[],
    -- Null: every profile a host is assigned.
    profiles text[],
    mode text not null check (mode in ('dry_run', 'auto', 'yolo')),
    every_minutes integer check (every_minutes between 15 and 43200),
    at_days smallint[],
    at_time time,
    timezone text,
    signoff_days smallint not null check (signoff_days between 1 and 365),
    state text not null check (state in ('awaiting_signoff', 'active', 'paused')),
    pause_reason text check (pause_reason in (
        'person', 'commit_changed', 'plan_changed', 'signoff_expired', 'signer_lost',
        'policy_stricter', 'run_failed'
    )),
    paused_at timestamptz,
    pause_run_id uuid references runs (id) on delete set null,
    -- Who last changed what it does; four-eyes keeps them from signing it off. An automation
    -- outlives its author's account.
    author_id uuid references users (id) on delete set null,
    next_at timestamptz not null,
    -- YOLO: the last commit rolled out, or the one it was signed off at.
    rolled_commit text,
    -- As last planned: the sign-offs the policies ask for, and a digest of what would run.
    needed smallint not null,
    four_eyes boolean not null,
    fingerprint text not null,
    -- The failed run it was last paused for, so that resuming does not pause it again.
    settled_run_id uuid,
    created_at timestamptz not null,
    updated_at timestamptz not null,
    unique (workspace_id, name),
    check ((every_minutes is not null) <> (at_days is not null)),
    check ((at_days is null) = (at_time is null) and (at_days is null) = (timezone is null)),
    check ((state = 'paused') = (pause_reason is not null)),
    check ((state = 'paused') = (paused_at is not null))
);
create index automations_due on automations (next_at) where state = 'active';
create index automations_binding on automations (binding_id);

create table automation_signoffs (
    id uuid primary key,
    automation_id uuid not null references automations (id) on delete cascade,
    user_id uuid not null references users (id) on delete cascade,
    signed_at timestamptz not null,
    expires_at timestamptz not null,
    -- What was on the signer's screen.
    commit text not null,
    fingerprint text not null,
    voided_at timestamptz
);
create unique index automation_signoffs_live on automation_signoffs (automation_id, user_id)
    where voided_at is null;

create table automation_turns (
    id uuid primary key,
    automation_id uuid not null references automations (id) on delete cascade,
    at timestamptz not null,
    last_at timestamptz not null,
    count integer not null default 1,
    kind text not null check (kind in ('check', 'run', 'skipped')),
    -- Why it was skipped.
    reason text,
    commit text,
    run_id uuid references runs (id) on delete set null
);
create index automation_turns_latest on automation_turns (automation_id, last_at desc);

-- What a finished check converge found on each host. Task names only: diffs can hold secrets
-- and stay in the run's log.
create table check_results (
    run_id uuid not null references runs (id) on delete cascade,
    host_id uuid not null references hosts (id) on delete cascade,
    result text not null check (result in ('in_sync', 'drifted', 'unchecked')),
    failed_job text,
    -- [{"job", "task", "run_id"}], capped; `more` counts the rest.
    changes jsonb not null default '[]',
    more integer not null default 0,
    primary key (run_id, host_id)
);

alter table runs drop constraint runs_trigger_check;
alter table runs add constraint runs_trigger_check
    check (trigger in ('delivery', 'poll', 'manual', 'api', 'workflow', 'automatic'));
alter table runs add column automation_id uuid references automations (id) on delete set null;
-- Whose sign-offs carried it, by name at the time.
alter table runs add column automation_signers text[] not null default '{}';
create index runs_automation on runs (automation_id, created_at desc)
    where automation_id is not null;

-- Null: never checked.
alter table hosts add column drifted boolean;
alter table hosts add column drift_checked_at timestamptz;
alter table hosts add column drift_run_id uuid references runs (id) on delete set null;

-- "Pause all": nothing automatic starts in the workspace while set.
alter table workspaces add column automations_held_at timestamptz;
alter table workspaces add column automations_held_by uuid references users (id) on delete set null;

grant select, insert, update, delete on automations to keel_app;
grant select, insert, update, delete on automation_signoffs to keel_app;
grant select, insert, update, delete on automation_turns to keel_app;
grant select, insert, update, delete on check_results to keel_app;
