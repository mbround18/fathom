//! `keel`: the Keel server binary (spec 055). A thin layer over `keel_server`.
//!
//! - `keel` serves.
//! - `keel migrate` applies database migrations.
//! - `keel audit verify` checks the audit hash chain.
//! - `keel keygen` writes a new master key.
//!
//! Exit codes: 0 success, 1 a check failed (audit chain broken), 2 refused (configuration or
//! start-up error).

use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use clap::Parser;
use keel_core::ports::SystemClock;
use keel_server::config::{self, AuditCommand, Cli, Command, Config, Flags, SshCaCommand};
use keel_server::{audit, db, hosts, runner_listener, seal, serve, sync, telemetry, tls};
use tokio::net::TcpListener;

/// Serving pool size.
const DB_POOL: u32 = 16;
/// How often expired in-memory sessions are swept.
const SESSION_SWEEP: Duration = Duration::from_secs(60);
const APPROVAL_SWEEP: Duration = Duration::from_secs(30);
/// How often runs in `waiting_checks` read the forge again (spec 068 US7).
const CHECKS_POLL: Duration = Duration::from_secs(30);
/// How often automatic runs look for a due turn or a new commit.
const AUTOMATIONS_POLL: Duration = Duration::from_secs(15);

fn main() -> ExitCode {
    let cli = Cli::parse();
    if cli.command.is_none() {
        return serve_main(cli.flags);
    }
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => return refuse(&format!("cannot start the async runtime: {e}")),
    };
    runtime.block_on(run(cli))
}

async fn run(cli: Cli) -> ExitCode {
    match cli.command {
        Some(Command::Migrate) => migrate(&cli.flags).await,
        Some(Command::Audit {
            command: AuditCommand::Verify,
        }) => audit_verify(&cli.flags).await,
        Some(Command::Keygen) => keygen(&cli.flags),
        Some(Command::SshCa {
            command: SshCaCommand::Show,
        }) => ssh_ca_show(&cli.flags).await,
        None => refuse("internal: serve runs outside this runtime"),
    }
}

fn refuse(msg: &str) -> ExitCode {
    eprintln!("keel: {msg}");
    ExitCode::from(2)
}

async fn migrate(flags: &Flags) -> ExitCode {
    let opts = match config::database_url(flags, &config::process_env)
        .map_err(|e| e.to_string())
        .and_then(|url| db::options(&url))
    {
        Ok(o) => o,
        Err(e) => return refuse(&e),
    };
    match db::migrate(opts).await {
        Ok(()) => {
            println!("keel: migrations applied");
            ExitCode::SUCCESS
        }
        Err(e) => refuse(&e),
    }
}

async fn audit_verify(flags: &Flags) -> ExitCode {
    let opts = match config::database_url(flags, &config::process_env)
        .map_err(|e| e.to_string())
        .and_then(|url| db::options(&url))
    {
        Ok(o) => o,
        Err(e) => return refuse(&e),
    };
    let pool = match db::connect(opts, 1).await {
        Ok(p) => p,
        Err(e) => return refuse(&e),
    };
    let report = match pool.acquire().await {
        Ok(mut conn) => audit::verify(&mut conn).await,
        Err(e) => Err(e),
    };
    pool.close().await;
    match report {
        Ok(audit::Report {
            checked,
            broken: None,
        }) => {
            println!("keel: audit chain intact ({checked} events)");
            ExitCode::SUCCESS
        }
        Ok(audit::Report {
            checked,
            broken: Some(b),
        }) => {
            println!(
                "keel: audit chain BROKEN at seq {} (event {}): {}; {checked} events before it verified",
                b.seq, b.id, b.why
            );
            ExitCode::from(1)
        }
        Err(e) => refuse(&format!("cannot read the audit log: {e}")),
    }
}

/// `keel ssh-ca show`: what an operator puts in `keel_runner_host_ca`.
async fn ssh_ca_show(flags: &Flags) -> ExitCode {
    let key = match config::master_key_file(flags, &config::process_env)
        .map_err(|e| e.to_string())
        .and_then(|p| seal::MasterKey::load(&p).map_err(|e| e.to_string()))
    {
        Ok(k) => k,
        Err(e) => return refuse(&format!("master key: {e}")),
    };
    let opts = match config::database_url(flags, &config::process_env)
        .map_err(|e| e.to_string())
        .and_then(|url| db::options(&url))
    {
        Ok(o) => o,
        Err(e) => return refuse(&e),
    };
    if let Err(e) = db::migrate(opts.clone()).await {
        return refuse(&e);
    }
    let pool = match db::connect(opts, 1).await {
        Ok(p) => p,
        Err(e) => return refuse(&e),
    };
    let result = match hosts::ensure(&pool, &key).await {
        Ok(()) => hosts::load(&pool, &key).await,
        Err(e) => Err(e),
    };
    pool.close().await;
    match result {
        Ok(cas) => {
            println!("host CA:   {}", cas.host.fingerprint());
            println!("           {}", cas.host.public_line());
            println!("runner CA: {}", cas.runner.fingerprint());
            println!("           {}", cas.runner.public_line());
            println!();
            println!("keel_runner_host_ca:");
            println!("{}", cas.cert_authority());
            println!();
            println!(
                "The runner reads its server address only from runner.env: set \
                 KEEL_RUNNER_SERVER to this server's runner listener (host:port)."
            );
            ExitCode::SUCCESS
        }
        Err(e) => refuse(&e.to_string()),
    }
}

fn keygen(flags: &Flags) -> ExitCode {
    let path = match config::master_key_file(flags, &config::process_env) {
        Ok(p) => p,
        Err(e) => return refuse(&e.to_string()),
    };
    match seal::keygen(&path) {
        Ok(()) => {
            println!("keel: wrote a new master key to {}", path.display());
            ExitCode::SUCCESS
        }
        Err(e) => refuse(&e.to_string()),
    }
}

/// Resolves the configuration and starts telemetry before the runtime (the OTLP client is a
/// blocking one), then serves. The runtime is dropped before the telemetry guard, so the final
/// flush is not cut short.
fn serve_main(flags: Flags) -> ExitCode {
    let cfg = match Config::resolve(flags, &config::process_env) {
        Ok(c) => c,
        Err(e) => return refuse(&e.to_string()),
    };
    // The certificate and key are read once, here; a bad pair refuses before anything starts.
    let tls = match cfg.tls.as_ref().map(tls::load).transpose() {
        Ok(t) => t,
        Err(e) => return refuse(&e),
    };
    let guard = match telemetry::init(cfg.otel_endpoint.as_deref()) {
        Ok(g) => g,
        Err(e) => return refuse(&e),
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => return refuse(&format!("cannot start the async runtime: {e}")),
    };
    let code = runtime.block_on(serve(cfg, tls, guard.exporting()));
    drop(runtime);
    drop(guard);
    code
}

async fn serve(cfg: Config, tls: Option<tokio_rustls::TlsAcceptor>, exporting: bool) -> ExitCode {
    // Fail closed: no master key, no server (contracts/config.md).
    let master_key = match seal::MasterKey::load(&cfg.master_key_file) {
        Ok(k) => k,
        Err(e) => return refuse(&format!("master key: {e}")),
    };
    let opts = match db::options(&cfg.database_url) {
        Ok(o) => o,
        Err(e) => return refuse(&e),
    };
    if let Err(e) = db::migrate(opts.clone()).await {
        return refuse(&e);
    }
    let pool = match db::connect(opts, DB_POOL).await {
        Ok(p) => p,
        Err(e) => return refuse(&e),
    };
    let providers = match serve::build_providers(&cfg).await {
        Ok(p) => p,
        Err(e) => return refuse(&e),
    };
    let listener = match TcpListener::bind(cfg.listen).await {
        Ok(l) => l,
        Err(e) => return refuse(&format!("cannot listen on {}: {e}", cfg.listen)),
    };
    let runner_listener = match TcpListener::bind(cfg.runner_listen).await {
        Ok(l) => l,
        Err(e) => return refuse(&format!("cannot listen on {}: {e}", cfg.runner_listen)),
    };
    tracing::info!(
        listen = %cfg.listen,
        https = tls.is_some(),
        public_url = %cfg.public_url,
        providers = ?cfg.provider_ids(),
        static_dir = %cfg.static_dir.display(),
        runner_dist_dir = %cfg.runner_dist_dir.display(),
        runner_dist_present = cfg.runner_dist_dir.is_dir(),
        insecure_dev = cfg.insecure_dev,
        otel = exporting,
        build = %cfg.build.display(),
        update_check = cfg.update.check,
        sources = ?cfg.sources,
        "keel serving"
    );
    let forges = keel_server::proposals::Forges::default()
        .with_connector(keel_server::repository::connector())
        .with_writes(cfg.forge_writes);
    let app = serve::AppState::new(Arc::new(cfg), providers, pool, Arc::new(SystemClock))
        .with_master_key(master_key)
        .with_forges(forges);
    // Both SSH CAs exist and are loaded before a runner can connect.
    if let Err(e) = hosts::bootstrap(&app).await {
        return refuse(&format!("SSH CAs: {e}"));
    }
    // The join signing key (spec 055 contracts/join.md), made at first start.
    if let Err(e) = keel_server::join::bootstrap(&app).await {
        return refuse(&format!("join signing key: {e}"));
    }
    // Keel's relay-link key (spec 067), only when relays are dialled at all.
    if app.cfg.relays
        && let Err(e) = keel_server::relays::bootstrap(&app).await
    {
        return refuse(&format!("relay-link key: {e}"));
    }
    // The owner-only check needs the System workspace before the first command.
    if let Err(e) = app.load_system_workspace().await {
        return refuse(&format!("system workspace: {e}"));
    }
    // A start on a different build than last time is audited as `keel_updated` (spec 061
    // FR-019). Only logged on failure: the build record must never keep Keel from starting.
    if let Err(e) = keel_server::updates::record_build_seen(&app.db, &app.updates.build).await {
        tracing::error!(error = %e, "recording the running build failed");
    }
    // Runs in flight when Keel last stopped can never finish on their old sessions; free their
    // hosts before any runner connects (spec 067 D2).
    if let Err(e) = keel_server::queue::recover_in_flight(&app).await {
        return refuse(&format!("recovering in-flight runs: {e}"));
    }
    // One runner-facing host identity for the TCP listener and every relay link.
    let runner_host = match runner_listener::RunnerHost::new() {
        Ok(h) => h,
        Err(e) => return refuse(&format!("runner listener: {e}")),
    };
    let runners = runner_listener::spawn_with(app.clone(), runner_host.clone(), runner_listener);
    // Dial every registered relay and carry the runner streams it forwards (spec 067).
    let relays = app.cfg.relays.then(|| {
        let opts = keel_server::relays::SupervisorOptions::from_config(&app.cfg);
        keel_server::relays::RelaySupervisor::spawn(app.clone(), runner_host.clone(), opts)
    });
    let sweeper = app.auth.sessions.spawn_sweeper(SESSION_SWEEP);
    // Held runs whose approval window closed expire within a period, and on start-up (spec 064).
    let approvals = keel_server::approvals::spawn_approval_sweeper(app.clone(), APPROVAL_SWEEP);
    let poller = sync::spawn_poller(app.clone());
    // Runs waiting on their commit's required checks (spec 068 US7).
    let checks = keel_server::checks::spawn_poller(app.clone(), CHECKS_POLL);
    // Automatic runs take their turns (spec 073).
    let automations = app
        .cfg
        .automatic_runs
        .then(|| keel_server::automations::spawn_poller(app.clone(), AUTOMATIONS_POLL));
    // Scheduled update checks; none at all with KEEL_UPDATE_CHECK=false (spec 061 FR-004).
    let update_checker = app.updates.spawn_checker();
    let router = serve::router(app.clone());
    let result = match tls {
        Some(tls) => tls::serve(listener, tls, router).await,
        None => serve::serve(listener, router).await,
    };
    if let Some(t) = update_checker {
        t.abort();
    }
    poller.abort();
    checks.abort();
    if let Some(t) = automations {
        t.abort();
    }
    sweeper.abort();
    approvals.abort();
    runners.abort();
    if let Some((supervisor, task)) = relays {
        task.abort();
        // Each link sends `Close { "shutdown" }`; give them a moment before the pool closes.
        supervisor.shutdown();
        tokio::time::sleep(Duration::from_millis(200)).await;
        supervisor.flush_refusals(true).await;
    }
    app.db.close().await;
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => refuse(&format!("server failed: {e}")),
    }
}
