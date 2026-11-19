//! Merging two users (spec 069 US2, T013, T015): an owner merges B into A in one audited,
//! all-or-nothing step, and history keeps B's name with "merged into A".
//!
//! Needs the test cluster (`KEEL_TEST_DATABASE_URL`); skips without it.

mod common;
mod identities_support;

use identities_support::harness::{Harness, denied};
use identities_support::{GITHUB, live_identities};
use keel_protocol::{Cmd, Event, InstanceRole, UserInfo};
use keel_server::identity;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;
use web_auth::session::Provider;

async fn exec(pool: &PgPool, sql: &str, ids: &[Uuid]) {
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.to_owned()));
    for id in ids {
        q = q.bind(*id);
    }
    q.execute(pool)
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"));
}

async fn team(pool: &PgPool, name: &str) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("insert into teams (id, name) values ($1, $2)")
        .bind(id)
        .bind(name)
        .execute(pool)
        .await
        .expect("team");
    id
}

async fn join(pool: &PgPool, team: Uuid, user: Uuid) {
    exec(
        pool,
        "insert into team_members (team_id, user_id) values ($1, $2)",
        &[team, user],
    )
    .await;
}

async fn workspace(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("insert into workspaces (id, slug, name) values ($1, $2, 'Web')")
        .bind(id)
        .bind(format!("web-{}", &id.simple().to_string()[24..]))
        .execute(pool)
        .await
        .expect("workspace");
    id
}

async fn token(pool: &PgPool, owner: Uuid, ws: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "insert into api_tokens (id, name, owner_user_id, workspace_id, actions, hash, \
         expires_at) values ($1, 'ci', $2, $3, '{}', $4, now() + interval '1 day')",
    )
    .bind(id)
    .bind(owner)
    .bind(ws)
    .bind(id.as_bytes().to_vec())
    .execute(pool)
    .await
    .expect("token");
    id
}

async fn signer(pool: &PgPool, user: Uuid, ws: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "insert into trusted_signers (id, workspace_id, kind, fingerprint, public_key, label, \
         user_id) values ($1, $2, 'ssh', $3, 'ssh-ed25519 AAAA', 'laptop', $4)",
    )
    .bind(id)
    .bind(ws)
    .bind(id.to_string())
    .bind(user)
    .execute(pool)
    .await
    .expect("signer");
    id
}

/// A succeeded run that waited for approval, approved by `approver`.
async fn approved_run(pool: &PgPool, ws: Uuid, approver: Uuid) -> Uuid {
    let run = Uuid::now_v7();
    sqlx::query(
        "insert into runs (id, workspace_id, job_name, trigger, commit, inventory_name, state, \
         approvals_needed, four_eyes, approval_expires_at) \
         values ($1, $2, 'deploy', 'manual', 'abc123', 'prod', 'succeeded', 1, false, \
         now() + interval '1 hour')",
    )
    .bind(run)
    .bind(ws)
    .execute(pool)
    .await
    .expect("run");
    sqlx::query(
        "insert into approvals (id, run_id, approver_user_id, kind, decision, approver_role) \
         values ($1, $2, $3, 'approval', 'approve', 'owner')",
    )
    .bind(Uuid::now_v7())
    .bind(run)
    .bind(approver)
    .execute(pool)
    .await
    .expect("approval");
    run
}

fn users(events: &[Event]) -> Vec<UserInfo> {
    match events.last() {
        Some(Event::Users { items }) => items.clone(),
        other => panic!("expected Users, got {other:?}"),
    }
}

async fn count(pool: &PgPool, sql: &str, id: Uuid) -> i64 {
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql.to_owned()))
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"))
}

#[tokio::test]
async fn an_owner_merges_b_into_a_and_everything_moves_once() {
    let Some(h) = Harness::new("merge_moves_everything", &[]).await else {
        return;
    };
    let ada = h.sign_in(Provider::Github, "1", "Ada").await; // owner (first user)
    let bea = h.sign_in(Provider::Discord, "2", "Bea").await;
    let bea2 = h.sign_in(Provider::Discord, "2", "Bea").await; // a second session of B
    let (a, b) = (ada.user.id, bea.user.id);
    h.verified(&ada).await;
    exec(
        &h.db.owner,
        "update users set instance_role = 'admin' where id = $1",
        &[b],
    )
    .await;
    let pool = &h.db.owner;
    let (shared, only_b) = (team(pool, "ops").await, team(pool, "web").await);
    join(pool, shared, a).await;
    join(pool, shared, b).await;
    join(pool, only_b, b).await;
    h.passkey(a, "cred-a", "YubiKey").await;
    h.passkey(b, "cred-b1", "YubiKey").await;
    h.passkey(b, "cred-b2", "Phone").await;
    let ws = workspace(pool).await;
    let tok = token(pool, b, ws).await;
    let key = signer(pool, b, ws).await;
    let run = approved_run(pool, ws, b).await;
    let b_identity = live_identities(&h.db.owner, b).await.remove(0).id;
    let epoch_b = h.epoch(b).await;

    // The preview lists what moves and changes nothing.
    let p = h
        .preview(&ada, Cmd::PreviewUserMerge { keep: a, merge: b })
        .await;
    assert!(p.step_up, "a merge needs step-up");
    for needle in [
        "Bea",
        "Ada",
        "discord",
        "YubiKey (Bea)",
        "Phone",
        "web",
        "ops",
        "ci",
        "laptop",
        "admin",
        "owner",
    ] {
        assert!(p.summary.contains(needle), "{needle} in {:?}", p.summary);
    }
    assert_eq!(
        live_identities(&h.db.owner, b).await.len(),
        1,
        "nothing moved"
    );

    // Confirm.
    let events = h.confirm(&ada, p.preview_id).await;
    assert_eq!(
        events.first(),
        Some(&Event::Confirmed {
            preview_id: p.preview_id
        })
    );
    let list = users(&events);
    let kept = list.iter().find(|u| u.id == a).expect("a");
    assert_eq!(kept.sign_in.len(), 2, "{kept:?}");
    let merged = list.iter().find(|u| u.id == b).expect("b");
    assert_eq!(merged.merged_into.as_ref().map(|m| m.id), Some(a));
    assert!(merged.disabled);

    // Identities, passkeys (renamed on clash), teams (shared once), token, signer.
    let ids = live_identities(&h.db.owner, a).await;
    assert_eq!(ids.len(), 2);
    assert!(ids.iter().any(|i| i.id == b_identity));
    let names: Vec<String> =
        sqlx::query_scalar("select name from passkeys where user_id = $1 order by name")
            .bind(a)
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(names, ["Phone", "YubiKey", "YubiKey (Bea)"]);
    let teams: Vec<Uuid> =
        sqlx::query_scalar("select team_id from team_members where user_id = $1 order by team_id")
            .bind(a)
            .fetch_all(pool)
            .await
            .unwrap();
    let mut want = vec![shared, only_b];
    want.sort();
    assert_eq!(teams, want);
    assert_eq!(
        count(
            pool,
            "select count(*) from team_members where user_id = $1",
            b
        )
        .await,
        0
    );
    assert_eq!(
        count(
            pool,
            "select count(*) from api_tokens where owner_user_id = $1",
            a
        )
        .await,
        1
    );
    assert_eq!(
        count(
            pool,
            "select count(*) from trusted_signers where user_id = $1",
            a
        )
        .await,
        1
    );

    // Role = max; B is marked, its epoch bumped and its sessions gone.
    let (role, merged_into, merged_at, disabled): (String, Option<Uuid>, bool, bool) =
        sqlx::query_as(
            "select instance_role, merged_into, merged_at is not null, disabled_at is not null \
             from users where id = $1",
        )
        .bind(b)
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(
        (merged_into, merged_at, disabled),
        (Some(a), true, true),
        "{role}"
    );
    assert_eq!(kept.instance_role, InstanceRole::Owner);
    assert!(h.epoch(b).await > epoch_b);
    assert_eq!(h.sessions_of(b).await, 0);
    assert!(!h.session_alive(&bea2).await);
    assert!(h.session_alive(&ada).await, "the owner's session survives");

    // One audit entry with the full target.
    let audit = h.audited("user_merge").await;
    assert_eq!(audit.len(), 1, "{audit:?}");
    let t = &audit[0]["target"];
    assert_eq!(t["keep"], json!(a));
    assert_eq!(t["merge"], json!(b));
    assert_eq!(t["identities"], json!([b_identity]));
    assert_eq!(t["passkeys"].as_array().map(Vec::len), Some(2));
    assert_eq!(t["teams_added"], json!([only_b]));
    assert_eq!(t["teams_dropped_duplicate"], json!([shared]));
    assert_eq!(t["tokens"], json!([tok]));
    assert_eq!(t["signing_keys"], json!([key]));
    assert_eq!(
        t["role_before"],
        json!({ "keep": "owner", "merge": "admin" })
    );
    assert_eq!(t["role_after"], "owner");
    assert_eq!(t["sessions_ended"], 2);

    // History keeps B's name, noting A (T015).
    let events = h.cmd(&ada, Cmd::GetRun { run }).await;
    let Some(Event::Run { run: info, .. }) = events.last() else {
        panic!("expected Run, got {events:?}");
    };
    let entry = &info.approval.as_ref().expect("approval").approvals[0];
    assert_eq!(entry.name, "Bea");
    assert_eq!(entry.merged_into_name.as_deref(), Some("Ada"));

    // A sign-in through B's former identity lands as A.
    let again = h.sign_in(Provider::Discord, "2", "Bea").await;
    assert_eq!(again.user.id, a);
    // ... and keeps A's name: a merged-in GitHub/Discord method doesn't rename the user.
    assert_eq!(again.user.display_name, "Ada");
    let name: String = sqlx::query_scalar("select display_name from users where id = $1")
        .bind(a)
        .fetch_one(&h.db.app)
        .await
        .unwrap();
    assert_eq!(name, "Ada");
    h.db.drop().await;
}

#[tokio::test]
async fn merge_refusals() {
    let Some(h) = Harness::new("merge_refusals", &[]).await else {
        return;
    };
    let ada = h.sign_in(Provider::Github, "1", "Ada").await;
    let bea = h.sign_in(Provider::Github, "2", "Bea").await;
    let cid = h.sign_in(Provider::Github, "3", "Cid").await;
    let gone = h.sign_in(Provider::Github, "4", "Dot").await;
    let (a, b, c, d) = (ada.user.id, bea.user.id, cid.user.id, gone.user.id);
    h.verified(&ada).await;
    exec(
        &h.db.owner,
        "update users set instance_role = 'admin' where id = $1",
        &[c],
    )
    .await;
    exec(
        &h.db.owner,
        "update users set disabled_at = now() where id = $1",
        &[d],
    )
    .await;

    // An admin may not merge (audited).
    let events = h
        .cmd(&cid, Cmd::PreviewUserMerge { keep: c, merge: b })
        .await;
    assert_eq!(events, vec![denied("preview_user_merge", "owner_only")]);
    let audit = h.audited("user_merge").await;
    assert_eq!(audit.len(), 1);
    assert_eq!(audit[0]["decision"], "denied");
    assert_eq!(audit[0]["reason"], "owner_only");

    let refused = async |keep, merge| h.cmd(&ada, Cmd::PreviewUserMerge { keep, merge }).await;
    assert_eq!(
        refused(a, a).await,
        vec![denied("preview_user_merge", "self_merge")]
    );
    assert_eq!(
        refused(d, b).await,
        vec![denied("preview_user_merge", "keep_not_active")]
    );
    assert_eq!(
        refused(a, Uuid::now_v7()).await,
        vec![denied("preview_user_merge", "not_found")]
    );

    // Merge B into A, then B again is already merged.
    let events = h
        .apply(&ada, Cmd::PreviewUserMerge { keep: a, merge: b })
        .await;
    users(&events);
    assert_eq!(
        refused(c, b).await,
        vec![denied("preview_user_merge", "already_merged")]
    );

    // Something changes between preview and confirm: refused, nothing moves.
    let p = h
        .preview(&ada, Cmd::PreviewUserMerge { keep: a, merge: c })
        .await;
    let t = team(&h.db.owner, "late").await;
    join(&h.db.owner, t, c).await;
    let events = h.confirm(&ada, p.preview_id).await;
    assert_eq!(
        events,
        vec![
            Event::Confirmed {
                preview_id: p.preview_id
            },
            denied("user_merge", "changed_since_preview"),
        ]
    );
    assert_eq!(live_identities(&h.db.owner, c).await.len(), 1);
    let reasons: Vec<String> = h
        .audited("user_merge")
        .await
        .iter()
        .map(|r| r["reason"].as_str().unwrap_or("allowed").to_owned())
        .collect();
    assert!(
        reasons.contains(&"changed_since_preview".to_owned()),
        "{reasons:?}"
    );
    h.db.drop().await;
}

#[tokio::test]
async fn a_failed_merge_moves_nothing() {
    let Some(h) = Harness::new("merge_all_or_nothing", &[]).await else {
        return;
    };
    let ada = h.sign_in(Provider::Github, "1", "Ada").await;
    let bea = h.sign_in(Provider::Github, "2", "Bea").await;
    let (a, b) = (ada.user.id, bea.user.id);
    h.verified(&ada).await;
    h.passkey(b, "cred-b", "Phone").await;
    let t = team(&h.db.owner, "ops").await;
    join(&h.db.owner, t, b).await;
    // Fail the last step (marking B) so everything before it must roll back.
    for sql in [
        "create function refuse_merge() returns trigger language plpgsql as \
         $$ begin if new.merged_into is not null then raise exception 'boom'; end if; \
         return new; end $$",
        "create trigger refuse_merge before update on users for each row \
         execute function refuse_merge()",
    ] {
        exec(&h.db.owner, sql, &[]).await;
    }
    let p = h
        .preview(&ada, Cmd::PreviewUserMerge { keep: a, merge: b })
        .await;
    let events = h.confirm(&ada, p.preview_id).await;
    assert!(
        matches!(events.last(), Some(Event::OpError { code, .. }) if code == "internal"),
        "{events:?}"
    );
    assert_eq!(live_identities(&h.db.owner, b).await.len(), 1);
    assert_eq!(
        count(
            &h.db.owner,
            "select count(*) from passkeys where user_id = $1",
            b
        )
        .await,
        1
    );
    assert_eq!(
        count(
            &h.db.owner,
            "select count(*) from team_members where user_id = $1",
            b
        )
        .await,
        1
    );
    assert!(h.session_alive(&bea).await);
    assert!(
        identity::find_user(&h.db.app, GITHUB, "2")
            .await
            .unwrap()
            .is_some_and(|u| u.id == b)
    );
    assert!(h.audited("user_merge").await.is_empty());
    h.db.drop().await;
}
