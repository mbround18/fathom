//! A person's sign-in methods (spec 069): listing them, linking another provider account
//! (`PreviewIdentityLink`, `GET /auth/link/{ticket}` and the callback's link branch) and
//! removing one (`PreviewIdentityRemove`).
//!
//! - Methods are the caller's own: every command acts on `caller.user`, sessions only.
//! - There is no per-user socket push yet, so `Identities` goes back as the reply to the
//!   command that changed them; other sockets re-read with `ListIdentities`.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::{IntoResponse, Redirect, Response};
use keel_protocol::{Event, IdentityInfo, Provider};
use serde_json::{Value, json};
use sqlx::PgConnection;
use time::OffsetDateTime;
use tracing::Instrument;
use uuid::Uuid;
use web_auth::session::{EndReason, Identity};

use crate::audit::{self, Actor, Decision, Entry};
use crate::dispatch::Request;
use crate::governance::{Origin, draft, internal, origin, pending, preview, ts};
use crate::preview::Scope;
use crate::serve::AppState;

const LINK: &str = "identity_link";
const LINK_CMD: &str = "preview_identity_link";
const REMOVE: &str = "identity_remove";
const REMOVE_CMD: &str = "preview_identity_remove";
/// How long a link ticket lasts.
const LINK_TTL: time::Duration = time::Duration::minutes(10);

type IdentityRow = (
    Uuid,
    String,
    String,
    Option<String>,
    OffsetDateTime,
    Option<OffsetDateTime>,
    bool,
);

/// The live sign-in methods of `user`, marking the one `session` came through. A session from
/// before migration 0023 has no `identity_id`; it belongs to the backfilled identity (R3).
///
/// # Errors
///
/// A database error.
pub async fn of_user(
    app: &AppState,
    user: Uuid,
    session: Option<&str>,
) -> Result<Vec<IdentityInfo>, sqlx::Error> {
    let rows: Vec<IdentityRow> = sqlx::query_as(
        "select i.id, i.provider, i.account_name, i.email, i.linked_at, i.last_used_at, \
           coalesce(s.id is not null and (s.identity_id = i.id \
             or (s.identity_id is null and i.linked_via = 'backfill')), false) \
         from user_identities i \
         left join sessions s on s.id = $2 and s.user_id = i.user_id \
         where i.user_id = $1 and i.removed_at is null \
         order by i.linked_at, i.id",
    )
    .bind(user)
    .bind(session)
    .fetch_all(&app.db)
    .await?;
    let mapping = app.cfg.role_mapping.is_some();
    Ok(rows
        .into_iter()
        .filter_map(
            |(id, provider, account_name, email, linked, used, current)| {
                let provider = provider.parse::<Provider>().ok()?;
                Some(IdentityInfo {
                    id,
                    provider,
                    account_name,
                    email,
                    linked_at: ts(linked),
                    last_used_at: used.map(ts),
                    sets_role: mapping && provider == Provider::Oidc,
                    current,
                })
            },
        )
        .collect())
}

/// `Identities` for the caller's session.
pub async fn reply(app: &AppState, user: Uuid, session: Option<&str>) -> Vec<Event> {
    match of_user(app, user, session).await {
        Ok(items) => vec![Event::Identities { items }],
        Err(e) => {
            tracing::error!(error = %e, "list identities failed");
            vec![internal()]
        }
    }
}

/// `ListIdentities`: the caller's own live methods.
pub async fn list(app: &AppState, req: &Request<'_>) -> Vec<Event> {
    reply(app, req.caller.user.id, req.session).await
}

/// Audits a refusal as `audit_action` (denied, with `target`) in its own transaction and
/// replies `Denied` naming `cmd` (the preview command, or the action at confirm time).
pub(crate) async fn refuse(
    app: &AppState,
    actor: &Actor,
    cmd: &str,
    audit_action: &str,
    reason: &str,
    target: Value,
    context: Value,
) -> Vec<Event> {
    let result = async {
        let mut tx = app.db.begin().await?;
        audit::record(
            &mut tx,
            Entry {
                actor,
                action: audit_action,
                workspace: None,
                target,
                decision: Decision::Denied,
                reason: Some(reason),
                context,
            },
        )
        .await?;
        tx.commit().await
    }
    .await;
    if let Err(e) = result {
        tracing::error!(error = %e, "audit write failed");
    }
    vec![Event::Denied {
        action: cmd.to_owned(),
        reason: reason.to_owned(),
    }]
}

fn provider_id(p: Provider) -> &'static str {
    match p {
        Provider::Github => "github",
        Provider::Discord => "discord",
        Provider::Oidc => "oidc",
    }
}

/// Whether a `required` role mapping refuses linking `provider` (only OIDC sign-ins count).
fn mapping_refuses(app: &AppState, provider: &str) -> bool {
    provider != "oidc" && app.cfg.role_mapping.as_ref().is_some_and(|m| m.required)
}

/// The audit actor for `user`, or the system when the user cannot be read.
async fn user_actor(conn: &mut PgConnection, user: Uuid) -> Actor {
    let row: Result<Option<(String, String, String)>, sqlx::Error> =
        sqlx::query_as("select issuer, subject, display_name from users where id = $1")
            .bind(user)
            .fetch_optional(conn)
            .await;
    match row {
        Ok(Some((issuer, subject, display_name))) => Actor::User {
            id: user,
            issuer,
            subject,
            display_name,
        },
        _ => Actor::System,
    }
}

// ---- link (US3) -----------------------------------------------------------------------------

/// Why `caller` may not start a link to `provider` right now.
async fn link_refusal(
    app: &AppState,
    user: Uuid,
    provider: &str,
) -> Result<Option<&'static str>, sqlx::Error> {
    if !crate::passkeys::enrolled(&app.db, user).await? {
        return Ok(Some("no_passkey"));
    }
    if !app.cfg.identity_linking {
        return Ok(Some("link_disabled"));
    }
    if app.provider(provider).is_none() {
        return Ok(Some("unknown_provider"));
    }
    if mapping_refuses(app, provider) {
        return Ok(Some("mapping_required"));
    }
    Ok(None)
}

/// `PreviewIdentityLink { provider }`: step-up, then a single-use ticket URL.
pub async fn preview_link(app: &AppState, req: &Request<'_>, provider: Provider) -> Vec<Event> {
    let span = tracing::info_span!("identity.link", provider = provider_id(provider));
    preview_link_inner(app, req, provider)
        .instrument(span)
        .await
}

async fn preview_link_inner(app: &AppState, req: &Request<'_>, provider: Provider) -> Vec<Event> {
    let o = origin(req);
    let user = req.caller.user.id;
    let pid = provider_id(provider);
    let actor = req.caller.actor();
    let target = json!({ "user": user, "provider": pid });
    if req.caller.token.is_some() || req.session.is_none() {
        return refuse(
            app,
            &actor,
            LINK_CMD,
            LINK,
            "token_scope",
            target,
            o.context,
        )
        .await;
    }
    match link_refusal(app, user, pid).await {
        Ok(None) => {}
        Ok(Some(code)) => {
            return refuse(app, &actor, LINK_CMD, LINK, code, target, o.context).await;
        }
        Err(e) => {
            tracing::error!(error = %e, "link preview read failed");
            return vec![internal()];
        }
    }
    let name = match provider {
        Provider::Github => "GitHub",
        Provider::Discord => "Discord",
        Provider::Oidc => "your organisation's identity provider",
    };
    let summary = format!(
        "Add a {name} account as a way to sign in. You sign in to {name} next; your current \
         session is not changed."
    );
    let op = pending(move |app, caller| {
        let span = tracing::info_span!("identity.link", provider = pid);
        async move { confirm_link(&app, &caller.actor(), user, pid, &o).await }.instrument(span)
    });
    preview(
        app,
        req,
        draft(LINK, summary, vec![pid.to_owned()], true, Scope::User(user)),
        op,
    )
}

async fn confirm_link(
    app: &AppState,
    actor: &Actor,
    user: Uuid,
    provider: &'static str,
    o: &Origin,
) -> Vec<Event> {
    let target = json!({ "user": user, "provider": provider });
    match link_refusal(app, user, provider).await {
        Ok(None) => {}
        Ok(Some(code)) => {
            return refuse(app, actor, LINK, LINK, code, target, o.context.clone()).await;
        }
        Err(e) => {
            tracing::error!(error = %e, "link confirm read failed");
            return vec![internal()];
        }
    }
    let Some(session) = o.session.as_deref() else {
        return vec![internal()];
    };
    let ticket = web_auth::session::random_token();
    let expires = app.clock.now() + LINK_TTL;
    let inserted = sqlx::query(
        "insert into link_attempts (id, ticket_sha256, user_id, session_id, provider, \
         expires_at) values ($1, sha256(convert_to($2, 'UTF8')), $3, $4, $5, $6)",
    )
    .bind(Uuid::now_v7())
    .bind(&ticket)
    .bind(user)
    .bind(session)
    .bind(provider)
    .bind(expires)
    .execute(&app.db)
    .await;
    if let Err(e) = inserted {
        tracing::error!(error = %e, "link attempt insert failed");
        return vec![internal()];
    }
    vec![Event::IdentityLinkReady {
        url: format!("/auth/link/{ticket}"),
    }]
}

/// Where every link outcome lands: the sign-in methods page with a banner.
fn outcome_redirect(outcome: &str, clear: Option<HeaderValue>) -> Response {
    let mut r = Redirect::to(&format!("/account/sign-in?link={outcome}")).into_response();
    if let Some(c) = clear {
        r.headers_mut().append(header::SET_COOKIE, c);
    }
    r
}

/// Audits a link outcome in its own transaction (the failures before any row is locked).
async fn audit_link(app: &AppState, user: Option<Uuid>, reason: &str, target: Value) {
    let result = async {
        let mut tx = app.db.begin().await?;
        let actor = match user {
            Some(u) => user_actor(&mut tx, u).await,
            None => Actor::System,
        };
        audit::record(
            &mut tx,
            Entry {
                actor: &actor,
                action: LINK,
                workspace: None,
                target,
                decision: Decision::Denied,
                reason: Some(reason),
                context: json!({ "channel": "http" }),
            },
        )
        .await?;
        tx.commit().await
    }
    .await;
    if let Err(e) = result {
        tracing::error!(error = %e, "audit write failed");
    }
}

/// The user of the browser's live session, by its database row.
async fn session_user(app: &AppState, headers: &HeaderMap) -> Option<(String, Uuid)> {
    let session = app.auth.session(headers)?;
    let user: Option<Uuid> = sqlx::query_scalar("select user_id from sessions where id = $1")
        .bind(&session.id)
        .fetch_optional(&app.db)
        .await
        .ok()
        .flatten();
    user.map(|u| (session.id, u))
}

/// `GET /auth/link/{ticket}`: claims the ticket for this session and goes to the provider.
pub async fn link_start(
    State(app): State<AppState>,
    Path(ticket): Path<String>,
    headers: HeaderMap,
) -> Response {
    let span = tracing::info_span!("identity.link");
    link_start_inner(app, ticket, headers)
        .instrument(span)
        .await
}

async fn link_start_inner(app: AppState, ticket: String, headers: HeaderMap) -> Response {
    if !app.cfg.identity_linking {
        return outcome_redirect("link_disabled", None);
    }
    let Some((session, user)) = session_user(&app, &headers).await else {
        audit_link(&app, None, "invalid", json!({})).await;
        return outcome_redirect("invalid", None);
    };
    let claimed: Result<Option<(Uuid, String)>, sqlx::Error> = sqlx::query_as(
        "update link_attempts set started_at = now() \
         where ticket_sha256 = sha256(convert_to($1, 'UTF8')) and started_at is null \
           and expires_at > now() and user_id = $2 and session_id = $3 \
         returning id, provider",
    )
    .bind(&ticket)
    .bind(user)
    .bind(&session)
    .fetch_optional(&app.db)
    .await;
    let (id, provider_name) = match claimed {
        Ok(Some(row)) => row,
        Ok(None) => {
            // Only the time failed: say so; anything else is just invalid.
            let expired: bool = sqlx::query_scalar(
                "select exists (select 1 from link_attempts \
                 where ticket_sha256 = sha256(convert_to($1, 'UTF8')) and started_at is null \
                   and user_id = $2 and session_id = $3 and expires_at <= now())",
            )
            .bind(&ticket)
            .bind(user)
            .bind(&session)
            .fetch_one(&app.db)
            .await
            .unwrap_or(false);
            let why = if expired { "expired" } else { "invalid" };
            audit_link(&app, Some(user), why, json!({ "user": user })).await;
            return outcome_redirect(why, None);
        }
        Err(e) => {
            tracing::error!(error = %e, "link start failed");
            return outcome_redirect("invalid", None);
        }
    };
    let Some(provider) = app.provider(&provider_name).cloned() else {
        audit_link(
            &app,
            Some(user),
            "invalid",
            json!({ "user": user, "provider": provider_name }),
        )
        .await;
        return outcome_redirect("invalid", None);
    };
    let Ok(redirect) = web_auth::oauth::callback_url(&app.cfg.public_url, provider.id()) else {
        return outcome_redirect("invalid", None);
    };
    match provider.authorize(&redirect).await {
        Ok(ar) => {
            let cookie = app.logins.begin(ar.pending, format!("link:{id}"));
            let mut r = Redirect::to(ar.url.as_str()).into_response();
            r.headers_mut().append(header::SET_COOKIE, cookie);
            r
        }
        Err(e) => {
            tracing::warn!(provider = provider.id(), error = %e, "link could not start");
            outcome_redirect("invalid", None)
        }
    }
}

/// The callback's link branch: records the provider account on the attempt's user, or why not,
/// and answers with the outcome redirect. Never opens or changes a session.
pub async fn complete_link(
    app: &AppState,
    headers: &HeaderMap,
    attempt: &str,
    provider: &str,
    who: Identity,
    clear: HeaderValue,
) -> Response {
    let span = tracing::info_span!("identity.link", provider);
    async {
        let Ok(attempt) = attempt.parse::<Uuid>() else {
            return outcome_redirect("invalid", Some(clear));
        };
        match finish_link(app, headers, attempt, provider, &who).await {
            Ok(outcome) => outcome_redirect(outcome, Some(clear)),
            Err(e) => {
                tracing::error!(error = %e, "link completion failed");
                outcome_redirect("invalid", Some(clear))
            }
        }
    }
    .instrument(span)
    .await
}

type AttemptRow = (Uuid, String, String, bool, bool, bool);

async fn finish_link(
    app: &AppState,
    headers: &HeaderMap,
    attempt: Uuid,
    provider: &str,
    who: &Identity,
) -> Result<&'static str, sqlx::Error> {
    let account: String = who.username.chars().take(256).collect();
    let account = if account.is_empty() {
        "?".to_owned()
    } else {
        account
    };
    let mut target = json!({ "provider": provider, "account_name": account });
    let Some((session, session_user)) = session_user(app, headers).await else {
        audit_link(app, None, "invalid", target).await;
        return Ok("invalid");
    };
    let mut tx = app.db.begin().await?;
    let row: Option<AttemptRow> = sqlx::query_as(
        "select user_id, session_id, provider, started_at is not null, completed_at is null, \
         expires_at > now() from link_attempts where id = $1 for update",
    )
    .bind(attempt)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((user, attempt_session, attempt_provider, started, open, unexpired)) = row else {
        drop(tx);
        audit_link(app, Some(session_user), "invalid", target).await;
        return Ok("invalid");
    };
    target["user"] = json!(user);
    if !(started && open && attempt_provider == provider && attempt_session == session)
        || session_user != user
    {
        drop(tx);
        audit_link(app, Some(session_user), "invalid", target).await;
        return Ok("invalid");
    }
    let actor = user_actor(&mut tx, user).await;
    let outcome: &'static str = if unexpired {
        let owner: Option<Uuid> = sqlx::query_scalar(
            "select user_id from user_identities \
             where issuer = $1 and subject = $2 and removed_at is null",
        )
        .bind(&who.issuer)
        .bind(&who.sub)
        .fetch_optional(&mut *tx)
        .await?;
        match owner {
            Some(u) if u == user => "already_yours",
            Some(_) => "belongs_to_other_user",
            None if mapping_refuses(app, provider) => "mapping_required",
            None => {
                let id = Uuid::now_v7();
                let mut sp = sqlx::Connection::begin(&mut *tx).await?;
                let inserted = sqlx::query(
                    "insert into user_identities (id, user_id, provider, issuer, subject, \
                     account_name, email, linked_via) values ($1, $2, $3, $4, $5, $6, $7, 'link')",
                )
                .bind(id)
                .bind(user)
                .bind(provider)
                .bind(&who.issuer)
                .bind(&who.sub)
                .bind(&account)
                .bind(who.email.as_deref())
                .execute(&mut *sp)
                .await;
                match inserted {
                    Ok(_) => {
                        sp.commit().await?;
                        target["identity"] = json!(id);
                        "linked"
                    }
                    Err(e) if unique_violation(&e) => {
                        sp.rollback().await?;
                        "belongs_to_other_user"
                    }
                    Err(e) => return Err(e),
                }
            }
        }
    } else {
        "expired"
    };
    sqlx::query(
        "update link_attempts set completed_at = now(), outcome = $2, identity_id = $3 \
         where id = $1",
    )
    .bind(attempt)
    .bind(outcome)
    .bind(
        target
            .get("identity")
            .and_then(|v| v.as_str()?.parse::<Uuid>().ok()),
    )
    .execute(&mut *tx)
    .await?;
    let linked = outcome == "linked";
    audit::record(
        &mut tx,
        Entry {
            actor: &actor,
            action: LINK,
            workspace: None,
            target,
            decision: if linked {
                Decision::Allowed
            } else {
                Decision::Denied
            },
            reason: (!linked).then_some(outcome),
            context: json!({ "channel": "http" }),
        },
    )
    .await?;
    tx.commit().await?;
    Ok(outcome)
}

fn unique_violation(e: &sqlx::Error) -> bool {
    e.as_database_error()
        .and_then(|d| d.code())
        .is_some_and(|c| c == "23505")
}

// ---- remove (US4) ---------------------------------------------------------------------------

type MethodRow = (String, String, String);

/// `(provider, account_name, linked_via)` of the user's live identity, and how many live ones
/// the user has.
async fn method(
    conn: &mut PgConnection,
    user: Uuid,
    identity: Uuid,
) -> Result<(Option<MethodRow>, i64), sqlx::Error> {
    let row: Option<MethodRow> = sqlx::query_as(
        "select provider, account_name, linked_via from user_identities \
         where id = $1 and user_id = $2 and removed_at is null",
    )
    .bind(identity)
    .bind(user)
    .fetch_optional(&mut *conn)
    .await?;
    let live: i64 = sqlx::query_scalar(
        "select count(*) from user_identities where user_id = $1 and removed_at is null",
    )
    .bind(user)
    .fetch_one(&mut *conn)
    .await?;
    Ok((row, live))
}

/// `PreviewIdentityRemove { identity }`: one of the caller's own methods, never the last.
pub async fn preview_remove(app: &AppState, req: &Request<'_>, identity: Uuid) -> Vec<Event> {
    let span = tracing::info_span!("identity.remove", %identity);
    preview_remove_inner(app, req, identity)
        .instrument(span)
        .await
}

async fn preview_remove_inner(app: &AppState, req: &Request<'_>, identity: Uuid) -> Vec<Event> {
    let o = origin(req);
    let user = req.caller.user.id;
    let actor = req.caller.actor();
    let target = json!({ "user": user, "identity": identity });
    if req.caller.token.is_some() || req.session.is_none() {
        return refuse(
            app,
            &actor,
            REMOVE_CMD,
            REMOVE,
            "token_scope",
            target,
            o.context,
        )
        .await;
    }
    let found = async {
        let mut conn = app.db.acquire().await?;
        method(&mut conn, user, identity).await
    }
    .await;
    let (provider, account) = match found {
        Ok((None, _)) => {
            return refuse(
                app,
                &actor,
                REMOVE_CMD,
                REMOVE,
                "not_found",
                target,
                o.context,
            )
            .await;
        }
        Ok((Some(_), n)) if n <= 1 => {
            return refuse(
                app,
                &actor,
                REMOVE_CMD,
                REMOVE,
                "last_method",
                target,
                o.context,
            )
            .await;
        }
        Ok((Some((p, a, _)), _)) => (p, a),
        Err(e) => {
            tracing::error!(error = %e, "identity remove read failed");
            return vec![internal()];
        }
    };
    let summary =
        format!("Remove the {provider} sign-in {account}. Sessions that signed in through it end.");
    let op = pending(move |app, caller| {
        let span = tracing::info_span!("identity.remove", %identity);
        async move { confirm_remove(&app, &caller.actor(), user, identity, &o).await }
            .instrument(span)
    });
    preview(
        app,
        req,
        draft(
            REMOVE,
            summary,
            vec![format!("{provider} {account}")],
            true,
            Scope::User(user),
        ),
        op,
    )
}

enum Removed {
    Done(Vec<String>),
    Refused(&'static str),
}

async fn confirm_remove(
    app: &AppState,
    actor: &Actor,
    user: Uuid,
    identity: Uuid,
    o: &Origin,
) -> Vec<Event> {
    let result = async {
        let mut tx = app.db.begin().await?;
        // Serialises removals for this user, so two can never leave none.
        sqlx::query("select id from users where id = $1 for update")
            .bind(user)
            .execute(&mut *tx)
            .await?;
        let (provider, account, via) = match method(&mut tx, user, identity).await? {
            (None, _) => return Ok(Removed::Refused("not_found")),
            (Some(_), n) if n <= 1 => return Ok(Removed::Refused("last_method")),
            (Some(row), _) => row,
        };
        sqlx::query("update user_identities set removed_at = now() where id = $1")
            .bind(identity)
            .execute(&mut *tx)
            .await?;
        // Sessions from before 0023 have no identity_id: they came through the backfilled one.
        let ended: Vec<String> = sqlx::query_scalar(
            "delete from sessions where user_id = $1 \
             and (identity_id = $2 or (identity_id is null and $3)) returning id",
        )
        .bind(user)
        .bind(identity)
        .bind(via == "backfill")
        .fetch_all(&mut *tx)
        .await?;
        audit::record(
            &mut tx,
            Entry {
                actor,
                action: REMOVE,
                workspace: None,
                target: json!({
                    "user": user, "identity": identity, "provider": provider,
                    "account_name": account, "sessions_ended": ended.len(),
                }),
                decision: Decision::Allowed,
                reason: None,
                context: o.context.clone(),
            },
        )
        .await?;
        tx.commit().await?;
        Ok::<_, sqlx::Error>(Removed::Done(ended))
    }
    .await;
    match result {
        Ok(Removed::Done(ended)) => {
            for s in &ended {
                app.auth.sessions.end(s, EndReason::Revoked);
                app.previews.forget_session(s);
            }
            // Sockets whose session row is gone close on the re-check.
            app.epoch_changed(user);
            reply(app, user, o.session.as_deref()).await
        }
        Ok(Removed::Refused(code)) => {
            let target = json!({ "user": user, "identity": identity });
            refuse(app, actor, REMOVE, REMOVE, code, target, o.context.clone()).await
        }
        Err(e) => {
            tracing::error!(error = %e, "identity remove failed");
            vec![internal()]
        }
    }
}
