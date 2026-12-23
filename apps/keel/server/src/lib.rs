//! `keel_server`: the Keel server library (spec 055). `main.rs` is a thin binary over it, and
//! the integration tests in `tests/` drive it directly.

pub mod api;
pub mod approvals;
pub mod audit;
pub mod automations;
pub mod bindings;
pub mod checks;
pub mod config;
pub mod converge;
pub mod credentials;
pub mod db;
pub mod dispatch;
pub mod hooks;
pub mod identity;
pub mod inventory;
pub mod outside;
pub mod passkeys;
pub mod preview;
pub mod queue;
pub mod receivers;
pub mod runner_listener;
pub mod seal;
pub mod serve;
pub mod signin;
pub mod sync;
pub mod telemetry;
pub mod tls;
pub mod ws;

// Governance (US6)
pub mod governance;
// Linked sign-in identities and user merge (spec 069)
pub mod identities;
pub mod user_merge;

// Runs (US2)
pub mod runs;

// Hosts and the SSH CAs (US7)
pub mod hosts;
pub mod join;
pub mod join_batch;
pub mod join_preapproved;
pub mod runner_dist;

// Signed mode with reviewed overrides (US8)
pub mod review;

// Instance settings and enrolment tokens (spec 060 US1 to US3)
pub mod enrollments;
pub mod settings;

// The owner-only System workspace (spec 060 US7)
pub mod system;

// The running build and the update notice (spec 061)
pub mod build_info;
pub mod updates;

// Workspaces, the repository catalog and hosts (spec 066)
pub mod proposals;
pub mod repo_catalog;
pub mod repository;

// Relays and zones (spec 067)
pub mod host_queries;
pub mod relays;
pub mod zones;
