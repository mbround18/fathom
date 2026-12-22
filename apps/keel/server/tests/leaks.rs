//! The secret-leak sweep (spec 055 T132, FR-021). One server, one real runner and one real
//! executor live through the flows that handle secrets, each secret a unique value:
//!
//! - credentials of every kind: created, replaced, sent to a host and used by a run that
//!   succeeds and one that fails, and a Git token used for a fetch that fails;
//! - a receiver secret: created, rotated, used for good and bad deliveries;
//! - an enrollment token, a join token, a pre-approved join token and an API token: issued,
//!   used, and refused when altered.
//!
//! Then nothing Keel or the host kept or said may hold any of them, as text, hex or base64: no
//! column of any table, no log line at any level (server, runner or executor), no reply to a
//! read command, no file left on the host, no argument of `ansible-playbook`.
//!
//! That includes secrets a task's result holds in a field that is never printed. What a playbook
//! itself prints, or gives as the reason a task failed, is stored as it was: Keel cannot know it
//! is a secret (`no_log` is the playbook's job). There is no audit export to sweep yet (T111).
//!
//! `ansible-playbook` is a script. Needs the test cluster (`KEEL_TEST_DATABASE_URL`); skips
//! without it.

mod common;
mod join_support;
mod real_relay;
mod repos;

use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use hmac::{Hmac, KeyInit, Mac};
use keel_protocol::cmd::CmdEnvelope;
use keel_protocol::governance::{ActionName, Label, TokenActions};
use keel_protocol::{
    Cmd, CredentialKind, Event, HostName, ObjectName, PreapprovedNameSpec, ReceiverProvider,
    RepoUrl, RequestId, SecretValue,
};
use keel_runner::executor::{ExecutorConfig, serve};
use keel_server::{hosts, join, runner_listener};
use real_relay::{INVENTORY_NAME, RunnerHostDir, SERVER_NAME, until};
use repos::{Harness, ORIGIN, Source, bind};
use serde_json::json;
use sha2::Sha256;
use tokio::net::{TcpListener, UnixListener};
use uuid::Uuid;
use web_passkeys::b64;

const MANIFEST: &str = "version: 1\nprofiles: { debian: {}, web: {} }\ninventories:\n  prod:\n    \
                        path: inventories/prod/hosts.yaml\njobs:\n  web:\n    \
                        playbook: playbooks/web.yaml\n    profiles: [debian]\n    \
                        inventory: prod\n    paths: ['playbooks/**']\n    \
                        credentials: [c-vault, c-env, c-vars]\n    \
                        env: { LEAK_ONE: c-value }\n";

/// Everything traced in this process: the server, the runner and the executor.
#[derive(Clone, Default)]
struct Logs(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Logs {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().expect("lock").extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// What base64 shows of `v` wherever it sits in the encoded text: the whole 3-byte groups at each
/// of the three alignments, in both alphabets.
fn b64_forms(v: &str) -> Vec<String> {
    (0..3)
        .flat_map(|skip| {
            let groups = &v.as_bytes()[skip..];
            let url = b64::encode(&groups[..groups.len() / 3 * 3]);
            [url.replace('-', "+").replace('_', "/"), url]
        })
        .collect()
}

/// Results as `keel_events` sends them, each holding a secret in a field that is never printed: a
/// file read by `slurp`, a unit's `ExecStart`, the message of a task that did not fail, and an
/// item of a loop. `HOST` is replaced by the host's name.
const RESULTS: &str = r#"
file=$(printf 'user=app\npassword=%s\n' "$LEAK_ONE" | base64 | tr -d '\n')
printf '{"v":1,"event":"ok","host":"HOST","task":"Read a file","task_id":"1","action":"slurp","result":{"changed":false,"content":"%s"}}\n' "$file" >&3
printf '{"v":1,"event":"changed","host":"HOST","task":"Restart","task_id":"2","action":"systemd_service","result":{"changed":true,"msg":"%s","status":{"ExecStart":"app %s"}}}\n' "$LEAK_ONE" "$LEAK_LINE" >&3
printf '{"v":1,"event":"failed","host":"HOST","task":"Loop","task_id":"3","action":"command","ignore_errors":true,"result":{"rc":1,"msg":"One or more items failed","results":[{"stdout":"%s"}]}}\n' "$LEAK_ONE" >&3
"#;

/// The secrets handed out so far, by what they are.
#[derive(Default)]
struct Secrets(Vec<(&'static str, String)>);

impl Secrets {
    fn add(&mut self, what: &'static str, value: impl Into<String>) -> String {
        let value = value.into();
        assert!(value.len() >= 16, "{what} is too short to search for");
        self.0.push((what, value.clone()));
        value
    }

    /// Which secrets `text` holds, in any encoding.
    fn found_in(&self, text: &str) -> Vec<&'static str> {
        let lower = text.to_ascii_lowercase();
        self.0
            .iter()
            .filter(|(_, v)| {
                let hex: String = v.bytes().map(|b| format!("{b:02x}")).collect();
                text.contains(v.as_str())
                    || lower.contains(&hex)
                    || b64_forms(v).iter().any(|f| text.contains(f))
            })
            .map(|(what, _)| *what)
            .collect()
    }

    fn assert_absent(&self, place: &str, text: &str) {
        let found = self.found_in(text);
        assert!(found.is_empty(), "{place} holds: {found:?}");
    }
}

async fn credential(h: &Harness, name: &str, kind: CredentialKind, value: &str) -> Uuid {
    let (_, out) = h
        .confirm(Cmd::PreviewCredentialCreate {
            workspace: h.workspace,
            name: ObjectName::new(name).expect("name"),
            kind,
            value: SecretValue::new(value).expect("value"),
        })
        .await;
    let [_, Event::Credentials { items }] = out.as_slice() else {
        panic!("credential create: {out:?}");
    };
    items
        .iter()
        .find(|c| c.name.as_str() == name)
        .expect("listed")
        .id
}

fn sign(secret: &str, body: &[u8]) -> String {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(secret.as_bytes()).expect("key");
    mac.update(body);
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// A Forgejo delivery signed with `secret`; also sends `secret` where GitLab would.
async fn deliver(h: &Harness, receiver: Uuid, secret: &str, sig: &str, id: &str) -> StatusCode {
    let body = json!({ "ref": "refs/heads/other", "repository": {} }).to_string();
    let sig = if sig.is_empty() {
        sign(secret, body.as_bytes())
    } else {
        sig.to_owned()
    };
    let req = Request::post(format!("/hooks/{receiver}"))
        .header("content-type", "application/json")
        .header("x-gitea-event", "push")
        .header("x-gitea-delivery", id)
        .header("x-gitea-signature", sig)
        .header("x-gitlab-token", secret)
        .body(Body::from(body))
        .expect("req");
    h.call(req).await.0
}

/// Runs `cmd` with an API token; returns the status and the raw reply.
async fn bearer(h: &Harness, token: &str, cmd: Cmd) -> (StatusCode, String) {
    let body = serde_json::to_vec(&CmdEnvelope {
        id: RequestId(1),
        cmd,
    })
    .expect("json");
    let req = Request::post("/api/v1/cmd")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ORIGIN, ORIGIN)
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::from(body))
        .expect("req");
    let (status, body) = h.call(req).await;
    (status, String::from_utf8_lossy(&body).into_owned())
}

/// Every row of every table, as `(table, json)`. `bytea` columns print as hex.
async fn tables(h: &Harness) -> Vec<(String, String)> {
    let names: Vec<(String,)> = sqlx::query_as(
        "select table_name::text from information_schema.tables \
         where table_schema = current_schema() and table_type = 'BASE TABLE'",
    )
    .fetch_all(&h.db.owner)
    .await
    .expect("tables");
    let mut out = Vec::new();
    for (name,) in names {
        let rows: Vec<(String,)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "select to_jsonb(t)::text from \"{name}\" t"
        )))
        .fetch_all(&h.db.owner)
        .await
        .unwrap_or_else(|e| panic!("{name}: {e}"));
        out.extend(rows.into_iter().map(|(r,)| (name.clone(), r)));
    }
    out
}

/// Every file under `dir`, as text.
fn files(dir: &Path) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(dir).expect("dir") {
        let path = e.expect("entry").path();
        if path.is_dir() {
            out.extend(files(&path));
        } else if path.is_file() {
            let bytes = std::fs::read(&path).expect("file");
            out.push((
                path.display().to_string(),
                String::from_utf8_lossy(&bytes).into_owned(),
            ));
        }
    }
    out
}

async fn run_state(h: &Harness, commit: &str) -> (Uuid, String) {
    until("the run to end", || async {
        sqlx::query_as::<_, (Uuid, String)>(
            "select id, state from runs where commit = $1 and ended_at is not null",
        )
        .bind(commit)
        .fetch_optional(&h.db.owner)
        .await
        .expect("runs")
    })
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn no_secret_is_kept_or_said() {
    let logs = Logs::default();
    let writer = logs.clone();
    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .init();
    let Some(h) = Harness::new("leaks").await else {
        return;
    };
    hosts::bootstrap(&h.app).await.expect("ssh bootstrap");
    join::bootstrap(&h.app).await.expect("join bootstrap");
    let mut secrets = Secrets::default();
    let unique = || Uuid::new_v4().simple().to_string();

    let src = Source::new(MANIFEST);
    src.commit(
        "inventories/prod/hosts.yaml",
        &format!("web:\n  hosts:\n    {INVENTORY_NAME}:\n"),
        "inventory",
    );
    src.push();
    let binding = bind(&h, &src).await;
    sqlx::query(
        "insert into approval_policies (id, workspace_id, priority, requires_approval) \
         values ($1, $2, 1, false)",
    )
    .bind(Uuid::now_v7())
    .bind(h.workspace)
    .execute(&h.db.owner)
    .await
    .expect("policy");

    // Credentials: each kind a host takes, first with a value that is then replaced.
    let mut sent = Vec::new();
    for (name, kind, old, new, wrap) in [
        (
            "c-vault",
            CredentialKind::VaultPassword,
            "old vault password",
            "vault password",
            "@",
        ),
        (
            "c-env",
            CredentialKind::Env,
            "old env line",
            "env line",
            "LEAK_LINE=@",
        ),
        (
            "c-vars",
            CredentialKind::SecretVars,
            "old secret var",
            "secret var",
            r#"{"leak_var":"@"}"#,
        ),
        (
            "c-value",
            CredentialKind::EnvValue,
            "old env value",
            "env value",
            "@",
        ),
    ] {
        let first = secrets.add(old, unique());
        let id = credential(&h, name, kind, &wrap.replace('@', &first)).await;
        let second = secrets.add(new, unique());
        h.confirm(Cmd::PreviewCredentialRotate {
            credential: id,
            value: SecretValue::new(wrap.replace('@', &second)).expect("value"),
        })
        .await;
        h.confirm(Cmd::PreviewCredentialGrant {
            credential: id,
            binding,
            profiles: vec![],
        })
        .await;
        sent.push(second);
    }

    // A Git token for a repository that cannot be fetched: refused while binding, and as the
    // stored error of a binding whose remote went away.
    let git_token = secrets.add("git token", unique());
    let git = credential(&h, "c-git", CredentialKind::GitHttpsToken, &git_token).await;
    let gone = "https://localhost:1/nobody/nothing.git";
    let other = Source::new(MANIFEST);
    let mut spec = repos::spec(&h, &other);
    spec.credential = Some(git);
    let mut unreachable = spec.clone();
    unreachable.url = RepoUrl::new(gone).expect("url");
    let out = h.cmd(Cmd::PreviewBindingCreate(unreachable)).await;
    assert_eq!(repos::op_error(&out), "fetch_failed");
    secrets.assert_absent("the refusal", &serde_json::to_string(&out).expect("json"));
    h.confirm(Cmd::PreviewBindingCreate(spec)).await;
    let (stopped,): (Uuid,) =
        sqlx::query_as("update repo_bindings set url = $2 where credential_id = $1 returning id")
            .bind(git)
            .bind(gone)
            .fetch_one(&h.db.owner)
            .await
            .expect("binding");
    h.cmd(Cmd::SyncBinding { binding: stopped }).await;
    let (error,): (Option<String>,) =
        sqlx::query_as("select last_sync_error from repo_bindings where id = $1")
            .bind(stopped)
            .fetch_one(&h.db.owner)
            .await
            .expect("binding");
    assert!(error.is_some_and(|e| !e.is_empty()));

    // The host: a real runner and executor. Its ansible-playbook proves it got the secrets by
    // copying them outside everything swept, and records its arguments, which are swept.
    let cas = h.app.ssh.get().expect("cas");
    let dir = RunnerHostDir::new(&cas.host.cert_authority_line(SERVER_NAME));
    let outside = tempfile::tempdir().expect("tempdir");
    let (got, args) = (outside.path().join("got"), outside.path().join("args"));
    let stats = json!({ "v": 1, "event": "stats", "stats": { INVENTORY_NAME: {
        "ok": 2, "changed": 1, "failures": 0, "unreachable": 0, "skipped": 0, "rescued": 0,
        "ignored": 0 } } });
    std::fs::create_dir_all(dir.venv.join("bin")).expect("bin");
    let playbook = dir.venv.join("bin/ansible-playbook");
    let exec_state = tempfile::tempdir().expect("tempdir");
    std::fs::write(
        &playbook,
        format!(
            "#!/bin/sh\necho \"$@\" >> '{args}'\n\
             {{ env; find '{state}' -type f \\( -name 'vault-*' -o -name secret_vars.yaml \\) \
             -exec cat {{}} +; }} >> '{got}'\n\
             {results}printf '%s\\n' '{stats}' >&3\necho ran\n\
             if grep -rqs FAIL '{state}' --include=web.yaml; then echo broke >&2; exit 2; fi\n",
            args = args.display(),
            got = got.display(),
            state = exec_state.path().display(),
            results = RESULTS.replace("HOST", INVENTORY_NAME),
        ),
    )
    .expect("playbook");
    std::fs::set_permissions(&playbook, std::fs::Permissions::from_mode(0o755)).expect("mode");
    let sockets = UnixListener::bind(&dir.socket).expect("executor socket");
    let cfg = ExecutorConfig::with_defaults(
        exec_state.path().to_owned(),
        dir.trust.clone(),
        dir.venv.clone(),
    );
    let executor = tokio::spawn(async move {
        while let Ok((conn, _)) = sockets.accept().await {
            let cfg = cfg.clone();
            tokio::spawn(async move { serve(conn, &cfg).await });
        }
    });

    // The enrollment token, used by the runner.
    let enroll = secrets.add("enrollment token", real_relay::mint(&h).await);
    secrets.add(
        "enrollment token's secret",
        enroll.split('.').nth(1).expect("secret part"),
    );
    dir.write_token(&enroll);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let direct = listener.local_addr().expect("addr").to_string();
    let serving = runner_listener::spawn(h.app.clone(), listener).expect("listener");
    let runner = dir.runner(vec![direct]);
    let runner = tokio::spawn(async move { runner.run_forever().await });
    let host = until("the runner to enroll", || async { dir.host_id() }).await;
    until("the runner to connect", || async { h.app.runs.path(host) }).await;

    // Two runs that use every credential: one succeeds, one fails.
    let mut runs = Vec::new();
    for (content, want) in [
        ("- hosts: all # one\n", "succeeded"),
        ("- hosts: all # FAIL\n", "failed"),
    ] {
        let commit = src.commit("playbooks/web.yaml", content, want);
        src.push();
        let out = h.cmd(Cmd::SyncBinding { binding }).await;
        assert!(
            matches!(out.as_slice(), [Event::BindingSynced { .. }]),
            "{out:?}"
        );
        let (run, state) = run_state(&h, &commit).await;
        assert_eq!(state, want);
        runs.push(run);
    }
    let got = std::fs::read_to_string(&got).expect("what the playbook got");
    for value in &sent {
        assert_eq!(got.matches(value.as_str()).count(), 2, "sent to both runs");
    }

    // A receiver secret, rotated, with good and bad deliveries.
    let (_, out) = h
        .confirm(Cmd::PreviewReceiverCreate {
            workspace: h.workspace,
            name: ObjectName::new("hook").expect("name"),
            provider: ReceiverProvider::Forgejo,
        })
        .await;
    let [_, Event::ReceiverSecret { url, secret }, ..] = out.as_slice() else {
        panic!("receiver: {out:?}");
    };
    let receiver: Uuid = url.rsplit('/').next().expect("id").parse().expect("uuid");
    let first = secrets.add("receiver secret", secret);
    let (_, out) = h
        .confirm(Cmd::PreviewReceiverRotate {
            receiver,
            previous_valid_for: None,
        })
        .await;
    let [_, Event::ReceiverSecret { secret, .. }, ..] = out.as_slice() else {
        panic!("rotate: {out:?}");
    };
    let second = secrets.add("rotated receiver secret", secret);
    for (secret, sig) in [(&first, ""), (&second, ""), (&second, "00")] {
        let status = deliver(&h, receiver, secret, sig, &Uuid::new_v4().to_string()).await;
        assert_eq!(status == StatusCode::UNAUTHORIZED, sig == "00", "{status}");
    }

    // Join tokens, ordinary and pre-approved. The signature is the part that must not be kept.
    let (_, join_token) = join_support::issue(&h).await;
    let (_, out) = h
        .confirm(Cmd::PreviewJoinTokenPreapprove {
            workspace: h.workspace,
            expires_in_hours: 24,
            names: vec![PreapprovedNameSpec {
                name: HostName::new("db-1").expect("name"),
                profiles: join_support::host_profiles(&["debian"]),
            }],
            auto_converge: None,
        })
        .await;
    let [_, Event::PreapprovedTokenSecret { token, .. }] = out.as_slice() else {
        panic!("preapprove: {out:?}");
    };
    for (what, sig, token, name) in [
        ("join token", "join token's signature", join_token, "web-7"),
        (
            "pre-approved token",
            "pre-approved token's signature",
            token.0.clone(),
            "db-1",
        ),
    ] {
        let token = secrets.add(what, token);
        secrets.add(sig, token.rsplit('.').next().expect("signature"));
        let key = join_support::runner_key();
        let bad = format!("{token}x");
        join_support::attempt(&h, &key, &bad, name, &join_support::peer(1)).await;
        join_support::attempt(&h, &key, &token, name, &join_support::peer(2)).await;
    }

    // An API token: used, then altered.
    let (_, out) = h
        .confirm(Cmd::PreviewApiTokenCreate {
            name: Label::new("ci").expect("label"),
            workspace: h.workspace,
            actions: TokenActions(vec![ActionName::new("list_hosts").expect("action")]),
            expires_in_days: 7,
        })
        .await;
    let api = out
        .iter()
        .find_map(|e| match e {
            Event::ApiTokenCreated { secret, .. } => Some(secret.0.clone()),
            _ => None,
        })
        .expect("api token");
    let api = secrets.add("API token", api);
    let list_hosts = || Cmd::ListHosts {
        workspace: h.workspace,
        profile: None,
        drift: None,
        changed_outside: None,
    };
    let (status, reply) = bearer(&h, &api, list_hosts()).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    secrets.assert_absent("the token's own reply", &reply);
    let (status, reply) = bearer(&h, &format!("{api}x"), list_hosts()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{reply}");
    secrets.assert_absent("the refusal", &reply);

    runner.abort();
    let _ = runner.await;
    executor.abort();
    serving.abort();

    // The sweep can see what it looks for: every secret, in every encoding.
    for (what, v) in &secrets.0 {
        let hex: String = v.bytes().map(|b| format!("{b:02X}")).collect();
        let b64 = b64::encode(v.as_bytes());
        let in_a_file = ["", "x", "xy"].map(|pad| b64::encode(format!("{pad}{v}\n").as_bytes()));
        for text in [v.clone(), hex, b64].into_iter().chain(in_a_file) {
            assert!(secrets.found_in(&format!("a {text} b")).contains(what));
        }
    }

    let rows = tables(&h).await;
    for table in [
        "audit_event",
        "run_events",
        "run_log_chunks",
        "deliveries",
        "join_requests",
    ] {
        assert!(rows.iter().any(|(t, _)| t == table), "{table} is empty");
    }
    // The results did arrive, with what a reader needs.
    let (failed,): (serde_json::Value,) = sqlx::query_as(
        "select data->'result' from run_events where kind = 'failed' and task = 'Loop' limit 1",
    )
    .fetch_one(&h.db.owner)
    .await
    .expect("a failed result");
    assert_eq!(
        failed,
        json!({ "rc": 1, "msg": "One or more items failed" })
    );
    for (table, row) in &rows {
        secrets.assert_absent(&format!("table {table}"), row);
    }

    let mut reads = vec![
        list_hosts(),
        Cmd::ListCredentials {
            workspace: h.workspace,
        },
        Cmd::ListReceivers {
            workspace: h.workspace,
        },
        Cmd::ListBindings {
            workspace: h.workspace,
        },
        Cmd::GetBinding { binding },
        Cmd::ListJobs { binding },
        Cmd::GetJoinToken {
            workspace: h.workspace,
        },
        Cmd::ListPreapprovedTokens {
            workspace: h.workspace,
            include_retired: Some(true),
        },
        Cmd::ListJoinRequests {
            workspace: h.workspace,
            state: None,
        },
        Cmd::ListApiTokens,
        Cmd::ListAudit {
            workspace: Some(h.workspace),
            actions: vec![],
            before: None,
            limit: None,
        },
    ];
    reads.extend(runs.iter().map(|&run| Cmd::GetRun { run }));
    for cmd in reads {
        let name = format!("{cmd:?}");
        let out = h.cmd(cmd).await;
        assert!(
            !matches!(out.first(), None | Some(Event::OpError { .. })),
            "{name}: {out:?}"
        );
        let text = serde_json::to_string(&out).expect("json");
        secrets.assert_absent(&format!("the reply to {name}"), &text);
    }

    let text = String::from_utf8_lossy(&logs.0.lock().expect("lock")).into_owned();
    for target in ["keel_server", "keel_runner"] {
        assert!(text.contains(target), "no log lines from {target}");
    }
    for line in text.lines() {
        let found = secrets.found_in(line);
        // The line's start names the module; the rest may hold the secret, so it is not printed.
        let start: String = line.chars().take(90).collect();
        assert!(found.is_empty(), "a log line holds {found:?}: {start}");
    }

    let args = std::fs::read_to_string(&args).expect("arguments");
    secrets.assert_absent("ansible-playbook's arguments", &args);
    for root in [exec_state.path(), &dir.state, &dir.trust] {
        for (path, text) in files(root) {
            secrets.assert_absent(&path, &text);
        }
    }
    h.finish().await;
}
