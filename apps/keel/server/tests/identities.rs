//! Linked sign-in identities, foundation (spec 069 T003, T007): migration 0023 backfills one
//! identity per existing user, and sign-in runs through `user_identities` so every existing
//! account still reaches the same user and role (SC-002).

mod common;
mod identities_support;

use common::TestDb;
use identities_support::{
    DISCORD, GITHUB, LINKED_IDENTITIES, OIDC, live_identities, seed_user, who,
};
use keel_core::InstanceRole;
use keel_server::db;
use keel_server::identity::{self, SignInError};
use serde_json::json;
use time::{Duration, OffsetDateTime};

#[tokio::test]
async fn backfill_keeps_every_sign_in_on_its_user() {
    let Some(t) = TestDb::before("backfill_keeps_every_sign_in", LINKED_IDENTITIES - 1).await
    else {
        return;
    };
    let ada = seed_user(&t.owner, GITHUB, "1001", "Ada", "owner", false).await;
    let bob = seed_user(&t.owner, OIDC, "bob-sub", "Bob", "admin", false).await;
    let eve = seed_user(&t.owner, DISCORD, "3003", "Eve", "user", true).await;
    db::migrate(t.opts.clone()).await.expect("apply 0023");

    // Exactly one live identity each, with the user's own issuer and subject.
    for (user, issuer, subject, provider) in [
        (ada, GITHUB, "1001", "github"),
        (bob, OIDC, "bob-sub", "oidc"),
        (eve, DISCORD, "3003", "discord"),
    ] {
        let ids = live_identities(&t.app, user).await;
        assert_eq!(ids.len(), 1, "{subject}: {ids:?}");
        let i = &ids[0];
        assert_eq!((i.issuer.as_str(), i.subject.as_str()), (issuer, subject));
        assert_eq!(i.provider, provider);
        assert_eq!(i.linked_via, "backfill");
    }

    // Signing in through the backfilled identity reaches the same user, role unchanged.
    for (user, issuer, subject, role) in [
        (ada, GITHUB, "1001", InstanceRole::Owner),
        (bob, OIDC, "bob-sub", InstanceRole::Admin),
    ] {
        let backfilled = live_identities(&t.app, user).await.remove(0);
        let signed = identity::sign_in(&t.app, &who(issuer, subject, "Renamed"), None, json!({}))
            .await
            .expect("sign in");
        assert_eq!(signed.user.id, user);
        assert_eq!(signed.user.instance_role, role);
        assert_eq!(signed.identity, backfilled.id);
        assert!(!signed.bumped);
        let after = live_identities(&t.app, user).await.remove(0);
        assert_eq!(after.account_name, "Renamed", "refreshed from the provider");
        assert!(after.last_used_at.is_some(), "last used recorded");
    }

    // The disabled user's identity is backfilled and still refused.
    let refused = identity::sign_in(&t.app, &who(DISCORD, "3003", "Eve"), None, json!({})).await;
    assert!(matches!(refused, Err(SignInError::Disabled)), "{refused:?}");

    // find_user goes through identities too.
    let found = identity::find_user(&t.app, OIDC, "bob-sub").await.unwrap();
    assert_eq!(found.map(|u| u.id), Some(bob));
    assert!(
        identity::find_user(&t.app, OIDC, "nobody")
            .await
            .unwrap()
            .is_none()
    );
    t.drop().await;
}

#[tokio::test]
async fn new_sign_in_creates_user_and_identity_and_session_records_it() {
    let Some(t) = TestDb::new("new_sign_in_creates_user_and_identity").await else {
        return;
    };
    let first = identity::sign_in(&t.app, &who(GITHUB, "42", "Ada"), None, json!({}))
        .await
        .expect("first sign in");
    assert_eq!(first.user.instance_role, InstanceRole::Owner, "first user");
    let ids = live_identities(&t.app, first.user.id).await;
    assert_eq!(ids.len(), 1);
    assert_eq!(ids[0].id, first.identity);
    assert_eq!(ids[0].linked_via, "sign_in");
    assert_eq!(ids[0].provider, "github");
    assert_eq!(ids[0].account_name, "Ada");

    // The same account again is the same user and identity.
    let again = identity::sign_in(&t.app, &who(GITHUB, "42", "Ada"), None, json!({}))
        .await
        .expect("again");
    assert_eq!(
        (again.user.id, again.identity),
        (first.user.id, first.identity)
    );

    // Another account is another user.
    let other = identity::sign_in(&t.app, &who(DISCORD, "42", "Bob"), None, json!({}))
        .await
        .expect("other");
    assert_ne!(other.user.id, first.user.id);
    assert_eq!(other.user.instance_role, InstanceRole::User);

    // The session records the method it came through.
    let expires = OffsetDateTime::now_utc() + Duration::hours(1);
    identity::open_session(&t.app, "sess-1", &first.user, first.identity, expires)
        .await
        .expect("open session");
    let stored: Option<uuid::Uuid> =
        sqlx::query_scalar("select identity_id from sessions where id = 'sess-1'")
            .fetch_one(&t.app)
            .await
            .unwrap();
    assert_eq!(stored, Some(first.identity));
    t.drop().await;
}
