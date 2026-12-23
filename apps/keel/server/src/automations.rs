//! Automatic runs (spec 073): stored converge targets that take turns by themselves.
//!
//! - **Dry run** only ever checks. **Auto** runs for real on its schedule under standing sign-offs
//!   for exactly one plan, and pauses when the commit or the plan moves. **YOLO** rolls out each
//!   new commit under standing sign-offs for whatever comes, checks on its schedule, and runs the
//!   hosts such a check finds drifted.
//! - A turn is an ordinary converge (`crate::converge`) with trigger `automatic`: standing
//!   sign-offs replace its approval; required checks and signed-mode review still hold it.
//! - A turn never displaces a person's converge: a host that is taken skips the turn (`busy`).
//! - Turns and changes run one at a time under [`TURNS`]; the server is a single process.
//!
//! The rules are pure and live in `keel_core::automation`.

use std::collections::BTreeMap;
use std::time::Duration;

use keel_core::WorkspaceId;
use keel_core::authz::{self, Capability, Subject};
use keel_core::automation::{self as core, CheckResult, Mode, Unsigned};
use keel_protocol::{
    AutomationAction, AutomationInfo, AutomationMode, AutomationPause, AutomationSchedule,
    AutomationSignoff, AutomationSpec, AutomationState, AutomationTurn, CheckReport, Cmd,
    ConvergeTarget, DriftCounts, Event, HostCheck, PendingChange, TargetSelection,
};
use serde_json::{Value, json};
use sqlx::PgConnection;
use time::OffsetDateTime;
use tokio::sync::{Mutex, MutexGuard};
use tokio::task::JoinHandle;
use tracing::Instrument;
use uuid::Uuid;

use crate::audit::{self, Actor, Decision, Entry};
use crate::bindings::{
    binding_workspace, db_failed, enum_from, enum_str, internal, not_found, op_error, require,
    subject, ts,
};
use crate::converge::{self, Origin, Planned, pending};
use crate::dispatch::{PendingOp, Request};
use crate::identity::Caller;
use crate::preview::{Draft, Scope};
use crate::serve::AppState;

/// Held while a turn is taken or an automatic run is changed, so neither sees half of the other.
static TURNS: Mutex<()> = Mutex::const_new(());

/// Pending changes a report keeps per host; `more` counts the rest.
const MAX_CHANGES: i64 = 200;
/// The reason on a turn that ran because a check had found drift.
const DRIFT: &str = "drift";
/// Turns `GetAutomation` answers.
const TURNS_SHOWN: i64 = 50;

pub async fn handle(app: &AppState, req: &Request<'_>, cmd: Cmd) -> Vec<Event> {
    if !app.cfg.automatic_runs && !matches!(cmd, Cmd::GetCheckReport { .. }) {
        return op_error(
            "feature_disabled",
            "Automatic runs are turned off on this server.",
        );
    }
    let answer = match cmd {
        Cmd::ListAutomations { workspace_id } => list(app, req, workspace_id).await,
        Cmd::GetAutomation { automation_id } => get(app, req, automation_id).await,
        Cmd::GetCheckReport { run_id } => get_report(app, req, run_id).await,
        Cmd::PreviewAutomationSave {
            workspace_id,
            automation_id,
            spec,
        } => preview_save(app, req, workspace_id, automation_id, spec).await,
        Cmd::PreviewAutomationAction {
            automation_id,
            action,
        } => preview_action(app, req, automation_id, action).await,
        Cmd::PreviewAutomationsHold { workspace_id, held } => {
            preview_hold(app, req, workspace_id, held).await
        }
        Cmd::ConfirmAutomation {
            preview_token,
            step_up,
        } => Ok(crate::dispatch::confirm(app, req, preview_token, step_up).await),
        _ => Ok(internal()),
    };
    answer.unwrap_or_else(|e| db_failed(&e))
}

/// `Ok` carries the answer either way; `Err` is a database failure.
type Answer = Result<Vec<Event>, sqlx::Error>;

// ---- rows ------------------------------------------------------------------------------------

const COLUMNS: &str = "a.id, a.workspace_id, a.binding_id, a.name, a.host_ids, a.profiles, \
     a.mode, a.every_minutes, a.at_days, extract(hour from a.at_time)::int as at_hour, \
     extract(minute from a.at_time)::int as at_minute, a.timezone, a.signoff_days, a.state, \
     a.pause_reason, a.paused_at, a.pause_run_id, a.author_id, u.display_name as author_name, \
     a.next_at, a.rolled_commit, a.needed, a.four_eyes, a.fingerprint, b.last_commit, \
     w.automations_held_at is not null as held \
     from automations a join repo_bindings b on b.id = a.binding_id \
     join workspaces w on w.id = a.workspace_id left join users u on u.id = a.author_id";

#[derive(sqlx::FromRow, Clone)]
struct Row {
    id: Uuid,
    workspace_id: Uuid,
    binding_id: Uuid,
    name: String,
    host_ids: Option<Vec<Uuid>>,
    profiles: Option<Vec<String>>,
    mode: String,
    every_minutes: Option<i32>,
    at_days: Option<Vec<i16>>,
    at_hour: Option<i32>,
    at_minute: Option<i32>,
    timezone: Option<String>,
    signoff_days: i16,
    state: String,
    pause_reason: Option<String>,
    paused_at: Option<OffsetDateTime>,
    pause_run_id: Option<Uuid>,
    author_id: Option<Uuid>,
    author_name: Option<String>,
    next_at: OffsetDateTime,
    rolled_commit: Option<String>,
    needed: i16,
    four_eyes: bool,
    fingerprint: String,
    last_commit: Option<String>,
    held: bool,
}

fn mode_of(m: AutomationMode) -> Mode {
    match m {
        AutomationMode::DryRun => Mode::DryRun,
        AutomationMode::Auto => Mode::Auto,
        AutomationMode::Yolo => Mode::Yolo,
    }
}

impl Row {
    fn wire_mode(&self) -> AutomationMode {
        // The column's check allows nothing else; the mode that changes nothing is the safe one.
        enum_from(&self.mode).unwrap_or(AutomationMode::DryRun)
    }

    fn mode(&self) -> Mode {
        mode_of(self.wire_mode())
    }

    fn schedule(&self) -> AutomationSchedule {
        if let Some(m) = self.every_minutes {
            return AutomationSchedule::Every {
                minutes: m.unsigned_abs(),
            };
        }
        let small = |v: Option<i32>| u8::try_from(v.unwrap_or(0)).unwrap_or(0);
        AutomationSchedule::Weekly {
            days: self
                .at_days
                .iter()
                .flatten()
                .filter_map(|d| u8::try_from(*d).ok())
                .collect(),
            hour: small(self.at_hour),
            minute: small(self.at_minute),
            timezone: self.timezone.clone().unwrap_or_else(|| "UTC".to_owned()),
        }
    }

    fn spec(&self) -> AutomationSpec {
        AutomationSpec {
            name: self.name.clone(),
            binding_id: self.binding_id,
            hosts: match &self.host_ids {
                None => TargetSelection::All,
                Some(ids) => TargetSelection::Hosts { ids: ids.clone() },
            },
            profiles: self.profiles.clone(),
            mode: self.wire_mode(),
            schedule: self.schedule(),
            signoff_days: self.signoff_days.unsigned_abs(),
        }
    }

    fn terms<'a>(&'a self, now: OffsetDateTime) -> core::Terms<'a> {
        core::Terms {
            mode: self.mode(),
            needed: self.needed.unsigned_abs(),
            four_eyes: self.four_eyes,
            author: self.author_id.unwrap_or(Uuid::nil()),
            commit: self.last_commit.as_deref().unwrap_or(""),
            fingerprint: &self.fingerprint,
            now,
        }
    }
}

async fn row(app: &AppState, id: Uuid) -> Result<Option<Row>, sqlx::Error> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select {COLUMNS} where a.id = $1"
    )))
    .bind(id)
    .fetch_optional(&app.db)
    .await
}

/// A live sign-off, with whether its signer still may.
#[derive(Clone)]
struct Signed {
    rule: core::Signoff,
    name: String,
    at: OffsetDateTime,
}

/// The live sign-offs of `r`, judged by what each signer may do now.
async fn signoffs(app: &AppState, r: &Row) -> Result<Vec<Signed>, sqlx::Error> {
    type Live = (Uuid, String, OffsetDateTime, OffsetDateTime, String, String);
    let rows: Vec<Live> = sqlx::query_as(
        "select s.user_id, u.display_name, s.signed_at, s.expires_at, s.commit, s.fingerprint \
         from automation_signoffs s join users u on u.id = s.user_id \
         where s.automation_id = $1 and s.voided_at is null order by s.signed_at",
    )
    .bind(r.id)
    .fetch_all(&app.db)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for (user, name, at, expires_at, commit, fingerprint) in rows {
        let standing = crate::identity::standing(&app.db, user).await?;
        let may = |cap| {
            standing.as_ref().is_some_and(|(role, grants)| {
                let who = Subject {
                    instance_role: *role,
                    grants,
                    system_workspace: app.system_workspace().map(WorkspaceId),
                };
                authz::require(&who, cap, WorkspaceId(r.workspace_id), &[]).is_ok()
            })
        };
        out.push(Signed {
            rule: core::Signoff {
                user,
                expires_at,
                fingerprint,
                commit,
                may_approve: may(Capability::Approve),
                administers: may(Capability::Administer),
            },
            name,
            at,
        });
    }
    Ok(out)
}

fn rules(signed: &[Signed]) -> Vec<core::Signoff> {
    signed.iter().map(|s| s.rule.clone()).collect()
}

// ---- reading ---------------------------------------------------------------------------------

#[derive(sqlx::FromRow)]
struct TurnRow {
    id: Uuid,
    automation_id: Uuid,
    at: OffsetDateTime,
    last_at: OffsetDateTime,
    count: i32,
    kind: String,
    reason: Option<String>,
    commit: Option<String>,
    run_id: Option<Uuid>,
    run_state: Option<String>,
    in_sync: i64,
    drifted: i64,
    unchecked: i64,
}

impl TurnRow {
    fn info(self) -> AutomationTurn {
        let n = |v: i64| u32::try_from(v).unwrap_or(u32::MAX);
        let counts = DriftCounts {
            in_sync: n(self.in_sync),
            drifted: n(self.drifted),
            unchecked: n(self.unchecked),
        };
        AutomationTurn {
            id: self.id,
            at: ts(self.at),
            last_at: ts(self.last_at),
            count: self.count.unsigned_abs(),
            kind: enum_from(&self.kind).unwrap_or(keel_protocol::AutomationTurnKind::Skipped),
            reason: self.reason,
            commit: self.commit,
            run_id: self.run_id,
            run_state: self.run_state.as_deref().and_then(enum_from),
            drift: (self.in_sync + self.drifted + self.unchecked > 0).then_some(counts),
        }
    }
}

/// The latest `limit` turns of each of `ids`, newest first.
async fn turns(app: &AppState, ids: &[Uuid], limit: i64) -> Result<Vec<TurnRow>, sqlx::Error> {
    sqlx::query_as(
        "select t.id, t.automation_id, t.at, t.last_at, t.count, t.kind, t.reason, t.commit, \
           t.run_id, r.state as run_state, \
           (select count(*) from check_results c where c.run_id = t.run_id \
             and c.result = 'in_sync') as in_sync, \
           (select count(*) from check_results c where c.run_id = t.run_id \
             and c.result = 'drifted') as drifted, \
           (select count(*) from check_results c where c.run_id = t.run_id \
             and c.result = 'unchecked') as unchecked \
         from unnest($1::uuid[]) as a(id) cross join lateral (select * from automation_turns \
           where automation_id = a.id order by last_at desc, id desc limit $2) t \
         left join runs r on r.id = t.run_id order by t.last_at desc, t.id desc",
    )
    .bind(ids)
    .bind(limit)
    .fetch_all(&app.db)
    .await
}

/// Why `caller` can't sign `r` off now; `None` when they can.
fn cannot_sign(
    r: &Row,
    signed: &[Signed],
    caller: &Caller,
    now: OffsetDateTime,
) -> Option<&'static str> {
    let ws = WorkspaceId(r.workspace_id);
    let may = |cap| authz::require(&subject(caller), cap, ws, &[]).is_ok();
    let terms = r.terms(now);
    if terms.needed == 0 {
        Some("not_needed")
    } else if caller.token.is_some() || !may(Capability::Approve) {
        Some("not_allowed")
    } else if terms.mode == Mode::Yolo && !may(Capability::Administer) {
        Some("needs_admin")
    } else if r.four_eyes && r.author_id == Some(caller.user.id) {
        Some("author")
    } else if signed.iter().any(|s| {
        s.rule.user == caller.user.id && core::holding(std::slice::from_ref(&s.rule), &terms) == 1
    }) {
        Some("already_signed")
    } else {
        None
    }
}

async fn info(
    app: &AppState,
    r: &Row,
    caller: &Caller,
    last_turn: Option<AutomationTurn>,
) -> Result<AutomationInfo, sqlx::Error> {
    let now = app.clock.now();
    let signed = signoffs(app, r).await?;
    let pause = match (&r.pause_reason, r.paused_at) {
        (Some(reason), Some(at)) => enum_from(reason).map(|reason| AutomationPause {
            reason,
            at: ts(at),
            run_id: r.pause_run_id,
        }),
        _ => None,
    };
    Ok(AutomationInfo {
        id: r.id,
        workspace: r.workspace_id,
        spec: r.spec(),
        state: enum_from(&r.state).unwrap_or(AutomationState::AwaitingSignoff),
        pause,
        author: r.author_id.unwrap_or(Uuid::nil()),
        author_name: r
            .author_name
            .clone()
            .unwrap_or_else(|| "Deleted user".to_owned()),
        next_at: ts(r.next_at),
        commit: r.last_commit.clone(),
        rolled_commit: r.rolled_commit.clone(),
        signoffs_needed: r.needed.unsigned_abs(),
        signoffs_held: core::holding(&rules(&signed), &r.terms(now)),
        cannot_sign: cannot_sign(r, &signed, caller, now).map(str::to_owned),
        signoffs: signed
            .into_iter()
            .map(|s| AutomationSignoff {
                user: s.rule.user,
                name: s.name,
                at: ts(s.at),
                expires_at: ts(s.rule.expires_at),
                commit: s.rule.commit,
            })
            .collect(),
        last_turn,
    })
}

async fn list(app: &AppState, req: &Request<'_>, ws: Uuid) -> Answer {
    if let Err(d) = require(app, req, "list_automations", Capability::View, ws).await {
        return Ok(d);
    }
    let held: Option<bool> =
        sqlx::query_scalar("select automations_held_at is not null from workspaces where id = $1")
            .bind(ws)
            .fetch_optional(&app.db)
            .await?;
    let Some(held) = held else {
        return Ok(not_found("workspace"));
    };
    let rows: Vec<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select {COLUMNS} where a.workspace_id = $1 order by lower(a.name), a.id"
    )))
    .bind(ws)
    .fetch_all(&app.db)
    .await?;
    let ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let mut last: BTreeMap<Uuid, AutomationTurn> = turns(app, &ids, 1)
        .await?
        .into_iter()
        .map(|t| (t.automation_id, t.info()))
        .collect();
    let mut automations = Vec::with_capacity(rows.len());
    for r in &rows {
        automations.push(info(app, r, req.caller, last.remove(&r.id)).await?);
    }
    Ok(vec![Event::Automations {
        workspace_id: ws,
        held,
        automations,
    }])
}

async fn get(app: &AppState, req: &Request<'_>, id: Uuid) -> Answer {
    let Some(r) = row(app, id).await? else {
        return Ok(not_found("automatic run"));
    };
    if let Err(d) = require(app, req, "get_automation", Capability::View, r.workspace_id).await {
        return Ok(d);
    }
    let turns: Vec<AutomationTurn> = turns(app, &[id], TURNS_SHOWN)
        .await?
        .into_iter()
        .map(TurnRow::info)
        .collect();
    let checked: Option<Uuid> = sqlx::query_scalar(
        "select r.id from runs r where r.automation_id = $1 and r.kind = 'converge' \
           and r.check_mode and exists (select 1 from check_results c where c.run_id = r.id) \
         order by r.created_at desc limit 1",
    )
    .bind(id)
    .fetch_optional(&app.db)
    .await?;
    let report = match checked {
        Some(run) => report(app, run).await?,
        None => None,
    };
    let automation = info(app, &r, req.caller, turns.first().cloned()).await?;
    Ok(vec![Event::Automation {
        automation,
        turns,
        report,
    }])
}

async fn get_report(app: &AppState, req: &Request<'_>, run: Uuid) -> Answer {
    let ws: Option<Uuid> = sqlx::query_scalar("select workspace_id from runs where id = $1")
        .bind(run)
        .fetch_optional(&app.db)
        .await?;
    let Some(ws) = ws else {
        return Ok(not_found("run"));
    };
    if let Err(d) = require(app, req, "get_check_report", Capability::View, ws).await {
        return Ok(d);
    }
    Ok(match report(app, run).await? {
        Some(r) => vec![Event::CheckReport(r)],
        None => not_found("check report"),
    })
}

async fn report(app: &AppState, run: Uuid) -> Result<Option<CheckReport>, sqlx::Error> {
    type Head = (
        Uuid,
        String,
        bool,
        Option<Vec<String>>,
        Option<OffsetDateTime>,
    );
    let head: Option<Head> = sqlx::query_as(
        "select r.binding_id, r.commit, b.last_commit is distinct from r.commit, \
           r.converge_profiles, r.ended_at \
         from runs r join repo_bindings b on b.id = r.binding_id \
         where r.id = $1 and r.kind = 'converge' and r.check_mode",
    )
    .bind(run)
    .fetch_optional(&app.db)
    .await?;
    let Some((binding_id, commit, outdated, profiles, Some(ended))) = head else {
        return Ok(None);
    };
    type Found = (Uuid, String, String, Option<String>, Value, i32);
    let rows: Vec<Found> = sqlx::query_as(
        "select c.host_id, h.inventory_name, c.result, c.failed_job, c.changes, c.more \
         from check_results c join hosts h on h.id = c.host_id where c.run_id = $1 \
         order by case c.result when 'drifted' then 0 when 'unchecked' then 1 else 2 end, \
           h.inventory_name",
    )
    .bind(run)
    .fetch_all(&app.db)
    .await?;
    if rows.is_empty() {
        return Ok(None);
    }
    let mut counts = DriftCounts {
        in_sync: 0,
        drifted: 0,
        unchecked: 0,
    };
    let mut hosts = Vec::with_capacity(rows.len());
    for (host_id, host, result, failed_job, changes, more) in rows {
        match result.as_str() {
            "in_sync" => counts.in_sync += 1,
            "drifted" => counts.drifted += 1,
            _ => counts.unchecked += 1,
        }
        hosts.push(HostCheck {
            host_id,
            host,
            result: enum_from(&result).unwrap_or(keel_protocol::HostCheckResult::Unchecked),
            failed_job,
            changes: serde_json::from_value::<Vec<PendingChange>>(changes).unwrap_or_default(),
            more: more.unsigned_abs(),
        });
    }
    Ok(Some(CheckReport {
        run_id: run,
        binding_id,
        commit,
        outdated,
        profiles,
        finished_at: ts(ended),
        counts,
        hosts,
    }))
}

// ---- what a converge found -------------------------------------------------------------------

/// Records what the finished converge `run` says about each host: a check's report, and the
/// hosts' drift. Runs in the transaction that ends it.
pub(crate) async fn record_results(tx: &mut PgConnection, run: Uuid) -> Result<(), sqlx::Error> {
    let (check, chosen): (bool, bool) =
        sqlx::query_as("select check_mode, converge_profiles is not null from runs where id = $1")
            .bind(run)
            .fetch_one(&mut *tx)
            .await?;
    if !check {
        // Everything assigned was applied: whatever a check had found is done.
        if !chosen {
            sqlx::query(
                "update hosts h set drifted = false, drift_checked_at = now(), drift_run_id = $1 \
                 from converge_hosts c where c.run_id = $1 and c.host_id = h.id \
                   and c.state = 'succeeded'",
            )
            .bind(run)
            .execute(&mut *tx)
            .await?;
        }
        return Ok(());
    }
    type HostState = (Uuid, bool, Option<String>);
    let hosts: Vec<HostState> = sqlx::query_as(
        "select c.host_id, c.state = 'succeeded', \
           (select s.job_name from converge_steps s left join run_hosts rh \
               on rh.run_id = s.step_run_id and rh.host_id = s.host_id \
             where s.run_id = c.run_id and s.host_id = c.host_id \
               and rh.state is distinct from 'succeeded' order by s.position limit 1) \
         from converge_hosts c where c.run_id = $1",
    )
    .bind(run)
    .fetch_all(&mut *tx)
    .await?;
    for (host, succeeded, failed_job) in hosts {
        // Task names only: a diff can hold a secret, and stays in the run's log.
        let changed: Vec<(String, String, Uuid)> = sqlx::query_as(
            "select s.job_name, coalesce(e.task, 'Unnamed task'), s.step_run_id \
             from converge_steps s join run_hosts rh \
               on rh.run_id = s.step_run_id and rh.host_id = s.host_id \
             join run_events e on e.run_id = s.step_run_id and e.kind = 'changed' \
               and e.host = rh.host_name \
             where s.run_id = $1 and s.host_id = $2 order by s.position, e.seq",
        )
        .bind(run)
        .bind(host)
        .fetch_all(&mut *tx)
        .await?;
        let done = succeeded && failed_job.is_none();
        let result = core::check_result(changed.len(), done);
        let kept = usize::try_from(MAX_CHANGES).unwrap_or(usize::MAX);
        let more = i32::try_from(changed.len().saturating_sub(kept)).unwrap_or(i32::MAX);
        let changes: Vec<Value> = changed
            .into_iter()
            .take(kept)
            .map(|(job, task, run_id)| json!({ "job": job, "task": task, "run_id": run_id }))
            .collect();
        sqlx::query(
            "insert into check_results (run_id, host_id, result, failed_job, changes, more) \
             values ($1, $2, $3, $4, $5, $6) on conflict (run_id, host_id) do nothing",
        )
        .bind(run)
        .bind(host)
        .bind(match result {
            CheckResult::InSync => "in_sync",
            CheckResult::Drifted => "drifted",
            CheckResult::Unchecked => "unchecked",
        })
        .bind(&failed_job)
        .bind(json!(changes))
        .bind(more)
        .execute(&mut *tx)
        .await?;
        // A check of some profiles can find drift but can't rule it out.
        let drifted = match result {
            CheckResult::Drifted => true,
            CheckResult::InSync if !chosen => false,
            _ => continue,
        };
        sqlx::query(
            "update hosts set drifted = $2, drift_checked_at = now(), drift_run_id = $3 \
             where id = $1",
        )
        .bind(host)
        .bind(drifted)
        .bind(run)
        .execute(&mut *tx)
        .await?;
    }
    Ok(())
}

/// A converge ended: pauses the automatic run whose rollout did not succeed, and tells viewers.
pub(crate) async fn run_ended(app: &AppState, ws: Uuid, run: Uuid) {
    let owner: Result<Option<Uuid>, _> =
        sqlx::query_scalar("select automation_id from runs where id = $1")
            .bind(run)
            .fetch_one(&app.db)
            .await;
    let result = match owner {
        Ok(None) => return,
        Ok(Some(id)) => settle(app).await.map(|()| changed(app, ws, Some(id))),
        Err(e) => Err(e),
    };
    if let Err(e) = result {
        tracing::warn!(error = %e, %run, "automatic runs: could not settle a finished run");
    }
}

fn changed(app: &AppState, ws: Uuid, id: Option<Uuid>) {
    app.repos.push(ws, changed_event(ws, id));
}

fn changed_event(ws: Uuid, id: Option<Uuid>) -> Event {
    Event::AutomationChanged {
        workspace_id: ws,
        automation_id: id,
    }
}

// ---- pausing ---------------------------------------------------------------------------------

fn unsigned_code(u: Unsigned) -> &'static str {
    match u {
        // Active without sign-offs means one it leaned on is gone with its account.
        Unsigned::Missing | Unsigned::SignerLost => "signer_lost",
        Unsigned::CommitChanged => "commit_changed",
        Unsigned::PlanChanged => "plan_changed",
        Unsigned::Expired => "signoff_expired",
        Unsigned::PolicyStricter => "policy_stricter",
    }
}

/// Pauses an active automatic run. Answers whether it was active.
async fn pause(
    app: &AppState,
    actor: &Actor,
    id: Uuid,
    ws: Uuid,
    reason: &'static str,
    run: Option<Uuid>,
) -> Result<bool, sqlx::Error> {
    let mut tx = app.db.begin().await?;
    let n = sqlx::query(
        "update automations set state = 'paused', pause_reason = $2, paused_at = $3, \
           pause_run_id = $4, settled_run_id = coalesce($4, settled_run_id), updated_at = $3 \
         where id = $1 and state = 'active'",
    )
    .bind(id)
    .bind(reason)
    .bind(app.clock.now())
    .bind(run)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if n == 1 {
        audit::record(
            &mut tx,
            Entry {
                actor,
                action: "automation.pause",
                workspace: Some(WorkspaceId(ws)),
                target: json!({ "automation": id }),
                decision: Decision::Allowed,
                reason: Some(reason),
                context: json!({ "run": run }),
            },
        )
        .await?;
    }
    tx.commit().await?;
    if n == 1 {
        tracing::info!(automation = %id, reason, "automatic run paused");
        changed(app, ws, Some(id));
    }
    Ok(n == 1)
}

/// Pauses each automatic run whose latest real run ended without succeeding: failed, cancelled,
/// denied or expired. A run counts once, so resuming afterwards holds.
async fn settle(app: &AppState) -> Result<(), sqlx::Error> {
    let failed: Vec<(Uuid, Uuid, Uuid)> = sqlx::query_as(
        "select a.id, a.workspace_id, r.id from automations a \
         cross join lateral (select r.id, r.state, r.ended_at from runs r \
           where r.automation_id = a.id and r.kind = 'converge' and not r.check_mode \
           order by r.created_at desc limit 1) r \
         where a.state = 'active' and r.ended_at is not null and r.state <> 'succeeded' \
           and a.settled_run_id is distinct from r.id",
    )
    .fetch_all(&app.db)
    .await?;
    for (id, ws, run) in failed {
        pause(app, &Actor::Automation(id), id, ws, "run_failed", Some(run)).await?;
    }
    Ok(())
}

/// Pauses each Auto run whose repository moved past the commit it was signed off at.
async fn pause_moved(app: &AppState) -> Result<(), sqlx::Error> {
    let moved: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "select a.id, a.workspace_id from automations a \
         join repo_bindings b on b.id = a.binding_id \
         where a.state = 'active' and a.mode = 'auto' and exists (select 1 \
           from automation_signoffs s where s.automation_id = a.id and s.voided_at is null \
             and s.commit is distinct from b.last_commit)",
    )
    .fetch_all(&app.db)
    .await?;
    for (id, ws) in moved {
        pause(app, &Actor::Automation(id), id, ws, "commit_changed", None).await?;
    }
    Ok(())
}

// ---- turns -----------------------------------------------------------------------------------

/// Takes due turns once now, then every `period`.
pub fn spawn_poller(app: AppState, period: Duration) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(period);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            if let Err(e) = poll_once(&app).await {
                tracing::warn!(error = %e, "automatic runs: database unavailable");
            }
        }
    })
}

/// One pass: pauses what may no longer run, then fixes drift and rolls out new commits (YOLO) and
/// takes the scheduled turns that are due.
pub async fn poll_once(app: &AppState) -> Result<(), sqlx::Error> {
    let guard = TURNS.lock().await;
    settle(app).await?;
    pause_moved(app).await?;
    // Before the turns that are due: checks close together must not keep putting the fix off.
    fix_drift(app, &guard).await?;
    let now = app.clock.now();
    let rows: Vec<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select {COLUMNS} where a.state = 'active' and (a.next_at <= $1 \
           or (a.mode = 'yolo' and b.last_commit is distinct from a.rolled_commit \
               and w.automations_held_at is null)) \
         order by a.next_at, a.id"
    )))
    .bind(now)
    .fetch_all(&app.db)
    .await?;
    for r in rows {
        let span = tracing::info_span!("automation.turn", automation = %r.id);
        // One automatic run in trouble must not keep the others from their turns.
        if let Err(e) = scheduled(app, &guard, &r, now).instrument(span).await {
            tracing::warn!(error = %e, automation = %r.id, "automatic run: turn failed");
        }
    }
    Ok(())
}

/// YOLO: runs the hosts that the latest scheduled check found drifted, once per check.
///
/// Read from the database at each poll, so a fix that can't start yet is tried again and a restart
/// loses nothing. A check no longer counts once the automatic run was changed, signed, paused or
/// resumed after it, once there is a newer commit (whose rollout goes to every host anyway), or on
/// a host that somebody has run since.
async fn fix_drift(app: &AppState, guard: &MutexGuard<'_, ()>) -> Result<(), sqlx::Error> {
    let found: Vec<(Uuid, Vec<Uuid>)> = sqlx::query_as(
        "select a.id, array_agg(h.id order by h.id) from automations a \
         join repo_bindings b on b.id = a.binding_id \
         join workspaces w on w.id = a.workspace_id \
         cross join lateral (select t.at, t.kind, t.commit, t.run_id from automation_turns t \
           where t.automation_id = a.id and t.kind <> 'skipped' \
           order by t.at desc, t.id desc limit 1) t \
         join runs r on r.id = t.run_id \
         join check_results c on c.run_id = r.id and c.result = 'drifted' \
         join hosts h on h.id = c.host_id and h.drifted and h.state <> 'revoked' \
         where a.state = 'active' and a.mode = 'yolo' and w.automations_held_at is null \
           and t.kind = 'check' and t.at > a.updated_at and r.requested_by is null \
           and t.commit = b.last_commit and a.rolled_commit = b.last_commit \
         group by a.id",
    )
    .fetch_all(&app.db)
    .await?;
    for (id, hosts) in found {
        let Some(r) = row(app, id).await? else {
            continue;
        };
        let span = tracing::info_span!("automation.fix", automation = %id);
        match turn(app, guard, &r, Work::Fix(hosts), None)
            .instrument(span)
            .await
        {
            Ok(Taken::Started(_)) => changed(app, r.workspace_id, Some(id)),
            Ok(_) => {} // `skip` and `pause` told the viewers.
            Err(e) => tracing::warn!(error = %e, automation = %id, "automatic run: fix failed"),
        }
    }
    Ok(())
}

async fn scheduled(
    app: &AppState,
    guard: &MutexGuard<'_, ()>,
    r: &Row,
    now: OffsetDateTime,
) -> Result<(), sqlx::Error> {
    let due = r.next_at <= now;
    if due {
        // Claimed first: a turn that fails half way is not taken again.
        let next = next_after(app, &r.schedule(), r.next_at, now).await?;
        sqlx::query("update automations set next_at = $2 where id = $1")
            .bind(r.id)
            .bind(next)
            .execute(&app.db)
            .await?;
    }
    let rollout = r.mode() == Mode::Yolo && r.last_commit != r.rolled_commit;
    if r.held {
        skip(app, r, "held").await?;
    } else if rollout {
        // It says more than the check that may be due at the same moment.
        let taken = turn(app, guard, r, Work::Run, None).await?;
        if !due && matches!(taken, Taken::Skipped(..)) {
            return Ok(()); // `skip` told the viewers, the first time.
        }
    } else if r.every_minutes.is_none() && now - r.next_at > core::LATE {
        skip(app, r, "late").await?;
    } else {
        turn(app, guard, r, Work::scheduled(r.mode()), None).await?;
    }
    changed(app, r.workspace_id, Some(r.id));
    Ok(())
}

/// What a turn does.
enum Work {
    Check,
    Run,
    /// A real run of only these hosts, which a check found drifted.
    Fix(Vec<Uuid>),
}

impl Work {
    fn scheduled(mode: Mode) -> Self {
        match mode {
            Mode::Auto => Self::Run,
            Mode::DryRun | Mode::Yolo => Self::Check,
        }
    }
}

/// What became of a turn.
enum Taken {
    Started(Uuid),
    Skipped(&'static str, String),
    Paused,
}

/// Takes one turn of an active automatic run: plans it, checks that the sign-offs carry it, and
/// starts the converge. `by` is the person behind "Run now".
async fn turn(
    app: &AppState,
    _guard: &MutexGuard<'_, ()>,
    r: &Row,
    work: Work,
    by: Option<&Caller>,
) -> Result<Taken, sqlx::Error> {
    let check = matches!(work, Work::Check);
    let planned = converge::plan(app, r.workspace_id, &target(&r.spec(), check), None).await?;
    let mut p = match planned {
        Ok(p) => p,
        Err((code, message)) => {
            skip(app, r, code).await?;
            return Ok(Taken::Skipped(code, message));
        }
    };
    let now = app.clock.now();
    let (needed, print) = demands(r.mode(), &p);
    let signed = signoffs(app, r).await?;
    let terms = core::Terms {
        mode: r.mode(),
        needed,
        four_eyes: p.terms.four_eyes,
        author: r.author_id.unwrap_or(Uuid::nil()),
        commit: &p.commit,
        fingerprint: &print,
        now,
    };
    if check != r.mode().changes_hosts() {
        remember(app, r.id, needed, p.terms.four_eyes, &print).await?;
    }
    if let Err(u) = core::authorize(&rules(&signed), &terms) {
        let reason = unsigned_code(u);
        pause(
            app,
            &Actor::Automation(r.id),
            r.id,
            r.workspace_id,
            reason,
            None,
        )
        .await?;
        return Ok(Taken::Paused);
    }
    let signers = if needed == 0 {
        Vec::new()
    } else {
        signed
            .iter()
            .filter(|s| core::holding(std::slice::from_ref(&s.rule), &terms) == 1)
            .map(|s| s.name.clone())
            .collect()
    };
    // The sign-offs answer for the whole plan; a fix then runs only its part of it.
    if let Work::Fix(hosts) = &work {
        let part = ConvergeTarget {
            hosts: TargetSelection::Hosts { ids: hosts.clone() },
            expect_commit: Some(p.commit.clone()),
            ..target(&r.spec(), false)
        };
        p = match converge::plan(app, r.workspace_id, &part, None).await? {
            Ok(part) => part,
            Err((code, message)) => {
                skip(app, r, code).await?;
                return Ok(Taken::Skipped(code, message));
            }
        };
    }
    let open: bool = sqlx::query_scalar(
        "select exists (select 1 from runs where automation_id = $1 and kind = 'converge' \
           and ended_at is null)",
    )
    .bind(r.id)
    .fetch_one(&app.db)
    .await?;
    if open || !p.blocked_by.is_empty() || !p.replaces.is_empty() {
        skip(app, r, "busy").await?;
        return Ok(Taken::Skipped(
            "busy",
            "Another run has these hosts. Try again when it has finished.".to_owned(),
        ));
    }
    // The standing sign-offs are the approval. Required checks and signed-mode review stay.
    p.terms.requires_approval = false;
    let actor = by.map_or(Actor::Automation(r.id), Caller::actor);
    let origin = Origin {
        user: by.map(|c| c.user.id),
        retry_of: None,
        automation: Some((r.id, signers)),
    };
    // Claimed before it starts: a server that stops in between must not roll it out twice.
    let rollout = r.mode() == Mode::Yolo && matches!(work, Work::Run);
    if rollout {
        set_rolled(app, r.id, Some(&p.commit)).await?;
    }
    let run = match converge::create(app, &actor, &origin, &p).await {
        Ok(Ok(run)) => run,
        refused => {
            if rollout {
                set_rolled(app, r.id, r.rolled_commit.as_deref()).await?;
            }
            let Err((code, message)) = refused? else {
                return Err(sqlx::Error::RowNotFound);
            };
            skip(app, r, code).await?;
            return Ok(Taken::Skipped(code, message));
        }
    };
    let mut tx = app.db.begin().await?;
    sqlx::query(
        "insert into automation_turns (id, automation_id, at, last_at, kind, commit, run_id, reason) \
         values ($1, $2, $3, $3, $4, $5, $6, $7)",
    )
    .bind(Uuid::now_v7())
    .bind(r.id)
    .bind(now)
    .bind(if check { "check" } else { "run" })
    .bind(&p.commit)
    .bind(run)
    .bind(matches!(work, Work::Fix(_)).then_some(DRIFT))
    .execute(&mut *tx)
    .await?;
    audit::record(
        &mut tx,
        Entry {
            actor: &actor,
            action: "automation.start",
            workspace: Some(WorkspaceId(r.workspace_id)),
            target: json!({ "automation": r.id, "run": run }),
            decision: Decision::Allowed,
            reason: None,
            context: json!({ "check": check, "fixes_drift": matches!(work, Work::Fix(_)), "commit": p.commit, "signed_by": origin.automation.as_ref().map(|a| &a.1) }),
        },
    )
    .await?;
    tx.commit().await?;
    Ok(Taken::Started(run))
}

async fn set_rolled(app: &AppState, id: Uuid, commit: Option<&str>) -> Result<(), sqlx::Error> {
    sqlx::query("update automations set rolled_commit = $2 where id = $1")
        .bind(id)
        .bind(commit)
        .execute(&app.db)
        .await?;
    Ok(())
}

/// Records a skipped turn. The same reason again counts on the same entry, and is audited once.
/// A rollout that is retried at every poll until it can start is one turn, so it isn't counted up.
async fn skip(app: &AppState, r: &Row, reason: &str) -> Result<(), sqlx::Error> {
    let now = app.clock.now();
    let mut tx = app.db.begin().await?;
    let again = sqlx::query(
        "update automation_turns set count = count + $5, last_at = $3 \
         where id = (select id from automation_turns where automation_id = $1 \
             order by last_at desc, id desc limit 1) \
           and kind = 'skipped' and reason = $2 and commit is not distinct from $4",
    )
    .bind(r.id)
    .bind(reason)
    .bind(now)
    .bind(&r.last_commit)
    .bind(i32::from(r.next_at <= now))
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if again == 0 {
        sqlx::query(
            "insert into automation_turns (id, automation_id, at, last_at, kind, reason, commit) \
             values ($1, $2, $3, $3, 'skipped', $4, $5)",
        )
        .bind(Uuid::now_v7())
        .bind(r.id)
        .bind(now)
        .bind(reason)
        .bind(&r.last_commit)
        .execute(&mut *tx)
        .await?;
        audit::record(
            &mut tx,
            Entry {
                actor: &Actor::Automation(r.id),
                action: "automation.skip",
                workspace: Some(WorkspaceId(r.workspace_id)),
                target: json!({ "automation": r.id }),
                decision: Decision::Allowed,
                reason: Some(reason),
                context: json!({ "commit": r.last_commit }),
            },
        )
        .await?;
    }
    tx.commit().await?;
    if again == 0 {
        changed(app, r.workspace_id, Some(r.id));
    }
    Ok(())
}

fn target(spec: &AutomationSpec, check: bool) -> ConvergeTarget {
    ConvergeTarget {
        binding_id: spec.binding_id,
        hosts: spec.hosts.clone(),
        check,
        profiles: spec.profiles.clone(),
        expect_commit: None,
    }
}

/// The sign-offs `p` asks for in `mode`, and the digest a sign-off is tied to.
fn demands(mode: Mode, p: &Planned) -> (u16, String) {
    // Every planned host counts, also one that can't run just now: going offline is no new plan.
    let hosts: Vec<(Uuid, Vec<String>)> = p
        .hosts
        .iter()
        .map(|h| (h.host_id, h.profiles.clone()))
        .collect();
    (
        mode.signoffs_needed(p.terms.requires_approval, p.terms.approvals_needed),
        core::fingerprint(&p.commit, p.revision, &hosts),
    )
}

async fn remember(
    app: &AppState,
    id: Uuid,
    needed: u16,
    four_eyes: bool,
    print: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "update automations set needed = $2, four_eyes = $3, fingerprint = $4 where id = $1",
    )
    .bind(id)
    .bind(i16::try_from(needed).unwrap_or(i16::MAX))
    .bind(four_eyes)
    .bind(print)
    .execute(&app.db)
    .await?;
    Ok(())
}

// ---- schedules -------------------------------------------------------------------------------

/// The first turn after `now`, for a schedule whose last one was due at `due`.
async fn next_after(
    app: &AppState,
    schedule: &AutomationSchedule,
    due: OffsetDateTime,
    now: OffsetDateTime,
) -> Result<OffsetDateTime, sqlx::Error> {
    let (days, hour, minute, tz) = match schedule {
        AutomationSchedule::Every { minutes } => return Ok(core::next_every(due, *minutes, now)),
        AutomationSchedule::Weekly {
            days,
            hour,
            minute,
            timezone,
        } => (days, hour, minute, timezone),
    };
    // Postgres knows the time zones: each local day of the coming week at the local time.
    let days: Vec<i32> = days.iter().map(|d| i32::from(*d)).collect();
    sqlx::query_scalar(
        "select min(t.at) from generate_series(0, 8) as n(n) \
         cross join lateral (select (($1::timestamptz at time zone $2)::date + n.n) as day) d \
         cross join lateral (select (d.day + make_time($3, $4, 0)) at time zone $2 as at) t \
         where t.at > $1 and extract(isodow from d.day)::int = any($5)",
    )
    .bind(now)
    .bind(tz)
    .bind(i32::from(*hour))
    .bind(i32::from(*minute))
    .bind(&days)
    .fetch_one(&app.db)
    .await
}

/// Checks and tidies a spec; `Err` is the refusal to answer.
async fn checked(
    app: &AppState,
    mut spec: AutomationSpec,
) -> Result<Result<AutomationSpec, Vec<Event>>, sqlx::Error> {
    spec.name = spec.name.trim().to_owned();
    if spec.name.is_empty() || spec.name.chars().count() > 80 {
        return Ok(Err(op_error(
            "invalid_name",
            "Give it a name of at most 80 characters.",
        )));
    }
    let valid = match &mut spec.schedule {
        AutomationSchedule::Every { minutes } => core::check_every(*minutes),
        AutomationSchedule::Weekly {
            days, hour, minute, ..
        } => {
            days.sort_unstable();
            core::check_weekly(days, *hour, *minute)
        }
    };
    if let Err(e) = valid.and_then(|()| core::check_signoff_days(spec.signoff_days)) {
        return Ok(Err(op_error("invalid_schedule", &e.to_string())));
    }
    if let AutomationSchedule::Weekly { timezone, .. } = &spec.schedule {
        let known: bool =
            sqlx::query_scalar("select exists (select 1 from pg_timezone_names where name = $1)")
                .bind(timezone)
                .fetch_one(&app.db)
                .await?;
        if !known {
            return Ok(Err(op_error(
                "invalid_timezone",
                "Choose a time zone such as Europe/London.",
            )));
        }
    }
    if let Some(p) = &mut spec.profiles {
        p.sort();
        p.dedup();
    }
    if let TargetSelection::Hosts { ids } = &mut spec.hosts {
        ids.sort();
        ids.dedup();
    }
    Ok(Ok(spec))
}

// ---- saving ----------------------------------------------------------------------------------

/// Whether going from `a` to `b` changes what it does, so that earlier sign-offs don't cover it.
fn does_other_things(a: &AutomationSpec, b: &AutomationSpec) -> bool {
    let what =
        |s: &AutomationSpec| json!([s.binding_id, s.hosts, s.profiles, s.mode, s.signoff_days]);
    what(a) != what(b)
}

fn schedule_text(s: &AutomationSchedule) -> String {
    match s {
        AutomationSchedule::Every { minutes } if minutes % 1440 == 0 => {
            format!("every {} day(s)", minutes / 1440)
        }
        AutomationSchedule::Every { minutes } if minutes % 60 == 0 => {
            format!("every {} hour(s)", minutes / 60)
        }
        AutomationSchedule::Every { minutes } => format!("every {minutes} minutes"),
        AutomationSchedule::Weekly {
            days,
            hour,
            minute,
            timezone,
        } => {
            const NAMES: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
            let days: Vec<&str> = days
                .iter()
                .filter_map(|d| NAMES.get(usize::from(*d).wrapping_sub(1)).copied())
                .collect();
            format!("{} at {hour:02}:{minute:02} ({timezone})", days.join(", "))
        }
    }
}

fn mode_text(m: AutomationMode) -> &'static str {
    match m {
        AutomationMode::DryRun => "dry run: only checks, never changes a host",
        AutomationMode::Auto => {
            "auto: runs for real on its schedule, and pauses when the repository or the plan changes"
        }
        AutomationMode::Yolo => {
            "YOLO: rolls out every new commit and fixes the drift its scheduled checks find, by itself"
        }
    }
}

/// Stores the preview and answers it, after `first` when there is one.
fn answer(
    app: &AppState,
    req: &Request<'_>,
    draft: Draft,
    op: PendingOp,
    first: impl FnOnce(&keel_protocol::Preview) -> Option<Event>,
) -> Vec<Event> {
    let key = req.caller.preview_key(req.session);
    if key.is_empty() {
        return internal();
    }
    let p = app.previews.create(&key, draft, op);
    let mut out: Vec<Event> = first(&p).into_iter().collect();
    out.push(Event::Preview(p));
    out
}

fn affected(p: &Planned) -> Vec<String> {
    p.runnable().map(|h| h.host.clone()).collect()
}

async fn preview_save(
    app: &AppState,
    req: &Request<'_>,
    ws: Uuid,
    id: Option<Uuid>,
    spec: AutomationSpec,
) -> Answer {
    const ACTION: &str = "automation_save";
    if let Err(d) = require(app, req, ACTION, Capability::Operate, ws).await {
        return Ok(d);
    }
    let (spec, old, p) = match save_plan(app, ws, id, spec).await? {
        Ok(x) => x,
        Err(refused) => return Ok(refused),
    };
    let (needed, _) = demands(mode_of(spec.mode), &p);
    let now = app.clock.now();
    let next_at = first_turn(app, &spec, old.as_ref(), now).await?;
    let anew = old
        .as_ref()
        .is_none_or(|o| does_other_things(&o.spec(), &spec));
    let voids = match &old {
        Some(o) if anew => !signoffs(app, o).await?.is_empty(),
        _ => false,
    };
    let summary = format!(
        "{} the automatic run \"{}\" ({}), {}.{}",
        if old.is_some() { "Save" } else { "Create" },
        spec.name,
        mode_text(spec.mode),
        schedule_text(&spec.schedule),
        match (anew, needed) {
            (false, _) => String::new(),
            (true, 0) => " It needs no sign-off and starts right away.".to_owned(),
            (true, n) => format!(" Nothing runs until {n} sign-off(s) are given."),
        }
    );
    let draft = Draft {
        action: ACTION.to_owned(),
        summary,
        affected: affected(&p),
        step_up: false,
        scope: Scope::Workspace(ws),
    };
    let op = pending(move |app, caller| async move {
        if let Err(d) = crate::runs::recheck(&caller, ACTION, Capability::Operate, ws) {
            return d;
        }
        save(&app, &caller, ws, id, spec)
            .await
            .unwrap_or_else(|e| db_failed(&e))
    });
    let plan = p.plan();
    Ok(answer(app, req, draft, op, |pre| {
        Some(Event::AutomationPlan {
            preview_token: pre.preview_id,
            plan,
            next_at: ts(next_at),
            signoffs_needed: needed,
            expires_at: None,
            voids_signoffs: voids,
        })
    }))
}

type SavePlan = (AutomationSpec, Option<Row>, Planned);

/// Checks a save and plans what it would run.
async fn save_plan(
    app: &AppState,
    ws: Uuid,
    id: Option<Uuid>,
    spec: AutomationSpec,
) -> Result<Result<SavePlan, Vec<Event>>, sqlx::Error> {
    let spec = match checked(app, spec).await? {
        Ok(s) => s,
        Err(refused) => return Ok(Err(refused)),
    };
    let old = match id {
        None => None,
        Some(id) => match row(app, id).await? {
            Some(r) if r.workspace_id == ws => Some(r),
            _ => return Ok(Err(not_found("automatic run"))),
        },
    };
    if binding_workspace(app, spec.binding_id).await? != Some(ws) {
        return Ok(Err(not_found("binding")));
    }
    let taken: bool = sqlx::query_scalar(
        "select exists (select 1 from automations where workspace_id = $1 and name = $2 \
           and id is distinct from $3)",
    )
    .bind(ws)
    .bind(&spec.name)
    .bind(id)
    .fetch_one(&app.db)
    .await?;
    if taken {
        return Ok(Err(name_taken()));
    }
    let check = !mode_of(spec.mode).changes_hosts();
    Ok(
        match converge::plan(app, ws, &target(&spec, check), None).await? {
            Ok(p) => Ok((spec, old, p)),
            Err((code, message)) => Err(op_error(code, &message)),
        },
    )
}

fn name_taken() -> Vec<Event> {
    op_error(
        "name_taken",
        "Another automatic run in this workspace has that name.",
    )
}

/// When a saved spec takes its next turn: an unchanged schedule keeps its rhythm.
async fn first_turn(
    app: &AppState,
    spec: &AutomationSpec,
    old: Option<&Row>,
    now: OffsetDateTime,
) -> Result<OffsetDateTime, sqlx::Error> {
    match old {
        Some(o) if json!(o.schedule()) == json!(spec.schedule) => Ok(o.next_at),
        _ => next_after(app, &spec.schedule, now, now).await,
    }
}

async fn save(
    app: &AppState,
    caller: &Caller,
    ws: Uuid,
    id: Option<Uuid>,
    spec: AutomationSpec,
) -> Answer {
    let _turns = TURNS.lock().await;
    let (spec, old, p) = match save_plan(app, ws, id, spec).await? {
        Ok(x) => x,
        Err(refused) => return Ok(refused),
    };
    let (needed, print) = demands(mode_of(spec.mode), &p);
    let now = app.clock.now();
    let next_at = first_turn(app, &spec, old.as_ref(), now).await?;
    let anew = old
        .as_ref()
        .is_none_or(|o| does_other_things(&o.spec(), &spec));
    let fresh = if needed == 0 {
        "active"
    } else {
        "awaiting_signoff"
    };
    // A pause survives an edit, except when only new sign-offs can end it anyway.
    let state = match &old {
        Some(o) if !anew || (o.state == "paused" && needed == 0) => o.state.as_str(),
        _ => fresh,
    };
    let paused = state == "paused";
    let (every, days, time, tz) = match &spec.schedule {
        AutomationSchedule::Every { minutes } => (i32::try_from(*minutes).ok(), None, None, None),
        AutomationSchedule::Weekly {
            days,
            hour,
            minute,
            timezone,
        } => (
            None,
            Some(days.iter().map(|d| i16::from(*d)).collect::<Vec<i16>>()),
            Some(format!("{hour:02}:{minute:02}")),
            Some(timezone.clone()),
        ),
    };
    let hosts = match &spec.hosts {
        TargetSelection::All => None,
        TargetSelection::Hosts { ids } => Some(ids.clone()),
    };
    let new_id = id.unwrap_or_else(Uuid::now_v7);
    let mut tx = app.db.begin().await?;
    let written = sqlx::query(
        "insert into automations (id, workspace_id, binding_id, name, host_ids, profiles, mode, \
           every_minutes, at_days, at_time, timezone, signoff_days, state, author_id, next_at, \
           needed, four_eyes, fingerprint, created_at, updated_at) \
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text::time, $11, $12, $13, $14, $15, \
           $16, $17, $18, $19, $19) \
         on conflict (id) do update set binding_id = excluded.binding_id, name = excluded.name, \
           host_ids = excluded.host_ids, profiles = excluded.profiles, mode = excluded.mode, \
           every_minutes = excluded.every_minutes, at_days = excluded.at_days, \
           at_time = excluded.at_time, timezone = excluded.timezone, \
           signoff_days = excluded.signoff_days, \
           state = case when $21 then automations.state else excluded.state end, \
           pause_reason = case when $21 then automations.pause_reason end, \
           paused_at = case when $21 then automations.paused_at end, \
           pause_run_id = case when $21 then automations.pause_run_id end, \
           author_id = case when $20 then excluded.author_id else automations.author_id end, \
           rolled_commit = case when $20 then null else automations.rolled_commit end, \
           next_at = excluded.next_at, needed = excluded.needed, \
           four_eyes = excluded.four_eyes, fingerprint = excluded.fingerprint, \
           updated_at = excluded.updated_at",
    )
    .bind(new_id)
    .bind(ws)
    .bind(spec.binding_id)
    .bind(&spec.name)
    .bind(&hosts)
    .bind(&spec.profiles)
    .bind(enum_str(&spec.mode))
    .bind(every)
    .bind(&days)
    .bind(&time)
    .bind(&tz)
    .bind(i16::try_from(spec.signoff_days).unwrap_or(i16::MAX))
    // A row can't be inserted paused; the update keeps the pause it has.
    .bind(if paused { fresh } else { state })
    .bind(caller.user.id)
    .bind(next_at)
    .bind(i16::try_from(needed).unwrap_or(i16::MAX))
    .bind(p.terms.four_eyes)
    .bind(&print)
    .bind(now)
    .bind(anew)
    .bind(paused)
    .execute(&mut *tx)
    .await;
    match written {
        Ok(_) => {}
        Err(sqlx::Error::Database(e)) if e.is_unique_violation() => return Ok(name_taken()),
        Err(e) => return Err(e),
    }
    if anew {
        void_all(&mut tx, new_id, now).await?;
    }
    let entry = Entry {
        actor: &caller.actor(),
        action: if old.is_some() {
            "automation.update"
        } else {
            "automation.create"
        },
        workspace: Some(WorkspaceId(ws)),
        target: json!({ "automation": new_id, "name": spec.name }),
        decision: Decision::Allowed,
        reason: None,
        context: json!({ "spec": spec, "voided_signoffs": anew && old.is_some() }),
    };
    audit::record(&mut tx, entry).await?;
    tx.commit().await?;
    changed(app, ws, Some(new_id));
    Ok(vec![changed_event(ws, Some(new_id))])
}

async fn void_all(tx: &mut PgConnection, id: Uuid, now: OffsetDateTime) -> Result<(), sqlx::Error> {
    sqlx::query(
        "update automation_signoffs set voided_at = $2 \
         where automation_id = $1 and voided_at is null",
    )
    .bind(id)
    .bind(now)
    .execute(tx)
    .await?;
    Ok(())
}

// ---- actions ---------------------------------------------------------------------------------

async fn preview_action(
    app: &AppState,
    req: &Request<'_>,
    id: Uuid,
    action: AutomationAction,
) -> Answer {
    let Some(r) = row(app, id).await? else {
        return Ok(not_found("automatic run"));
    };
    let ws = r.workspace_id;
    if action == AutomationAction::SignOff {
        return preview_sign_off(app, req, r).await;
    }
    const ACTION: &str = "automation_action";
    if let Err(d) = require(app, req, ACTION, Capability::Operate, ws).await {
        return Ok(d);
    }
    if let Err(refused) = allowed_now(&r, action) {
        return Ok(refused);
    }
    let mut hosts = Vec::new();
    let what = match action {
        AutomationAction::Pause => {
            "Nothing starts by itself until it is resumed. A run that has started goes on."
                .to_owned()
        }
        AutomationAction::Resume => resume_text(app, &r).await?.to_owned(),
        AutomationAction::Delete => {
            "Its schedule, sign-offs and history of turns go; its runs stay.".to_owned()
        }
        AutomationAction::RunNow => {
            let check = r.mode() != Mode::Auto;
            match converge::plan(app, ws, &target(&r.spec(), check), None).await? {
                Ok(p) => hosts = affected(&p),
                Err((code, message)) => return Ok(op_error(code, &message)),
            }
            if check {
                "Check now what would change. No host is changed.".to_owned()
            } else {
                "Run it for real now, under its standing sign-offs.".to_owned()
            }
        }
        AutomationAction::SignOff => return Ok(internal()),
    };
    let verb = match action {
        AutomationAction::Pause => "Pause",
        AutomationAction::Resume => "Resume",
        AutomationAction::Delete => "Delete",
        _ => "Run",
    };
    let draft = Draft {
        action: ACTION.to_owned(),
        summary: format!("{verb} the automatic run \"{}\". {what}", r.name),
        affected: hosts,
        step_up: false,
        scope: Scope::Workspace(ws),
    };
    let op = pending(move |app, caller| async move {
        if let Err(d) = crate::runs::recheck(&caller, ACTION, Capability::Operate, ws) {
            return d;
        }
        act(&app, &caller, id, action)
            .await
            .unwrap_or_else(|e| db_failed(&e))
    });
    Ok(answer(app, req, draft, op, |_| None))
}

/// Refuses an action the automatic run's state has no use for.
fn allowed_now(r: &Row, action: AutomationAction) -> Result<(), Vec<Event>> {
    match action {
        AutomationAction::Pause if r.state != "active" => Err(op_error(
            "not_active",
            "It is not running, so there is nothing to pause.",
        )),
        AutomationAction::Resume if r.state != "paused" => {
            Err(op_error("not_paused", "It is not paused."))
        }
        AutomationAction::RunNow if r.held => Err(op_error(
            "held",
            "Automatic runs are paused for the whole workspace.",
        )),
        AutomationAction::RunNow if r.state != "active" => Err(op_error(
            "not_signed",
            if r.state == "paused" {
                "It is paused. Resume it first."
            } else {
                "It has not been signed off yet."
            },
        )),
        _ => Ok(()),
    }
}

/// The state resuming leads to, by a fresh plan.
async fn resumes_to(app: &AppState, r: &Row) -> Result<&'static str, sqlx::Error> {
    let check = !r.mode().changes_hosts();
    let planned = converge::plan(app, r.workspace_id, &target(&r.spec(), check), None).await?;
    let signed = rules(&signoffs(app, r).await?);
    let now = app.clock.now();
    let ok = match &planned {
        Ok(p) => {
            let (needed, print) = demands(r.mode(), p);
            let mut now_terms = r.terms(now);
            now_terms.needed = needed;
            now_terms.four_eyes = p.terms.four_eyes;
            now_terms.commit = &p.commit;
            now_terms.fingerprint = &print;
            core::authorize(&signed, &now_terms).is_ok()
        }
        // Without a plan nothing starts either way; the stored terms decide.
        Err(_) => core::authorize(&signed, &r.terms(now)).is_ok(),
    };
    Ok(if ok { "active" } else { "awaiting_signoff" })
}

async fn resume_text(app: &AppState, r: &Row) -> Result<&'static str, sqlx::Error> {
    Ok(if resumes_to(app, r).await? == "awaiting_signoff" {
        "Its sign-offs no longer hold, so nothing runs until it is signed off again."
    } else if r.mode() == Mode::Yolo && r.last_commit != r.rolled_commit {
        "Its sign-offs still hold. The repository has changed in the meantime, and that change \
         rolls out right away."
    } else {
        "Its sign-offs still hold, and it goes on with its next turn."
    })
}

async fn act(app: &AppState, caller: &Caller, id: Uuid, action: AutomationAction) -> Answer {
    let guard = TURNS.lock().await;
    let Some(r) = row(app, id).await? else {
        return Ok(not_found("automatic run"));
    };
    if let Err(refused) = allowed_now(&r, action) {
        return Ok(refused);
    }
    let ws = r.workspace_id;
    let actor = caller.actor();
    match action {
        AutomationAction::Pause => {
            pause(app, &actor, id, ws, "person", None).await?;
        }
        AutomationAction::Resume => {
            let state = resumes_to(app, &r).await?;
            let now = app.clock.now();
            let mut tx = app.db.begin().await?;
            sqlx::query(
                "update automations set state = $2, pause_reason = null, paused_at = null, \
                   pause_run_id = null, updated_at = $3, next_at = $4 where id = $1",
            )
            .bind(id)
            .bind(state)
            .bind(now)
            // Turns missed while paused are not made up.
            .bind(if r.next_at <= now {
                next_after(app, &r.schedule(), r.next_at, now).await?
            } else {
                r.next_at
            })
            .execute(&mut *tx)
            .await?;
            let entry = Entry {
                actor: &actor,
                action: "automation.resume",
                workspace: Some(WorkspaceId(ws)),
                target: json!({ "automation": id, "name": r.name }),
                decision: Decision::Allowed,
                reason: None,
                context: json!({ "state": state }),
            };
            audit::record(&mut tx, entry).await?;
            tx.commit().await?;
        }
        AutomationAction::Delete => {
            let mut tx = app.db.begin().await?;
            sqlx::query("delete from automations where id = $1")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            let entry = Entry {
                actor: &actor,
                action: "automation.delete",
                workspace: Some(WorkspaceId(ws)),
                target: json!({ "automation": id, "name": r.name }),
                decision: Decision::Allowed,
                reason: None,
                context: json!({ "spec": r.spec() }),
            };
            audit::record(&mut tx, entry).await?;
            tx.commit().await?;
        }
        AutomationAction::RunNow => {
            let taken = turn(app, &guard, &r, Work::scheduled(r.mode()), Some(caller)).await?;
            changed(app, ws, Some(id));
            return Ok(match taken {
                Taken::Started(run_id) => vec![
                    Event::ConvergeStarted { run_id },
                    changed_event(ws, Some(id)),
                ],
                Taken::Skipped(code, message) => op_error(code, &message),
                Taken::Paused => op_error(
                    "not_signed",
                    "Its sign-offs no longer hold, so it was paused. Sign it off again.",
                ),
            });
        }
        AutomationAction::SignOff => return Ok(internal()),
    }
    changed(app, ws, Some(id));
    Ok(vec![changed_event(ws, Some(id))])
}

// ---- signing off -----------------------------------------------------------------------------

/// The capability a sign-off takes: a YOLO run answers for commits nobody has seen yet.
fn signing(mode: Mode) -> Capability {
    if mode == Mode::Yolo {
        Capability::Administer
    } else {
        Capability::Approve
    }
}

/// Plans `r` afresh and refuses a caller who can't sign it off.
async fn sign_plan(
    app: &AppState,
    caller: &Caller,
    mut r: Row,
) -> Result<Result<(Row, Planned, Vec<Signed>), Vec<Event>>, sqlx::Error> {
    let check = !r.mode().changes_hosts();
    let p = match converge::plan(app, r.workspace_id, &target(&r.spec(), check), None).await? {
        Ok(p) => p,
        Err((code, message)) => return Ok(Err(op_error(code, &message))),
    };
    let (needed, print) = demands(r.mode(), &p);
    r.needed = i16::try_from(needed).unwrap_or(i16::MAX);
    r.four_eyes = p.terms.four_eyes;
    r.fingerprint = print;
    r.last_commit = Some(p.commit.clone());
    let signed = signoffs(app, &r).await?;
    let refused = match cannot_sign(&r, &signed, caller, app.clock.now()) {
        None => return Ok(Ok((r, p, signed))),
        // Signing again before it runs out renews it.
        Some("already_signed") => return Ok(Ok((r, p, signed))),
        Some("not_needed") => op_error("not_needed", "It needs no sign-off."),
        Some("author") => op_error(
            "four_eyes",
            "You last changed it, and its policy wants someone else to sign it off.",
        ),
        Some(_) => op_error("not_allowed", "You can't sign this off."),
    };
    Ok(Err(refused))
}

async fn preview_sign_off(app: &AppState, req: &Request<'_>, r: Row) -> Answer {
    const ACTION: &str = "automation_sign_off";
    let (id, ws, cap) = (r.id, r.workspace_id, signing(r.mode()));
    if let Err(d) = require(app, req, ACTION, cap, ws).await {
        return Ok(d);
    }
    let (r, p, _) = match sign_plan(app, req.caller, r).await? {
        Ok(x) => x,
        Err(refused) => return Ok(refused),
    };
    let expires = app.clock.now() + time::Duration::days(i64::from(r.signoff_days));
    let covers = match r.mode() {
        Mode::DryRun => "It checks these hosts on its schedule and never changes them.",
        Mode::Auto => {
            "It runs this plan for real on its schedule, with no further approval. A new commit \
             or a changed plan pauses it."
        }
        Mode::Yolo => {
            "Every new commit rolls out to these hosts by itself, unseen, and drift that a \
             scheduled check finds is fixed, with no further approval."
        }
    };
    let draft = Draft {
        action: ACTION.to_owned(),
        summary: format!(
            "Sign off the automatic run \"{}\" at {} for {} day(s). {covers}",
            r.name,
            &p.commit[..p.commit.len().min(12)],
            r.signoff_days
        ),
        affected: affected(&p),
        step_up: true,
        scope: Scope::Workspace(ws),
    };
    let seen = r.fingerprint.clone();
    let what = json!(r.spec());
    let op = pending(move |app, caller| async move {
        if let Err(d) = crate::runs::recheck(&caller, ACTION, cap, ws) {
            return d;
        }
        sign_off(&app, &caller, id, &seen, &what)
            .await
            .unwrap_or_else(|e| db_failed(&e))
    });
    let plan = p.plan();
    let needed = r.needed.unsigned_abs();
    let next_at = ts(r.next_at);
    Ok(answer(app, req, draft, op, |pre| {
        Some(Event::AutomationPlan {
            preview_token: pre.preview_id,
            plan,
            next_at,
            signoffs_needed: needed,
            expires_at: Some(ts(expires)),
            voids_signoffs: false,
        })
    }))
}

async fn sign_off(app: &AppState, caller: &Caller, id: Uuid, seen: &str, what: &Value) -> Answer {
    let _turns = TURNS.lock().await;
    let Some(r) = row(app, id).await? else {
        return Ok(not_found("automatic run"));
    };
    let same = json!(r.spec()) == *what;
    let (r, p, mut signed) = match sign_plan(app, caller, r).await? {
        Ok(x) => x,
        Err(refused) => return Ok(refused),
    };
    if !same || r.fingerprint != seen {
        return Ok(op_error(
            "plan_changed",
            "It has changed since you opened this. Look at it again before signing.",
        ));
    }
    let now = app.clock.now();
    let expires_at = now + time::Duration::days(i64::from(r.signoff_days));
    signed.retain(|s| s.rule.user != caller.user.id);
    signed.push(Signed {
        rule: core::Signoff {
            user: caller.user.id,
            expires_at,
            fingerprint: r.fingerprint.clone(),
            commit: p.commit.clone(),
            may_approve: true,
            administers: signing(r.mode()) == Capability::Administer,
        },
        name: String::new(),
        at: now,
    });
    let terms = r.terms(now);
    let complete = core::authorize(&rules(&signed), &terms).is_ok();
    // What a person or a failure stopped, a person resumes; any other pause was for a sign-off.
    let stopped = matches!(r.pause_reason.as_deref(), Some("person" | "run_failed"));
    let activates = complete && r.state != "active" && !stopped;
    let mut tx = app.db.begin().await?;
    // The caller's earlier sign-off, and in Auto anyone's for another plan.
    sqlx::query(
        "update automation_signoffs set voided_at = $2 where automation_id = $1 \
           and voided_at is null and (user_id = $3 or ($4 and fingerprint <> $5))",
    )
    .bind(id)
    .bind(now)
    .bind(caller.user.id)
    .bind(r.mode() == Mode::Auto)
    .bind(&r.fingerprint)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "insert into automation_signoffs (id, automation_id, user_id, signed_at, expires_at, \
           commit, fingerprint) values ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(Uuid::now_v7())
    .bind(id)
    .bind(caller.user.id)
    .bind(now)
    .bind(expires_at)
    .bind(&p.commit)
    .bind(&r.fingerprint)
    .execute(&mut *tx)
    .await?;
    let next_at = if activates && r.next_at <= now {
        next_after(app, &r.schedule(), r.next_at, now).await?
    } else {
        r.next_at
    };
    sqlx::query(
        "update automations set needed = $2, four_eyes = $3, fingerprint = $4, updated_at = $5, \
           next_at = $6, state = case when $7 then 'active' else state end, \
           pause_reason = case when $7 then null else pause_reason end, \
           paused_at = case when $7 then null else paused_at end, \
           pause_run_id = case when $7 then null else pause_run_id end, \
           rolled_commit = case when $7 and mode = 'yolo' then $8 else rolled_commit end \
         where id = $1",
    )
    .bind(id)
    .bind(r.needed)
    .bind(r.four_eyes)
    .bind(&r.fingerprint)
    .bind(now)
    .bind(next_at)
    .bind(activates)
    .bind(&p.commit)
    .execute(&mut *tx)
    .await?;
    audit::record(
        &mut tx,
        Entry {
            actor: &caller.actor(),
            action: "automation.sign_off",
            workspace: Some(WorkspaceId(r.workspace_id)),
            target: json!({ "automation": id, "name": r.name }),
            decision: Decision::Allowed,
            reason: None,
            context: json!({
                "mode": r.mode, "commit": p.commit, "expires_at": ts(expires_at),
                "activated": activates,
            }),
        },
    )
    .await?;
    tx.commit().await?;
    changed(app, r.workspace_id, Some(id));
    Ok(vec![changed_event(r.workspace_id, Some(id))])
}

// ---- holding a workspace ---------------------------------------------------------------------

async fn preview_hold(app: &AppState, req: &Request<'_>, ws: Uuid, held: bool) -> Answer {
    const ACTION: &str = "automations_hold";
    if let Err(d) = require(app, req, ACTION, Capability::Operate, ws).await {
        return Ok(d);
    }
    let affected: Vec<String> = sqlx::query_scalar(
        "select name from automations where workspace_id = $1 and state = 'active' order by name",
    )
    .bind(ws)
    .fetch_all(&app.db)
    .await?;
    let draft = Draft {
        action: ACTION.to_owned(),
        summary: if held {
            "Pause every automatic run in the workspace. A run that has started goes on.".to_owned()
        } else {
            "Let the workspace's automatic runs go on. New commits that arrived in the meantime \
             roll out right away where YOLO is on."
                .to_owned()
        },
        affected,
        step_up: false,
        scope: Scope::Workspace(ws),
    };
    let op = pending(move |app, caller| async move {
        if let Err(d) = crate::runs::recheck(&caller, ACTION, Capability::Operate, ws) {
            return d;
        }
        hold(&app, &caller, ws, held)
            .await
            .unwrap_or_else(|e| db_failed(&e))
    });
    Ok(answer(app, req, draft, op, |_| None))
}

async fn hold(app: &AppState, caller: &Caller, ws: Uuid, held: bool) -> Answer {
    let _turns = TURNS.lock().await;
    let mut tx = app.db.begin().await?;
    sqlx::query(
        "update workspaces set automations_held_at = case when $2 then $3::timestamptz end, \
           automations_held_by = case when $2 then $4::uuid end where id = $1",
    )
    .bind(ws)
    .bind(held)
    .bind(app.clock.now())
    .bind(caller.user.id)
    .execute(&mut *tx)
    .await?;
    // Both literals stand here for the list of audit kinds.
    let action = if held {
        "automation.hold"
    } else {
        "automation.release"
    };
    let entry = Entry {
        actor: &caller.actor(),
        action,
        workspace: Some(WorkspaceId(ws)),
        target: json!({ "workspace": ws }),
        decision: Decision::Allowed,
        reason: None,
        context: json!({}),
    };
    audit::record(&mut tx, entry).await?;
    tx.commit().await?;
    changed(app, ws, None);
    Ok(vec![changed_event(ws, None)])
}
