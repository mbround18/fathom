//! Reading the audit log (spec 055 T115, contracts/protocol.md "Audit"): `ListAudit` and the
//! entries it returns, newest first with a `seq` cursor.

use keel_core::uuid::Uuid;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// The most entries one `ListAudit` returns.
pub const MAX_AUDIT_PAGE: u32 = 200;

/// Whether the audited action was allowed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AuditDecision {
    Allowed,
    Denied,
}

/// One audit event, as stored (never secrets: see the server's `audit.rs`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AuditEntryInfo {
    /// Position in the chain; `ListAudit.before` pages on it.
    pub seq: i64,
    #[ts(type = "string")]
    pub id: Uuid,
    /// RFC 3339.
    pub at: String,
    /// The stable actor key: `user:<uuid>`, `system`, `system:enroll`, `receiver:<uuid>` or
    /// `host:<uuid>`.
    pub actor: String,
    /// The actor's display name, when Keel knows one (a user's, a host's or a receiver's).
    pub actor_name: Option<String>,
    /// What happened: one of [`AUDIT_KINDS`] for an allowed event, or, for a refusal, the
    /// refused command's name or one of the kinds.
    pub action: String,
    #[ts(type = "string | null")]
    pub workspace: Option<Uuid>,
    /// The workspace's name, when the entry has one.
    pub workspace_name: Option<String>,
    /// What it touched; keys depend on the action (`host`, `run`, `binding`, ...).
    #[ts(type = "Record<string, unknown>")]
    pub target: serde_json::Value,
    pub decision: AuditDecision,
    /// The refusal or failure code, when there is one.
    pub reason: Option<String>,
    /// Extra detail; keys depend on the action.
    #[ts(type = "Record<string, unknown>")]
    pub context: serde_json::Value,
}

/// Every action the server records (`audit_event.action`). The server checks its own source
/// against this list in a test, and the web renders a sentence for each one; a refusal may also
/// carry a command name ([`crate::Cmd::name`]).
pub const AUDIT_KINDS: &[&str] = &[];
