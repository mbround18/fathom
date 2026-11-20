//! Bulk accept of join requests, and the `groups:` suggestions for hosts that do not exist yet
//! (spec 070 US1, contracts/join.md).
//!
//! A bulk accept is many single accepts in one transaction: every row goes through
//! [`crate::join::accept_in_tx`], so each host is made exactly as a single accept makes it and
//! gets its own `join_accepted` entry (with `batch`), and the batch gets one
//! `join_batch_accepted`. The preview checks every row; the confirm checks them again under the
//! join lock. A failing row stops the batch unless the operator chose to skip failing rows.

use std::collections::BTreeSet;

use keel_core::WorkspaceId;
use keel_core::authz::Capability;
use keel_core::join::{BatchRow, check_batch};
use keel_protocol::{
    Cmd, Event, JoinBatchProblem, JoinBatchRow, JoinBatchSkip, JoinProfileSuggestion,
    JoinRowProblem, MAX_BATCH,
};
use serde_json::json;
use sqlx::PgConnection;
use tracing::Instrument;
use uuid::Uuid;

use crate::audit::{self, Decision, Entry};
use crate::bindings::{db_failed, enum_str, internal, op_error, require};
use crate::dispatch::Request;
use crate::hosts::{pending, preview, recheck};
use crate::identity::Caller;
use crate::join::{self, Accept, REQUEST_COLUMNS, RequestRow};
use crate::preview::{Draft, Scope};
use crate::serve::AppState;

/// Routes the spec 070 US1 commands.
pub(crate) async fn handle(app: &AppState, req: &Request<'_>, cmd: Cmd) -> Vec<Event> {
    match cmd {
        Cmd::PreviewJoinAcceptBatch {
            workspace,
            rows,
            auto_converge,
            skip_failing,
        } => {
            preview_batch(
                app,
                req,
                workspace,
                rows,
                auto_converge.unwrap_or(true),
                skip_failing,
            )
            .await
        }
        Cmd::SuggestJoinProfiles { workspace, names } => {
            let names: Vec<String> = names.iter().map(|n| n.as_str().to_owned()).collect();
            suggest(app, req, workspace, names).await
        }
        _ => internal(),
    }
}

// ---- suggestions -----------------------------------------------------------------------------

async fn suggest(app: &AppState, req: &Request<'_>, ws: Uuid, names: Vec<String>) -> Vec<Event> {
    if let Err(d) = require(app, req, "suggest_join_profiles", Capability::Operate, ws).await {
        return d;
    }
    if names.is_empty() || names.len() > MAX_BATCH {
        return too_large();
    }
    match join::group_profiles(app, ws, &names).await {
        Ok(groups) => {
            let mut seen = BTreeSet::new();
            let suggestions = names
                .into_iter()
                .filter(|n| seen.insert(n.clone()))
                .filter_map(|name| {
                    let profiles = groups.get(&name)?.clone();
                    Some(JoinProfileSuggestion { name, profiles })
                })
                .collect();
            vec![Event::JoinProfileSuggestions { suggestions }]
        }
        Err(e) => db_failed(&e),
    }
}

fn too_large() -> Vec<Event> {
    op_error(
        "batch_too_large",
        &format!("A bulk accept takes 1 to {MAX_BATCH} requests."),
    )
}

// ---- bulk accept -----------------------------------------------------------------------------

/// One row as the operator left it.
#[derive(Clone)]
struct Row {
    request: Uuid,
    name: String,
    profiles: Vec<String>,
}

/// What the checks found for one row: its problem, and its key and source for the preview.
struct Checked {
    problem: Option<JoinRowProblem>,
    fingerprint: String,
    source: String,
}

/// Checks every row against the workspace as it is now. In order: the request exists in `ws`
/// (`not_found`), is pending and named once (`not_pending`), its key belongs to no host
/// (`key_known`), then the pure checks of [`check_batch`] (`name_taken`, `name_repeated`,
/// `profile_not_allowed`). Any host, revoked or not, holds its name.
async fn check_rows(
    conn: &mut PgConnection,
    ws: Uuid,
    rows: &[Row],
) -> Result<Vec<Checked>, sqlx::Error> {
    join::expire_stale(conn, ws).await?;
    let ids: Vec<Uuid> = rows.iter().map(|r| r.request).collect();
    type Fact = (Uuid, String, Vec<String>, String, String, bool);
    let facts: Vec<Fact> = sqlx::query_as(
        "select j.id, j.state, j.allowed_profiles, j.ssh_key_fingerprint, j.source_addr, \
         exists (select 1 from hosts h where h.ssh_key_fingerprint = j.ssh_key_fingerprint) \
         from join_requests j where j.workspace_id = $1 and j.id = any($2)",
    )
    .bind(ws)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await?;
    let taken: Vec<(String,)> =
        sqlx::query_as("select inventory_name from hosts where workspace_id = $1")
            .bind(ws)
            .fetch_all(&mut *conn)
            .await?;
    let taken: BTreeSet<String> = taken.into_iter().map(|r| r.0).collect();
    let fact = |id: Uuid| facts.iter().find(|f| f.0 == id);
    let pure = check_batch(
        &rows
            .iter()
            .map(|r| BatchRow {
                name: r.name.clone(),
                profiles: r.profiles.clone(),
                allowed: fact(r.request).map(|f| f.2.clone()).unwrap_or_default(),
            })
            .collect::<Vec<_>>(),
        &taken,
    );
    let mut seen = BTreeSet::new();
    Ok(rows
        .iter()
        .zip(pure)
        .map(|(r, pure)| {
            let Some((_, state, _, fp, source, known)) = fact(r.request) else {
                return Checked {
                    problem: Some(JoinRowProblem::NotFound),
                    fingerprint: String::new(),
                    source: String::new(),
                };
            };
            let problem = if state != "pending" || !seen.insert(r.request) {
                Some(JoinRowProblem::NotPending)
            } else if *known {
                Some(JoinRowProblem::KeyKnown)
            } else {
                pure.map(JoinRowProblem::from)
            };
            Checked {
                problem,
                fingerprint: fp.clone(),
                source: source.clone(),
            }
        })
        .collect())
}

/// The whole batch's profiles exist in the workspace, and the System workspace allows them.
async fn check_profiles(app: &AppState, ws: Uuid, rows: &[Row]) -> Result<(), Vec<Event>> {
    let all: Vec<String> = rows
        .iter()
        .flat_map(|r| r.profiles.iter().cloned())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let mut conn = app.db.acquire().await.map_err(|e| db_failed(&e))?;
    if let Some(p) = crate::system::disallowed_profile(&mut conn, ws, &all)
        .await
        .map_err(|e| db_failed(&e))?
    {
        return Err(op_error(
            "profile_not_allowed",
            &format!("The System workspace does not allow the profile {p}."),
        ));
    }
    let found: Vec<(String,)> =
        sqlx::query_as("select name from profiles where workspace_id = $1 and name = any($2)")
            .bind(ws)
            .bind(&all)
            .fetch_all(&mut *conn)
            .await
            .map_err(|e| db_failed(&e))?;
    let found: BTreeSet<String> = found.into_iter().map(|r| r.0).collect();
    if let Some(missing) = all.iter().find(|p| !found.contains(*p)) {
        return Err(op_error(
            "unknown_profile",
            &format!("The workspace has no profile {missing}."),
        ));
    }
    Ok(())
}

fn problems(rows: &[Row], checked: &[Checked]) -> Vec<JoinBatchProblem> {
    rows.iter()
        .zip(checked)
        .filter_map(|(r, c)| {
            Some(JoinBatchProblem {
                request: r.request,
                inventory_name: r.name.clone(),
                problem: c.problem?,
            })
        })
        .collect()
}

fn listed(profiles: &[String]) -> String {
    if profiles.is_empty() {
        "(none)".to_owned()
    } else {
        profiles.join(", ")
    }
}

async fn preview_batch(
    app: &AppState,
    req: &Request<'_>,
    ws: Uuid,
    rows: Vec<JoinBatchRow>,
    auto_converge: bool,
    skip_failing: bool,
) -> Vec<Event> {
    const ACTION: &str = "preview_join_accept_batch";
    if let Err(d) = require(app, req, ACTION, Capability::Operate, ws).await {
        return d;
    }
    if rows.is_empty() || rows.len() > MAX_BATCH {
        return too_large();
    }
    if app.ssh.get().is_none() {
        return op_error(
            "ssh_ca_unavailable",
            "The SSH certificate authorities are not loaded.",
        );
    }
    let rows: Vec<Row> = rows
        .into_iter()
        .map(|r| Row {
            request: r.request,
            name: r.inventory_name.as_str().to_owned(),
            profiles: r.profiles.0.iter().map(|p| p.as_str().to_owned()).collect(),
        })
        .collect();
    if let Err(e) = check_profiles(app, ws, &rows).await {
        return e;
    }
    let checked = match app.db.acquire().await {
        Ok(mut conn) => match check_rows(&mut conn, ws, &rows).await {
            Ok(c) => c,
            Err(e) => return db_failed(&e),
        },
        Err(e) => return db_failed(&e),
    };
    let bad = problems(&rows, &checked);
    if (!bad.is_empty() && !skip_failing) || bad.len() == rows.len() {
        return vec![Event::JoinBatchProblems { rows: bad }];
    }
    let mut affected = Vec::with_capacity(rows.len());
    for (r, c) in rows.iter().zip(&checked) {
        affected.push(match c.problem {
            None => format!(
                "{}: key {}, profiles {}, from {}",
                r.name,
                c.fingerprint,
                listed(&r.profiles),
                c.source
            ),
            Some(p) => format!("skip {}: {}", r.name, enum_str(&p)),
        });
    }
    let accepting = rows.len() - bad.len();
    let mut summary = format!(
        "Accept {accepting} join request{}, creating {} host{}. Their runners get certificates \
         the next time they ask.",
        if accepting == 1 { "" } else { "s" },
        if accepting == 1 { "its" } else { "their" },
        if accepting == 1 { "" } else { "s" },
    );
    if !bad.is_empty() {
        summary.push_str(&format!(" {} failing row(s) are skipped.", bad.len()));
    }
    if auto_converge && app.cfg.converge {
        summary.push_str(" Keel then converges each host to its profiles.");
    }
    let op = pending(move |app, caller| async move {
        if let Err(d) = recheck(&caller, ACTION, Capability::Operate, ws) {
            return d;
        }
        if let Err(e) = check_profiles(&app, ws, &rows).await {
            return e;
        }
        confirm(&app, &caller, ws, rows, auto_converge, skip_failing).await
    });
    preview(
        app,
        req,
        Draft {
            action: ACTION.to_owned(),
            summary,
            affected,
            step_up: true,
            scope: Scope::Workspace(ws),
        },
        op,
    )
}

/// What the confirm's transaction did.
enum Outcome {
    Accepted {
        rows: Vec<RequestRow>,
        hosts: Vec<Uuid>,
        skipped: Vec<JoinBatchSkip>,
    },
    Problems(Vec<JoinBatchProblem>),
}

async fn confirm(
    app: &AppState,
    caller: &Caller,
    ws: Uuid,
    rows: Vec<Row>,
    auto_converge: bool,
    skip_failing: bool,
) -> Vec<Event> {
    let span = tracing::info_span!(
        "join.batch_accept",
        rows = rows.len(),
        accepted = tracing::field::Empty,
        skipped = tracing::field::Empty,
    );
    let batch = Uuid::now_v7();
    let result: Result<Outcome, sqlx::Error> = async {
        let mut tx = app.db.begin().await?;
        join::lock(&mut tx).await?;
        let checked = check_rows(&mut tx, ws, &rows).await?;
        let bad = problems(&rows, &checked);
        if (!bad.is_empty() && !skip_failing) || bad.len() == rows.len() {
            return Ok(Outcome::Problems(bad));
        }
        let mut accepted = Vec::new();
        let mut hosts = Vec::new();
        let mut skipped: Vec<JoinBatchSkip> = bad
            .iter()
            .map(|p| JoinBatchSkip {
                request: p.request,
                problem: p.problem,
            })
            .collect();
        for (r, c) in rows.iter().zip(&checked) {
            if c.problem.is_some() {
                continue;
            }
            let a = Accept {
                name: &r.name,
                profiles: &r.profiles,
                auto_converge,
                batch: Some(batch),
            };
            match join::accept_in_tx(&mut tx, caller, ws, r.request, &a).await? {
                Some(host) => {
                    accepted.push(r.request);
                    hosts.push(host);
                }
                // Locked and checked above; kept as a skip should it ever happen.
                None => skipped.push(JoinBatchSkip {
                    request: r.request,
                    problem: JoinRowProblem::NotPending,
                }),
            }
        }
        audit::record(
            &mut tx,
            Entry {
                actor: &caller.actor(),
                action: "join_batch_accepted",
                workspace: Some(WorkspaceId(ws)),
                target: json!({ "workspace": ws }),
                decision: Decision::Allowed,
                reason: None,
                context: json!({
                    "batch": batch,
                    "requests": rows.iter().map(|r| r.request).collect::<Vec<_>>(),
                    "accepted": accepted,
                    "skipped": skipped
                        .iter()
                        .map(|s| json!({ "request": s.request, "reason": enum_str(&s.problem) }))
                        .collect::<Vec<_>>(),
                    "auto_converge": auto_converge,
                }),
            },
        )
        .await?;
        let found: Vec<RequestRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "select {REQUEST_COLUMNS} from join_requests j join join_tokens t on t.jti = j.jti \
             where j.id = any($1)"
        )))
        .bind(&accepted)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        // In the order the operator gave.
        let mut found: Vec<Option<RequestRow>> = found.into_iter().map(Some).collect();
        let rows = accepted
            .iter()
            .filter_map(|id| {
                found
                    .iter_mut()
                    .find(|r| r.as_ref().is_some_and(|r| r.id() == *id))?
                    .take()
            })
            .collect();
        Ok(Outcome::Accepted {
            rows,
            hosts,
            skipped,
        })
    }
    .instrument(span.clone())
    .await;
    match result {
        Ok(Outcome::Problems(rows)) => {
            span.record("accepted", 0);
            span.record("skipped", 0);
            vec![Event::JoinBatchProblems { rows }]
        }
        Ok(Outcome::Accepted {
            rows,
            hosts,
            skipped,
        }) => {
            span.record("accepted", hosts.len());
            span.record("skipped", skipped.len());
            // Spec 068: converge each accepted host once the batch committed. A failure is
            // logged and leaves it accepted.
            if auto_converge {
                for host in &hosts {
                    if let Err(err) = crate::converge::on_enrolled(app, *host).await {
                        tracing::error!(%host, error = %err, "converge on bulk accept failed");
                    }
                }
            }
            let accepted = join::infos(app, ws, rows).await;
            for request in &accepted {
                app.repos.push(
                    ws,
                    Event::JoinRequestDecided {
                        request: request.clone(),
                    },
                );
            }
            vec![Event::JoinBatchAccepted {
                batch,
                accepted,
                skipped,
            }]
        }
        Err(e) => db_failed(&e),
    }
}
