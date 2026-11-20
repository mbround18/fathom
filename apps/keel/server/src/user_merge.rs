//! Merging one user into another (spec 069 US2): `PreviewUserMerge`, owners only.
//!
//! The owner merges B (`merge`) into A (`keep`): B's live sign-in methods, passkeys (renamed on
//! a clash), team memberships, API tokens and signing keys move to A, A takes the higher role,
//! and B is marked merged, disabled and signed out, all in one audited transaction.
//! [`keel_core::identity_merge`] decides; this module loads both sides, and confirm re-plans
//! under row locks and refuses (`changed_since_preview`) when the plan's fingerprint moved.

use std::collections::BTreeMap;

use keel_core::identity_merge::{MergePasskey, MergePlan, MergeSide, plan_merge};
use keel_protocol::Event;
use serde_json::{Value, json};
use sqlx::PgConnection;
use tracing::Instrument;
use uuid::Uuid;
use web_auth::session::EndReason;

use crate::dispatch::Request;
use crate::governance::{bump, decode, draft, internal, origin, pending, preview, users};
use crate::identities::refuse;
use crate::identity::Caller;
use crate::preview::Scope;
use crate::serve::AppState;

const CMD: &str = "preview_user_merge";
const ACTION: &str = "user_merge";

/// One side of the merge as loaded, with the names the preview shows.
struct Loaded {
    side: MergeSide,
    /// `(identity, "provider account")`.
    identity_labels: BTreeMap<Uuid, String>,
    team_names: BTreeMap<Uuid, String>,
    token_names: BTreeMap<Uuid, String>,
    signer_labels: BTreeMap<Uuid, String>,
    role_source: String,
    idp_role: Option<String>,
}

type UserRow = (String, String, bool, Option<Uuid>, String, Option<String>);

async fn load(conn: &mut PgConnection, id: Uuid) -> Result<Option<Loaded>, sqlx::Error> {
    let row: Option<UserRow> = sqlx::query_as(
        "select display_name, instance_role, disabled_at is not null, merged_into, role_source, \
         idp_role from users where id = $1",
    )
    .bind(id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((display_name, role, disabled, merged_into, role_source, idp_role)) = row else {
        return Ok(None);
    };
    let identities: Vec<(Uuid, String, String)> = sqlx::query_as(
        "select id, provider, account_name from user_identities \
         where user_id = $1 and removed_at is null order by linked_at, id",
    )
    .bind(id)
    .fetch_all(&mut *conn)
    .await?;
    let passkeys: Vec<(String, String)> =
        sqlx::query_as("select id, name from passkeys where user_id = $1 order by name, id")
            .bind(id)
            .fetch_all(&mut *conn)
            .await?;
    let teams: Vec<(Uuid, String)> = sqlx::query_as(
        "select t.id, t.name from team_members m join teams t on t.id = m.team_id \
         where m.user_id = $1 order by t.name, t.id",
    )
    .bind(id)
    .fetch_all(&mut *conn)
    .await?;
    let tokens: Vec<(Uuid, String)> = sqlx::query_as(
        "select id, name from api_tokens where owner_user_id = $1 and revoked_at is null \
         order by name, id",
    )
    .bind(id)
    .fetch_all(&mut *conn)
    .await?;
    let signers: Vec<(Uuid, String)> = sqlx::query_as(
        "select id, coalesce(label, '') from trusted_signers \
         where user_id = $1 and removed_at is null order by label, id",
    )
    .bind(id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(Some(Loaded {
        side: MergeSide {
            id,
            display_name,
            role: decode(&role)?,
            disabled,
            merged_into,
            identities: identities.iter().map(|i| i.0).collect(),
            passkeys: passkeys
                .into_iter()
                .map(|(id, name)| MergePasskey { id, name })
                .collect(),
            teams: teams.iter().map(|t| t.0).collect(),
            api_tokens: tokens.iter().map(|t| t.0).collect(),
            signing_keys: signers.iter().map(|s| s.0).collect(),
        },
        identity_labels: identities
            .into_iter()
            .map(|(id, p, a)| (id, format!("{p} {a}")))
            .collect(),
        team_names: teams.into_iter().collect(),
        token_names: tokens.into_iter().collect(),
        signer_labels: signers.into_iter().collect(),
        role_source,
        idp_role,
    }))
}

async fn active_owners(conn: &mut PgConnection) -> Result<usize, sqlx::Error> {
    let n: i64 = sqlx::query_scalar(
        "select count(*) from users \
         where instance_role = 'owner' and disabled_at is null and merged_into is null",
    )
    .fetch_one(conn)
    .await?;
    Ok(usize::try_from(n).unwrap_or(0))
}

fn list(items: impl IntoIterator<Item = String>) -> String {
    let v: Vec<String> = items.into_iter().collect();
    if v.is_empty() {
        "none".to_owned()
    } else {
        v.join(", ")
    }
}

fn summary(a: &Loaded, b: &Loaded, plan: &MergePlan) -> String {
    let (an, bn) = (&a.side.display_name, &b.side.display_name);
    let identities = list(
        plan.identities
            .iter()
            .filter_map(|i| b.identity_labels.get(i).cloned()),
    );
    let passkeys = list(plan.passkeys.iter().map(|p| match &p.renamed_to {
        Some(to) => format!("{} (renamed \"{to}\")", p.name),
        None => p.name.clone(),
    }));
    let added = list(
        plan.teams_added
            .iter()
            .filter_map(|t| b.team_names.get(t).cloned()),
    );
    let shared = list(
        plan.teams_shared
            .iter()
            .filter_map(|t| b.team_names.get(t).cloned()),
    );
    let tokens = list(
        plan.api_tokens
            .iter()
            .filter_map(|t| b.token_names.get(t).cloned()),
    );
    let signers = list(
        plan.signing_keys
            .iter()
            .filter_map(|s| b.signer_labels.get(s).cloned()),
    );
    format!(
        "Merge {bn} into {an}. Moving to {an}: sign-in methods {identities}; passkeys \
         {passkeys}; teams {added} (already shared: {shared}); API tokens {tokens}; signing \
         keys {signers}. {an}'s role becomes {after} ({an} {kr}, {bn} {mr}). {bn} is disabled, \
         signed out everywhere and shown as merged into {an} in history.",
        after = plan.role_after.as_str(),
        kr = plan.keep_role_before.as_str(),
        mr = plan.merge_role_before.as_str(),
    )
}

fn target(plan: &MergePlan, sessions_ended: usize) -> Value {
    json!({
        "keep": plan.keep,
        "merge": plan.merge,
        "identities": plan.identities,
        "passkeys": plan.passkeys.iter().map(|p| json!({
            "id": p.id, "name": p.name, "renamed_to": p.renamed_to,
        })).collect::<Vec<_>>(),
        "teams_added": plan.teams_added,
        "teams_dropped_duplicate": plan.teams_shared,
        "tokens": plan.api_tokens,
        "signing_keys": plan.signing_keys,
        "role_before": {
            "keep": plan.keep_role_before.as_str(),
            "merge": plan.merge_role_before.as_str(),
        },
        "role_after": plan.role_after.as_str(),
        "sessions_ended": sessions_ended,
    })
}

fn owner_check(c: &Caller) -> Result<(), &'static str> {
    if c.token.is_some() {
        return Err("token_scope");
    }
    if c.user.instance_role != keel_core::InstanceRole::Owner {
        return Err("owner_only");
    }
    Ok(())
}

/// `PreviewUserMerge { keep, merge }`.
pub async fn handle(app: &AppState, req: &Request<'_>, keep: Uuid, merge: Uuid) -> Vec<Event> {
    let span = tracing::info_span!("identity.merge", %keep, %merge);
    preview_merge(app, req, keep, merge).instrument(span).await
}

async fn preview_merge(app: &AppState, req: &Request<'_>, keep: Uuid, merge: Uuid) -> Vec<Event> {
    let o = origin(req);
    let actor = req.caller.actor();
    let pair = json!({ "keep": keep, "merge": merge });
    if let Err(code) = owner_check(req.caller) {
        return refuse(app, &actor, CMD, ACTION, code, pair, o.context).await;
    }
    let loaded = async {
        let mut conn = app.db.acquire().await?;
        let a = load(&mut conn, keep).await?;
        let b = load(&mut conn, merge).await?;
        let owners = active_owners(&mut conn).await?;
        Ok::<_, sqlx::Error>((a, b, owners))
    }
    .await;
    let (a, b, owners) = match loaded {
        Ok((Some(a), Some(b), n)) => (a, b, n),
        Ok(_) => return refuse(app, &actor, CMD, ACTION, "not_found", pair, o.context).await,
        Err(e) => {
            tracing::error!(error = %e, "merge preview read failed");
            return vec![internal()];
        }
    };
    let plan = match plan_merge(&a.side, &b.side, owners) {
        Ok(p) => p,
        Err(r) => return refuse(app, &actor, CMD, ACTION, r.code(), pair, o.context).await,
    };
    let fingerprint = plan.fingerprint();
    let text = summary(&a, &b, &plan);
    let affected = vec![a.side.display_name.clone(), b.side.display_name.clone()];
    let op = pending(move |app, caller| {
        let span = tracing::info_span!("identity.merge", %keep, %merge);
        async move { confirm(&app, &caller, keep, merge, &fingerprint, &o).await }.instrument(span)
    });
    preview(
        app,
        req,
        draft(ACTION, text, affected, true, Scope::Instance),
        op,
    )
}

enum Outcome {
    Done {
        sessions: Vec<String>,
        bumped: Vec<Uuid>,
    },
    Refused(&'static str),
}

async fn confirm(
    app: &AppState,
    caller: &Caller,
    keep: Uuid,
    merge: Uuid,
    fingerprint: &str,
    o: &crate::governance::Origin,
) -> Vec<Event> {
    let actor = caller.actor();
    let pair = json!({ "keep": keep, "merge": merge });
    if let Err(code) = owner_check(caller) {
        return refuse(app, &actor, ACTION, ACTION, code, pair, o.context.clone()).await;
    }
    let outcome = apply(app, caller, keep, merge, fingerprint, o).await;
    match outcome {
        Ok(Outcome::Done { sessions, bumped }) => {
            for s in &sessions {
                app.auth.sessions.end(s, EndReason::Revoked);
                app.previews.forget_session(s);
            }
            for u in bumped {
                app.epoch_changed(u);
            }
            users(app).await
        }
        Ok(Outcome::Refused(code)) => {
            refuse(app, &actor, ACTION, ACTION, code, pair, o.context.clone()).await
        }
        Err(e) => {
            tracing::error!(error = %e, "user merge failed");
            vec![internal()]
        }
    }
}

async fn apply(
    app: &AppState,
    caller: &Caller,
    keep: Uuid,
    merge: Uuid,
    fingerprint: &str,
    o: &crate::governance::Origin,
) -> Result<Outcome, sqlx::Error> {
    let mut tx = app.db.begin().await?;
    // Both sides and every active owner, in one order, so concurrent merges cannot deadlock.
    sqlx::query(
        "select id from users where id = $1 or id = $2 \
         or (instance_role = 'owner' and disabled_at is null and merged_into is null) \
         order by id for update",
    )
    .bind(keep)
    .bind(merge)
    .fetch_all(&mut *tx)
    .await?;
    let (Some(a), Some(b)) = (load(&mut tx, keep).await?, load(&mut tx, merge).await?) else {
        return Ok(Outcome::Refused("not_found"));
    };
    let owners = active_owners(&mut tx).await?;
    let plan = match plan_merge(&a.side, &b.side, owners) {
        Ok(p) => p,
        Err(r) => return Ok(Outcome::Refused(r.code())),
    };
    if plan.fingerprint() != fingerprint {
        return Ok(Outcome::Refused("changed_since_preview"));
    }

    sqlx::query(
        "update user_identities set user_id = $1, linked_via = 'merge' \
         where user_id = $2 and removed_at is null",
    )
    .bind(keep)
    .bind(merge)
    .execute(&mut *tx)
    .await?;
    for p in &plan.passkeys {
        if let Some(to) = &p.renamed_to {
            sqlx::query("update passkeys set name = $2 where id = $1")
                .bind(&p.id)
                .bind(to)
                .execute(&mut *tx)
                .await?;
        }
    }
    sqlx::query("update passkeys set user_id = $1 where user_id = $2")
        .bind(keep)
        .bind(merge)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "insert into team_members (team_id, user_id, origin) \
         select team_id, $1, origin from team_members where user_id = $2 \
         on conflict do nothing",
    )
    .bind(keep)
    .bind(merge)
    .execute(&mut *tx)
    .await?;
    sqlx::query("delete from team_members where user_id = $1")
        .bind(merge)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "update api_tokens set owner_user_id = $1 where owner_user_id = $2 and revoked_at is null",
    )
    .bind(keep)
    .bind(merge)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "update trusted_signers set user_id = $1 where user_id = $2 and removed_at is null",
    )
    .bind(keep)
    .bind(merge)
    .execute(&mut *tx)
    .await?;

    // A takes the higher role; an IdP-managed role stays managed (A's source wins if both are).
    let role_changed = plan.role_after != plan.keep_role_before;
    let (source, idp_role) = if a.role_source == "idp" || b.role_source != "idp" {
        (a.role_source.clone(), a.idp_role.clone())
    } else {
        (b.role_source.clone(), b.idp_role.clone())
    };
    sqlx::query(
        "update users set instance_role = $2, role_source = $3, idp_role = $4 where id = $1",
    )
    .bind(keep)
    .bind(plan.role_after.as_str())
    .bind(&source)
    .bind(&idp_role)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "update users set merged_into = $1, merged_at = now(), \
         disabled_at = coalesce(disabled_at, now()) where id = $2",
    )
    .bind(keep)
    .bind(merge)
    .execute(&mut *tx)
    .await?;
    let mut bumped = vec![merge];
    if role_changed {
        bumped.push(keep);
    }
    bump(&mut tx, &bumped, caller, o.session.as_deref()).await?;
    let sessions: Vec<String> =
        sqlx::query_scalar("delete from sessions where user_id = $1 returning id")
            .bind(merge)
            .fetch_all(&mut *tx)
            .await?;
    crate::governance::record(
        &mut tx,
        caller,
        ACTION,
        None,
        target(&plan, sessions.len()),
        &o.context,
    )
    .await?;
    tx.commit().await?;
    Ok(Outcome::Done { sessions, bumped })
}
