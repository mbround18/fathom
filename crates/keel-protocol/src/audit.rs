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
    /// The names of what the entry points at, by the same key, for those still there: `target`'s
    /// `host`, `run`, `binding`, `user`, `team`, `receiver`, `credential`, `inventory`, `zone` and
    /// `relay`, and `context.approved_by` (a user).
    #[ts(type = "Record<string, string>")]
    pub names: serde_json::Value,
}

/// Every action the server records (`audit_event.action`). The server checks its own source
/// against this list in a test, and the web renders a sentence for each one; a refusal may also
/// carry a command name ([`crate::Cmd::name`]).
pub const AUDIT_KINDS: &[&str] = &[
    "api_token_create",
    "api_token_revoke",
    "automation.create",
    "automation.delete",
    "automation.hold",
    "automation.pause",
    "automation.release",
    "automation.resume",
    "automation.sign_off",
    "automation.skip",
    "automation.start",
    "automation.update",
    "binding.required_checks_set",
    "binding_created",
    "binding_disabled",
    "binding_enabled",
    "binding_removed",
    "binding_sync_failed",
    "binding_synced",
    "binding_updated",
    "converge.cancel",
    "converge.create",
    "converge.enroll_skipped",
    "converge.replace",
    "converge.retry",
    "credential_created",
    "credential_granted",
    "credential_removed",
    "credential_revoked",
    "credential_rotated",
    "delivery_refused",
    "forge_connection_remove",
    "forge_connection_set",
    "grant_add",
    "grant_remove",
    "host.profiles_set",
    "host.query",
    "host.zone_set",
    "host_add_proposed",
    "host_cert_renewed",
    "host_cert_superseded",
    "host_changed_outside_cleared",
    "host_enroll_refused",
    "host_enrolled",
    "host_enrollment_created",
    "host_enrollment_revoked",
    "host_enrollment_roll",
    "host_outside_runs_reported",
    "host_revoked",
    "identity_link",
    "identity_remove",
    "inventory_created",
    "inventory_deprecated",
    "inventory_restored",
    "inventory_revised",
    "inventory_schema_changed",
    "inventory_synced",
    "job_proposed",
    "join_accepted",
    "join_batch_accepted",
    "join_preapproved_claimed",
    "join_preapproved_token_issued",
    "join_preapproved_token_retired",
    "join_refused",
    "join_rejected",
    "join_requested",
    "join_signing_key_created",
    "join_signing_key_rotated",
    "join_token_disabled",
    "join_token_issued",
    "join_token_rotated",
    "keel_update_refused",
    "keel_update_requested",
    "keel_update_result",
    "keel_updated",
    "override_approved",
    "override_denied",
    "passkey_recovered",
    "passkey_registered",
    "passkey_removed",
    "passkey_verified",
    "policy_created",
    "policy_removed",
    "policy_updated",
    "profile_suggestion.dismissed",
    "project_create",
    "receiver_bound",
    "receiver_created",
    "receiver_disabled",
    "receiver_removed",
    "receiver_rotated",
    "receiver_unbound",
    "relay.quarantine",
    "relay.refused",
    "relay.register",
    "relay.release",
    "relay.revoke",
    "relay.state",
    "relay.update",
    "relay_link_key.activate",
    "relay_link_key.create",
    "relay_link_key.retire",
    "run.checks_failed",
    "run.checks_passed",
    "run.skipped",
    "run_approval_expired",
    "run_approval_queued",
    "run_approval_refused",
    "run_approved",
    "run_cancelled",
    "run_created",
    "run_denied",
    "run_finished",
    "run_host.covered",
    "run_overridden",
    "run_result_late",
    "settings_update",
    "sign_in",
    "sign_out",
    "signed_mode_off",
    "signed_mode_on",
    "signer_added",
    "signer_removed",
    "sops_recipient_proposed",
    "ssh_ca_created",
    "ssh_ca_rotated",
    "system_configure",
    "system_remove",
    "team_create",
    "team_member_add",
    "team_member_remove",
    "user_create",
    "user_merge",
    "user_remove",
    "user_role",
    "workspace_archive",
    "workspace_create",
    "workspace_primary_set",
    "workspace_update",
    "zone.create",
    "zone.remove",
    "zone.update",
];
