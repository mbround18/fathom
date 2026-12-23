//! Automatic runs (spec 073): a stored converge target with a mode, a schedule and standing
//! sign-offs, and the report of what a check would change. The rules live in
//! `keel_core::automation`. Dates are RFC 3339 strings.

use keel_core::uuid::Uuid;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::converge::TargetSelection;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AutomationMode {
    /// Only checks, on its schedule.
    DryRun,
    /// Runs what was signed off, on its schedule; pauses when that changes.
    Auto,
    /// Rolls out every new commit; checks on its schedule and fixes the drift that finds.
    Yolo,
}

/// When an automation takes its turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum AutomationSchedule {
    /// 15 minutes to 30 days apart.
    Every { minutes: u32 },
    /// At a local time on these ISO weekdays (1 = Monday).
    Weekly {
        days: Vec<u8>,
        hour: u8,
        minute: u8,
        /// An IANA name, such as `Europe/Berlin`.
        timezone: String,
    },
}

/// What a person sets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AutomationSpec {
    pub name: String,
    #[ts(type = "string")]
    pub binding_id: Uuid,
    pub hosts: TargetSelection,
    /// `null` runs every profile a host is assigned.
    pub profiles: Option<Vec<String>>,
    pub mode: AutomationMode,
    pub schedule: AutomationSchedule,
    /// How long a sign-off holds, 1 to 365 days.
    pub signoff_days: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AutomationState {
    AwaitingSignoff,
    Active,
    Paused,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AutomationPauseReason {
    /// Someone paused it.
    Person,
    /// Auto: the repository moved to another commit.
    CommitChanged,
    /// Auto: its hosts, their steps or the inventory changed.
    PlanChanged,
    SignoffExpired,
    /// Someone who signed off may no longer do so.
    SignerLost,
    /// The approval policies ask for more than was signed.
    PolicyStricter,
    /// Its last full run failed, was cancelled or was denied.
    RunFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AutomationPause {
    pub reason: AutomationPauseReason,
    pub at: String,
    /// `run_failed`: the run.
    #[ts(type = "string | null")]
    pub run_id: Option<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AutomationSignoff {
    #[ts(type = "string")]
    pub user: Uuid,
    pub name: String,
    pub at: String,
    pub expires_at: String,
    pub commit: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AutomationTurnKind {
    Check,
    Run,
    Skipped,
}

/// One turn. Turns skipped in a row for the same reason are one entry with a `count`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AutomationTurn {
    #[ts(type = "string")]
    pub id: Uuid,
    pub at: String,
    /// The latest of `count` turns.
    pub last_at: String,
    pub count: u32,
    pub kind: AutomationTurnKind,
    /// Why it was skipped: `busy`, `late`, or a plan refusal's code. On a run, `drift`: a check
    /// had found it.
    pub reason: Option<String>,
    pub commit: Option<String>,
    #[ts(type = "string | null")]
    pub run_id: Option<Uuid>,
    /// The run's state now.
    pub run_state: Option<crate::run::RunPhase>,
    /// A finished check's counts.
    pub drift: Option<DriftCounts>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct DriftCounts {
    pub in_sync: u32,
    pub drifted: u32,
    pub unchecked: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AutomationInfo {
    #[ts(type = "string")]
    pub id: Uuid,
    #[ts(type = "string")]
    pub workspace: Uuid,
    pub spec: AutomationSpec,
    pub state: AutomationState,
    pub pause: Option<AutomationPause>,
    /// Who last changed what it does; four-eyes keeps them from signing.
    #[ts(type = "string")]
    pub author: Uuid,
    pub author_name: String,
    /// The next scheduled turn. It keeps counting while paused.
    pub next_at: String,
    /// The binding's newest commit.
    pub commit: Option<String>,
    /// YOLO: the last commit rolled out, or the one it was signed off at.
    pub rolled_commit: Option<String>,
    /// The sign-offs given for it as it stands, expired ones included.
    pub signoffs: Vec<AutomationSignoff>,
    pub signoffs_needed: u16,
    /// How many of `signoffs` count now.
    pub signoffs_held: u16,
    /// Why the caller can't sign it off now (`not_allowed`, `needs_admin`, `author`,
    /// `already_signed`, `not_needed`); absent when they can.
    pub cannot_sign: Option<String>,
    pub last_turn: Option<AutomationTurn>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AutomationAction {
    /// Step-up. Needs `Approve`; YOLO needs a workspace admin.
    SignOff,
    Pause,
    Resume,
    Delete,
    RunNow,
}

/// The automation a run came from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AutomationRef {
    #[ts(type = "string")]
    pub id: Uuid,
    pub name: String,
    /// Whose sign-offs carried the run, by name; empty when it needed none.
    pub signed_by: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum HostCheckResult {
    InSync,
    Drifted,
    /// The check broke off before it saw a change.
    Unchecked,
}

/// Whether a host still matches the repository, as last checked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct HostDrift {
    pub drifted: bool,
    pub checked_at: String,
    /// The check, or the full run that settled it.
    #[ts(type = "string | null")]
    pub run_id: Option<Uuid>,
}

/// A task that would change a host. Never what it would change: that can hold secrets, and
/// stays in the run's log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PendingChange {
    pub job: String,
    pub task: String,
    /// The step's run, whose log has the detail.
    #[ts(type = "string")]
    pub run_id: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct HostCheck {
    #[ts(type = "string")]
    pub host_id: Uuid,
    pub host: String,
    pub result: HostCheckResult,
    /// The step that broke the check off, when one did.
    pub failed_job: Option<String>,
    pub changes: Vec<PendingChange>,
    /// Changes left out of `changes` because there are too many.
    pub more: u32,
}

/// What a finished check found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CheckReport {
    #[ts(type = "string")]
    pub run_id: Uuid,
    #[ts(type = "string")]
    pub binding_id: Uuid,
    pub commit: String,
    /// The binding has moved on since: these changes can't be applied as checked.
    pub outdated: bool,
    /// The profiles checked; `null` is every assigned one.
    pub profiles: Option<Vec<String>>,
    pub finished_at: String,
    pub counts: DriftCounts,
    pub hosts: Vec<HostCheck>,
}
