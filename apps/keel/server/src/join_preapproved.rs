//! Pre-approved join tokens (spec 070 US2/US3, contracts/join.md).
//!
//! A pre-approved token is an ordinary join token (same table, same signing key, same checks)
//! that also lists 1 to 100 inventory names. A runner that joins with it under a listed name no
//! host has claimed becomes a host at once, accepted on behalf of the admin who made the token
//! ([`claim`]). Any other join with it falls back to an ordinary pending request, flagged with
//! why (`preapproval_miss`). A workspace holds at most five unexpired ones; they live beside its
//! ordinary token, which issue, rotate and disable never touch. Rotating the join signing key
//! retires them with the rest.

use std::collections::BTreeSet;

use keel_core::WorkspaceId;
use keel_core::authz::Capability;
use keel_core::join::narrow;
use keel_exec::join_token::{self, AUDIENCE, JoinClaims, PreapprovedClaim};
use keel_protocol::{
    Cmd, Event, JoinTokenSecret, MAX_PREAPPROVED_HOURS, MAX_PREAPPROVED_NAMES,
    MAX_PREAPPROVED_TOKENS, PreapprovalMiss, PreapprovedName, PreapprovedNameSpec,
    PreapprovedNameState, PreapprovedTokenInfo, PreapprovedTokenState,
};
use serde_json::json;
use sqlx::PgConnection;
use time::OffsetDateTime;
use tracing::Instrument;
use uuid::Uuid;

use crate::audit::{self, Actor, Decision, Entry};
use crate::bindings::{db_failed, enum_str, internal, not_found, op_error, require, ts};
use crate::dispatch::Request;
use crate::hosts::{pending, preview, recheck};
use crate::identity::Caller;
use crate::join::{self, JoinAttempt, JoinError};
use crate::preview::{Draft, Scope};
use crate::serve::AppState;

/// What the admin is told before confirming (spec 070 US2 scenario 2).
const RISK: &str = "Anyone holding this token can enrol a machine under a listed name before \
                    the real host does, and no one checks its key first.";

/// Routes the spec 070 US2 commands.
pub(crate) async fn handle(app: &AppState, req: &Request<'_>, cmd: Cmd) -> Vec<Event> {
    match cmd {
        Cmd::PreviewJoinTokenPreapprove {
            workspace,
            expires_in_hours,
            names,
            auto_converge,
        } => {
            preview_mint(
                app,
                req,
                workspace,
                expires_in_hours,
                names,
                auto_converge.unwrap_or(true),
            )
            .await
        }
        Cmd::ListPreapprovedTokens {
            workspace,
            include_retired,
        } => {
            if let Err(d) = require(
                app,
                req,
                "list_preapproved_tokens",
                Capability::Operate,
                workspace,
            )
            .await
            {
                return d;
            }
            match tokens(&app.db, workspace, include_retired.unwrap_or(false)).await {
                Ok(tokens) => vec![Event::PreapprovedTokens { tokens }],
                Err(e) => db_failed(&e),
            }
        }
        Cmd::PreviewPreapprovedTokenRetire { jti } => preview_retire(app, req, jti).await,
        _ => internal(),
    }
}

// ---- reading ---------------------------------------------------------------------------------

type TokenRow = (
    String,
    Uuid,
    Option<String>,
    OffsetDateTime,
    OffsetDateTime,
    Option<OffsetDateTime>,
    bool,
);

type NameRow = (
    String,
    String,
    Vec<String>,
    Option<OffsetDateTime>,
    Option<String>,
    Option<String>,
    Option<Uuid>,
    Vec<String>,
);

const TOKEN_COLUMNS: &str = "t.jti, t.workspace_id, \
     (select u.display_name from users u where u.id = t.created_by), t.created_at, \
     t.expires_at, t.retired_at, t.auto_converge";

/// The workspace's pre-approved tokens, newest first; retired ones only when asked.
async fn tokens(
    db: &sqlx::PgPool,
    ws: Uuid,
    include_retired: bool,
) -> Result<Vec<PreapprovedTokenInfo>, sqlx::Error> {
    let rows: Vec<TokenRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select {TOKEN_COLUMNS} from join_tokens t where t.workspace_id = $1 and t.preapproved \
         and ($2 or t.retired_at is null) order by t.created_at desc, t.jti"
    )))
    .bind(ws)
    .bind(include_retired)
    .fetch_all(db)
    .await?;
    infos(db, rows).await
}

/// One pre-approved token, retired or not.
async fn token(db: &sqlx::PgPool, jti: &str) -> Result<Option<PreapprovedTokenInfo>, sqlx::Error> {
    let rows: Vec<TokenRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select {TOKEN_COLUMNS} from join_tokens t where t.jti = $1 and t.preapproved"
    )))
    .bind(jti)
    .fetch_all(db)
    .await?;
    Ok(infos(db, rows).await?.pop())
}

async fn infos(
    db: &sqlx::PgPool,
    rows: Vec<TokenRow>,
) -> Result<Vec<PreapprovedTokenInfo>, sqlx::Error> {
    let jtis: Vec<&str> = rows.iter().map(|r| r.0.as_str()).collect();
    let names: Vec<NameRow> = sqlx::query_as(
        "select jti, inventory_name, profiles, claimed_at, claimed_fingerprint, claimed_source, \
         host_id, dropped_profiles from join_preapproved_names where jti = any($1) \
         order by jti, position",
    )
    .bind(&jtis)
    .fetch_all(db)
    .await?;
    let now = OffsetDateTime::now_utc();
    Ok(rows
        .into_iter()
        .map(
            |(jti, workspace, created_by, created_at, expires_at, retired_at, auto_converge)| {
                let expired = expires_at <= now;
                let names: Vec<PreapprovedName> = names
                    .iter()
                    .filter(|n| n.0 == jti)
                    .map(|n| PreapprovedName {
                        name: n.1.clone(),
                        profiles: n.2.clone(),
                        state: match (n.3, retired_at) {
                            (Some(_), _) => PreapprovedNameState::Claimed,
                            (None, Some(_)) => PreapprovedNameState::Retired,
                            (None, None) if expired => PreapprovedNameState::Expired,
                            (None, None) => PreapprovedNameState::Waiting,
                        },
                        claimed_at: n.3.map(ts),
                        fingerprint: n.4.clone(),
                        source: n.5.clone(),
                        host: n.6,
                        dropped: n.7.clone(),
                    })
                    .collect();
                let state = if retired_at.is_some() {
                    PreapprovedTokenState::Retired
                } else if expired {
                    PreapprovedTokenState::Expired
                } else if names
                    .iter()
                    .all(|n| n.state == PreapprovedNameState::Claimed)
                {
                    PreapprovedTokenState::Spent
                } else {
                    PreapprovedTokenState::Active
                };
                PreapprovedTokenInfo {
                    jti,
                    workspace,
                    created_by,
                    created_at: ts(created_at),
                    expires_at: ts(expires_at),
                    retired_at: retired_at.map(ts),
                    auto_converge,
                    state,
                    names,
                }
            },
        )
        .collect())
}

/// Pushes the token's new state to the workspace as `PreapprovedTokenChanged`.
pub(crate) async fn push_changed(app: &AppState, ws: Uuid, jti: &str) {
    match token(&app.db, jti).await {
        Ok(Some(token)) => app.repos.push(ws, Event::PreapprovedTokenChanged { token }),
        Ok(None) => {}
        Err(e) => tracing::error!(error = %e, "join: reading a pre-approved token failed"),
    }
}

// ---- minting ---------------------------------------------------------------------------------

/// A name as the admin gave it.
#[derive(Clone)]
struct Name {
    name: String,
    profiles: Vec<String>,
}

/// The checks that need no database: the lifetime, the count, repeated names and the token's
/// size.
fn check_shape(hours: u16, names: &[Name]) -> Result<(), Vec<Event>> {
    if hours == 0 || hours > MAX_PREAPPROVED_HOURS {
        return Err(op_error(
            "bad_lifetime",
            &format!("A pre-approved token lasts 1 to {MAX_PREAPPROVED_HOURS} hours."),
        ));
    }
    if names.is_empty() || names.len() > MAX_PREAPPROVED_NAMES {
        return Err(op_error(
            "batch_too_large",
            &format!("A pre-approved token lists 1 to {MAX_PREAPPROVED_NAMES} names."),
        ));
    }
    let mut seen = BTreeSet::new();
    if let Some(n) = names.iter().find(|n| !seen.insert(n.name.as_str())) {
        return Err(op_error(
            "name_repeated",
            &format!("The name {} is listed twice.", n.name),
        ));
    }
    // The names travel in the token (`keel.preapproved`), base64url-encoded, beside a few
    // hundred bytes of other claims and a certificate authority line.
    let listed = serde_json::to_vec(&claims_of(names)).map_or(usize::MAX, |v| v.len());
    if listed.saturating_mul(4) / 3 + 2048 > join_token::MAX_TOKEN_BYTES {
        return Err(too_large());
    }
    Ok(())
}

fn too_large() -> Vec<Event> {
    op_error(
        "token_too_large",
        "The names and profiles make the token too large: list fewer names.",
    )
}

fn claims_of(names: &[Name]) -> Vec<PreapprovedClaim> {
    names
        .iter()
        .map(|n| PreapprovedClaim {
            name: n.name.clone(),
            profiles: n.profiles.clone(),
        })
        .collect()
}

/// The checks against the workspace: every profile exists, no name is a host yet, and fewer
/// than five unexpired pre-approved tokens exist.
async fn check_workspace(
    conn: &mut PgConnection,
    ws: Uuid,
    names: &[Name],
) -> Result<Result<(), Vec<Event>>, sqlx::Error> {
    let profiles: Vec<String> = names
        .iter()
        .flat_map(|n| n.profiles.iter().cloned())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if let Some(p) = crate::system::disallowed_profile(conn, ws, &profiles).await? {
        return Ok(Err(op_error(
            "profile_not_allowed",
            &format!("The System workspace does not allow the profile {p}."),
        )));
    }
    let found: Vec<(String,)> =
        sqlx::query_as("select name from profiles where workspace_id = $1 and name = any($2)")
            .bind(ws)
            .bind(&profiles)
            .fetch_all(&mut *conn)
            .await?;
    let found: BTreeSet<String> = found.into_iter().map(|r| r.0).collect();
    if let Some(missing) = profiles.iter().find(|p| !found.contains(*p)) {
        return Ok(Err(op_error(
            "unknown_profile",
            &format!("The workspace has no profile {missing}."),
        )));
    }
    let listed: Vec<&str> = names.iter().map(|n| n.name.as_str()).collect();
    let hosts: Vec<(String,)> = sqlx::query_as(
        "select inventory_name from hosts where workspace_id = $1 and inventory_name = any($2) \
         order by inventory_name",
    )
    .bind(ws)
    .bind(&listed)
    .fetch_all(&mut *conn)
    .await?;
    if let Some((name,)) = hosts.first() {
        return Ok(Err(op_error(
            "name_is_host",
            &format!("A host is already named {name}."),
        )));
    }
    let (n,): (i64,) = sqlx::query_as(
        "select count(*) from join_tokens where workspace_id = $1 and preapproved \
         and retired_at is null and expires_at > now()",
    )
    .bind(ws)
    .fetch_one(&mut *conn)
    .await?;
    if usize::try_from(n).unwrap_or(usize::MAX) >= MAX_PREAPPROVED_TOKENS {
        return Ok(Err(op_error(
            "preapproved_limit",
            &format!(
                "The workspace already has {MAX_PREAPPROVED_TOKENS} pre-approved tokens: retire \
                 one first."
            ),
        )));
    }
    Ok(Ok(()))
}

fn disabled() -> Vec<Event> {
    op_error(
        "preapproved_join_disabled",
        "Pre-approved joins are turned off on this Keel (KEEL_PREAPPROVED_JOIN).",
    )
}

async fn preview_mint(
    app: &AppState,
    req: &Request<'_>,
    ws: Uuid,
    hours: u16,
    names: Vec<PreapprovedNameSpec>,
    auto_converge: bool,
) -> Vec<Event> {
    const ACTION: &str = "preview_join_token_preapprove";
    if let Err(d) = require(app, req, ACTION, Capability::Administer, ws).await {
        return d;
    }
    if !app.cfg.preapproved_join {
        return disabled();
    }
    let names: Vec<Name> = names
        .into_iter()
        .map(|n| Name {
            name: n.name.as_str().to_owned(),
            profiles: n.profiles.0.iter().map(|p| p.as_str().to_owned()).collect(),
        })
        .collect();
    if let Err(e) = check_shape(hours, &names) {
        return e;
    }
    if let Err(e) = join::issue_ready(app) {
        return e;
    }
    let checked = async {
        let mut conn = app.db.acquire().await?;
        check_workspace(&mut conn, ws, &names).await
    }
    .await;
    match checked {
        Ok(Ok(())) => {}
        Ok(Err(e)) => return e,
        Err(e) => return db_failed(&e),
    }
    let mut summary = format!(
        "Create a pre-approved join token for {} name{}, valid {hours} hour{}. A runner that \
         joins with it under a listed name becomes a host at once, accepted in your name. {RISK}",
        names.len(),
        if names.len() == 1 { "" } else { "s" },
        if hours == 1 { "" } else { "s" },
    );
    if auto_converge && app.cfg.converge {
        summary.push_str(" Keel then converges each host to its profiles.");
    }
    let affected = names
        .iter()
        .map(|n| {
            format!(
                "{}: {}",
                n.name,
                if n.profiles.is_empty() {
                    "(no profiles)".to_owned()
                } else {
                    n.profiles.join(", ")
                }
            )
        })
        .collect();
    let op = pending(move |app, caller| async move {
        if let Err(d) = recheck(&caller, ACTION, Capability::Administer, ws) {
            return d;
        }
        mint(&app, &caller, ws, hours, names, auto_converge).await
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

async fn mint(
    app: &AppState,
    caller: &Caller,
    ws: Uuid,
    hours: u16,
    names: Vec<Name>,
    auto_converge: bool,
) -> Vec<Event> {
    if !app.cfg.preapproved_join {
        return disabled();
    }
    if let Err(e) = join::issue_ready(app) {
        return e;
    }
    let (Some(master), Some(cas), Some(server)) = (
        app.repos.master_key.clone(),
        app.ssh.get(),
        crate::settings::runner_address(&app.cfg),
    ) else {
        return internal();
    };
    let result: Result<Result<(String, String), Vec<Event>>, JoinError> = async {
        let mut tx = app.db.begin().await?;
        join::lock(&mut tx).await?;
        if let Err(e) = check_workspace(&mut tx, ws, &names).await? {
            return Ok(Err(e));
        }
        let key = join::active_key(&mut tx, &master, &caller.actor()).await?;
        let now = OffsetDateTime::now_utc();
        let expires = now + time::Duration::hours(i64::from(hours));
        let origin = join::issuer(app);
        let claims = JoinClaims {
            iss: origin.clone(),
            aud: AUDIENCE.to_owned(),
            sub: ws.to_string(),
            jti: join_token::new_jti(),
            iat: now.unix_timestamp(),
            exp: expires.unix_timestamp(),
            server,
            host_ca: cas.cert_authority(),
            rp_id: app.cfg.public_url.host_str().unwrap_or_default().to_owned(),
            origin,
            inventory_name: None,
            profiles: None,
            preapproved: Some(claims_of(&names)),
        };
        let token = key.sign(&claims);
        if !join_token::fits(&token) {
            return Ok(Err(too_large()));
        }
        sqlx::query(
            "insert into join_tokens (jti, workspace_id, kid, token_hash, expires_at, \
             created_by, preapproved, auto_converge) values ($1, $2, $3, $4, $5, $6, true, $7)",
        )
        .bind(&claims.jti)
        .bind(ws)
        .bind(key.kid())
        .bind(join_token::token_hash(&token).to_vec())
        .bind(expires)
        .bind(caller.user.id)
        .bind(auto_converge)
        .execute(&mut *tx)
        .await?;
        for (position, n) in names.iter().enumerate() {
            sqlx::query(
                "insert into join_preapproved_names (jti, inventory_name, profiles, position) \
                 values ($1, $2, $3, $4)",
            )
            .bind(&claims.jti)
            .bind(&n.name)
            .bind(&n.profiles)
            .bind(i16::try_from(position).unwrap_or(i16::MAX))
            .execute(&mut *tx)
            .await?;
        }
        // By `jti`, never the token nor its hash.
        audit::record(
            &mut tx,
            Entry {
                actor: &caller.actor(),
                action: "join_preapproved_token_issued",
                workspace: Some(WorkspaceId(ws)),
                target: json!({ "jti": claims.jti }),
                decision: Decision::Allowed,
                reason: None,
                context: json!({
                    "names": names.iter().map(|n| &n.name).collect::<Vec<_>>(),
                    "expires_at": ts(expires),
                    "auto_converge": auto_converge,
                }),
            },
        )
        .await?;
        tx.commit().await?;
        Ok(Ok((claims.jti, token)))
    }
    .await;
    let (jti, token) = match result {
        Ok(Ok(t)) => t,
        Ok(Err(e)) => return e,
        Err(JoinError::Db(e)) => return db_failed(&e),
        Err(e) => {
            tracing::error!(error = %e, "issuing a pre-approved join token failed");
            return internal();
        }
    };
    match token_info_or_internal(app, &jti).await {
        Ok(info) => {
            app.repos.push(
                ws,
                Event::PreapprovedTokenChanged {
                    token: info.clone(),
                },
            );
            vec![Event::PreapprovedTokenSecret {
                info,
                token: JoinTokenSecret(token),
            }]
        }
        Err(e) => e,
    }
}

async fn token_info_or_internal(
    app: &AppState,
    jti: &str,
) -> Result<PreapprovedTokenInfo, Vec<Event>> {
    match token(&app.db, jti).await {
        Ok(Some(info)) => Ok(info),
        Ok(None) => Err(internal()),
        Err(e) => Err(db_failed(&e)),
    }
}

// ---- retiring --------------------------------------------------------------------------------

async fn preview_retire(app: &AppState, req: &Request<'_>, jti: String) -> Vec<Event> {
    const ACTION: &str = "preview_preapproved_token_retire";
    let info = match token(&app.db, &jti).await {
        Ok(Some(info)) => info,
        Ok(None) => return not_found("pre-approved join token"),
        Err(e) => return db_failed(&e),
    };
    let ws = info.workspace;
    if let Err(d) = require(app, req, ACTION, Capability::Administer, ws).await {
        return d;
    }
    if info.retired_at.is_some() {
        return retired();
    }
    let waiting: Vec<String> = info
        .names
        .iter()
        .filter(|n| n.state == PreapprovedNameState::Waiting)
        .map(|n| n.name.clone())
        .collect();
    let summary = format!(
        "Retire the pre-approved join token {jti}. Its {} unclaimed name{} can no longer be \
         claimed, and joins with it are refused. Hosts it already enrolled stay.",
        waiting.len(),
        if waiting.len() == 1 { "" } else { "s" },
    );
    let op = pending(move |app, caller| async move {
        if let Err(d) = recheck(&caller, ACTION, Capability::Administer, ws) {
            return d;
        }
        retire(&app, &caller, ws, jti).await
    });
    preview(
        app,
        req,
        Draft {
            action: ACTION.to_owned(),
            summary,
            affected: waiting,
            step_up: true,
            scope: Scope::Workspace(ws),
        },
        op,
    )
}

fn retired() -> Vec<Event> {
    op_error(
        "token_retired",
        "The pre-approved join token is already retired.",
    )
}

async fn retire(app: &AppState, caller: &Caller, ws: Uuid, jti: String) -> Vec<Event> {
    let result: Result<bool, sqlx::Error> = async {
        let mut tx = app.db.begin().await?;
        join::lock(&mut tx).await?;
        let done = sqlx::query(
            "update join_tokens set retired_at = now() where jti = $1 and workspace_id = $2 \
             and preapproved and retired_at is null",
        )
        .bind(&jti)
        .bind(ws)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if done == 0 {
            return Ok(false);
        }
        let unclaimed: Vec<(String,)> = sqlx::query_as(
            "select inventory_name from join_preapproved_names where jti = $1 \
             and claimed_at is null order by position",
        )
        .bind(&jti)
        .fetch_all(&mut *tx)
        .await?;
        audit::record(
            &mut tx,
            Entry {
                actor: &caller.actor(),
                action: "join_preapproved_token_retired",
                workspace: Some(WorkspaceId(ws)),
                target: json!({ "jti": jti }),
                decision: Decision::Allowed,
                reason: None,
                context: json!({
                    "unclaimed": unclaimed.into_iter().map(|r| r.0).collect::<Vec<_>>(),
                }),
            },
        )
        .await?;
        tx.commit().await?;
        Ok(true)
    }
    .await;
    match result {
        Ok(true) => {}
        Ok(false) => return retired(),
        Err(e) => return db_failed(&e),
    }
    push_changed(app, ws, &jti).await;
    match tokens(&app.db, ws, false).await {
        Ok(tokens) => vec![Event::PreapprovedTokens { tokens }],
        Err(e) => db_failed(&e),
    }
}

// ---- claiming (inside `join_admitted`) -------------------------------------------------------

/// A join that passed the active-token check, as [`claim`] needs it.
pub(crate) struct Claimant<'a> {
    pub ws: Uuid,
    pub jti: &'a str,
    /// The request already stored for this key, if any.
    pub existing: Option<Uuid>,
    pub fingerprint: &'a str,
    /// The key, as an OpenSSH line.
    pub line: &'a str,
    pub attempt: &'a JoinAttempt<'a>,
    /// The host's `allowed_profiles`, sorted and deduplicated.
    pub allowed: &'a [String],
    pub source: &'a str,
}

/// What [`claim`] decided.
pub(crate) enum Claim {
    /// An ordinary token: go on as before.
    Ordinary,
    /// The host and its accepted request exist in the transaction; issue its certificate.
    Enrolled {
        host: Uuid,
        request: Uuid,
        auto_converge: bool,
    },
    /// Store a pending request flagged with why.
    Miss(PreapprovalMiss),
}

impl Claim {
    const fn outcome(&self) -> &'static str {
        match self {
            Self::Ordinary => "ordinary",
            Self::Enrolled { .. } => "enrolled",
            Self::Miss(PreapprovalMiss::NotListed) => "not_listed",
            Self::Miss(PreapprovalMiss::Claimed) => "claimed",
            Self::Miss(PreapprovalMiss::NameTaken) => "name_taken",
            Self::Miss(PreapprovalMiss::PreapprovalDisabled) => "preapproval_disabled",
        }
    }
}

/// Spec 070 contracts/join.md "Claim": with a pre-approved token, enrols a listed name no host
/// has claimed, in `tx`. The name's row lock admits one claimant per name; another gets
/// `claimed`.
pub(crate) async fn claim(
    app: &AppState,
    tx: &mut PgConnection,
    c: &Claimant<'_>,
) -> Result<Claim, sqlx::Error> {
    let token: Option<(bool, bool, Option<Uuid>)> = sqlx::query_as(
        "select preapproved, auto_converge, created_by from join_tokens where jti = $1",
    )
    .bind(c.jti)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((true, auto_converge, created_by)) = token else {
        return Ok(Claim::Ordinary);
    };
    let span = tracing::info_span!("join.preapproved_claim", outcome = tracing::field::Empty);
    let out = claim_listed(app, tx, c, auto_converge, created_by)
        .instrument(span.clone())
        .await?;
    span.record("outcome", out.outcome());
    Ok(out)
}

async fn claim_listed(
    app: &AppState,
    tx: &mut PgConnection,
    c: &Claimant<'_>,
    auto_converge: bool,
    created_by: Option<Uuid>,
) -> Result<Claim, sqlx::Error> {
    let name = c.attempt.inventory_name;
    let row: Option<(Vec<String>, Option<OffsetDateTime>)> = sqlx::query_as(
        "select profiles, claimed_at from join_preapproved_names \
         where jti = $1 and inventory_name = $2 for update",
    )
    .bind(c.jti)
    .bind(name)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((listed, claimed_at)) = row else {
        return Ok(Claim::Miss(PreapprovalMiss::NotListed));
    };
    if claimed_at.is_some() {
        return Ok(Claim::Miss(PreapprovalMiss::Claimed));
    }
    // Any host holds its name, revoked or not (hosts are unique per workspace and name).
    let (taken,): (bool,) = sqlx::query_as(
        "select exists (select 1 from hosts where workspace_id = $1 and inventory_name = $2)",
    )
    .bind(c.ws)
    .bind(name)
    .fetch_one(&mut *tx)
    .await?;
    if taken {
        return Ok(Claim::Miss(PreapprovalMiss::NameTaken));
    }
    if !app.cfg.preapproved_join {
        return Ok(Claim::Miss(PreapprovalMiss::PreapprovalDisabled));
    }
    let (profiles, dropped) = narrow(&listed, c.allowed);
    let host = Uuid::now_v7();
    sqlx::query(
        "insert into hosts (id, workspace_id, inventory_name, ssh_key_fingerprint, \
         ssh_public_key, allowed_profiles, require_signed, state) \
         values ($1, $2, $3, $4, $5, $6, $7, 'offline')",
    )
    .bind(host)
    .bind(c.ws)
    .bind(name)
    .bind(c.fingerprint)
    .bind(c.line)
    .bind(c.allowed)
    .bind(c.attempt.require_signed)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "insert into host_profiles (host_id, profile_id, assigned_by) \
         select $1, id, $3 from profiles where workspace_id = $2 and name = any($4)",
    )
    .bind(host)
    .bind(c.ws)
    .bind(created_by)
    .bind(&profiles)
    .execute(&mut *tx)
    .await?;
    let a = c.attempt;
    let (request,): (Uuid,) = sqlx::query_as(
        "insert into join_requests (id, workspace_id, jti, ssh_key_fingerprint, \
         ssh_public_key, inventory_name, allowed_profiles, require_signed, hostname, os, arch, \
         runner_version, source_addr, state, decided_by, decided_at, host_id, via_preapproval) \
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'accepted', $14, now(), \
         $15, true) \
         on conflict (workspace_id, ssh_key_fingerprint) do update set \
         jti = excluded.jti, ssh_public_key = excluded.ssh_public_key, \
         inventory_name = excluded.inventory_name, allowed_profiles = excluded.allowed_profiles, \
         require_signed = excluded.require_signed, hostname = excluded.hostname, \
         os = excluded.os, arch = excluded.arch, runner_version = excluded.runner_version, \
         source_addr = excluded.source_addr, state = 'accepted', reason = null, comment = null, \
         last_seen_at = now(), decided_by = excluded.decided_by, decided_at = now(), \
         host_id = excluded.host_id, via_preapproval = true, preapproval_miss = null \
         returning id",
    )
    .bind(c.existing.unwrap_or_else(Uuid::now_v7))
    .bind(c.ws)
    .bind(c.jti)
    .bind(c.fingerprint)
    .bind(c.line)
    .bind(name)
    .bind(c.allowed)
    .bind(a.require_signed)
    .bind(a.hostname)
    .bind(a.os)
    .bind(a.arch)
    .bind(a.runner_version)
    .bind(c.source)
    .bind(created_by)
    .bind(host)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query(
        "update join_preapproved_names set claimed_at = now(), claimed_fingerprint = $3, \
         claimed_source = $4, host_id = $5, join_request_id = $6, dropped_profiles = $7 \
         where jti = $1 and inventory_name = $2",
    )
    .bind(c.jti)
    .bind(name)
    .bind(c.fingerprint)
    .bind(c.source)
    .bind(host)
    .bind(request)
    .bind(&dropped)
    .execute(&mut *tx)
    .await?;
    audit::record(
        tx,
        Entry {
            actor: &Actor::System,
            action: "join_preapproved_claimed",
            workspace: Some(WorkspaceId(c.ws)),
            target: json!({ "join_request": request, "host": host }),
            decision: Decision::Allowed,
            reason: None,
            context: json!({
                "approved_by": created_by,
                "jti": c.jti,
                "inventory_name": name,
                "fingerprint": c.fingerprint,
                "source": c.source,
                "profiles": profiles,
                "dropped": dropped,
            }),
        },
    )
    .await?;
    Ok(Claim::Enrolled {
        host,
        request,
        auto_converge,
    })
}

/// What a miss is stored as.
pub(crate) fn miss_str(miss: Option<PreapprovalMiss>) -> Option<String> {
    miss.map(|m| enum_str(&m))
}
