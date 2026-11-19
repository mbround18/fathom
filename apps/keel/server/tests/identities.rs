//! Linked sign-in identities, foundation (spec 069 T003, T007): migration 0023 backfills one
//! identity per existing user, and sign-in runs through `user_identities` so every existing
//! account still reaches the same user and role (SC-002).

mod common;
mod identities_support;

use axum::http::StatusCode;
use common::TestDb;
use identities_support::harness::{Answer, Harness, denied, session_cookie};
use identities_support::{
    DISCORD, GITHUB, LINKED_IDENTITIES, OIDC, live_identities, seed_user, who,
};
use keel_core::InstanceRole;
use keel_protocol::{Cmd, Event, IdentityInfo, Provider as Pv};
use keel_server::db;
use keel_server::identity::{self, SignInError};
use keel_server::signin::Established;
use serde_json::json;
use time::{Duration, OffsetDateTime};
use web_auth::session::Provider;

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

// ---- US1: see how I sign in (T008) ---------------------------------------------------------

/// Links `(issuer, subject)` to `user` directly, as a finished link would.
async fn link_row(
    h: &Harness,
    user: uuid::Uuid,
    provider: &str,
    issuer: &str,
    subject: &str,
) -> uuid::Uuid {
    let id = uuid::Uuid::now_v7();
    sqlx::query(
        "insert into user_identities (id, user_id, provider, issuer, subject, account_name, \
         linked_via) values ($1, $2, $3, $4, $5, $6, 'link')",
    )
    .bind(id)
    .bind(user)
    .bind(provider)
    .bind(issuer)
    .bind(subject)
    .bind(format!("acct-{subject}"))
    .execute(&h.db.owner)
    .await
    .expect("link row");
    id
}

fn identities(events: &[Event]) -> Vec<IdentityInfo> {
    match events.last() {
        Some(Event::Identities { items }) => items.clone(),
        other => panic!("expected Identities, got {other:?}"),
    }
}

#[tokio::test]
async fn list_identities_shows_only_my_live_methods_with_current_and_sets_role() {
    let mapping = [
        ("KEEL_OIDC_ROLE_CLAIM", "groups"),
        ("KEEL_OIDC_USER_VALUES", "keel-users"),
    ];
    let Some(h) = Harness::new("list_identities_live_current", &mapping).await else {
        return;
    };
    let ada = h.sign_in(Provider::Github, "1", "Ada").await;
    let bob = h.sign_in(Provider::Github, "2", "Bob").await;
    let oidc = link_row(&h, ada.user.id, "oidc", OIDC, "ada-sub").await;
    let gone = link_row(&h, ada.user.id, "discord", DISCORD, "9").await;
    sqlx::query("update user_identities set removed_at = now() where id = $1")
        .bind(gone)
        .execute(&h.db.owner)
        .await
        .unwrap();
    link_row(&h, bob.user.id, "discord", DISCORD, "8").await;

    let items = identities(&h.cmd(&ada, Cmd::ListIdentities).await);
    assert_eq!(items.len(), 2, "{items:?}");
    let gh = items
        .iter()
        .find(|i| i.provider == Pv::Github)
        .expect("github");
    assert!(gh.current, "the session came through GitHub");
    assert!(!gh.sets_role);
    assert_eq!(gh.account_name, "Ada");
    assert!(gh.last_used_at.is_some());
    let o = items.iter().find(|i| i.id == oidc).expect("oidc");
    assert_eq!(o.provider, Pv::Oidc);
    assert!(!o.current);
    assert!(o.sets_role, "OIDC under a role mapping sets the role");
    assert!(o.last_used_at.is_none());

    // The user list carries each user's sign-in providers, sorted. (Under a mapping GitHub
    // sign-ins start as users: make Ada an admin to read it.)
    sqlx::query("update users set instance_role = 'admin' where id = $1")
        .bind(ada.user.id)
        .execute(&h.db.owner)
        .await
        .unwrap();
    let events = h.cmd(&ada, Cmd::ListUsers).await;
    let Some(Event::Users { items }) = events.last() else {
        panic!("expected Users, got {events:?}");
    };
    let a = items.iter().find(|u| u.id == ada.user.id).expect("ada");
    assert_eq!(a.sign_in, vec![Pv::Github, Pv::Oidc]);
    let b = items.iter().find(|u| u.id == bob.user.id).expect("bob");
    assert_eq!(b.sign_in, vec![Pv::Github, Pv::Discord]);
    h.db.drop().await;

    // Without a mapping nothing sets the role.
    let Some(plain) = Harness::new("list_identities_no_mapping", &[]).await else {
        return;
    };
    let carl = plain.sign_in(Provider::Oidc, "carl", "Carl").await;
    let items = identities(&plain.cmd(&carl, Cmd::ListIdentities).await);
    assert_eq!(items.len(), 1);
    assert!(items[0].current && !items[0].sets_role, "{items:?}");
    plain.db.drop().await;
}

#[tokio::test]
async fn a_backfilled_identity_is_current_for_a_session_from_before_0023() {
    let Some(h) = Harness::new("backfilled_identity_current", &[]).await else {
        return;
    };
    let ada = h.sign_in(Provider::Github, "1", "Ada").await;
    sqlx::query("update user_identities set linked_via = 'backfill' where user_id = $1")
        .bind(ada.user.id)
        .execute(&h.db.owner)
        .await
        .unwrap();
    sqlx::query("update sessions set identity_id = null where id = $1")
        .bind(&ada.session)
        .execute(&h.db.owner)
        .await
        .unwrap();
    let items = identities(&h.cmd(&ada, Cmd::ListIdentities).await);
    assert_eq!(items.len(), 1);
    assert!(items[0].current, "{items:?}");
    h.db.drop().await;
}

// ---- US3: add a sign-in method (T018) -------------------------------------------------------

/// Previews and confirms a link to `provider`; returns the `IdentityLinkReady` URL.
async fn link_url(h: &Harness, est: &Established, provider: Pv) -> String {
    let events = h.apply(est, Cmd::PreviewIdentityLink { provider }).await;
    match events.as_slice() {
        [Event::IdentityLinkReady { url }] => url.clone(),
        other => panic!("expected IdentityLinkReady, got {other:?}"),
    }
}

/// A signed-in user with a passkey and a fresh step-up.
async fn ready(h: &Harness, provider: Provider, sub: &str, name: &str) -> Established {
    let est = h.sign_in(provider, sub, name).await;
    h.passkey(est.user.id, &format!("cred-{sub}"), "Key").await;
    h.verified(&est).await;
    est
}

fn outcome(a: &Answer) -> &str {
    assert_eq!(a.status, StatusCode::SEE_OTHER, "{a:?}");
    a.location
        .as_deref()
        .and_then(|l| l.strip_prefix("/account/sign-in?link="))
        .unwrap_or_else(|| panic!("not an outcome redirect: {a:?}"))
}

#[tokio::test]
async fn link_adds_a_method_without_touching_the_session() {
    let Some(h) = Harness::new("link_success", &[]).await else {
        return;
    };
    let ada = ready(&h, Provider::Github, "1", "Ada").await;
    let url = link_url(&h, &ada, Pv::Discord).await;
    assert!(url.starts_with("/auth/link/"), "{url}");
    let before = h.sessions_of(ada.user.id).await;

    let answer = h.follow_link(&url, Some(&ada), "77").await;
    assert_eq!(outcome(&answer), "linked");
    assert!(
        answer.cookies.iter().all(|c| c.ends_with('=')),
        "no session cookie is set, only the login cookie cleared: {:?}",
        answer.cookies
    );
    assert_eq!(h.sessions_of(ada.user.id).await, before, "no new session");
    assert!(h.session_alive(&ada).await);

    let ids = live_identities(&h.db.owner, ada.user.id).await;
    assert_eq!(ids.len(), 2);
    let dc = ids
        .iter()
        .find(|i| i.provider == "discord")
        .expect("discord");
    assert_eq!(
        (dc.linked_via.as_str(), dc.account_name.as_str()),
        ("link", "acct-77")
    );
    assert_eq!(dc.subject, "77");

    let audit = h.audited("identity_link").await;
    let last = audit.last().expect("audited");
    assert_eq!(last["decision"], "allowed");
    assert_eq!(last["target"]["provider"], "discord");
    assert_eq!(last["target"]["account_name"], "acct-77");
    assert_eq!(last["target"]["identity"], json!(dc.id));
    assert!(!last.to_string().contains("provider-access-token"));

    // The ticket is single-use.
    let again = h.follow_link(&url, Some(&ada), "78").await;
    assert_eq!(outcome(&again), "invalid");
    assert_eq!(live_identities(&h.db.owner, ada.user.id).await.len(), 2);

    // Signing in through the new account lands as Ada.
    let via = h.sign_in(Provider::Discord, "77", "acct-77").await;
    assert_eq!(via.user.id, ada.user.id);
    // The sign-in audit names the method used.
    let signed = h.audited("sign_in").await;
    let last = signed.last().expect("sign_in audited");
    assert_eq!(last["context"]["identity"], json!(dc.id), "{last}");
    assert_eq!(last["context"]["provider"], "discord");
    h.db.drop().await;
}

#[tokio::test]
async fn link_refusals_change_nothing() {
    let Some(h) = Harness::new("link_refusals", &[]).await else {
        return;
    };
    let ada = ready(&h, Provider::Github, "1", "Ada").await;
    let bob = h.sign_in(Provider::Discord, "5", "Bob").await;

    // An account that belongs to someone else.
    let url = link_url(&h, &ada, Pv::Discord).await;
    let a = h.follow_link(&url, Some(&ada), "5").await;
    assert_eq!(outcome(&a), "belongs_to_other_user");
    assert_eq!(live_identities(&h.db.owner, bob.user.id).await.len(), 1);

    // One of Ada's own.
    let url = link_url(&h, &ada, Pv::Github).await;
    assert_eq!(
        outcome(&h.follow_link(&url, Some(&ada), "1").await),
        "already_yours"
    );

    // Expired.
    let url = link_url(&h, &ada, Pv::Discord).await;
    sqlx::query("update link_attempts set expires_at = now() - interval '1 second'")
        .execute(&h.db.owner)
        .await
        .unwrap();
    assert_eq!(
        outcome(&h.follow_link(&url, Some(&ada), "60").await),
        "expired"
    );

    // Another session of Ada's, Bob's session, no session: refused without using the ticket up.
    let ada2 = h.sign_in(Provider::Github, "1", "Ada").await;
    let url = link_url(&h, &ada, Pv::Discord).await;
    assert_eq!(
        outcome(&h.follow_link(&url, Some(&ada2), "61").await),
        "invalid"
    );
    assert_eq!(
        outcome(&h.follow_link(&url, Some(&bob), "61").await),
        "invalid"
    );
    assert_eq!(outcome(&h.follow_link(&url, None, "61").await), "invalid");
    assert_eq!(
        live_identities(&h.db.owner, ada.user.id).await.len(),
        1,
        "nothing linked by a refusal"
    );
    assert_eq!(
        outcome(&h.follow_link(&url, Some(&ada), "61").await),
        "linked"
    );

    // A user without a passkey cannot start.
    let carl = h.sign_in(Provider::Github, "3", "Carl").await;
    assert_eq!(
        h.cmd(
            &carl,
            Cmd::PreviewIdentityLink {
                provider: Pv::Discord
            }
        )
        .await,
        vec![denied("preview_identity_link", "no_passkey")]
    );

    let rows = h.audited("identity_link").await;
    let reasons: Vec<String> = rows
        .iter()
        .map(|r| r["reason"].as_str().unwrap_or("allowed").to_owned())
        .collect();
    for want in [
        "belongs_to_other_user",
        "already_yours",
        "expired",
        "invalid",
        "no_passkey",
        "allowed",
    ] {
        assert!(reasons.iter().any(|r| r == want), "{want} in {reasons:?}");
    }
    for row in rows {
        assert!(!row.to_string().contains("provider-access-token"));
    }
    h.db.drop().await;
}

#[tokio::test]
async fn link_mapping_required_and_disabled() {
    let required = [
        ("KEEL_OIDC_ROLE_CLAIM", "groups"),
        ("KEEL_OIDC_USER_VALUES", "keel-users"),
        ("KEEL_OIDC_ROLE_REQUIRED", "true"),
    ];
    let Some(h) = Harness::new("link_mapping_required", &required).await else {
        return;
    };
    let ada = h
        .sign_in_with(Provider::Oidc, "ada", "Ada", &["keel-users"])
        .await;
    h.passkey(ada.user.id, "cred-ada", "Key").await;
    h.verified(&ada).await;
    assert_eq!(
        h.cmd(
            &ada,
            Cmd::PreviewIdentityLink {
                provider: Pv::Github
            }
        )
        .await,
        vec![denied("preview_identity_link", "mapping_required")]
    );
    // The callback re-checks: an attempt started some other way is still refused.
    sqlx::query(
        "insert into link_attempts (id, ticket_sha256, user_id, session_id, provider, expires_at) \
         values ($1, sha256(convert_to('hand-made', 'UTF8')), $2, $3, 'github', \
         now() + interval '10 minutes')",
    )
    .bind(uuid::Uuid::now_v7())
    .bind(ada.user.id)
    .bind(&ada.session)
    .execute(&h.db.owner)
    .await
    .unwrap();
    let a = h.follow_link("/auth/link/hand-made", Some(&ada), "9").await;
    assert_eq!(outcome(&a), "mapping_required");
    assert_eq!(live_identities(&h.db.owner, ada.user.id).await.len(), 1);
    h.db.drop().await;

    let Some(off) = Harness::new("link_disabled", &[("KEEL_IDENTITY_LINKING", "false")]).await
    else {
        return;
    };
    let bob = ready(&off, Provider::Github, "2", "Bob").await;
    assert_eq!(
        off.cmd(
            &bob,
            Cmd::PreviewIdentityLink {
                provider: Pv::Discord
            }
        )
        .await,
        vec![denied("preview_identity_link", "link_disabled")]
    );
    let a = off
        .get("/auth/link/anything", &[session_cookie(&bob)])
        .await;
    assert_eq!(outcome(&a), "link_disabled");
    off.db.drop().await;
}

// ---- US4: remove a sign-in method (T023) ----------------------------------------------------

#[tokio::test]
async fn remove_a_method_ends_only_its_sessions() {
    let Some(h) = Harness::new("remove_method", &[]).await else {
        return;
    };
    let ada = ready(&h, Provider::Github, "1", "Ada").await;
    let dc = link_row(&h, ada.user.id, "discord", DISCORD, "7").await;
    let via_dc = h.sign_in(Provider::Discord, "7", "acct-7").await;
    assert_eq!(via_dc.user.id, ada.user.id);
    let bob = h.sign_in(Provider::Github, "2", "Bob").await;
    let bob_id = live_identities(&h.db.owner, bob.user.id).await.remove(0).id;

    let events = h
        .apply(&ada, Cmd::PreviewIdentityRemove { identity: dc })
        .await;
    let items = identities(&events);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].provider, Pv::Github);
    let removed: bool =
        sqlx::query_scalar("select removed_at is not null from user_identities where id = $1")
            .bind(dc)
            .fetch_one(&h.db.owner)
            .await
            .unwrap();
    assert!(removed);
    assert!(!h.session_alive(&via_dc).await, "its session ended");
    assert!(
        h.session_alive(&ada).await,
        "the remover's own session stays"
    );
    let audit = h.audited("identity_remove").await;
    assert_eq!(audit.len(), 1);
    assert_eq!(audit[0]["decision"], "allowed");
    assert_eq!(audit[0]["target"]["identity"], json!(dc));
    assert_eq!(audit[0]["target"]["provider"], "discord");
    assert_eq!(audit[0]["target"]["account_name"], "acct-7");
    assert_eq!(audit[0]["target"]["sessions_ended"], 1);

    // Never the last one; never someone else's.
    let gh = items[0].id;
    assert_eq!(
        h.cmd(&ada, Cmd::PreviewIdentityRemove { identity: gh })
            .await,
        vec![denied("preview_identity_remove", "last_method")]
    );
    assert_eq!(
        h.cmd(&ada, Cmd::PreviewIdentityRemove { identity: bob_id })
            .await,
        vec![denied("preview_identity_remove", "not_found")]
    );
    let reasons: Vec<serde_json::Value> = h
        .audited("identity_remove")
        .await
        .iter()
        .map(|r| r["reason"].clone())
        .collect();
    assert!(reasons.contains(&json!("last_method")), "{reasons:?}");
    assert!(reasons.contains(&json!("not_found")), "{reasons:?}");

    // The removed account now signs in as a new user.
    let later = h.sign_in(Provider::Discord, "7", "acct-7").await;
    assert_ne!(later.user.id, ada.user.id);
    h.db.drop().await;
}

#[tokio::test]
async fn removing_the_backfilled_method_ends_pre_0023_sessions() {
    let Some(h) = Harness::new("remove_backfilled", &[]).await else {
        return;
    };
    let old = h.sign_in(Provider::Github, "1", "Ada").await;
    let user = old.user.id;
    sqlx::query("update user_identities set linked_via = 'backfill' where user_id = $1")
        .bind(user)
        .execute(&h.db.owner)
        .await
        .unwrap();
    sqlx::query("update sessions set identity_id = null where id = $1")
        .bind(&old.session)
        .execute(&h.db.owner)
        .await
        .unwrap();
    let gh = live_identities(&h.db.owner, user).await.remove(0).id;
    link_row(&h, user, "discord", DISCORD, "7").await;
    let now = ready(&h, Provider::Discord, "7", "acct-7").await;
    assert_eq!(now.user.id, user);

    let items = identities(
        &h.apply(&now, Cmd::PreviewIdentityRemove { identity: gh })
            .await,
    );
    assert_eq!(items.len(), 1);
    assert!(items[0].current);
    assert!(!h.session_alive(&old).await, "the pre-0023 session ended");
    assert!(h.session_alive(&now).await);
    h.db.drop().await;
}
