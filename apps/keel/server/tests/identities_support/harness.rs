//! The command and HTTP harness for the linked identity tests (spec 069): the real router over a
//! test database, with fake GitHub, Discord and OIDC providers that sign in whoever the
//! callback's `code` names.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use keel_core::ports::SystemClock;
use keel_protocol::{Cmd, CmdEnvelope, Event, EventEnvelope, PreviewId, RequestId};
use keel_server::config::{Config, Flags};
use keel_server::serve::{self, AppState};
use keel_server::signin::{self, Established};
use secrecy::SecretString;
use serde_json::{Value, json};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;
use web_auth::provider::{
    AuthRedirect, Completed, IdentityProvider, PendingLogin, ProviderError, Refreshed,
};
use web_auth::session::{Identity, Provider, Session, Tokens};

use super::{DISCORD, GITHUB, OIDC};
use crate::common::TestDb;

pub const ORIGIN: &str = "https://keel.example.com";

/// A provider that signs in whoever the callback's `code` names, as `acct-<code>`.
pub struct FakeProvider(pub Provider);

impl FakeProvider {
    fn issuer(&self) -> &'static str {
        match self.0 {
            Provider::Github => GITHUB,
            Provider::Discord => DISCORD,
            Provider::Oidc => OIDC,
        }
    }
}

fn tokens() -> Tokens {
    Tokens {
        id_token: SecretString::from(String::new()),
        access_token: SecretString::from("provider-access-token".to_owned()),
        refresh_token: None,
        expires_at: tokio::time::Instant::now() + Duration::from_secs(3600),
    }
}

#[async_trait::async_trait]
impl IdentityProvider for FakeProvider {
    fn id(&self) -> &'static str {
        self.0.as_str()
    }
    async fn authorize(&self, redirect: &Url) -> Result<AuthRedirect, ProviderError> {
        let state = web_auth::session::random_token();
        let mut url = Url::parse("https://provider.example/authorize").expect("url");
        url.query_pairs_mut()
            .append_pair("state", &state)
            .append_pair("redirect_uri", redirect.as_str());
        Ok(AuthRedirect {
            url,
            pending: PendingLogin {
                state,
                nonce: None,
                pkce_verifier: "v".into(),
                redirect: redirect.clone(),
            },
        })
    }
    async fn complete(
        &self,
        pending: PendingLogin,
        code: &str,
        state: &str,
    ) -> Result<Completed, ProviderError> {
        if pending.state != state {
            return Err(ProviderError::StateMismatch);
        }
        Ok(Completed {
            identity: Identity {
                provider: self.0,
                issuer: self.issuer().into(),
                sub: code.into(),
                username: format!("acct-{code}"),
                groups: vec![],
                email: None,
            },
            tokens: tokens(),
        })
    }
    async fn refresh(&self, _: &Session) -> Result<Refreshed, ProviderError> {
        Ok(Refreshed {
            tokens: tokens(),
            identity: None,
        })
    }
    fn end_session_url(&self, _: &Session) -> Option<Url> {
        None
    }
}

/// An HTTP answer: status, `Location` and the `Set-Cookie` name=value pairs.
#[derive(Debug)]
pub struct Answer {
    pub status: StatusCode,
    pub location: Option<String>,
    pub cookies: Vec<String>,
}

pub struct Harness {
    pub db: TestDb,
    pub app: AppState,
}

impl Harness {
    /// `extra`: more `KEEL_*` settings (a role mapping, the linking switch).
    pub async fn new(test: &str, extra: &[(&str, &str)]) -> Option<Self> {
        let db = TestDb::new(test).await?;
        Some(Self::over(db, extra))
    }

    pub fn over(db: TestDb, extra: &[(&str, &str)]) -> Self {
        let env: HashMap<String, String> = [
            ("KEEL_PUBLIC_URL", ORIGIN),
            ("KEEL_DATABASE_URL", "postgres://unused/keel"),
            ("KEEL_MASTER_KEY_FILE", "/nonexistent/master.key"),
            ("KEEL_GITHUB_CLIENT_ID", "gh-id"),
            ("KEEL_GITHUB_CLIENT_SECRET", "gh-secret"),
            ("KEEL_DISCORD_CLIENT_ID", "dc-id"),
            ("KEEL_DISCORD_CLIENT_SECRET", "dc-secret"),
            ("KEEL_OIDC_ISSUER", OIDC),
            ("KEEL_OIDC_CLIENT_ID", "keel"),
        ]
        .into_iter()
        .chain(extra.iter().copied())
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
        let cfg = Config::resolve(Flags::default(), &|k| env.get(k).cloned()).expect("config");
        let providers: serve::Providers = [Provider::Github, Provider::Discord, Provider::Oidc]
            .into_iter()
            .map(|p| {
                (
                    p.as_str(),
                    Arc::new(FakeProvider(p)) as Arc<dyn IdentityProvider>,
                )
            })
            .collect();
        let app = AppState::new(
            Arc::new(cfg),
            providers,
            db.app.clone(),
            Arc::new(SystemClock),
        );
        Self { db, app }
    }

    /// Signs `sub` in through `provider`, as the callback would.
    pub async fn sign_in(&self, provider: Provider, sub: &str, name: &str) -> Established {
        self.sign_in_with(provider, sub, name, &[]).await
    }

    /// [`Harness::sign_in`] carrying these groups (to match an OIDC role mapping).
    pub async fn sign_in_with(
        &self,
        provider: Provider,
        sub: &str,
        name: &str,
        groups: &[&str],
    ) -> Established {
        let issuer = match provider {
            Provider::Github => GITHUB,
            Provider::Discord => DISCORD,
            Provider::Oidc => OIDC,
        };
        let who = Identity {
            provider,
            issuer: issuer.into(),
            sub: sub.into(),
            username: name.into(),
            groups: groups.iter().map(|g| (*g).to_owned()).collect(),
            email: None,
        };
        signin::establish(
            &self.app,
            who,
            tokens(),
            json!({ "provider": provider.as_str() }),
        )
        .await
        .unwrap_or_else(|e| panic!("establish: {e:?}"))
    }

    /// Marks the session as having verified a passkey just now (step-up is then satisfied).
    pub async fn verified(&self, est: &Established) {
        sqlx::query("update sessions set verified_at = now() where id = $1")
            .bind(&est.session)
            .execute(&self.db.owner)
            .await
            .expect("verified");
    }

    /// Gives `user` a passkey row named `name` (no ceremony; step-up is faked by `verified`).
    pub async fn passkey(&self, user: Uuid, id: &str, name: &str) {
        sqlx::query(
            "insert into passkeys (id, user_id, name, credential) values ($1, $2, $3, '{}')",
        )
        .bind(id)
        .bind(user)
        .bind(name)
        .execute(&self.db.owner)
        .await
        .expect("passkey");
    }

    pub async fn try_cmd(&self, est: &Established, cmd: Cmd) -> (StatusCode, Vec<Event>) {
        let body = serde_json::to_vec(&CmdEnvelope {
            id: RequestId(1),
            cmd,
        })
        .expect("json");
        let req = Request::post("/api/v1/cmd")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ORIGIN, ORIGIN)
            .header(header::COOKIE, session_cookie(est))
            .header("x-csrf-token", &est.csrf)
            .body(Body::from(body))
            .expect("req");
        let r = serve::router(self.app.clone())
            .oneshot(req)
            .await
            .expect("infallible");
        let status = r.status();
        let body = r.into_body().collect().await.expect("body").to_bytes();
        let events = serde_json::from_slice::<Vec<EventEnvelope>>(&body)
            .map(|v| v.into_iter().map(|e| e.event).collect())
            .unwrap_or_default();
        (status, events)
    }

    pub async fn cmd(&self, est: &Established, cmd: Cmd) -> Vec<Event> {
        let (status, events) = self.try_cmd(est, cmd).await;
        assert_eq!(status, StatusCode::OK);
        events
    }

    /// Sends a preview command and returns its `Preview`.
    pub async fn preview(&self, est: &Established, cmd: Cmd) -> keel_protocol::Preview {
        let events = self.cmd(est, cmd).await;
        match events.as_slice() {
            [Event::Preview(p)] => p.clone(),
            other => panic!("expected a Preview, got {other:?}"),
        }
    }

    pub async fn confirm(&self, est: &Established, id: PreviewId) -> Vec<Event> {
        self.cmd(
            est,
            Cmd::Confirm {
                preview_id: id,
                step_up: None,
            },
        )
        .await
    }

    /// Preview then confirm; returns the events after `Confirmed`.
    pub async fn apply(&self, est: &Established, cmd: Cmd) -> Vec<Event> {
        let p = self.preview(est, cmd).await;
        let mut events = self.confirm(est, p.preview_id).await;
        assert_eq!(
            events.first(),
            Some(&Event::Confirmed {
                preview_id: p.preview_id
            }),
            "{events:?}"
        );
        events.remove(0);
        events
    }

    /// A GET with these cookies (`name=value` pairs).
    pub async fn get(&self, path: &str, cookies: &[String]) -> Answer {
        let mut req = Request::get(path);
        if !cookies.is_empty() {
            req = req.header(header::COOKIE, cookies.join("; "));
        }
        let r = serve::router(self.app.clone())
            .oneshot(req.body(Body::empty()).expect("req"))
            .await
            .expect("infallible");
        Answer {
            status: r.status(),
            location: r
                .headers()
                .get(header::LOCATION)
                .map(|v| v.to_str().expect("ascii").to_owned()),
            cookies: r
                .headers()
                .get_all(header::SET_COOKIE)
                .iter()
                .map(|v| pair(v.to_str().expect("ascii")))
                .collect(),
        }
    }

    /// Follows a link URL with `est`'s session (if any) through the provider and back with
    /// `code`, returning the callback's answer.
    pub async fn follow_link(&self, url: &str, est: Option<&Established>, code: &str) -> Answer {
        let session: Vec<String> = est.map(session_cookie).into_iter().collect();
        let start = self.get(url, &session).await;
        let Some(to) = start
            .location
            .as_deref()
            .filter(|l| l.starts_with("https://provider.example/"))
        else {
            return start;
        };
        let to = Url::parse(to).expect("provider url");
        let state = to
            .query_pairs()
            .find(|(k, _)| k == "state")
            .map(|(_, v)| v.into_owned())
            .expect("state");
        let redirect = to
            .query_pairs()
            .find(|(k, _)| k == "redirect_uri")
            .map(|(_, v)| v.into_owned())
            .expect("redirect_uri");
        let path = Url::parse(&redirect).expect("redirect").path().to_owned();
        let mut cookies = session;
        cookies.extend(start.cookies.into_iter().filter(|c| !c.ends_with('=')));
        self.get(&format!("{path}?code={code}&state={state}"), &cookies)
            .await
    }

    pub async fn audit(&self) -> Vec<Value> {
        let rows: Vec<(Value,)> = sqlx::query_as(
            "select to_jsonb(a) - 'hash' - 'prev_hash' from audit_event a order by seq",
        )
        .fetch_all(&self.db.owner)
        .await
        .expect("audit rows");
        rows.into_iter().map(|r| r.0).collect()
    }

    pub async fn audited(&self, action: &str) -> Vec<Value> {
        self.audit()
            .await
            .into_iter()
            .filter(|r| r["action"] == action)
            .collect()
    }

    pub async fn epoch(&self, user: Uuid) -> i64 {
        sqlx::query_scalar("select authz_epoch from users where id = $1")
            .bind(user)
            .fetch_one(&self.db.owner)
            .await
            .expect("epoch")
    }

    pub async fn session_alive(&self, est: &Established) -> bool {
        sqlx::query_scalar("select exists (select 1 from sessions where id = $1)")
            .bind(&est.session)
            .fetch_one(&self.db.owner)
            .await
            .expect("session")
    }

    pub async fn sessions_of(&self, user: Uuid) -> i64 {
        sqlx::query_scalar("select count(*) from sessions where user_id = $1")
            .bind(user)
            .fetch_one(&self.db.owner)
            .await
            .expect("sessions")
    }
}

/// The `name=value` part of a `Set-Cookie`.
fn pair(set_cookie: &str) -> String {
    set_cookie.split(';').next().expect("pair").to_owned()
}

/// The session cookie pair of an established sign-in.
pub fn session_cookie(e: &Established) -> String {
    pair(e.cookies[0].to_str().expect("ascii"))
}

pub fn denied(action: &str, reason: &str) -> Event {
    Event::Denied {
        action: action.to_owned(),
        reason: reason.to_owned(),
    }
}
