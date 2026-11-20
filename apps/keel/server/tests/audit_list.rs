//! Reading the audit log (spec 055 T115): `ListAudit`.
//!
//! - Newest first, paged by `seq` with `before`/`next`, and narrowed by action.
//! - With a workspace: that workspace's entries only, for anyone with View there; a token only
//!   on its own workspace.
//! - Without one: every entry, the instance's own included, for instance owners and admins from a
//!   session. Everyone else is `Denied` and the refusal is audited.
//! - Actors are named: a user by the name recorded with the event, a host by its inventory name.
//!
//! Needs the test cluster (`KEEL_TEST_DATABASE_URL`); skips without it.

mod common;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use common::TestDb;
use http_body_util::BodyExt;
use keel_core::ports::SystemClock;
use keel_protocol::{
    ActionName, AuditDecision, AuditEntryInfo, Cmd, CmdEnvelope, Event, EventEnvelope,
    GrantProfiles, Label, PreviewId, RequestId, Slug, TeamRole, TokenActions,
};
use keel_server::audit::{self, Actor, Decision, Entry};
use keel_server::config::{Config, Flags};
use keel_server::serve::{self, AppState};
use keel_server::signin::{self, Established};
use secrecy::SecretString;
use serde_json::json;
use tower::ServiceExt;
use uuid::Uuid;
use web_auth::session::{Identity, Provider, Tokens};

const ORIGIN: &str = "https://keel.example.com";

struct Harness {
    db: TestDb,
    app: AppState,
}

impl Harness {
    async fn new(test: &str) -> Option<Self> {
        let db = TestDb::new(test).await?;
        let env: HashMap<&str, String> = HashMap::from([
            ("KEEL_PUBLIC_URL", ORIGIN.to_owned()),
            ("KEEL_DATABASE_URL", "postgres://unused/keel".to_owned()),
            ("KEEL_MASTER_KEY_FILE", "/nonexistent/master.key".to_owned()),
            ("KEEL_GITHUB_CLIENT_ID", "gh-id".to_owned()),
            ("KEEL_GITHUB_CLIENT_SECRET", "gh-secret".to_owned()),
        ]);
        let cfg = Config::resolve(Flags::default(), &|k| env.get(k).cloned()).expect("config");
        let providers = serve::build_providers(&cfg).await.expect("providers");
        let app = AppState::new(
            Arc::new(cfg),
            providers,
            db.app.clone(),
            Arc::new(SystemClock),
        );
        Some(Self { db, app })
    }

    async fn sign_in(&self, sub: &str, name: &str) -> Established {
        let who = Identity {
            provider: Provider::Github,
            issuer: "https://github.com".into(),
            sub: sub.into(),
            username: name.into(),
            groups: vec![],
            email: None,
        };
        let tokens = Tokens {
            id_token: SecretString::from(String::new()),
            access_token: SecretString::from("provider-access-token".to_owned()),
            refresh_token: None,
            expires_at: tokio::time::Instant::now() + Duration::from_secs(3600),
        };
        signin::establish(&self.app, who, tokens, json!({ "provider": "github" }))
            .await
            .unwrap_or_else(|e| panic!("establish: {e:?}"))
    }

    async fn verified(&self, est: &Established) {
        sqlx::query("update sessions set verified_at = now() where id = $1")
            .bind(&est.session)
            .execute(&self.db.owner)
            .await
            .expect("verified");
    }

    async fn send(&self, req: Request<Body>) -> Vec<Event> {
        let r = serve::router(self.app.clone())
            .oneshot(req)
            .await
            .expect("infallible");
        assert_eq!(r.status(), StatusCode::OK);
        let body = r.into_body().collect().await.expect("body").to_bytes();
        serde_json::from_slice::<Vec<EventEnvelope>>(&body)
            .map(|v| v.into_iter().map(|e| e.event).collect())
            .unwrap_or_default()
    }

    async fn cmd(&self, est: &Established, cmd: Cmd) -> Vec<Event> {
        let body = serde_json::to_vec(&CmdEnvelope {
            id: RequestId(1),
            cmd,
        })
        .expect("json");
        let set = est.cookies[0].to_str().expect("ascii");
        let pair = set.split(';').next().expect("pair").to_owned();
        let req = Request::post("/api/v1/cmd")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ORIGIN, ORIGIN)
            .header(header::COOKIE, pair)
            .header("x-csrf-token", &est.csrf)
            .body(Body::from(body))
            .expect("req");
        self.send(req).await
    }

    async fn bearer(&self, token: &str, cmd: Cmd) -> Vec<Event> {
        let body = serde_json::to_vec(&CmdEnvelope {
            id: RequestId(2),
            cmd,
        })
        .expect("json");
        let req = Request::post("/api/v1/cmd")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::from(body))
            .expect("req");
        self.send(req).await
    }

    /// Preview then confirm; returns the events after `Confirmed`.
    async fn apply(&self, est: &Established, cmd: Cmd) -> Vec<Event> {
        let events = self.cmd(est, cmd).await;
        let [Event::Preview(p)] = events.as_slice() else {
            panic!("expected a Preview, got {events:?}");
        };
        let id: PreviewId = p.preview_id;
        let mut events = self
            .cmd(
                est,
                Cmd::Confirm {
                    preview_id: id,
                    step_up: None,
                },
            )
            .await;
        assert_eq!(events.first(), Some(&Event::Confirmed { preview_id: id }));
        events.remove(0);
        events
    }

    async fn workspace(&self, owner: &Established, slug: &str) -> Uuid {
        let events = self
            .apply(
                owner,
                Cmd::PreviewWorkspaceCreate {
                    slug: Slug::new(slug).unwrap(),
                    name: Label::new(slug.to_uppercase()).unwrap(),
                },
            )
            .await;
        let Some(Event::Workspaces { items }) = events.last() else {
            panic!("expected Workspaces, got {events:?}");
        };
        items.iter().find(|w| w.slug == slug).expect("created").id
    }

    /// Puts `user` in a new team with `role` on `ws`.
    async fn grant(&self, owner: &Established, user: Uuid, ws: Uuid, role: TeamRole) {
        let events = self
            .apply(
                owner,
                Cmd::PreviewTeamCreate {
                    name: Label::new("viewers").unwrap(),
                },
            )
            .await;
        let Some(Event::Teams { items }) = events.last() else {
            panic!("expected Teams, got {events:?}");
        };
        let team = items.iter().find(|t| t.name == "viewers").expect("team").id;
        self.apply(owner, Cmd::PreviewTeamMemberAdd { team, user })
            .await;
        self.apply(
            owner,
            Cmd::PreviewGrantAdd {
                team,
                workspace: ws,
                role,
                profiles: GrantProfiles::default(),
            },
        )
        .await;
    }

    /// Records one allowed event directly.
    async fn record(&self, actor: &Actor, action: &str, ws: Option<Uuid>) {
        self.record_on(actor, action, ws, Uuid::from_u128(77)).await;
    }

    /// Records one allowed event against `host`.
    async fn record_on(&self, actor: &Actor, action: &str, ws: Option<Uuid>, host: Uuid) {
        let mut tx = self.db.app.begin().await.unwrap();
        audit::record(
            &mut tx,
            Entry {
                actor,
                action,
                workspace: ws.map(keel_core::WorkspaceId),
                target: json!({"host": host.to_string()}),
                decision: Decision::Allowed,
                reason: None,
                context: json!({}),
            },
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }

    async fn list(&self, est: &Established, cmd: Cmd) -> (Vec<AuditEntryInfo>, Option<i64>) {
        let events = self.cmd(est, cmd).await;
        match events.as_slice() {
            [Event::AuditEntries { items, next, .. }] => (items.clone(), *next),
            other => panic!("expected AuditEntries, got {other:?}"),
        }
    }
}

fn list(workspace: Option<Uuid>, actions: &[&str], before: Option<i64>, limit: u32) -> Cmd {
    Cmd::ListAudit {
        workspace,
        actions: actions.iter().map(|a| (*a).to_owned()).collect(),
        before,
        limit: Some(limit),
    }
}

fn denied(reason: &str) -> Vec<Event> {
    vec![Event::Denied {
        action: "list_audit".into(),
        reason: reason.into(),
    }]
}

#[tokio::test]
async fn newest_first_paged_and_filtered() {
    let Some(h) = Harness::new("audit_list_paged").await else {
        return;
    };
    let alice = h.sign_in("1", "alice").await;
    h.verified(&alice).await;
    let ws = h.workspace(&alice, "web").await;
    for _ in 0..5 {
        h.record(&Actor::System, "host_revoked", Some(ws)).await;
    }

    // An owner, with no workspace: everything, the instance's own sign-in included.
    let (all, next) = h.list(&alice, list(None, &[], None, 200)).await;
    assert_eq!(next, None);
    assert!(all.windows(2).all(|w| w[0].seq > w[1].seq), "newest first");
    let sign_in = all.iter().find(|e| e.action == "sign_in").expect("sign_in");
    assert_eq!(sign_in.workspace, None);
    assert_eq!(sign_in.actor_name.as_deref(), Some("alice"));
    let created = all
        .iter()
        .find(|e| e.action == "workspace_create")
        .expect("workspace_create");
    assert_eq!(created.workspace_name.as_deref(), Some("WEB"));
    assert_eq!(created.decision, AuditDecision::Allowed);

    // Pages of two follow on without gaps or overlaps.
    let (p1, n1) = h
        .list(&alice, list(Some(ws), &["host_revoked"], None, 2))
        .await;
    let (p2, n2) = h
        .list(&alice, list(Some(ws), &["host_revoked"], n1, 2))
        .await;
    let (p3, n3) = h
        .list(&alice, list(Some(ws), &["host_revoked"], n2, 2))
        .await;
    assert_eq!((p1.len(), p2.len(), p3.len()), (2, 2, 1));
    assert_eq!(n1, Some(p1[1].seq));
    assert_eq!(n2, Some(p2[1].seq));
    assert_eq!(n3, None);
    let seqs: Vec<i64> = p1.iter().chain(&p2).chain(&p3).map(|e| e.seq).collect();
    assert!(seqs.windows(2).all(|w| w[0] > w[1]), "{seqs:?}");
    assert!(
        p1.iter()
            .chain(&p2)
            .chain(&p3)
            .all(|e| e.action == "host_revoked" && e.workspace == Some(ws))
    );

    // A bad filter is refused, not ignored.
    let events = h
        .cmd(&alice, list(None, &[&"x".repeat(65)], None, 10))
        .await;
    assert!(matches!(&events[..], [Event::OpError { code, .. }] if code == "invalid"));
    h.db.drop().await;
}

#[tokio::test]
async fn a_viewer_reads_only_their_workspace_and_refusals_are_audited() {
    let Some(h) = Harness::new("audit_list_scope").await else {
        return;
    };
    let alice = h.sign_in("1", "alice").await;
    let bob = h.sign_in("2", "bob").await;
    h.verified(&alice).await;
    let mine = h.workspace(&alice, "mine").await;
    let other = h.workspace(&alice, "other").await;
    h.grant(&alice, bob.user.id, mine, TeamRole::Viewer).await;
    h.record(&Actor::System, "host_revoked", Some(mine)).await;
    h.record(&Actor::System, "host_revoked", Some(other)).await;

    let (items, _) = h.list(&bob, list(Some(mine), &[], None, 200)).await;
    assert!(!items.is_empty());
    assert!(items.iter().all(|e| e.workspace == Some(mine)));

    assert_eq!(
        h.cmd(&bob, list(Some(other), &[], None, 10)).await,
        denied("no_grant")
    );
    assert_eq!(
        h.cmd(&bob, list(None, &[], None, 10)).await,
        denied("instance_admin_only")
    );

    // Both refusals are in the log, against the workspace asked for (or none).
    let (log, _) = h.list(&alice, list(None, &["list_audit"], None, 10)).await;
    assert_eq!(log.len(), 2, "{log:?}");
    assert!(
        log.iter()
            .all(|e| e.decision == AuditDecision::Denied
                && e.actor == format!("user:{}", bob.user.id))
    );
    assert_eq!(log[0].workspace, None);
    assert_eq!(log[0].reason.as_deref(), Some("instance_admin_only"));
    assert_eq!(log[1].workspace, Some(other));
    h.db.drop().await;
}

#[tokio::test]
async fn a_token_reads_only_its_own_workspace() {
    let Some(h) = Harness::new("audit_list_token").await else {
        return;
    };
    let alice = h.sign_in("1", "alice").await;
    h.verified(&alice).await;
    let ws = h.workspace(&alice, "infra").await;
    let other = h.workspace(&alice, "other").await;
    let created = h
        .apply(
            &alice,
            Cmd::PreviewApiTokenCreate {
                name: Label::new("audit").unwrap(),
                workspace: ws,
                actions: TokenActions(vec![ActionName::new("list_audit").unwrap()]),
                expires_in_days: 1,
            },
        )
        .await;
    let Some(Event::ApiTokenCreated { secret, .. }) = created.first() else {
        panic!("{created:?}");
    };
    let secret = secret.0.clone();

    let events = h.bearer(&secret, list(Some(ws), &[], None, 10)).await;
    assert!(
        matches!(&events[..], [Event::AuditEntries { items, .. }] if items.iter().all(|e| e.workspace == Some(ws))),
        "{events:?}"
    );
    assert_eq!(
        h.bearer(&secret, list(Some(other), &[], None, 10)).await,
        denied("token_scope")
    );
    assert_eq!(
        h.bearer(&secret, list(None, &[], None, 10)).await,
        denied("token_scope")
    );
    h.db.drop().await;
}

#[tokio::test]
async fn hosts_are_named_as_actor_and_target() {
    let Some(h) = Harness::new("audit_list_host_actor").await else {
        return;
    };
    let alice = h.sign_in("1", "alice").await;
    h.verified(&alice).await;
    let ws = h.workspace(&alice, "web").await;
    let host = Uuid::now_v7();
    sqlx::query("insert into hosts (id, workspace_id, inventory_name) values ($1, $2, 'web-1')")
        .bind(host)
        .bind(ws)
        .execute(&h.db.owner)
        .await
        .unwrap();
    h.record_on(
        &Actor::Host(host),
        "host_outside_runs_reported",
        Some(ws),
        host,
    )
    .await;
    let (items, _) = h
        .list(
            &alice,
            list(Some(ws), &["host_outside_runs_reported"], None, 10),
        )
        .await;
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].actor, format!("host:{host}"));
    assert_eq!(items[0].actor_name.as_deref(), Some("web-1"));
    // The target is named too; a host that is gone (or a bad id) names nothing.
    assert_eq!(items[0].names, json!({"host": "web-1"}));
    h.record(&Actor::System, "host_revoked", Some(ws)).await;
    let (gone, _) = h
        .list(&alice, list(Some(ws), &["host_revoked"], None, 10))
        .await;
    assert_eq!(gone[0].names, json!({}));
    h.db.drop().await;
}

#[tokio::test]
async fn a_pre_approved_claim_names_its_approver() {
    let Some(h) = Harness::new("audit_list_approver").await else {
        return;
    };
    let alice = h.sign_in("1", "alice").await;
    h.verified(&alice).await;
    let ws = h.workspace(&alice, "web").await;
    let mut tx = h.db.app.begin().await.unwrap();
    audit::record(
        &mut tx,
        Entry {
            actor: &Actor::System,
            action: "join_preapproved_claimed",
            workspace: Some(keel_core::WorkspaceId(ws)),
            target: json!({}),
            decision: Decision::Allowed,
            reason: None,
            context: json!({"approved_by": alice.user.id.to_string()}),
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let (items, _) = h
        .list(
            &alice,
            list(Some(ws), &["join_preapproved_claimed"], None, 10),
        )
        .await;
    assert_eq!(items.len(), 1);
    assert_eq!(
        items[0].names["approved_by"],
        json!(alice.user.display_name)
    );
    h.db.drop().await;
}
