//! Shared helpers for the spec 070 join tests (bulk accept and pre-approved tokens): a harness
//! with the CAs, the join signing key and the profiles `debian` and `web`, and helpers to join,
//! list and grant.

#![allow(dead_code)]

use keel_exec::ca::{CaKind, SshCa};
use keel_protocol::{Cmd, Event, HostProfiles, JoinRequestInfo, JoinTokenInfo, ProfileName};
use keel_server::hosts;
use keel_server::join::{self, JoinAttempt, JoinOutcome};
use keel_server::runner_listener::RunnerPath;
use russh::keys::ssh_key::public::KeyData;
use serde_json::Value;
use uuid::Uuid;

use crate::repos::{Harness, sign_in};

/// A harness with the CAs and the join signing key loaded and two profiles, `debian` and `web`.
pub async fn harness(test: &str) -> Option<Harness> {
    let h = Harness::new(test).await?;
    hosts::bootstrap(&h.app).await.expect("ssh bootstrap");
    join::bootstrap(&h.app).await.expect("join bootstrap");
    for name in ["debian", "web"] {
        sqlx::query("insert into profiles (id, workspace_id, name) values ($1, $2, $3)")
            .bind(Uuid::now_v7())
            .bind(h.workspace)
            .bind(name)
            .execute(&h.db.owner)
            .await
            .expect("profile");
    }
    Some(h)
}

pub fn runner_key() -> KeyData {
    SshCa::generate(CaKind::Runner)
        .expect("key")
        .key_data()
        .clone()
}

pub fn names(n: &[&str]) -> Vec<String> {
    n.iter().map(|&s| s.to_owned()).collect()
}

pub fn host_profiles(n: &[&str]) -> HostProfiles {
    HostProfiles(
        n.iter()
            .map(|p| ProfileName::new(*p).expect("profile"))
            .collect(),
    )
}

pub fn peer(n: u8) -> RunnerPath {
    RunnerPath::Direct {
        peer: Some(format!("203.0.113.{n}:40000").parse().expect("addr")),
    }
}

/// Issues the workspace's ordinary join token, suggesting `debian`.
pub async fn issue(h: &Harness) -> (JoinTokenInfo, String) {
    let (_, out) = h
        .confirm(Cmd::PreviewJoinTokenIssue {
            workspace: h.workspace,
            expires_in_days: 30,
            inventory_name: None,
            profiles: Some(host_profiles(&["debian"])),
        })
        .await;
    match out.as_slice() {
        [
            Event::Confirmed { .. },
            Event::JoinTokenSecret { info, token, .. },
        ] => (info.clone(), token.0.clone()),
        other => panic!("issue: {other:?}"),
    }
}

/// Joins as `name` with `token`, allowing `allowed`.
pub async fn attempt_allowing(
    h: &Harness,
    key: &KeyData,
    token: &str,
    name: &str,
    allowed: &[&str],
    path: &RunnerPath,
) -> JoinOutcome {
    let allowed = names(allowed);
    let a = JoinAttempt {
        token,
        inventory_name: name,
        allowed_profiles: &allowed,
        require_signed: false,
        hostname: name,
        os: "Debian GNU/Linux 13 (trixie)",
        arch: "x86_64",
        runner_version: "0.1.0",
    };
    join::join_key(&h.app, key, &a, path).await.expect("join")
}

/// Joins as `name` with `token`, allowing `debian` and `web`.
pub async fn attempt(
    h: &Harness,
    key: &KeyData,
    token: &str,
    name: &str,
    path: &RunnerPath,
) -> JoinOutcome {
    attempt_allowing(h, key, token, name, &["debian", "web"], path).await
}

/// A pending request from a new key as `name`.
pub async fn pending(h: &Harness, token: &str, name: &str, n: u8) -> Uuid {
    match attempt(h, &runner_key(), token, name, &peer(n)).await {
        JoinOutcome::Pending(id) => id,
        other => panic!("expected pending, got {other:?}"),
    }
}

pub async fn requests(h: &Harness) -> Vec<JoinRequestInfo> {
    match h
        .cmd(Cmd::ListJoinRequests {
            workspace: h.workspace,
            state: None,
        })
        .await
        .as_slice()
    {
        [Event::JoinRequests { items }] => items.clone(),
        other => panic!("list: {other:?}"),
    }
}

/// A signed-in user with `role` (`viewer`, `operator`, `ws_admin`) in the harness's workspace.
pub async fn member(h: &Harness, sub: &str, role: &str) -> keel_server::signin::Established {
    let est = sign_in(&h.app, sub, &format!("user-{sub}")).await;
    let team = Uuid::now_v7();
    sqlx::query("insert into teams (id, name) values ($1, $2)")
        .bind(team)
        .bind(format!("team-{sub}"))
        .execute(&h.db.owner)
        .await
        .expect("team");
    sqlx::query("insert into team_members (team_id, user_id) values ($1, $2)")
        .bind(team)
        .bind(est.user.id)
        .execute(&h.db.owner)
        .await
        .expect("member");
    sqlx::query("insert into grants (id, team_id, workspace_id, role) values ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(team)
        .bind(h.workspace)
        .bind(role)
        .execute(&h.db.owner)
        .await
        .expect("grant");
    est
}

/// Audit entries of `action`, as (target, context), oldest first.
pub async fn audited(h: &Harness, action: &str) -> Vec<(Value, Value)> {
    sqlx::query_as("select target, context from audit_event where action = $1 order by seq")
        .bind(action)
        .fetch_all(&h.db.owner)
        .await
        .expect("audit")
}

/// A host's assigned profiles, sorted.
pub async fn host_profile_names(h: &Harness, host: Uuid) -> Vec<String> {
    let rows: Vec<(String,)> = sqlx::query_as(
        "select p.name from host_profiles hp join profiles p on p.id = hp.profile_id \
         where hp.host_id = $1 order by p.name",
    )
    .bind(host)
    .fetch_all(&h.db.owner)
    .await
    .expect("host profiles");
    rows.into_iter().map(|r| r.0).collect()
}

/// Turns converge on, binds the spec 068 fixture repo and pins an inventory `prod` where
/// `web-1` is in `keel_nodes` and `k3s_servers`, so its `groups:` suggestion is `keel-node` and
/// `k3s-master`. Keep the returned source alive for the test.
pub async fn with_groups(h: &mut Harness) -> crate::repos::Source {
    h.app.cfg = std::sync::Arc::new(keel_server::config::Config {
        converge: true,
        ..(*h.app.cfg).clone()
    });
    let (src, _) = crate::repos::bind_converge_repo(h).await;
    let owner = &h.db.owner;
    let inventory = Uuid::now_v7();
    sqlx::query(
        "insert into inventories (id, workspace_id, name, source) \
         values ($1, $2, 'prod', 'managed')",
    )
    .bind(inventory)
    .bind(h.workspace)
    .execute(owner)
    .await
    .expect("inventory");
    let revision = Uuid::now_v7();
    sqlx::query(
        "insert into inventory_revisions (id, inventory_id, seq, content, content_hash, \
         status) values ($1, $2, 1, '{}', 'h1', 'valid')",
    )
    .bind(revision)
    .bind(inventory)
    .execute(owner)
    .await
    .expect("revision");
    sqlx::query(
        "insert into inventory_hosts (revision_id, host, groups) \
         values ($1, 'web-1', array['keel_nodes', 'k3s_servers'])",
    )
    .bind(revision)
    .execute(owner)
    .await
    .expect("inventory host");
    src
}

/// Makes the owner's session stale, so a step-up confirm is refused.
pub async fn stale(h: &Harness) {
    sqlx::query("update sessions set verified_at = null where id = $1")
        .bind(&h.owner.session)
        .execute(&h.db.owner)
        .await
        .expect("stale");
}
