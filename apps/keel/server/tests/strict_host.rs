//! A host that requires signed commits, end to end: Keel, a real `keel-runner` on the direct
//! listener and the real executor with `require_signed = true`, on one repository job.
//!
//! - While the binding is unsigned the host is refused before anything is sent to it.
//! - With signed mode on and a trusted signer, the first run waits for a baseline approval; the
//!   executor verifies the passkey assertion itself and runs the playbook.
//! - The next signed commit runs with no review, on the base in the host's own ledger.
//! - An unsigned commit waits in Reviews and never reaches the host.
//!
//! The runner and executor are this tree's, in process. To run the same test against released
//! binaries, set `KEEL_TEST_RUNNER_BIN_DIR` to a directory holding `keel-runner` and
//! `keel-executor`: a new server has to work with the runners already on hosts.
//!
//! `ansible-playbook` is a script that records its arguments. Needs the test cluster
//! (`KEEL_TEST_DATABASE_URL`); skips without it.

mod common;
mod real_relay;
mod repos;

use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use keel_protocol::{
    AssertionCredential, AttestationCredential, Cmd, Event, PasskeyAssertion, PasskeyCredential,
    PasskeyName, PasskeyPurpose, PasskeyResponse, ReviewComment, SignerKey, SignerKind,
    governance::Label as SignerLabel,
};
use keel_runner::executor::{ExecutorConfig, serve};
use keel_server::{hosts, runner_listener};
use real_relay::{INVENTORY_NAME, RunnerHostDir, SERVER_NAME, mint, until};
use repos::{Harness, ORIGIN, Source, bind, git};
use serde_json::{Value, json};
use tokio::net::{TcpListener, UnixListener};
use uuid::Uuid;
use web_passkeys::{StoredPasskey, b64};
use webauthn_authenticator_rs::WebauthnAuthenticator;
use webauthn_authenticator_rs::softpasskey::SoftPasskey;
use webauthn_rs::prelude::{CreationChallengeResponse, Passkey, RequestChallengeResponse, Url};

const MANIFEST: &str = "version: 1\nprofiles: { debian: {} }\ninventories:\n  prod:\n    \
                        path: inventories/prod/hosts.yaml\njobs:\n  web:\n    \
                        playbook: playbooks/web.yaml\n    profiles: [debian]\n    \
                        inventory: prod\n    paths: ['playbooks/**']\n";

type Authenticator = WebauthnAuthenticator<SoftPasskey>;

fn browser_json(mut v: Value) -> Value {
    let obj = v.as_object_mut().expect("credential object");
    obj.remove("extensions");
    let response = obj["response"].as_object_mut().expect("response");
    response.retain(|_, f| !f.is_null());
    v
}

fn attest(auth: &mut Authenticator, options: &Value) -> AttestationCredential {
    let ccr: CreationChallengeResponse =
        serde_json::from_value(json!({ "publicKey": options })).expect("creation options");
    let reg = auth
        .do_registration(Url::parse(ORIGIN).unwrap(), ccr)
        .expect("softpasskey registers");
    serde_json::from_value(browser_json(serde_json::to_value(reg).unwrap()))
        .expect("protocol attestation")
}

fn assert_with(auth: &mut Authenticator, options: &Value) -> AssertionCredential {
    let rcr: RequestChallengeResponse =
        serde_json::from_value(json!({ "publicKey": options })).expect("request options");
    let cred = auth
        .do_authentication(Url::parse(ORIGIN).unwrap(), rcr)
        .expect("softpasskey asserts");
    serde_json::from_value(browser_json(serde_json::to_value(cred).unwrap()))
        .expect("protocol assertion")
}

/// Registers the owner's passkey; returns it and the `approvers.json` that pins it.
async fn passkey(h: &Harness) -> (Authenticator, String) {
    let mut auth = WebauthnAuthenticator::new(SoftPasskey::new(true));
    let out = h
        .cmd(Cmd::PasskeyBegin {
            purpose: PasskeyPurpose::Register {
                name: PasskeyName::new("laptop").expect("name"),
            },
        })
        .await;
    let [Event::PasskeyChallenge(r)] = out.as_slice() else {
        panic!("challenge: {out:?}");
    };
    let credential = attest(&mut auth, &r.options);
    let out = h
        .cmd(Cmd::PasskeyFinish(PasskeyResponse {
            ceremony: r.ceremony,
            credential: PasskeyCredential::Attestation(credential),
        }))
        .await;
    assert!(
        !out.iter().any(|e| matches!(e, Event::OpError { .. })),
        "{out:?}"
    );
    let (id, credential): (String, sqlx::types::Json<Passkey>) =
        sqlx::query_as("select id, credential from passkeys")
            .fetch_one(&h.db.owner)
            .await
            .expect("passkey");
    let stored = StoredPasskey {
        id,
        name: "laptop".to_owned(),
        created: String::new(),
        last_used: None,
        credential: credential.0,
    };
    let (key, alg) = stored.pinned_key().expect("ES256 or EdDSA");
    let approvers = json!([{
        "label": "owner",
        "credential_id": stored.id,
        "public_key_cose": b64::encode(key),
        "alg": alg,
    }]);
    (auth, approvers.to_string())
}

/// An SSH signing key in `dir`: the private key's path and the public key line.
fn ssh_key(dir: &Path) -> (String, String) {
    let key = dir.join("signer");
    let out = std::process::Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-C", "signer", "-f"])
        .arg(&key)
        .output()
        .expect("ssh-keygen runs");
    assert!(out.status.success(), "{out:?}");
    let public = std::fs::read_to_string(dir.join("signer.pub")).expect("public key");
    (key.display().to_string(), public.trim().to_owned())
}

/// The released binaries to test against, if any.
fn bin_dir() -> Option<PathBuf> {
    std::env::var_os("KEEL_TEST_RUNNER_BIN_DIR").map(PathBuf::from)
}

/// The host's executor socket, one executor per connection, as `keel-executor.socket` does it.
fn start_executor(dir: &RunnerHostDir, state: PathBuf) -> tokio::task::JoinHandle<()> {
    let listener = UnixListener::bind(&dir.socket).expect("executor socket");
    let cfg = ExecutorConfig::with_defaults(state, dir.trust.clone(), dir.venv.clone());
    tokio::spawn(async move {
        while let Ok((conn, _)) = listener.accept().await {
            let cfg = cfg.clone();
            let Some(bins) = bin_dir() else {
                tokio::spawn(async move { serve(conn, &cfg).await });
                continue;
            };
            let conn = conn.into_std().expect("std socket");
            conn.set_nonblocking(false).expect("blocking");
            let mut child = tokio::process::Command::new(bins.join("keel-executor"))
                .arg("--state-dir")
                .arg(&cfg.state_dir)
                .arg("--trust-dir")
                .arg(&cfg.trust_dir)
                .arg("--venv")
                .arg(&cfg.venv)
                .stdin(Stdio::from(std::os::fd::OwnedFd::from(conn)))
                .kill_on_drop(true)
                .spawn()
                .expect("keel-executor starts");
            tokio::spawn(async move { child.wait().await });
        }
    })
}

/// The host's runner, dialling `direct` for Keel's name, until the task is aborted.
fn start_runner(dir: &RunnerHostDir, direct: String) -> tokio::task::JoinHandle<()> {
    let Some(bins) = bin_dir() else {
        let runner = dir.runner(vec![direct]);
        return tokio::spawn(async move { runner.run_forever().await });
    };
    let mut child = tokio::process::Command::new(bins.join("keel-runner"))
        .args(["--server", SERVER_NAME, "--dial", &direct])
        .arg("--trust-dir")
        .arg(&dir.trust)
        .arg("--state-dir")
        .arg(&dir.state)
        .arg("--executor-socket")
        .arg(&dir.socket)
        .arg("--venv")
        .arg(&dir.venv)
        .arg("--outside-log")
        .arg(dir.state.join("outside.jsonl"))
        .arg("--age-recipient-file")
        .arg(dir.state.join("age.pub"))
        .kill_on_drop(true)
        .spawn()
        .expect("keel-runner starts");
    tokio::spawn(async move {
        let status = child.wait().await;
        panic!("keel-runner exited: {status:?}");
    })
}

struct Fleet {
    h: Harness,
    src: Source,
    binding: Uuid,
}

impl Fleet {
    /// Commits `playbooks/web.yaml`, signed by the key at `key` if given, pushes and syncs.
    async fn push(&self, content: &str, key: Option<&str>) -> String {
        match key {
            None => {
                self.src.commit("playbooks/web.yaml", content, "unsigned");
            }
            Some(key) => {
                std::fs::write(self.src.work.join("playbooks/web.yaml"), content).expect("write");
                git(&self.src.work, &["add", "-A"]);
                let signing = format!("user.signingkey={key}");
                git(
                    &self.src.work,
                    &[
                        "-c",
                        "gpg.format=ssh",
                        "-c",
                        &signing,
                        "commit",
                        "-q",
                        "-S",
                        "-m",
                        "signed",
                    ],
                );
            }
        }
        self.src.push();
        let out = self
            .h
            .cmd(Cmd::SyncBinding {
                binding: self.binding,
            })
            .await;
        assert!(
            matches!(out.as_slice(), [Event::BindingSynced { .. }]),
            "{out:?}"
        );
        git(&self.src.work, &["rev-parse", "HEAD"])
    }

    /// The run of `commit`, once it exists.
    async fn run_of(&self, commit: &str) -> Uuid {
        until("a run of the pushed commit", || async {
            sqlx::query_as::<_, (Uuid,)>("select id from runs where commit = $1")
                .bind(commit)
                .fetch_optional(&self.h.db.owner)
                .await
                .expect("runs")
                .map(|r| r.0)
        })
        .await
    }

    async fn state(&self, run: Uuid) -> String {
        let (s,): (String,) = sqlx::query_as("select state from runs where id = $1")
            .bind(run)
            .fetch_one(&self.h.db.owner)
            .await
            .expect("run");
        s
    }

    /// Waits for the run to end; returns its state, and the host's state and refusal.
    async fn ended(&self, run: Uuid) -> (String, String, Option<String>) {
        until("the run to end", || async {
            sqlx::query_as::<_, (String, String, Option<String>)>(
                "select r.state, rh.state, rh.refusal from runs r \
                 join run_hosts rh on rh.run_id = r.id \
                 where r.id = $1 and r.ended_at is not null",
            )
            .bind(run)
            .fetch_optional(&self.h.db.owner)
            .await
            .expect("run")
        })
        .await
    }

    /// Approves the run's only review group with `auth`.
    async fn approve(&self, run: Uuid, auth: &mut Authenticator) {
        let (group, reason): (Uuid, String) =
            sqlx::query_as("select id, reason from review_groups where run_id = $1")
                .bind(run)
                .fetch_one(&self.h.db.owner)
                .await
                .expect("one review group");
        assert_eq!(reason, "baseline");
        let out = self
            .h
            .cmd(Cmd::PreviewOverride {
                group,
                comment: ReviewComment::new("Read the whole tree.").expect("comment"),
            })
            .await;
        let [Event::Preview(p), Event::OverrideChallenge(c)] = out.as_slice() else {
            panic!("override preview: {out:?}");
        };
        let step_up = PasskeyAssertion {
            ceremony: c.request.ceremony,
            credential: assert_with(auth, &c.request.options),
        };
        let out = self
            .h
            .cmd(Cmd::Confirm {
                preview_id: p.preview_id,
                step_up: Some(step_up),
            })
            .await;
        assert!(
            matches!(out.first(), Some(Event::Confirmed { .. })),
            "{out:?}"
        );
    }
}

#[tokio::test]
async fn a_strict_host_runs_signed_commits_and_nothing_else() {
    let Some(h) = Harness::new("strict_host").await else {
        return;
    };
    hosts::bootstrap(&h.app).await.expect("ssh bootstrap");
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

    // The host: strict policy, one trusted signer, one approver, a recording ansible-playbook.
    let (mut auth, approvers) = passkey(&h).await;
    let keys = tempfile::tempdir().expect("tempdir");
    let (private, public) = ssh_key(keys.path());
    let cas = h.app.ssh.get().expect("cas");
    let dir = RunnerHostDir::new(&cas.host.cert_authority_line(SERVER_NAME));
    let policy = std::fs::read_to_string(dir.trust.join("policy.toml")).expect("policy");
    std::fs::write(
        dir.trust.join("policy.toml"),
        format!("require_signed = true\n{policy}"),
    )
    .expect("policy");
    std::fs::write(dir.trust.join("signers"), format!("keel {public}\n")).expect("signers");
    std::fs::write(dir.trust.join("approvers.json"), approvers).expect("approvers");
    let calls = keys.path().join("calls");
    let stats = json!({ "v": 1, "event": "stats", "stats": { INVENTORY_NAME: {
        "ok": 2, "changed": 1, "failures": 0, "unreachable": 0, "skipped": 0, "rescued": 0,
        "ignored": 0 } } });
    let playbook = dir.venv.join("bin/ansible-playbook");
    std::fs::create_dir_all(dir.venv.join("bin")).expect("bin");
    std::fs::write(
        &playbook,
        format!(
            "#!/bin/sh\necho \"$@\" >> '{}'\nprintf '%s\\n' '{stats}' >&3\necho ran\n",
            calls.display()
        ),
    )
    .expect("playbook");
    std::fs::set_permissions(&playbook, std::fs::Permissions::from_mode(0o755)).expect("mode");
    let ran = || {
        std::fs::read_to_string(&calls)
            .unwrap_or_default()
            .lines()
            .count()
    };
    let exec_state = tempfile::tempdir().expect("tempdir");
    let executor = start_executor(&dir, exec_state.path().to_owned());

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let direct = listener.local_addr().expect("addr").to_string();
    let serving = runner_listener::spawn(h.app.clone(), listener).expect("listener");
    dir.write_token(&mint(&h).await);
    let runner = start_runner(&dir, direct);
    let host = until("the runner to enroll", || async { dir.host_id() }).await;
    until("the runner to connect", || async { h.app.runs.path(host) }).await;
    let strict: (bool,) = until("the host to report that it is strict", || async {
        sqlx::query_as("select require_signed from hosts where id = $1 and require_signed")
            .bind(host)
            .fetch_optional(&h.db.owner)
            .await
            .expect("host")
    })
    .await;
    assert!(strict.0);
    let f = Fleet { h, src, binding };

    // Unsigned binding: refused at once, and the host is never asked.
    let commit = f.push("- hosts: all # one\n", Some(&private)).await;
    let (state, _, refusal) = f.ended(f.run_of(&commit).await).await;
    assert_ne!(state, "succeeded");
    assert_eq!(refusal.as_deref(), Some("unsigned"));
    let touched: Vec<_> = std::fs::read_dir(exec_state.path())
        .expect("executor state")
        .map(|e| e.expect("entry").file_name())
        .collect();
    assert!(touched.is_empty(), "the executor saw the run: {touched:?}");
    assert_eq!(ran(), 0);

    // Signed mode, then a trusted signer. The first run needs a baseline approval.
    f.h.confirm(Cmd::PreviewSignedMode { binding, on: true })
        .await;
    f.h.confirm(Cmd::PreviewSignerAdd {
        workspace: f.h.workspace,
        kind: SignerKind::Ssh,
        public_key: SignerKey::new(public).expect("key"),
        label: SignerLabel::new("ci").expect("label"),
        user: None,
    })
    .await;
    let first = f.push("- hosts: all # two\n", Some(&private)).await;
    let run = f.run_of(&first).await;
    assert_eq!(f.state(run).await, "needs_review");
    assert_eq!(ran(), 0);
    f.approve(run, &mut auth).await;
    let ended = f.ended(run).await;
    assert_eq!(
        ended,
        ("succeeded".to_owned(), "succeeded".to_owned(), None)
    );
    assert_eq!(ran(), 1);

    // The next signed commit goes straight through.
    let second = f.push("- hosts: all # three\n", Some(&private)).await;
    let run = f.run_of(&second).await;
    let ended = f.ended(run).await;
    assert_eq!(
        ended,
        ("succeeded".to_owned(), "succeeded".to_owned(), None)
    );
    assert_eq!(ran(), 2);
    let ledger =
        std::fs::read_to_string(exec_state.path().join("ledger.jsonl")).expect("host ledger");
    assert!(
        ledger.contains(&first) && ledger.contains(&second),
        "{ledger}"
    );

    // An unsigned one waits, and does not reach the host.
    let third = f.push("- hosts: all # four\n", None).await;
    let run = f.run_of(&third).await;
    assert_eq!(f.state(run).await, "needs_review");
    assert_eq!(ran(), 2);

    runner.abort();
    let _ = runner.await;
    executor.abort();
    serving.abort();
    drop(dir);
    f.h.finish().await;
}
