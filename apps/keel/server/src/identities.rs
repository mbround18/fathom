//! A person's sign-in methods (spec 069): listing them, linking another provider account
//! (`PreviewIdentityLink`, `GET /auth/link/{ticket}` and the callback's link branch) and
//! removing one (`PreviewIdentityRemove`).
//!
//! - Methods are the caller's own: every command acts on `caller.user`, sessions only.
//! - There is no per-user socket push yet, so `Identities` goes back as the reply to the
//!   command that changed them; other sockets re-read with `ListIdentities`.

use keel_protocol::{Event, IdentityInfo, Provider};
use time::OffsetDateTime;
use uuid::Uuid;

use crate::dispatch::Request;
use crate::governance::{internal, ts};
use crate::serve::AppState;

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
        .filter_map(|(id, provider, account_name, email, linked, used, current)| {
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
        })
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
