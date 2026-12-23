//! Runs, jobs and approval policies (spec 055 US2, T069 and T071).
//!
//! A sync that moves a binding ([`on_push`]) starts a run for each job whose `paths` match the
//! changed files. A run is pinned when it is made: its commit under `refs/keel/runs/<id>` (pins
//! are kept, so a run can always be re-read or reversed) and the inventory's newest revision.
//! Its hosts are the revision's hosts that the job's `limit` and the run's own select, that are
//! enrolled in the workspace, not revoked, and serve one of the job's profiles. The approval
//! policy then decides between `pending_approval` and `queued`. A signed-mode binding's run is
//! checked first ([`crate::review::early_check`]): hosts whose new commits are not all signed by
//! a trusted signer are grouped by base for review, and the run waits in `needs_review`.
//!
//! Reads need `View`, starting and cancelling `Operate`, and policy changes `Administer` with a
//! fresh passkey.

use std::collections::{BTreeMap, BTreeSet};

use keel_core::WorkspaceId;
use keel_core::authz::{self, Capability};
use keel_core::manifest::{JobDefinition, ParamSpec, PathKind, RepoTree};
use keel_core::policy::{self, Policy, PolicyMatch};
use keel_core::ports::CommitId;
use keel_core::run::{RunEvent, RunState, RunStatus, StateReason};
use keel_core::target::{self, Target};
use keel_git::{Mirror, TreeAt};
use keel_protocol::{
    ApprovalEntry, Cmd, Event, FirstFailure, HostStats, JobInfo, ParamView, PolicyCheck,
    PolicyInfo, PolicySpec, RunApproval, RunHostInfo, RunInfo, RunPhase, RunSummary,
};
use serde_json::{Value, json};
use sqlx::PgConnection;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

use crate::audit::{self, Actor, Decision, Entry};
use crate::bindings::{
    binding_workspace, db_failed, enum_from, internal, not_found, op_error, require, subject, ts,
};
use crate::dispatch::{PendingOp, Request};
use crate::identity::Caller;
use crate::preview::{Draft, Scope};
use crate::serve::AppState;
use crate::sync::Trigger;

pub use crate::queue::{RunSettings, Runs, history};

/// The most runs `ListRuns` returns.
const LIST_LIMIT: i64 = 200;

// ---- creating runs ---------------------------------------------------------------------------

/// A sync that moved a binding.
pub struct Push<'a> {
    pub binding: Uuid,
    pub workspace: Uuid,
    pub previous: &'a str,
    pub head: &'a str,
    pub trigger: &'a Trigger,
    pub signed_mode: bool,
}

/// Starts a run for every job whose `paths` match what the push changed. Failures are logged:
/// the sync itself already succeeded.
pub async fn on_push(app: &AppState, p: Push<'_>) {
    let dir = crate::sync::data_dir(app);
    let (binding, prev, head) = (p.binding, p.previous.to_owned(), p.head.to_owned());
    let changed = tokio::task::spawn_blocking(move || {
        Mirror::open(&dir, binding)?.changed_paths(Some(&CommitId(prev)), &CommitId(head))
    })
    .await;
    let changed: BTreeSet<String> = match changed {
        Ok(Ok(c)) => c,
        Ok(Err(e)) => {
            tracing::error!(error = %e, binding = %binding, "reading the push's changed paths failed");
            return;
        }
        Err(_) => return,
    };
    let jobs: Vec<(Uuid, String, Value)> = match sqlx::query_as(
        "select id, name, definition from jobs where binding_id = $1 \
         and removed_at_commit is null and blocked_reason is null order by name",
    )
    .bind(binding)
    .fetch_all(&app.db)
    .await
    {
        Ok(j) => j,
        Err(e) => {
            tracing::error!(error = %e, "loading jobs failed");
            return;
        }
    };
    let (trigger, delivery, requested_by) = match p.trigger {
        Trigger::Delivery { delivery, .. } => ("delivery", Some(*delivery), None),
        Trigger::Poll => ("poll", None, None),
        Trigger::Create(a) | Trigger::Manual(a) => ("manual", None, user_of(a)),
    };
    let actor = p.trigger.actor();
    let changed: Vec<String> = changed.into_iter().collect();
    for (job, name, def) in jobs {
        let Ok(def) = serde_json::from_value::<JobDefinition>(def) else {
            continue;
        };
        let Some(paths) = &def.paths else { continue };
        // A push sends no params; validation already refuses paths on such a job (T074).
        if def.manual_only() {
            continue;
        }
        if !target::paths_match(paths, &changed) {
            continue;
        }
        let path = PathRun {
            changed: &changed,
            paths,
        };
        let new = NewRun {
            workspace: p.workspace,
            binding,
            job,
            job_name: &name,
            def: &def,
            trigger,
            delivery,
            requested_by,
            commit: p.head,
            run_limit: None,
            signed_mode: p.signed_mode,
            actor: &actor,
            id: None,
            only_hosts: None,
            params: &BTreeMap::new(),
            update: None,
            path: Some(path),
            check: false,
        };
        if let Err(e) = create_run(app, &new).await {
            tracing::error!(error = %e, job = %name, "creating a run failed");
        }
    }
}

const fn user_of(a: &Actor) -> Option<Uuid> {
    match a {
        Actor::User { id, .. } => Some(*id),
        _ => None,
    }
}

struct NewRun<'a> {
    workspace: Uuid,
    binding: Uuid,
    job: Uuid,
    job_name: &'a str,
    def: &'a JobDefinition,
    trigger: &'static str,
    delivery: Option<Uuid>,
    requested_by: Option<Uuid>,
    commit: &'a str,
    run_limit: Option<&'a str>,
    signed_mode: bool,
    actor: &'a Actor,
    /// The run's id, when it was chosen beforehand (a baseline signs it).
    id: Option<Uuid>,
    /// Only these of the planned hosts (a baseline).
    only_hosts: Option<&'a [String]>,
    /// Values for the job's declared params (spec 061 R4), checked by [`check_params`].
    params: &'a BTreeMap<String, String>,
    /// Set for a Keel update run (spec 061 US4): one at a time, audited.
    update: Option<&'a UpdateAudit>,
    /// Set for a path-triggered run (spec 068): narrowed by vars files (FR-020) and covered by
    /// pending converges (FR-010).
    path: Option<PathRun<'a>>,
    /// `ansible-playbook --check --diff` (spec 068 FR-011): matched by policy as a check run,
    /// sent as `Assign.check`, and records no host revision.
    check: bool,
}

/// What a push changed and the job's `paths` globs.
struct PathRun<'a> {
    changed: &'a [String],
    paths: &'a [String],
}

/// What a Keel update run audits as `keel_update_requested` (spec 061 data-model.md).
pub(crate) struct UpdateAudit {
    pub old_digest: Option<String>,
    pub new_digest: String,
    pub old_revision: Option<String>,
    pub new_revision: Option<String>,
    /// The request's audit context (channel, ...).
    pub context: Value,
}

/// Checks run params against the job's declared ones (spec 061 R4): every name must be
/// declared, every value must match its kind, and every required param (a `choice` with no
/// default, spec 068 T074) must be set.
///
/// # Errors
///
/// What is wrong with the first bad param. Never a value.
pub fn check_params(def: &JobDefinition, params: &BTreeMap<String, String>) -> Result<(), String> {
    check_required(def, params)?;
    for (name, value) in params {
        let Some(spec) = def.params.get(name) else {
            return Err(format!("the job does not declare the param {name}"));
        };
        if let Err(why) = spec.kind.validate(value) {
            return Err(format!("param {name}: {why}"));
        }
    }
    Ok(())
}

/// Every required param is set (spec 068 T074): "param stack is required".
fn check_required(def: &JobDefinition, params: &BTreeMap<String, String>) -> Result<(), String> {
    match def.missing_required(params) {
        Some(name) => Err(format!("param {name} is required")),
        None => Ok(()),
    }
}

/// [`check_params`], and each `choice` value is one of the choices at `tree` (spec 068 FR-014).
/// The error names the param, never the value.
///
/// # Errors
///
/// What is wrong with the first bad param.
pub fn check_params_at(
    def: &JobDefinition,
    params: &BTreeMap<String, String>,
    tree: &dyn RepoTree,
) -> Result<(), String> {
    check_required(def, params)?;
    for (name, value) in params {
        let Some(spec) = def.params.get(name) else {
            return Err(format!("the job does not declare the param {name}"));
        };
        if let Err(why) = spec.check_value(value, tree) {
            return Err(format!("param {name}: {why}"));
        }
    }
    Ok(())
}

/// A tree with nothing in it: a `from:` choice reads as missing, so it fails closed.
struct EmptyTree;

impl RepoTree for EmptyTree {
    fn kind(&self, _: &str) -> Option<PathKind> {
        None
    }
}

/// Runs `f` against the binding's tree at `commit` (spec 068 `choice` params). No commit, or a
/// mirror that cannot be opened, reads as an empty tree.
async fn with_tree<T, F>(app: &AppState, binding: Uuid, commit: Option<String>, f: F) -> T
where
    T: Send + 'static,
    F: FnOnce(&dyn RepoTree) -> T + Send + 'static,
{
    let dir = crate::sync::data_dir(app);
    tokio::task::spawn_blocking(move || {
        let mirror = commit
            .as_ref()
            .and_then(|_| Mirror::open(&dir, binding).ok());
        match (mirror, commit) {
            (Some(mirror), Some(commit)) => f(&TreeAt {
                mirror: &mirror,
                commit: &CommitId(commit),
            }),
            _ => f(&EmptyTree),
        }
    })
    .await
    .unwrap_or_else(|e| std::panic::resume_unwind(e.into_panic()))
}

/// A declared param as a start form shows it, its `choice` values resolved at `tree`.
fn param_view(spec: &ParamSpec, tree: &dyn RepoTree) -> ParamView {
    let kind = serde_json::to_value(spec.kind)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default();
    let (allowed, unavailable) = match spec.choices(tree) {
        None => (None, None),
        Some(Ok(values)) => (Some(values), None),
        Some(Err(e)) => (None, Some(e.code().to_owned())),
    };
    ParamView {
        kind,
        allowed,
        default: spec.default.clone(),
        unavailable,
    }
}

/// " Params: name=value, …." for a preview summary; empty when there are none. Param values are
/// digests and choice names, never secrets.
fn params_note(params: &BTreeMap<String, String>) -> String {
    if params.is_empty() {
        return String::new();
    }
    let list: Vec<String> = params.iter().map(|(k, v)| format!("{k}={v}")).collect();
    format!(" Params: {}.", list.join(", "))
}

/// Locks out a concurrent update request and returns the update run already pending, queued or
/// running in the System workspace, if any (FR-018, data-model.md "Update request").
async fn locked_update_run(conn: &mut PgConnection) -> Result<Option<Uuid>, sqlx::Error> {
    // Two requests both finding no run would both insert one: serialise them on the config row.
    sqlx::query("select 1 from system_config where id for update")
        .execute(&mut *conn)
        .await?;
    sqlx::query_scalar(
        "select id from runs \
         where workspace_id = (select workspace_id from system_config where id) \
           and params ? 'keel_server_image_digest' \
           and state in ('pending_approval', 'queued', 'running') \
         order by created_at desc limit 1 for update",
    )
    .fetch_optional(conn)
    .await
}

/// What a run of a job would reach.
struct Plan {
    revision: Option<Uuid>,
    /// Enrolled hosts the run reaches, by inventory name.
    hosts: Vec<(Uuid, String)>,
    policy: Policy,
    explanation: policy::Explanation,
    /// Why the run cannot start, if it cannot.
    unrunnable: Option<StateReason>,
}

/// Plans a run of `def` with `run_limit`.
async fn plan(
    conn: &mut PgConnection,
    workspace: Uuid,
    job_name: &str,
    def: &JobDefinition,
    run_limit: Option<&str>,
    check: bool,
) -> Result<Result<Plan, target::LimitError>, sqlx::Error> {
    let policies = load_policies(&mut *conn, workspace).await?;
    let explanation = policy::resolve_limited(
        &policies,
        job_name,
        &def.inventory,
        def.limit.as_deref(),
        run_limit,
        check,
    );
    let policy = explanation.winner.clone();
    let pinned = crate::inventory::pin_latest(&mut *conn, workspace, &def.inventory).await?;
    let pinned = match pinned {
        Ok(p) => p,
        Err(refusal) => {
            tracing::info!(
                code = refusal.code(),
                job = job_name,
                "no inventory revision to pin"
            );
            return Ok(Ok(Plan {
                revision: None,
                hosts: Vec::new(),
                policy,
                explanation,
                unrunnable: Some(StateReason::InventoryInvalid),
            }));
        }
    };
    let targets: Vec<Target<'_>> = pinned
        .hosts
        .iter()
        .map(|h| Target {
            host: &h.host,
            groups: &h.groups,
        })
        .collect();
    let by_job = match target::select(def.limit.as_deref(), &targets) {
        Ok(s) => s,
        Err(e) => return Ok(Err(e)),
    };
    let by_run = match target::select(run_limit, &targets) {
        Ok(s) => s,
        Err(e) => return Ok(Err(e)),
    };
    let names: Vec<String> = by_job
        .intersection(&by_run)
        .map(|s| (*s).to_owned())
        .collect();
    let hosts: Vec<(Uuid, String)> = sqlx::query_as(
        "select h.id, h.inventory_name from hosts h where h.workspace_id = $1 \
         and h.inventory_name = any($2) and h.state <> 'revoked' \
         and (cardinality($3::text[]) = 0 or exists (select 1 from host_profiles hp \
              join profiles p on p.id = hp.profile_id \
              where hp.host_id = h.id and p.name = any($3))) \
         order by h.inventory_name",
    )
    .bind(workspace)
    .bind(&names)
    .bind(&def.profiles)
    .fetch_all(&mut *conn)
    .await?;
    Ok(Ok(Plan {
        revision: Some(pinned.revision),
        hosts,
        policy,
        explanation,
        unrunnable: None,
    }))
}

/// Makes a run: pins it, plans it, records it and, when it needs no approval, queues it.
async fn create_run(app: &AppState, new: &NewRun<'_>) -> Result<Uuid, sqlx::Error> {
    if let Err(why) = check_params(new.def, new.params) {
        return Err(sqlx::Error::InvalidArgument(why));
    }
    let id = new.id.unwrap_or_else(Uuid::now_v7);
    let mut tx = app.db.begin().await?;
    if let Some(update) = new.update
        && let Some(existing) = locked_update_run(&mut tx).await?
    {
        let mut context = update.context.clone();
        context["old_digest"] = json!(update.old_digest);
        context["new_digest"] = json!(update.new_digest);
        context["run"] = json!(existing);
        audit::record(
            &mut tx,
            Entry {
                actor: new.actor,
                action: "keel_update_refused",
                workspace: Some(WorkspaceId(new.workspace)),
                target: json!({ "run": existing }),
                decision: Decision::Denied,
                reason: Some("update_in_progress"),
                context,
            },
        )
        .await?;
        tx.commit().await?;
        return Ok(existing);
    }
    let dir = crate::sync::data_dir(app);
    let (binding, commit) = (new.binding, new.commit.to_owned());
    let pinned = tokio::task::spawn_blocking(move || {
        Mirror::open(&dir, binding)?.pin(id, &CommitId(commit))
    })
    .await;
    let pinned = matches!(pinned, Ok(Ok(())));
    let plan = match plan(
        &mut tx,
        new.workspace,
        new.job_name,
        new.def,
        new.run_limit,
        new.check,
    )
    .await?
    {
        Ok(p) => p,
        Err(e) => {
            // A job limit the manifest accepted but targeting cannot read: fail closed.
            tracing::warn!(error = %e, job = new.job_name, "a run's limit could not be read");
            Plan {
                revision: None,
                hosts: Vec::new(),
                policy: Policy::catch_all(Uuid::nil()),
                explanation: policy::resolve(
                    &[],
                    &policy::Subject {
                        job: new.job_name,
                        inventory: &new.def.inventory,
                        limit: None,
                    },
                ),
                unrunnable: Some(StateReason::InventoryInvalid),
            }
        }
    };
    let mut plan = plan;
    if let Some(only) = new.only_hosts {
        plan.hosts.retain(|h| only.contains(&h.1));
    }
    let mut narrowed_by: Option<Vec<String>> = None;
    if let (Some(path), Some(revision)) = (&new.path, plan.revision)
        && !plan.hosts.is_empty()
        && let Some(keep) = narrowing(&mut tx, revision, path).await?
    {
        plan.hosts.retain(|h| keep.contains(&h.1));
        let by = target::matching_paths(path.paths, path.changed);
        if plan.hosts.is_empty() {
            // FR-020: the vars files name no host this job reaches: no run.
            audit::record(
                &mut tx,
                Entry {
                    actor: new.actor,
                    action: "run.skipped",
                    workspace: Some(WorkspaceId(new.workspace)),
                    target: json!({ "job": new.job }),
                    decision: Decision::Allowed,
                    reason: Some("no_hosts"),
                    context: json!({
                        "trigger": new.trigger,
                        "commit": new.commit,
                        "inventory_revision": plan.revision,
                        "narrowed_by": by,
                    }),
                },
            )
            .await?;
            tx.commit().await?;
            return Ok(id);
        }
        narrowed_by = Some(by);
    }
    let mut unrunnable = if pinned {
        plan.unrunnable
    } else {
        Some(StateReason::ArtifactMissing)
    };
    // Signed mode: the early check (advisory; every host verifies on its own).
    let mut early: Option<crate::review::Checked> = None;
    if new.signed_mode && unrunnable.is_none() && !plan.hosts.is_empty() {
        match crate::review::early_check(
            app,
            &mut tx,
            new.workspace,
            new.binding,
            new.job_name,
            new.def.inventory_source,
            new.commit,
            &plan.hosts,
        )
        .await?
        {
            crate::review::Early::Managed => unrunnable = Some(StateReason::InventoryInvalid),
            crate::review::Early::Checked { bases, groups } => early = Some((bases, groups)),
        }
    }
    let needs_review = early.as_ref().is_some_and(|(_, g)| !g.is_empty());
    let status = match unrunnable {
        Some(r) => RunStatus {
            state: RunState::Failed,
            reason: Some(r),
        },
        None if plan.hosts.is_empty() => RunStatus {
            state: RunState::Failed,
            reason: None,
        },
        None => RunStatus::initial(needs_review, plan.policy.requires_approval),
    };
    let names: Vec<String> = plan.hosts.iter().map(|h| h.1.clone()).collect();
    let ended = status.state == RunState::Failed;
    // FR-010: a path run's host with a pending converge that applies this job ends `covered`.
    let covered: BTreeMap<Uuid, Uuid> = if new.path.is_some() && !ended {
        coverage(app, &mut tx, new, &plan.hosts).await?
    } else {
        BTreeMap::new()
    };
    // Spec 068 US7: a run from a binding with required checks waits for them before review,
    // approval or the queue. One whose every host is covered has nothing to wait for.
    let all_covered = !covered.is_empty() && covered.len() == plan.hosts.len();
    let contexts = if all_covered {
        Vec::new()
    } else {
        crate::checks::required(&mut tx, new.binding).await?
    };
    let then = status;
    let status = if crate::checks::gates(status, &contexts) {
        crate::checks::waiting()
    } else {
        status
    };
    sqlx::query(
        "insert into runs (id, workspace_id, job_id, binding_id, job_name, trigger, delivery_id, \
         requested_by, commit, inventory_revision_id, inventory_name, resolved_hosts, run_limit, \
         policy_id, signed_mode, state, state_reason, queued_at, ended_at, summary, params, \
         approvals_needed, four_eyes, approval_expires_at, narrowed_by, check_mode) \
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $26, $17, \
         case when $26 = 'queued' then now() end, case when $18 then now() end, \
         case when $18 then $19 end, $20, \
         case when $16 = 'pending_approval' then $21 end, \
         case when $16 = 'pending_approval' then $22 end, \
         case when $16 = 'pending_approval' then now() + $23 * interval '1 second' end, $24, \
         $25)",
    )
    .bind(id)
    .bind(new.workspace)
    .bind(new.job)
    .bind(new.binding)
    .bind(new.job_name)
    .bind(new.trigger)
    .bind(new.delivery)
    .bind(new.requested_by)
    .bind(new.commit)
    .bind(plan.revision)
    .bind(&new.def.inventory)
    .bind(&names)
    .bind(new.run_limit)
    .bind((!plan.policy.id.is_nil()).then_some(plan.policy.id))
    .bind(new.signed_mode)
    .bind(then.state.as_str())
    .bind(status.reason.map(|r| r.as_str()))
    .bind(ended)
    .bind(json!(RunSummary::default()))
    .bind(json!(new.params))
    // The terms a held run keeps, whatever later happens to its policy (spec 064 FR-009).
    .bind(i32::from(plan.policy.approvals_needed.max(1)))
    .bind(plan.policy.four_eyes)
    .bind(i64::from(plan.policy.approval_ttl_secs))
    .bind(&narrowed_by)
    .bind(new.check)
    // $16 is where the run goes once any required checks pass; $26 is where it starts.
    .bind(status.state.as_str())
    .execute(&mut *tx)
    .await?;
    if status.state == RunState::WaitingChecks {
        crate::checks::hold(&mut tx, id, &contexts).await?;
    }
    if !ended {
        let ids: Vec<Uuid> = plan.hosts.iter().map(|h| h.0).collect();
        let by: Vec<Option<Uuid>> = ids.iter().map(|h| covered.get(h).copied()).collect();
        sqlx::query(
            "insert into run_hosts (run_id, host_id, host_name, state, covered_by, ended_at) \
             select $1, h, n, case when c is null then 'queued' else 'covered' end, c, \
                    case when c is not null then now() end \
             from unnest($2::uuid[], $3::text[], $4::uuid[]) as t(h, n, c)",
        )
        .bind(id)
        .bind(&ids)
        .bind(&names)
        .bind(&by)
        .execute(&mut *tx)
        .await?;
        for (host, name) in &plan.hosts {
            let Some(converge) = covered.get(host) else {
                continue;
            };
            audit::record(
                &mut tx,
                Entry {
                    actor: new.actor,
                    action: "run_host.covered",
                    workspace: Some(WorkspaceId(new.workspace)),
                    target: json!({ "run": id, "host": host }),
                    decision: Decision::Allowed,
                    reason: None,
                    context: json!({ "host_name": name, "covered_by": converge, "job": new.job_name }),
                },
            )
            .await?;
        }
    }
    let mut groups = Vec::new();
    if !ended && let Some((bases, drafts)) = &early {
        let (hosts, base): (Vec<Uuid>, Vec<Option<String>>) = bases.iter().cloned().unzip();
        sqlx::query(
            "update run_hosts rh set base_commit = b.base \
             from unnest($2::uuid[], $3::text[]) as b(host, base) \
             where rh.run_id = $1 and rh.host_id = b.host",
        )
        .bind(id)
        .bind(&hosts)
        .bind(&base)
        .execute(&mut *tx)
        .await?;
        groups = crate::review::insert_groups(&mut tx, id, new.commit, drafts).await?;
    }
    audit::record(
        &mut tx,
        Entry {
            actor: new.actor,
            action: "run_created",
            workspace: Some(WorkspaceId(new.workspace)),
            target: json!({ "run": id, "job": new.job }),
            decision: Decision::Allowed,
            reason: status.reason.map(|r| r.as_str()),
            context: json!({
                "trigger": new.trigger,
                "commit": new.commit,
                "inventory_revision": plan.revision,
                "hosts": names,
                "limit": new.run_limit,
                "state": status.state.as_str(),
                "policy": (!plan.policy.id.is_nil()).then_some(plan.policy.id),
                "policy_reason": plan.explanation.reason,
                "review_groups": groups,
                "params": new.params,
                "narrowed_by": narrowed_by,
                "covered": covered.len(),
                "check": new.check,
                "required_checks": contexts,
            }),
        },
    )
    .await?;
    if let Some(update) = new.update {
        let mut context = update.context.clone();
        context["old_digest"] = json!(update.old_digest);
        context["new_digest"] = json!(update.new_digest);
        context["old_revision"] = json!(update.old_revision);
        context["new_revision"] = json!(update.new_revision);
        context["run"] = json!(id);
        context["workspace"] = json!(new.workspace);
        audit::record(
            &mut tx,
            Entry {
                actor: new.actor,
                action: "keel_update_requested",
                workspace: Some(WorkspaceId(new.workspace)),
                target: json!({ "run": id, "job": new.job }),
                decision: Decision::Allowed,
                reason: None,
                context,
            },
        )
        .await?;
    }
    tx.commit().await?;
    for group in groups {
        app.repos.push(
            new.workspace,
            Event::ReviewRequested {
                group,
                run: id,
                workspace: new.workspace,
            },
        );
    }
    crate::queue::push_state(app, new.workspace, id, status);
    if all_covered {
        // Every host is covered: nothing will run, so the run ends now.
        crate::queue::maybe_finish(app, id).await;
    } else if status.state == RunState::Queued {
        crate::queue::kick(app);
    }
    Ok(id)
}

/// FR-020: the hosts a path run narrows to, from the pinned revision's groups; `None` keeps
/// every host.
async fn narrowing(
    conn: &mut PgConnection,
    revision: Uuid,
    path: &PathRun<'_>,
) -> Result<Option<BTreeSet<String>>, sqlx::Error> {
    let inventory: Vec<(String, Vec<String>)> =
        sqlx::query_as("select host, groups from inventory_hosts where revision_id = $1")
            .bind(revision)
            .fetch_all(&mut *conn)
            .await?;
    let inventory: Vec<keel_core::inventory::HostGroups> = inventory
        .into_iter()
        .map(|(host, groups)| keel_core::inventory::HostGroups { host, groups })
        .collect();
    Ok(keel_core::converge::narrow_by_vars(
        path.changed,
        path.paths,
        &inventory,
    ))
}

/// FR-010: for each of `hosts`, the open converge of the same binding that still has a step
/// applying `new.job_name` on it (the job itself, or one that covers it) at `new.commit` or a
/// descendant of it. Converges are tried oldest first.
async fn coverage(
    app: &AppState,
    conn: &mut PgConnection,
    new: &NewRun<'_>,
    hosts: &[(Uuid, String)],
) -> Result<BTreeMap<Uuid, Uuid>, sqlx::Error> {
    let ids: Vec<Uuid> = hosts.iter().map(|h| h.0).collect();
    let open: Vec<(Uuid, Uuid, String, Vec<String>)> = sqlx::query_as(
        "select ch.host_id, cr.id, cr.commit, array_agg(s.job_name order by s.position) \
         from converge_hosts ch \
         join runs cr on cr.id = ch.run_id \
         join converge_steps s on s.run_id = ch.run_id and s.host_id = ch.host_id \
         join run_hosts rh on rh.run_id = s.step_run_id and rh.host_id = s.host_id \
         where ch.host_id = any($1) and ch.state in ('waiting', 'holding') \
           and cr.kind = 'converge' and cr.binding_id = $2 and cr.ended_at is null \
           and not cr.check_mode \
           and rh.state in ('blocked', 'queued', 'sent', 'running') \
         group by ch.host_id, cr.id, cr.commit, cr.created_at \
         order by cr.created_at, cr.id",
    )
    .bind(&ids)
    .bind(new.binding)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = BTreeMap::new();
    // Per converge: whether its commit is the run's or a descendant, and its coverage.
    let mut seen: BTreeMap<Uuid, Option<keel_core::converge::Coverage>> = BTreeMap::new();
    for (host, converge, commit, remaining) in open {
        if out.contains_key(&host) {
            continue;
        }
        if let std::collections::btree_map::Entry::Vacant(slot) = seen.entry(converge) {
            let usable = if newer_or_same(app, new.binding, new.commit, &commit).await {
                match crate::sync::manifest_at(app, new.binding, &commit, new.signed_mode).await? {
                    Ok(m) => keel_core::converge::coverage(&m).ok(),
                    Err(_) => None,
                }
            } else {
                None
            };
            slot.insert(usable);
        }
        if let Some(Some(cov)) = seen.get(&converge)
            && keel_core::converge::covers(&remaining, new.job_name, cov)
        {
            out.insert(host, converge);
        }
    }
    Ok(out)
}

/// Whether `converge` is `run` or a descendant of it, by the binding's mirror.
async fn newer_or_same(app: &AppState, binding: Uuid, run: &str, converge: &str) -> bool {
    if run == converge {
        return true;
    }
    let dir = crate::sync::data_dir(app);
    let (run, converge) = (CommitId(run.to_owned()), CommitId(converge.to_owned()));
    let ancestry = tokio::task::spawn_blocking(move || {
        Mirror::open(&dir, binding)?.classify(Some(&run), &converge)
    })
    .await;
    matches!(
        ancestry,
        Ok(Ok(
            keel_git::Ancestry::Same | keel_git::Ancestry::FastForward
        ))
    )
}

/// What a baseline run is made from (spec 055 US8: the run id is signed before it exists).
pub(crate) struct BaselineRun<'a> {
    pub id: Uuid,
    pub workspace: Uuid,
    pub binding: Uuid,
    pub job: Uuid,
    pub job_name: &'a str,
    pub def: &'a JobDefinition,
    pub commit: &'a str,
    pub hosts: &'a [String],
}

/// Makes a baseline run: a manual signed-mode run of `hosts` only, with a chosen id.
pub(crate) async fn create_baseline_run(
    app: &AppState,
    caller: &Caller,
    b: BaselineRun<'_>,
) -> Result<Uuid, sqlx::Error> {
    let actor = caller.actor();
    create_run(
        app,
        &NewRun {
            workspace: b.workspace,
            binding: b.binding,
            job: b.job,
            job_name: b.job_name,
            def: b.def,
            trigger: "manual",
            delivery: None,
            requested_by: Some(caller.user.id),
            commit: b.commit,
            run_limit: None,
            signed_mode: true,
            actor: &actor,
            id: Some(b.id),
            only_hosts: Some(b.hosts),
            params: &BTreeMap::new(),
            update: None,
            path: None,
            check: false,
        },
    )
    .await
}

/// Makes a Keel update run (spec 061 US4): a manual run of the System workspace's `keel-server`
/// job with `params = {keel_server_image_digest: <new>}`, or, when one is already pending,
/// queued or running, that run (FR-018, audited `update_in_progress`).
///
/// # Errors
///
/// A database error.
pub(crate) async fn create_update_run(
    app: &AppState,
    caller: &Caller,
    target: &crate::system::UpdateTarget,
    audit: &UpdateAudit,
) -> Result<Uuid, sqlx::Error> {
    let actor = caller.actor();
    let params = BTreeMap::from([(
        crate::system::DIGEST_PARAM.to_owned(),
        audit.new_digest.clone(),
    )]);
    create_run(
        app,
        &NewRun {
            workspace: target.workspace,
            binding: target.binding,
            job: target.job,
            job_name: &target.job_name,
            def: &target.def,
            trigger: "manual",
            delivery: None,
            requested_by: Some(caller.user.id),
            commit: &target.commit,
            run_limit: None,
            signed_mode: target.signed_mode,
            actor: &actor,
            id: None,
            only_hosts: None,
            params: &params,
            update: Some(audit),
            path: None,
            check: false,
        },
    )
    .await
}

/// What a run of `def` would reach and the policy that applies, in words, for a preview; `None`
/// when it cannot run.
pub(crate) async fn plan_summary(
    conn: &mut PgConnection,
    workspace: Uuid,
    job_name: &str,
    def: &JobDefinition,
) -> Result<Option<(Vec<String>, String)>, sqlx::Error> {
    let Ok(p) = plan(conn, workspace, job_name, def, None, false).await? else {
        return Ok(None);
    };
    if p.unrunnable.is_some() || p.hosts.is_empty() {
        return Ok(None);
    }
    let policy = if !p.policy.requires_approval {
        "no approval needed".to_owned()
    } else {
        format!(
            "{} approval(s) needed{}",
            p.policy.approvals_needed,
            if p.policy.four_eyes || p.policy.id.is_nil() {
                ", four-eyes"
            } else {
                ""
            }
        )
    };
    Ok(Some((
        p.hosts.into_iter().map(|h| h.1).collect(),
        format!("{policy} ({})", p.explanation.reason),
    )))
}

/// The hosts a run of `def` reaches, whether its policy asks for four-eyes (a run without a
/// policy does), and its approval TTL in seconds; `None` when it cannot run.
pub(crate) async fn plan_hosts(
    conn: &mut PgConnection,
    workspace: Uuid,
    job_name: &str,
    def: &JobDefinition,
) -> Result<Option<(Vec<(Uuid, String)>, bool, i64)>, sqlx::Error> {
    Ok(
        match plan(conn, workspace, job_name, def, None, false).await? {
            Ok(p) if p.unrunnable.is_none() => Some((
                p.hosts,
                p.policy.id.is_nil() || p.policy.four_eyes,
                if p.policy.id.is_nil() {
                    crate::review::MAX_OVERRIDE_SECS
                } else {
                    i64::from(p.policy.approval_ttl_secs)
                },
            )),
            _ => None,
        },
    )
}

// ---- commands --------------------------------------------------------------------------------

/// Runs one run, job or policy command.
pub async fn handle(app: &AppState, req: &Request<'_>, cmd: Cmd) -> Vec<Event> {
    match cmd {
        Cmd::ListRuns {
            workspace,
            binding,
            host,
            actor,
            state,
            from,
            to,
        } => {
            if let Err(d) = require(app, req, "list_runs", Capability::View, workspace).await {
                return d;
            }
            let parse = |i: Option<keel_protocol::Instant>| -> Result<Option<OffsetDateTime>, ()> {
                i.map(|i| OffsetDateTime::parse(i.as_str(), &Rfc3339).map_err(|_| ()))
                    .transpose()
            };
            let (Ok(from), Ok(to)) = (parse(from), parse(to)) else {
                return op_error("bad_instant", "from and to must be RFC 3339 times.");
            };
            let filter = Filter {
                workspace,
                binding,
                host: host.map(|h| h.as_str().to_owned()),
                actor,
                state: state.map(|s| crate::bindings::enum_str(&s)),
                from,
                to,
            };
            match list_runs(app, &filter).await {
                Ok(items) => vec![Event::Runs { items }],
                Err(e) => db_failed(&e),
            }
        }
        Cmd::GetRun { run } => {
            let ws = match run_workspace(app, run).await {
                Ok(Some(ws)) => ws,
                Ok(None) => return not_found("run"),
                Err(e) => return db_failed(&e),
            };
            if let Err(d) = require(app, req, "get_run", Capability::View, ws).await {
                return d;
            }
            match get_run(app, run).await {
                Ok(Some(e)) => vec![e],
                Ok(None) => not_found("run"),
                Err(e) => db_failed(&e),
            }
        }
        Cmd::SubscribeRun { run, from_seq } => {
            let ws = match run_workspace(app, run).await {
                Ok(Some(ws)) => ws,
                Ok(None) => return not_found("run"),
                Err(e) => return db_failed(&e),
            };
            if let Err(d) = require(app, req, "subscribe_run", Capability::View, ws).await {
                return d;
            }
            match history(app, run, from_seq).await {
                Ok(events) => {
                    let last = events
                        .iter()
                        .filter_map(|e| match e {
                            Event::RunEvent { seq, .. } | Event::RunLog { seq, .. } => Some(*seq),
                            _ => None,
                        })
                        .max()
                        .unwrap_or(from_seq);
                    let mut out = vec![Event::RunSubscribed { run, seq: last }];
                    out.extend(events);
                    out
                }
                Err(e) => db_failed(&e),
            }
        }
        // The socket drops the subscription before dispatching; nothing to answer.
        Cmd::UnsubscribeRun { .. } => Vec::new(),
        Cmd::PreviewRunStart {
            job,
            limit,
            params,
            check,
        } => {
            preview_run_start(
                app,
                req,
                job,
                limit.map(|l| l.as_str().to_owned()),
                params,
                check,
            )
            .await
        }
        Cmd::PreviewCancel { run } => preview_cancel(app, req, run).await,
        Cmd::ListJobs { binding } => {
            let ws = match binding_workspace(app, binding).await {
                Ok(Some(ws)) => ws,
                Ok(None) => return not_found("binding"),
                Err(e) => return db_failed(&e),
            };
            if let Err(d) = require(app, req, "list_jobs", Capability::View, ws).await {
                return d;
            }
            match list_jobs(app, binding).await {
                Ok(items) => vec![Event::Jobs { binding, items }],
                Err(e) => db_failed(&e),
            }
        }
        Cmd::ListPolicies { workspace } => {
            if let Err(d) = require(app, req, "list_policies", Capability::View, workspace).await {
                return d;
            }
            policies_event(app, workspace).await
        }
        Cmd::PreviewPolicyUpsert(spec) => preview_policy_upsert(app, req, spec).await,
        Cmd::PreviewPolicyRemove { policy } => preview_policy_remove(app, req, policy).await,
        Cmd::ExplainPolicy { job, limit } => {
            let Some((_, ws, name, def, _)) = (match load_job(app, job).await {
                Ok(j) => j,
                Err(e) => return db_failed(&e),
            }) else {
                return not_found("job");
            };
            if let Err(d) = require(app, req, "explain_policy", Capability::View, ws).await {
                return d;
            }
            let policies = match load_policies(&app.db, ws).await {
                Ok(p) => p,
                Err(e) => return db_failed(&e),
            };
            let limit = limit.map(|l| l.as_str().to_owned());
            let x = policy::resolve_limited(
                &policies,
                &name,
                &def.inventory,
                def.limit.as_deref(),
                limit.as_deref(),
                false,
            );
            vec![Event::PolicyExplanation {
                job,
                limit,
                winner: x.winner.id,
                requires_approval: x.winner.requires_approval,
                reason: x.reason,
                checks: x
                    .checks
                    .into_iter()
                    .map(|c| PolicyCheck {
                        policy: c.policy,
                        priority: c.priority,
                        matched: c.matched,
                        why: c.why,
                    })
                    .collect(),
            }]
        }
        _ => internal(),
    }
}

fn pending<F, Fut>(f: F) -> PendingOp
where
    F: FnOnce(AppState, Caller) -> Fut + Send + 'static,
    Fut: Future<Output = Vec<Event>> + Send + 'static,
{
    Box::new(move |app, caller| Box::pin(f(app, caller)))
}

fn preview(app: &AppState, req: &Request<'_>, draft: Draft, op: PendingOp) -> Vec<Event> {
    let key = req.caller.preview_key(req.session);
    if key.is_empty() {
        return internal();
    }
    vec![Event::Preview(app.previews.create(&key, draft, op))]
}

/// Re-checks `cap` when a confirmed operation runs (grants may have changed since the preview).
pub(crate) fn recheck(
    caller: &Caller,
    action: &str,
    cap: Capability,
    ws: Uuid,
) -> Result<(), Vec<Event>> {
    let refused = match &caller.token {
        Some(t) if t.workspace.0 != ws => Some("token_scope"),
        _ => authz::require(&subject(caller), cap, WorkspaceId(ws), &[])
            .err()
            .map(|r| r.code()),
    };
    match refused {
        None => Ok(()),
        Some(reason) => Err(vec![Event::Denied {
            action: action.to_owned(),
            reason: reason.to_owned(),
        }]),
    }
}

async fn run_workspace(app: &AppState, run: Uuid) -> Result<Option<Uuid>, sqlx::Error> {
    let row: Option<(Uuid,)> = sqlx::query_as("select workspace_id from runs where id = $1")
        .bind(run)
        .fetch_optional(&app.db)
        .await?;
    Ok(row.map(|r| r.0))
}

type JobRow = (Uuid, Uuid, String, JobDefinition, Option<String>);

/// A current job: its binding, workspace, name, definition and why it is blocked.
pub(crate) async fn load_job(app: &AppState, job: Uuid) -> Result<Option<JobRow>, sqlx::Error> {
    let row: Option<(Uuid, Uuid, String, Value, Option<String>)> = sqlx::query_as(
        "select j.binding_id, p.workspace_id, j.name, j.definition, j.blocked_reason \
         from jobs j join repo_bindings b on b.id = j.binding_id \
         join projects p on p.id = b.project_id \
         where j.id = $1 and j.removed_at_commit is null",
    )
    .bind(job)
    .fetch_optional(&app.db)
    .await?;
    Ok(row.and_then(|(binding, ws, name, def, blocked)| {
        let def = serde_json::from_value(def).ok()?;
        Some((binding, ws, name, def, blocked))
    }))
}

/// The credential names a job uses, for a preview: names only, never values (spec 068 T055).
/// Empty when it uses none; otherwise a sentence to append to a summary.
pub(crate) fn credentials_note(def: &JobDefinition) -> String {
    let mut names: Vec<String> = def.credentials.clone();
    names.extend(
        def.env
            .iter()
            .map(|(var, cred)| format!("{cred} (as ${var})")),
    );
    if names.is_empty() {
        String::new()
    } else {
        format!(" Credentials sent: {}.", names.join(", "))
    }
}

/// A host that requires signed commits was asked to run a binding that is not in signed mode.
/// The host would wait for approvals that are never sent, so Keel refuses first.
pub(crate) const SIGNED_MODE_REQUIRED: &str = "signed_mode_required";

/// The names of those of `hosts` that refuse unsigned commits themselves (`require_signed` in
/// the host's own policy, as it reported when it enrolled).
async fn strict_hosts(db: &sqlx::PgPool, hosts: &[Uuid]) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar(
        "select inventory_name from hosts where id = any($1) and require_signed \
         order by inventory_name",
    )
    .bind(hosts)
    .fetch_all(db)
    .await
}

/// What to do about [`SIGNED_MODE_REQUIRED`], naming the hosts.
pub(crate) fn signed_mode_required(hosts: &[String]) -> String {
    const SHOWN: usize = 5;
    let mut names = hosts
        .iter()
        .take(SHOWN)
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    if hosts.len() > SHOWN {
        names.push_str(&format!(" and {} more", hosts.len() - SHOWN));
    }
    format!(
        "These hosts only run signed commits, and the binding is not in signed mode: {names}. \
         Turn signed mode on for the binding, or leave those hosts out."
    )
}

async fn preview_run_start(
    app: &AppState,
    req: &Request<'_>,
    job: Uuid,
    limit: Option<String>,
    params: BTreeMap<String, String>,
    check: bool,
) -> Vec<Event> {
    const ACTION: &str = "preview_run_start";
    let Some((binding, ws, name, def, blocked)) = (match load_job(app, job).await {
        Ok(j) => j,
        Err(e) => return db_failed(&e),
    }) else {
        return not_found("job");
    };
    if let Err(d) = require(app, req, ACTION, Capability::Operate, ws).await {
        return d;
    }
    if let Some(why) = blocked {
        return op_error("job_blocked", &format!("The job is blocked: {why}."));
    }
    let row: Option<(Option<String>, bool, String)> = match sqlx::query_as(
        "select last_commit, signed_mode, status from repo_bindings where id = $1",
    )
    .bind(binding)
    .fetch_optional(&app.db)
    .await
    {
        Ok(r) => r,
        Err(e) => return db_failed(&e),
    };
    let Some((Some(commit), signed_mode, status)) = row else {
        return op_error("not_synced", "The binding has not synced a commit yet.");
    };
    if status != "active" {
        return op_error("binding_disabled", "The binding is disabled.");
    }
    // Spec 068 FR-014: a `choice` value must be listed at the commit the run pins; anything else
    // is refused here, before any approval. So is a required param left out (T074).
    if let Err(why) = check_required(&def, &params) {
        return op_error("param_invalid", &format!("The run's {why}."));
    }
    if !params.is_empty() {
        let (d, p) = (def.clone(), params.clone());
        let checked = with_tree(app, binding, Some(commit.clone()), move |tree| {
            check_params_at(&d, &p, tree)
        })
        .await;
        if let Err(why) = checked {
            return op_error("param_invalid", &format!("The run's {why}."));
        }
    }
    let mut conn = match app.db.acquire().await {
        Ok(c) => c,
        Err(e) => return db_failed(&e),
    };
    let p = match plan(&mut conn, ws, &name, &def, limit.as_deref(), check).await {
        Ok(Ok(p)) => p,
        Ok(Err(e)) => return op_error(e.code(), &e.to_string()),
        Err(e) => return db_failed(&e),
    };
    drop(conn);
    if p.unrunnable.is_some() {
        return op_error(
            "inventory_invalid",
            &format!(
                "Inventory {} has no valid revision to run against.",
                def.inventory
            ),
        );
    }
    if p.hosts.is_empty() {
        return op_error("no_hosts", "No enrolled host matches the job and limit.");
    }
    if !signed_mode {
        let ids: Vec<Uuid> = p.hosts.iter().map(|h| h.0).collect();
        match strict_hosts(&app.db, &ids).await {
            Ok(strict) if strict.is_empty() => {}
            Ok(strict) => return op_error(SIGNED_MODE_REQUIRED, &signed_mode_required(&strict)),
            Err(e) => return db_failed(&e),
        }
    }
    let affected: Vec<String> = p.hosts.iter().map(|h| h.1.clone()).collect();
    let summary = format!(
        "{} job {name} at {} on {} host(s) of inventory {} (revision {}){}{}.",
        if check {
            "Check (ansible-playbook --check --diff, changes nothing)"
        } else {
            "Run"
        },
        &commit[..commit.len().min(12)],
        affected.len(),
        def.inventory,
        p.revision.map(|r| r.to_string()).unwrap_or_default(),
        limit
            .as_deref()
            .map(|l| format!(", limit {l}"))
            .unwrap_or_default(),
        if p.policy.requires_approval {
            ", awaiting approval"
        } else {
            ""
        },
    ) + &params_note(&params)
        + &credentials_note(&def);
    // Spec 066 FR-018: hosts that cannot decrypt the sops files the job reads. Warns only.
    let mut warnings =
        match crate::repo_catalog::run_warnings(&app.db, ws, binding, &name, &affected).await {
            Ok(w) => w,
            Err(e) => return db_failed(&e),
        };
    // Spec 067 T032 (R10): the run reaches a relay's host and the hosts behind that relay.
    let targets: Vec<Uuid> = p.hosts.iter().map(|h| h.0).collect();
    match crate::relays::run_warnings(&app.db, ws, &targets).await {
        Ok(w) => warnings.extend(w),
        Err(e) => return db_failed(&e),
    }
    let op = pending(move |app, caller| async move {
        if let Err(d) = recheck(&caller, ACTION, Capability::Operate, ws) {
            return d;
        }
        let actor = caller.actor();
        let new = NewRun {
            workspace: ws,
            binding,
            job,
            job_name: &name,
            def: &def,
            trigger: "manual",
            delivery: None,
            requested_by: Some(caller.user.id),
            commit: &commit,
            run_limit: limit.as_deref(),
            signed_mode,
            actor: &actor,
            id: None,
            only_hosts: None,
            params: &params,
            update: None,
            path: None,
            check,
        };
        match create_run(&app, &new).await {
            Ok(run) => match get_run(&app, run).await {
                Ok(Some(e)) => vec![e],
                Ok(None) => internal(),
                Err(e) => db_failed(&e),
            },
            Err(e) => db_failed(&e),
        }
    });
    let mut events = preview(
        app,
        req,
        Draft {
            action: ACTION.to_owned(),
            summary,
            affected,
            step_up: false,
            scope: Scope::Workspace(ws),
        },
        op,
    );
    for e in &mut events {
        if let Event::Preview(p) = e {
            p.warnings.extend(warnings.iter().cloned());
        }
    }
    events
}

async fn preview_cancel(app: &AppState, req: &Request<'_>, run: Uuid) -> Vec<Event> {
    const ACTION: &str = "preview_cancel";
    let row: Option<(Uuid, String, String, Vec<String>)> = match sqlx::query_as(
        "select workspace_id, job_name, state, resolved_hosts from runs where id = $1",
    )
    .bind(run)
    .fetch_optional(&app.db)
    .await
    {
        Ok(r) => r,
        Err(e) => return db_failed(&e),
    };
    let Some((ws, job, state, hosts)) = row else {
        return not_found("run");
    };
    if let Err(d) = require(app, req, ACTION, Capability::Operate, ws).await {
        return d;
    }
    if !cancellable(&state) {
        return op_error("not_cancellable", &format!("The run is {state}."));
    }
    let op = pending(move |app, caller| async move {
        if let Err(d) = recheck(&caller, ACTION, Capability::Operate, ws) {
            return d;
        }
        match cancel_run(&app, &caller, run, ws).await {
            Ok(Ok(status)) => vec![Event::RunState {
                run,
                state: enum_from(status.state.as_str()).unwrap_or(RunPhase::Cancelled),
                reason: status.reason.and_then(|r| enum_from(r.as_str())),
            }],
            Ok(Err(state)) => op_error("not_cancellable", &format!("The run is {state}.")),
            Err(e) => db_failed(&e),
        }
    });
    preview(
        app,
        req,
        Draft {
            action: ACTION.to_owned(),
            summary: format!("Cancel run {run} of job {job}."),
            affected: hosts,
            step_up: false,
            scope: Scope::Workspace(ws),
        },
        op,
    )
}

fn cancellable(state: &str) -> bool {
    state
        .parse::<RunState>()
        .is_ok_and(|s| keel_core::run::transition(s, &RunEvent::CancelledByUser).is_ok())
}

/// Cancels `run`: hosts not yet running stop here, running ones are told to stop.
async fn cancel_run(
    app: &AppState,
    caller: &Caller,
    run: Uuid,
    ws: Uuid,
) -> Result<Result<RunStatus, String>, sqlx::Error> {
    let mut tx = app.db.begin().await?;
    let (state,): (String,) =
        sqlx::query_as("select state from runs where id = $1 for no key update")
            .bind(run)
            .fetch_one(&mut *tx)
            .await?;
    let Ok(from) = state.parse::<RunState>() else {
        return Ok(Err(state));
    };
    let Ok(next) = keel_core::run::transition(from, &RunEvent::CancelledByUser) else {
        return Ok(Err(state));
    };
    sqlx::query("update runs set state = $2, state_reason = $3 where id = $1")
        .bind(run)
        .bind(next.state.as_str())
        .bind(next.reason.map(|r| r.as_str()))
        .execute(&mut *tx)
        .await?;
    // A host that was sent its run but has not started may drop it without a word: it is
    // cancelled here and told to stop, like a running one.
    let stop: Vec<(Uuid,)> = sqlx::query_as(
        "select host_id from run_hosts where run_id = $1 and state in ('sent', 'running')",
    )
    .bind(run)
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query(
        "update run_hosts set state = 'cancelled', ended_at = now() \
         where run_id = $1 and state in ('queued', 'sent')",
    )
    .bind(run)
    .execute(&mut *tx)
    .await?;
    audit::record(
        &mut tx,
        Entry {
            actor: &caller.actor(),
            action: "run_cancelled",
            workspace: Some(WorkspaceId(ws)),
            target: json!({ "run": run }),
            decision: Decision::Allowed,
            reason: None,
            context: json!({ "from": state }),
        },
    )
    .await?;
    tx.commit().await?;
    for &(host,) in &stop {
        crate::queue::cancel(app, run, host);
    }
    crate::queue::push_state(app, ws, run, next);
    crate::queue::maybe_finish(app, run).await;
    // A host whose `sent` row was cancelled is free for its next queued run (spec 067 D2).
    if !stop.is_empty() {
        crate::queue::kick(app);
    }
    Ok(Ok(next))
}

// ---- reading runs ----------------------------------------------------------------------------

struct Filter {
    workspace: Uuid,
    binding: Option<Uuid>,
    host: Option<String>,
    actor: Option<Uuid>,
    state: Option<String>,
    from: Option<OffsetDateTime>,
    to: Option<OffsetDateTime>,
}

const RUN_COLUMNS: &str = "r.id, r.workspace_id, r.binding_id, r.job_id, r.job_name, r.trigger, \
     r.requested_by, r.commit, r.inventory_name, r.inventory_revision_id, \
     exists (select 1 from inventory_revisions cur join inventory_revisions newer \
       on newer.inventory_id = cur.inventory_id and newer.seq > cur.seq \
       where cur.id = r.inventory_revision_id) as newer, \
     r.run_limit, r.resolved_hosts, r.policy_id, r.state, r.state_reason, r.created_at, \
     r.started_at, r.ended_at, r.summary, r.params, \
     r.approvals_needed, r.four_eyes, r.approval_expires_at, r.kind, r.check_mode, \
     r.parent_run_id, r.narrowed_by, \
     (select jsonb_agg(jsonb_build_object('context', c.context, 'state', c.state, \
         'target_url', c.target_url) order by c.context) \
       from run_check_states c where c.run_id = r.id) as checks, \
     (select jsonb_build_object('id', au.id, 'name', au.name, 'signed_by', r.automation_signers) \
       from automations au where au.id = r.automation_id) as automation, \
     (select coalesce(jsonb_agg(jsonb_build_object( \
         'user', a.approver_user_id, \
         'name', case when u.id is null \
           or (u.disabled_at is not null and u.merged_into is null) then 'Deleted user' \
           else u.display_name end, \
         'merged_into_name', (select m.display_name from users m where m.id = u.merged_into), \
         'role', a.approver_role, \
         'at_us', (extract(epoch from a.at) * 1000000)::bigint, \
         'decision', a.decision, \
         'reason', a.comment) order by a.at, a.id), '[]'::jsonb) \
       from approvals a left join users u on u.id = a.approver_user_id \
       where a.run_id = r.id and a.kind = 'approval') as answers";

/// One `approvals` row of kind `approval`, as `RUN_COLUMNS` aggregates it.
#[derive(serde::Deserialize)]
struct AnswerRow {
    user: Uuid,
    name: String,
    #[serde(default)]
    merged_into_name: Option<String>,
    role: Option<String>,
    at_us: i64,
    decision: String,
    reason: Option<String>,
}

impl AnswerRow {
    fn entry(self) -> (bool, ApprovalEntry) {
        let at = OffsetDateTime::from_unix_timestamp_nanos(i128::from(self.at_us) * 1000)
            .unwrap_or(OffsetDateTime::UNIX_EPOCH);
        (
            self.decision == "approve",
            ApprovalEntry {
                user: self.user,
                name: self.name,
                // A merged approver keeps their name, noting who they became (spec 069).
                merged_into_name: self.merged_into_name,
                role: self.role,
                at: ts(at),
                reason: self.reason,
            },
        )
    }
}

/// A held run's terms and answers; `None` for a run that was never held (spec 064 T008).
fn approval_of(
    needed: Option<i32>,
    four_eyes: Option<bool>,
    expires_at: Option<OffsetDateTime>,
    answers: Value,
) -> Option<RunApproval> {
    let (needed, expires_at) = (needed?, expires_at?);
    let rows: Vec<AnswerRow> = serde_json::from_value(answers).unwrap_or_default();
    let mut approvals = Vec::new();
    let mut denial = None;
    for (approve, entry) in rows.into_iter().map(AnswerRow::entry) {
        if approve {
            approvals.push(entry);
        } else {
            denial = Some(entry);
        }
    }
    Some(RunApproval {
        needed: u16::try_from(needed.max(1)).unwrap_or(u16::MAX),
        four_eyes: four_eyes.unwrap_or(false),
        expires_at: ts(expires_at),
        approvals,
        denial,
    })
}

#[derive(sqlx::FromRow)]
struct RunRow {
    id: Uuid,
    workspace_id: Uuid,
    binding_id: Option<Uuid>,
    job_id: Option<Uuid>,
    job_name: String,
    trigger: String,
    requested_by: Option<Uuid>,
    commit: String,
    inventory_name: String,
    inventory_revision_id: Option<Uuid>,
    newer: bool,
    run_limit: Option<String>,
    resolved_hosts: Vec<String>,
    policy_id: Option<Uuid>,
    state: String,
    state_reason: Option<String>,
    created_at: OffsetDateTime,
    started_at: Option<OffsetDateTime>,
    ended_at: Option<OffsetDateTime>,
    summary: Option<Value>,
    params: Value,
    approvals_needed: Option<i32>,
    four_eyes: Option<bool>,
    approval_expires_at: Option<OffsetDateTime>,
    kind: String,
    check_mode: bool,
    parent_run_id: Option<Uuid>,
    narrowed_by: Option<Vec<String>>,
    checks: Option<Value>,
    automation: Option<Value>,
    answers: Value,
}

impl RunRow {
    fn info(self) -> RunInfo {
        RunInfo {
            id: self.id,
            workspace: self.workspace_id,
            binding: self.binding_id,
            job: self.job_id,
            job_name: self.job_name,
            trigger: enum_from(&self.trigger).unwrap_or(keel_protocol::RunTrigger::Manual),
            requested_by: self.requested_by,
            commit: self.commit,
            inventory: self.inventory_name,
            inventory_revision: self.inventory_revision_id,
            newer_inventory_revision: self.newer,
            limit: self.run_limit,
            hosts: self.resolved_hosts,
            policy: self.policy_id,
            state: enum_from(&self.state).unwrap_or(RunPhase::Failed),
            reason: self.state_reason.as_deref().and_then(enum_from),
            created_at: ts(self.created_at),
            started_at: self.started_at.map(ts),
            ended_at: self.ended_at.map(ts),
            summary: self.summary.and_then(|s| serde_json::from_value(s).ok()),
            params: serde_json::from_value(self.params).unwrap_or_default(),
            approval: approval_of(
                self.approvals_needed,
                self.four_eyes,
                self.approval_expires_at,
                self.answers,
            ),
            kind: enum_from(&self.kind).unwrap_or_default(),
            check: self.check_mode,
            parent_run: self.parent_run_id,
            narrowed_by: self.narrowed_by,
            checks: self.checks.and_then(|c| serde_json::from_value(c).ok()),
            automation: self.automation.and_then(|a| serde_json::from_value(a).ok()),
        }
    }
}

async fn list_runs(app: &AppState, f: &Filter) -> Result<Vec<RunInfo>, sqlx::Error> {
    let rows: Vec<RunRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select {RUN_COLUMNS} from runs r where r.workspace_id = $1 \
         and ($2::uuid is null or r.binding_id = $2) \
         and ($3::text is null or $3 = any(r.resolved_hosts)) \
         and ($4::uuid is null or r.requested_by = $4) \
         and ($5::text is null or r.state = $5) \
         and ($6::timestamptz is null or r.created_at >= $6) \
         and ($7::timestamptz is null or r.created_at < $7) \
         order by case when $5 = 'pending_approval' then r.created_at end asc, \
         r.created_at desc limit $8"
    )))
    .bind(f.workspace)
    .bind(f.binding)
    .bind(&f.host)
    .bind(f.actor)
    .bind(&f.state)
    .bind(f.from)
    .bind(f.to)
    .bind(LIST_LIMIT)
    .fetch_all(&app.db)
    .await?;
    Ok(rows.into_iter().map(RunRow::info).collect())
}

/// `Run`: the run and its hosts.
pub(crate) async fn get_run(app: &AppState, run: Uuid) -> Result<Option<Event>, sqlx::Error> {
    let row: Option<RunRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select {RUN_COLUMNS} from runs r where r.id = $1"
    )))
    .bind(run)
    .fetch_optional(&app.db)
    .await?;
    let Some(row) = row else { return Ok(None) };
    type HostRow = (
        Uuid,
        String,
        String,
        Option<String>,
        Option<OffsetDateTime>,
        Option<OffsetDateTime>,
        Option<Value>,
        Option<Value>,
        Option<Uuid>,
        Option<String>,
    );
    let hosts: Vec<HostRow> = sqlx::query_as(
        "select rh.host_id, rh.host_name, rh.state, rh.refusal, rh.started_at, rh.ended_at, \
         case when rr.run_id is null then null else json_build_object( \
           'ok', rr.ok, 'changed', rr.changed, 'failed', rr.failed, \
           'unreachable', rr.unreachable, 'skipped', rr.skipped, 'rescued', rr.rescued, \
           'ignored', rr.ignored)::jsonb end, rr.first_failure, rh.covered_by, rh.skip_reason \
         from run_hosts rh left join run_host_results rr \
           on rr.run_id = rh.run_id and rr.host_id = rh.host_id \
         where rh.run_id = $1 order by rh.host_name",
    )
    .bind(run)
    .fetch_all(&app.db)
    .await?;
    let hosts = hosts
        .into_iter()
        .map(
            |(host, name, state, refusal, started, ended, stats, ff, covered_by, skip_reason)| {
                RunHostInfo {
                    host,
                    name,
                    state: enum_from(&state).unwrap_or(keel_protocol::HostPhase::Failed),
                    refusal,
                    started_at: started.map(ts),
                    ended_at: ended.map(ts),
                    stats: stats.and_then(|s| serde_json::from_value::<HostStats>(s).ok()),
                    first_failure: ff.and_then(|f| serde_json::from_value::<FirstFailure>(f).ok()),
                    covered_by,
                    skip_reason,
                }
            },
        )
        .collect();
    Ok(Some(Event::Run {
        run: row.info(),
        hosts,
    }))
}

/// The run's `RunInfo`, without its hosts (spec 068: a converge's view carries it).
///
/// # Errors
///
/// The database failed.
pub(crate) async fn run_info(app: &AppState, run: Uuid) -> Result<Option<RunInfo>, sqlx::Error> {
    let row: Option<RunRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select {RUN_COLUMNS} from runs r where r.id = $1"
    )))
    .bind(run)
    .fetch_optional(&app.db)
    .await?;
    Ok(row.map(RunRow::info))
}

async fn list_jobs(app: &AppState, binding: Uuid) -> Result<Vec<JobInfo>, sqlx::Error> {
    let rows: Vec<(Uuid, String, Value, Option<String>, String)> = sqlx::query_as(
        "select id, name, definition, blocked_reason, defined_at_commit from jobs \
         where binding_id = $1 and removed_at_commit is null order by name",
    )
    .bind(binding)
    .fetch_all(&app.db)
    .await?;
    let jobs: Vec<(Uuid, String, JobDefinition, Option<String>, String)> = rows
        .into_iter()
        .filter_map(|(id, name, def, blocked, at)| {
            Some((id, name, serde_json::from_value(def).ok()?, blocked, at))
        })
        .collect();
    // Spec 068: `choice` values as a run started now would see them, at the binding's head.
    let head: Option<String> =
        sqlx::query_scalar("select last_commit from repo_bindings where id = $1")
            .bind(binding)
            .fetch_optional(&app.db)
            .await?
            .flatten();
    let specs: Vec<BTreeMap<String, ParamSpec>> = jobs.iter().map(|j| j.2.params.clone()).collect();
    let needs_tree = specs.iter().any(|ps| ps.values().any(|p| p.from.is_some()));
    let views: Vec<Option<BTreeMap<String, ParamView>>> =
        with_tree(app, binding, head.filter(|_| needs_tree), move |tree| {
            specs
                .iter()
                .map(|ps| {
                    (!ps.is_empty()).then(|| {
                        ps.iter()
                            .map(|(n, p)| (n.clone(), param_view(p, tree)))
                            .collect()
                    })
                })
                .collect()
        })
        .await;
    Ok(jobs
        .into_iter()
        .zip(views)
        .map(|((id, name, d, blocked, at), params)| JobInfo {
            id,
            binding,
            name,
            playbook: d.playbook,
            profiles: d.profiles,
            inventory: d.inventory,
            limit: d.limit,
            paths: d.paths,
            credentials: d.credentials,
            blocked,
            defined_at_commit: at,
            params,
        })
        .collect())
}

// ---- policies --------------------------------------------------------------------------------

type PolicyRow = (Uuid, i32, Value, bool, i32, bool, i64);

const POLICY_COLUMNS: &str = "id, priority, match, requires_approval, approvals_needed, four_eyes, \
     extract(epoch from approval_ttl)::bigint";

fn policy_of((id, priority, m, requires, needed, four_eyes, ttl): PolicyRow) -> Policy {
    // A match that cannot be read must not loosen approval: it matches nothing it should not,
    // and requires approval.
    let (matcher, requires) = match serde_json::from_value::<PolicyMatch>(m) {
        Ok(m) => (m, requires),
        Err(_) => (PolicyMatch::default(), true),
    };
    Policy {
        id,
        priority,
        matcher,
        requires_approval: requires,
        approvals_needed: u16::try_from(needed).unwrap_or(u16::MAX),
        four_eyes,
        approval_ttl_secs: u32::try_from(ttl).unwrap_or(u32::MAX),
    }
}

pub(crate) async fn load_policies<'e, E>(db: E, workspace: Uuid) -> Result<Vec<Policy>, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    let rows: Vec<PolicyRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select {POLICY_COLUMNS} from approval_policies where workspace_id = $1 \
         order by priority, id"
    )))
    .bind(workspace)
    .fetch_all(db)
    .await?;
    Ok(rows.into_iter().map(policy_of).collect())
}

fn policy_info(workspace: Uuid, p: Policy) -> PolicyInfo {
    PolicyInfo {
        id: p.id,
        workspace,
        priority: p.priority,
        catch_all: p.is_catch_all(),
        job: p.matcher.job,
        inventory: p.matcher.inventory,
        limit: p.matcher.limit,
        requires_approval: p.requires_approval,
        approvals_needed: p.approvals_needed,
        four_eyes: p.four_eyes,
        approval_ttl_secs: p.approval_ttl_secs,
        check: p.matcher.check,
    }
}

async fn policies_event(app: &AppState, workspace: Uuid) -> Vec<Event> {
    match load_policies(&app.db, workspace).await {
        Ok(ps) => vec![Event::Policies {
            workspace,
            items: ps.into_iter().map(|p| policy_info(workspace, p)).collect(),
        }],
        Err(e) => db_failed(&e),
    }
}

/// A policy row with its workspace first.
type WorkspacePolicyRow = (Uuid, Uuid, i32, Value, bool, i32, bool, i64);

async fn policy_row(app: &AppState, id: Uuid) -> Result<Option<(Uuid, Policy)>, sqlx::Error> {
    let row: Option<WorkspacePolicyRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select workspace_id, {POLICY_COLUMNS} from approval_policies where id = $1"
    )))
    .bind(id)
    .fetch_optional(&app.db)
    .await?;
    Ok(row.map(|(ws, id, pr, m, ra, an, fe, ttl)| (ws, policy_of((id, pr, m, ra, an, fe, ttl)))))
}

fn policy_error(e: &policy::PolicyError) -> Vec<Event> {
    op_error(e.code(), &format!("{e}."))
}

async fn preview_policy_upsert(app: &AppState, req: &Request<'_>, spec: PolicySpec) -> Vec<Event> {
    const ACTION: &str = "preview_policy_upsert";
    let ws = spec.workspace;
    if let Err(d) = require(app, req, ACTION, Capability::Administer, ws).await {
        return d;
    }
    let existing = match spec.id {
        Some(id) => match policy_row(app, id).await {
            Ok(Some((pws, p))) if pws == ws => Some(p),
            Ok(_) => return not_found("policy"),
            Err(e) => return db_failed(&e),
        },
        None => None,
    };
    let p = Policy {
        id: spec.id.unwrap_or_else(Uuid::now_v7),
        priority: spec.priority,
        matcher: PolicyMatch {
            job: spec.job.map(|j| j.as_str().to_owned()),
            inventory: spec.inventory.map(|i| i.as_str().to_owned()),
            limit: spec.limit.map(|l| l.as_str().to_owned()),
            check: spec.check,
        },
        requires_approval: spec.requires_approval,
        approvals_needed: spec.approvals_needed,
        four_eyes: spec.four_eyes,
        approval_ttl_secs: spec.approval_ttl_secs,
    };
    if let Err(e) = policy::validate(&p, existing.as_ref()) {
        return policy_error(&e);
    }
    let summary = format!(
        "{} approval policy at priority {}: {}{}.",
        if existing.is_some() {
            "Change the"
        } else {
            "Add an"
        },
        p.priority,
        if p.requires_approval {
            format!(
                "requires {} approval(s){}",
                p.approvals_needed,
                if p.four_eyes { ", four eyes" } else { "" }
            )
        } else {
            "runs without approval".to_owned()
        },
        describe_match(&p.matcher),
    );
    let op = pending(move |app, caller| async move {
        if let Err(d) = recheck(&caller, ACTION, Capability::Administer, ws) {
            return d;
        }
        match upsert_policy(&app, &caller, ws, &p, existing.is_some()).await {
            Ok(None) => policies_event(&app, ws).await,
            Ok(Some(e)) => e,
            Err(e) => db_failed(&e),
        }
    });
    preview(
        app,
        req,
        Draft {
            action: ACTION.to_owned(),
            summary,
            affected: Vec::new(),
            step_up: true,
            scope: Scope::Workspace(ws),
        },
        op,
    )
}

fn describe_match(m: &PolicyMatch) -> String {
    let mut parts = Vec::new();
    if let Some(j) = &m.job {
        parts.push(format!("job {j}"));
    }
    if let Some(i) = &m.inventory {
        parts.push(format!("inventory {i}"));
    }
    if let Some(l) = &m.limit {
        parts.push(format!("limit {l}"));
    }
    if parts.is_empty() {
        ", for every run".to_owned()
    } else {
        format!(", for {}", parts.join(", "))
    }
}

/// Writes `p`; `Some(events)` is a refusal.
async fn upsert_policy(
    app: &AppState,
    caller: &Caller,
    ws: Uuid,
    p: &Policy,
    update: bool,
) -> Result<Option<Vec<Event>>, sqlx::Error> {
    let mut tx = app.db.begin().await?;
    let m = serde_json::to_value(&p.matcher).unwrap_or_else(|_| json!({}));
    let sql = if update {
        "update approval_policies set priority = $3, match = $4, requires_approval = $5, \
         approvals_needed = $6, four_eyes = $7, approval_ttl = make_interval(secs => $8) \
         where id = $1 and workspace_id = $2"
    } else {
        "insert into approval_policies (id, workspace_id, priority, match, requires_approval, \
         approvals_needed, four_eyes, approval_ttl) \
         values ($1, $2, $3, $4, $5, $6, $7, make_interval(secs => $8))"
    };
    let r = sqlx::query(sql)
        .bind(p.id)
        .bind(ws)
        .bind(p.priority)
        .bind(&m)
        .bind(p.requires_approval)
        .bind(i32::from(p.approvals_needed))
        .bind(p.four_eyes)
        .bind(f64::from(p.approval_ttl_secs))
        .execute(&mut *tx)
        .await;
    match r {
        Ok(_) => {}
        Err(e) if db_code(&e).as_deref() == Some("23505") => {
            return Ok(Some(op_error(
                "priority_taken",
                "Another policy already has that priority.",
            )));
        }
        Err(e) if db_code(&e).as_deref() == Some("23514") => {
            return Ok(Some(policy_error(&policy::PolicyError::CatchAllWeakened)));
        }
        Err(e) => return Err(e),
    }
    audit::record(
        &mut tx,
        Entry {
            actor: &caller.actor(),
            action: if update {
                "policy_updated"
            } else {
                "policy_created"
            },
            workspace: Some(WorkspaceId(ws)),
            target: json!({ "policy": p.id }),
            decision: Decision::Allowed,
            reason: None,
            context: json!({
                "priority": p.priority,
                "match": m,
                "requires_approval": p.requires_approval,
                "approvals_needed": p.approvals_needed,
                "four_eyes": p.four_eyes,
                "approval_ttl_secs": p.approval_ttl_secs,
            }),
        },
    )
    .await?;
    tx.commit().await?;
    Ok(None)
}

fn db_code(e: &sqlx::Error) -> Option<String> {
    e.as_database_error()
        .and_then(|d| d.code())
        .map(|c| c.into_owned())
}

async fn preview_policy_remove(app: &AppState, req: &Request<'_>, id: Uuid) -> Vec<Event> {
    const ACTION: &str = "preview_policy_remove";
    let (ws, p) = match policy_row(app, id).await {
        Ok(Some(r)) => r,
        Ok(None) => return not_found("policy"),
        Err(e) => return db_failed(&e),
    };
    if let Err(d) = require(app, req, ACTION, Capability::Administer, ws).await {
        return d;
    }
    if let Err(e) = policy::check_remove(&p) {
        return policy_error(&e);
    }
    let summary = format!(
        "Remove the approval policy at priority {}{}.",
        p.priority,
        describe_match(&p.matcher)
    );
    let op = pending(move |app, caller| async move {
        if let Err(d) = recheck(&caller, ACTION, Capability::Administer, ws) {
            return d;
        }
        let result: Result<(), sqlx::Error> = async {
            let mut tx = app.db.begin().await?;
            sqlx::query("delete from approval_policies where id = $1 and workspace_id = $2")
                .bind(id)
                .bind(ws)
                .execute(&mut *tx)
                .await?;
            audit::record(
                &mut tx,
                Entry {
                    actor: &caller.actor(),
                    action: "policy_removed",
                    workspace: Some(WorkspaceId(ws)),
                    target: json!({ "policy": id }),
                    decision: Decision::Allowed,
                    reason: None,
                    context: json!({ "priority": p.priority }),
                },
            )
            .await?;
            tx.commit().await
        }
        .await;
        match result {
            Ok(()) => policies_event(&app, ws).await,
            Err(e) if db_code(&e).as_deref() == Some("23514") => {
                policy_error(&policy::PolicyError::CatchAllPermanent)
            }
            Err(e) => db_failed(&e),
        }
    });
    preview(
        app,
        req,
        Draft {
            action: ACTION.to_owned(),
            summary,
            affected: Vec::new(),
            step_up: true,
            scope: Scope::Workspace(ws),
        },
        op,
    )
}
