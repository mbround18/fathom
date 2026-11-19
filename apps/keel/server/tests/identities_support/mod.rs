//! Shared helpers for the linked sign-in identity tests (spec 069).

#![allow(dead_code)]

pub mod harness;

use keel_server::identity::SignInIdentity;
use sqlx::PgPool;
use uuid::Uuid;

pub const GITHUB: &str = "https://github.com";
pub const DISCORD: &str = "https://discord.com";
pub const OIDC: &str = "https://idp.example.com/realms/home";

/// The migration that introduced `user_identities`; tests seed the schema just before it.
pub const LINKED_IDENTITIES: i64 = 23;

/// Inserts a user the way a pre-069 Keel did: one row in `users`, no identity.
pub async fn seed_user(
    pool: &PgPool,
    issuer: &str,
    subject: &str,
    name: &str,
    role: &str,
    disabled: bool,
) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "insert into users (id, issuer, subject, display_name, email, instance_role, disabled_at) \
         values ($1, $2, $3, $4, $5, $6, case when $7 then now() end)",
    )
    .bind(id)
    .bind(issuer)
    .bind(subject)
    .bind(name)
    .bind(format!("{subject}@example.org"))
    .bind(role)
    .bind(disabled)
    .execute(pool)
    .await
    .expect("seed user");
    id
}

/// The provider id web-auth reports for an issuer.
pub fn provider_of(issuer: &str) -> &'static str {
    match issuer {
        GITHUB => "github",
        DISCORD => "discord",
        _ => "oidc",
    }
}

/// A sign-in as `(issuer, subject)` with no groups.
pub fn who<'a>(issuer: &'a str, subject: &'a str, name: &'a str) -> SignInIdentity<'a> {
    SignInIdentity {
        provider: provider_of(issuer),
        issuer,
        subject,
        display_name: name,
        email: None,
        groups: &[],
    }
}

/// One `user_identities` row, as the tests read it.
#[derive(Debug, sqlx::FromRow)]
pub struct IdentityRow {
    pub id: Uuid,
    pub user_id: Uuid,
    pub provider: String,
    pub issuer: String,
    pub subject: String,
    pub account_name: String,
    pub linked_via: String,
    pub last_used_at: Option<time::OffsetDateTime>,
}

/// A user's live identities, oldest first.
pub async fn live_identities(pool: &PgPool, user: Uuid) -> Vec<IdentityRow> {
    sqlx::query_as(
        "select id, user_id, provider, issuer, subject, account_name, linked_via, last_used_at \
         from user_identities where user_id = $1 and removed_at is null order by linked_at, id",
    )
    .bind(user)
    .fetch_all(pool)
    .await
    .expect("identities")
}
