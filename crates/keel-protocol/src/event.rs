//! Server → client frames (contracts/protocol.md).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use keel_core::uuid::Uuid;

use crate::audit::AuditEntryInfo;
use crate::binding::{BindingInfo, CredentialInfo, DeliveryInfo, JobSummary, ReceiverInfo};
use crate::passkey::{PasskeyInfo, PasskeyRefusedReason, PasskeyRequest, Verification};
use crate::types::{Me, Preview, PreviewId, RequestId};
// Inventories (US4)
use crate::inventory::{
    InventoryChange, InventoryHostInfo, InventoryInfo, InventoryProblem, InventoryRevisionInfo,
    InventoryRevisionSummary,
};
// Governance (US6)
use crate::governance::{
    AdminApiTokenInfo, ApiTokenInfo, IdentityInfo, RoleMappingInfo, TeamInfo, TokenSecret,
    UserInfo, WorkspaceInfo,
};
// Hosts and the SSH CAs (US7)
use crate::host::{
    EnrollToken, EnrollmentInfo, HostDetail, HostInfo, HostStatus, JoinBatchProblem, JoinBatchSkip,
    JoinProfileSuggestion, JoinRequestInfo, JoinTokenInfo, JoinTokenSecret, PreapprovedTokenInfo,
    SshCaInfo,
};
// Signed mode: review and signers (US8)
use crate::review::{
    DiffFile, DiffPage, OverrideChallenge, ReviewCommit, ReviewDecision, ReviewFlag, ReviewInfo,
    SignerInfo,
};
// Runs (US2)
use crate::automation::{AutomationInfo, AutomationTurn, CheckReport};
use crate::converge::{
    ConvergeHostState, ConvergePlan, ConvergeView, HostProfilesPreview, ProfileSuggestion,
    RunCheckView,
};
use crate::run::{
    JobInfo, LogStream, PolicyCheck, PolicyInfo, RunHostInfo, RunInfo, RunPhase, RunReason,
    WorkspaceCount,
};
// Build identity and the update notice (spec 061)
use crate::update::{KeelBuild, UpdateStatus, UpdateStatusLine};
// Workspaces, the repository catalog and hosts (spec 066)
use crate::repository::{CatalogView, ChangeOutcome, EnrollmentIssued, ForgeConnectionInfo};
// Zones, relays, runner paths and host queries (spec 067)
use crate::relay::{HostQuery, HostReach, RelayInfo, RelayLinkKey, ZoneInfo};

/// Every frame the server sends, and each element of `POST /api/v1/cmd`'s reply array.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct EventEnvelope {
    /// The `CmdEnvelope.id` this answers; absent for pushed events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reply_to: Option<RequestId>,
    pub event: Event,
}

/// Events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", content = "data")]
pub enum Event {
    /// Reply to `GetMe`.
    Me(Me),
    // Bindings and receivers (US1)
    /// Reply to `ListBindings`.
    Bindings { items: Vec<BindingInfo> },
    /// Reply to `GetBinding`, and the result of a confirmed binding change.
    Binding {
        binding: BindingInfo,
        jobs: Vec<JobSummary>,
    },
    /// A sync moved the binding's head (reply to `SyncBinding`, or pushed after a delivery).
    BindingSynced {
        #[ts(type = "string")]
        binding: Uuid,
        commit: String,
        jobs_changed: bool,
        inventories_changed: bool,
    },
    /// Reply to `ListReceivers`.
    Receivers { items: Vec<ReceiverInfo> },
    /// The receiver's URL and secret, shown once after create or rotate. Never sent again.
    ReceiverSecret { url: String, secret: String },
    /// Reply to `ListDeliveries`.
    Deliveries { items: Vec<DeliveryInfo> },
    /// A receiver recorded a delivery (pushed).
    DeliveryReceived { delivery: DeliveryInfo },
    /// Reply to `ListCredentials`.
    Credentials { items: Vec<CredentialInfo> },
    // Inventories (US4)
    /// Reply to `ListInventories`, and after a deprecation.
    Inventories { items: Vec<InventoryInfo> },
    /// Reply to `GetInventoryRevision`, and the result of a confirmed create, edit, restore or
    /// schema change.
    /// `history` is every revision, newest first.
    InventoryRevision {
        inventory: InventoryInfo,
        revision: InventoryRevisionInfo,
        history: Vec<InventoryRevisionSummary>,
        /// The inventory's var schema as pretty JSON, when it has one.
        var_schema: Option<String>,
    },
    /// Reply to `DiffInventory`.
    InventoryDiff {
        #[ts(type = "string")]
        inventory: Uuid,
        from: u32,
        to: u32,
        changes: Vec<InventoryChange>,
    },
    /// Reply to `ValidateInventory`.
    InventoryValidation {
        content_hash: String,
        hosts: Vec<InventoryHostInfo>,
        errors: Vec<InventoryProblem>,
        warnings: Vec<InventoryProblem>,
    },
    /// A two-step mutation awaiting `Confirm`.
    Preview(Preview),
    /// The preview was carried out. Any result the command has follows as its own event.
    Confirmed { preview_id: PreviewId },
    /// A confirmed change touched what this session may be showing: its own change, another
    /// tab's or another person's (pushed, never a reply). `workspace` is the workspace it changed;
    /// none for changes outside one (teams, people, the caller's own sign-in). Reload what is shown.
    Changed {
        action: String,
        #[ts(type = "string | null")]
        workspace: Option<Uuid>,
    },
    /// Authorization refused the command. Audited.
    Denied { action: String, reason: String },
    /// The command failed; `message` is shown to the user verbatim.
    OpError { code: String, message: String },
    /// The user's access changed or the session ended; the server closes the socket after this.
    Revoked,

    // Passkeys, as in Depths (spec 054).
    /// A ceremony to answer with `PasskeyFinish` (or, for `verify`, on `Confirm.step_up`).
    PasskeyChallenge(PasskeyRequest),
    /// A passkey was added. `Verification` follows.
    PasskeyRegistered(PasskeyInfo),
    /// Reply to `ListPasskeys`.
    Passkeys { items: Vec<PasskeyInfo> },
    /// Where the session stands on passkeys.
    Verification(Verification),
    /// Register a passkey first.
    PasskeyEnrolmentRequired,
    /// A passkey answer, recovery code or removal was refused. Audited.
    PasskeyRefused { reason: PasskeyRefusedReason },

    // Governance (US6)
    /// Reply to `ListWorkspaces`, and after a workspace or project change.
    Workspaces { items: Vec<WorkspaceInfo> },
    /// Reply to `ListTeams`, and after a team, member or grant change.
    Teams { items: Vec<TeamInfo> },
    /// Reply to `ListUsers`, and after a role change, removal or merge.
    Users { items: Vec<UserInfo> },
    /// Reply to `ListIdentities`, and pushed to the user's own sockets after a link, remove or
    /// merge changes their sign-in methods (spec 069).
    Identities { items: Vec<IdentityInfo> },
    /// Reply to a confirmed `PreviewIdentityLink`: the client navigates to `url` at once. The
    /// ticket in it is single-use and lasts 10 minutes (spec 069).
    IdentityLinkReady { url: String },
    /// Reply to `ListApiTokens`, and after a token is created or revoked.
    ApiTokens { items: Vec<ApiTokenInfo> },
    /// A token was created. `secret` is shown this once; Keel keeps only its hash.
    ApiTokenCreated {
        token: ApiTokenInfo,
        secret: TokenSecret,
    },

    // Runs (US2)
    /// Reply to `ListRuns`.
    Runs { items: Vec<RunInfo> },
    /// Reply to `GetRun` and to a confirmed `PreviewRunStart`.
    Run {
        run: RunInfo,
        hosts: Vec<RunHostInfo>,
    },
    /// Reply to `SubscribeRun`: `seq` is the last sequence number it will replay.
    RunSubscribed {
        #[ts(type = "string")]
        run: Uuid,
        seq: u64,
    },
    /// One structured event of a subscribed run. `data` is the event's JSON.
    RunEvent {
        #[ts(type = "string")]
        run: Uuid,
        seq: u64,
        at: String,
        kind: String,
        host: Option<String>,
        task: Option<String>,
        data: String,
    },
    /// A chunk of a subscribed run's output (lossy UTF-8).
    RunLog {
        #[ts(type = "string")]
        run: Uuid,
        seq: u64,
        stream: LogStream,
        text: String,
    },
    /// A run changed state (pushed to the workspace's viewers, and to subscribers).
    RunState {
        #[ts(type = "string")]
        run: Uuid,
        state: RunPhase,
        reason: Option<RunReason>,
    },
    /// Reply to `PreviewConverge` and `PreviewConvergeRetry`, before their `Preview`; the token
    /// is the preview's id, for `ConfirmConverge`/`ConfirmConvergeRetry`.
    ConvergePlan {
        preview_token: PreviewId,
        plan: ConvergePlan,
    },
    /// Reply to `PreviewHostProfiles`, before its `Preview` (spec 068 US3).
    HostProfilesPreview {
        preview_token: PreviewId,
        preview: HostProfilesPreview,
    },
    /// A host's assigned profiles changed (pushed to the workspace's viewers).
    HostProfilesChanged {
        #[ts(type = "string")]
        host_id: Uuid,
        profiles: Vec<String>,
    },
    /// Reply to `ListProfileSuggestions` and `DismissProfileSuggestion`.
    ProfileSuggestions { items: Vec<ProfileSuggestion> },
    /// A sync changed the suggestions of `hosts` (pushed to the workspace's viewers).
    ProfileSuggestionsChanged {
        #[ts(type = "string")]
        binding_id: Uuid,
        #[ts(type = "Array<string>")]
        hosts: Vec<Uuid>,
    },
    /// Reply to `ConfirmConverge` and `ConfirmConvergeRetry`: the new parent run.
    ConvergeStarted {
        #[ts(type = "string")]
        run_id: Uuid,
    },
    /// Reply to `GetConverge` and `CancelConverge`.
    Converge(ConvergeView),
    /// A run waiting on its commit's required checks saw them change (spec 068 US7; pushed to
    /// the workspace's viewers). `checks` is every required context with its latest state.
    RunChecksChanged {
        #[ts(type = "string")]
        run_id: Uuid,
        checks: Vec<RunCheckView>,
    },
    /// A converge host changed state (pushed to the workspace's viewers).
    ConvergeChanged {
        #[ts(type = "string")]
        run_id: Uuid,
        #[ts(type = "string")]
        host_id: Uuid,
        state: ConvergeHostState,
    },
    /// Reply to `ListAutomations` (spec 073).
    Automations {
        #[ts(type = "string")]
        workspace_id: Uuid,
        /// Every automation of the workspace is held until this is let go.
        held: bool,
        automations: Vec<AutomationInfo>,
    },
    /// Reply to `GetAutomation`.
    Automation {
        automation: AutomationInfo,
        /// Newest first.
        turns: Vec<AutomationTurn>,
        /// Its latest finished check.
        report: Option<CheckReport>,
    },
    /// Reply to `GetCheckReport`.
    CheckReport(CheckReport),
    /// Reply to `PreviewAutomationSave` and to a `sign_off`, before their `Preview`: what a turn
    /// would run now.
    AutomationPlan {
        preview_token: PreviewId,
        plan: ConvergePlan,
        /// The next scheduled turn.
        next_at: String,
        signoffs_needed: u16,
        /// `sign_off`: until when this sign-off would hold.
        expires_at: Option<String>,
        /// Saving this voids the sign-offs already given.
        voids_signoffs: bool,
    },
    /// An automation, or the workspace's hold, changed: ask again (pushed to the workspace's
    /// viewers, and the reply to `ConfirmAutomation`). `automation_id` is `null` for the hold.
    AutomationChanged {
        #[ts(type = "string")]
        workspace_id: Uuid,
        #[ts(type = "string | null")]
        automation_id: Option<Uuid>,
    },
    /// Reply to `ListJobs`.
    Jobs {
        #[ts(type = "string")]
        binding: Uuid,
        items: Vec<JobInfo>,
    },
    /// Reply to `ListPolicies`, and after a policy change.
    Policies {
        #[ts(type = "string")]
        workspace: Uuid,
        items: Vec<PolicyInfo>,
    },
    /// Reply to `CountPendingApprovals` (spec 064).
    PendingApprovals { counts: Vec<WorkspaceCount> },
    /// Reply to `ExplainPolicy`.
    PolicyExplanation {
        #[ts(type = "string")]
        job: Uuid,
        limit: Option<String>,
        #[ts(type = "string")]
        winner: Uuid,
        requires_approval: bool,
        reason: String,
        checks: Vec<PolicyCheck>,
    },

    // Hosts and the SSH CAs (US7)
    /// Reply to `ListHosts`.
    Hosts { items: Vec<HostInfo> },
    /// Reply to `GetHost` and to a confirmed `PreviewHostRevoke`.
    Host(HostDetail),
    /// A confirmed `PreviewHostEnroll`. `token` is shown this once; Keel keeps only its hash.
    HostEnrollment {
        #[ts(type = "string")]
        id: Uuid,
        #[ts(type = "string")]
        workspace: Uuid,
        inventory_name: String,
        profiles: Vec<String>,
        expires_at: String,
        token: EnrollToken,
        /// The enrolment template rendered with this token (spec 060, FR-004).
        snippet: String,
        /// The enrolment instructions, raw Markdown; empty when unset.
        instructions: String,
        /// The settings could not be read, so the defaults were used.
        instructions_unavailable: bool,
    },
    /// Reply to `GetSshCa` and to a confirmed `PreviewSshCaRotate`.
    SshCa {
        cas: Vec<SshCaInfo>,
        /// `@cert-authority * ssh-ed25519 …`: the value for `keel_runner_host_ca`.
        cert_authority: String,
    },
    /// Pushed when a host connects, disconnects or is revoked, to anyone who can see it.
    HostState {
        #[ts(type = "string")]
        host: Uuid,
        state: HostStatus,
    },
    /// Pushed when a host's `changed_outside` is set or cleared (spec 058 amendment A2), to
    /// anyone who can see it. Re-read the host for the new value.
    HostChangedOutside {
        #[ts(type = "string")]
        host: Uuid,
    },

    // Join tokens and join requests (contracts/join.md)
    /// Reply to `ListJoinRequests`.
    JoinRequests { items: Vec<JoinRequestInfo> },
    /// Pushed when a host asks to join (new, or asking again), to the workspace's operators.
    JoinRequested { request: JoinRequestInfo },
    /// A confirmed `PreviewJoinAccept` or `PreviewJoinReject`; also pushed to the workspace.
    JoinRequestDecided { request: JoinRequestInfo },
    /// Reply to `GetJoinToken` and to a confirmed `PreviewJoinTokenDisable`.
    JoinToken(JoinTokenInfo),
    /// A confirmed `PreviewJoinTokenIssue` or `PreviewJoinTokenRotate`. `token` is shown this
    /// once; Keel keeps only its `jti` and hash.
    JoinTokenSecret {
        info: JoinTokenInfo,
        token: JoinTokenSecret,
        /// The pending requests the rotation rejected.
        rejected: u32,
    },
    /// A confirmed `PreviewJoinSigningKeyRotate`.
    JoinSigningKey {
        kid: String,
        created_at: String,
        /// Join tokens the rotation retired.
        retired_tokens: u32,
    },

    // Bulk enrolment (spec 070)
    /// Reply to `PreviewJoinAcceptBatch` (or its `Confirm`) when a row fails and `skip_failing`
    /// is false: nothing is pending, nothing changed.
    JoinBatchProblems { rows: Vec<JoinBatchProblem> },
    /// A confirmed `PreviewJoinAcceptBatch`. Each accepted request is also pushed to the
    /// workspace as `JoinRequestDecided`.
    JoinBatchAccepted {
        #[ts(type = "string")]
        batch: Uuid,
        accepted: Vec<JoinRequestInfo>,
        skipped: Vec<JoinBatchSkip>,
    },
    /// Reply to `SuggestJoinProfiles`: the `groups:` suggestion per name. Empty when converge is
    /// off.
    JoinProfileSuggestions {
        suggestions: Vec<JoinProfileSuggestion>,
    },
    /// A confirmed `PreviewJoinTokenPreapprove`. `token` is shown this once; Keel keeps only its
    /// `jti` and hash.
    PreapprovedTokenSecret {
        info: PreapprovedTokenInfo,
        token: JoinTokenSecret,
    },
    /// Reply to `ListPreapprovedTokens` and to a confirmed `PreviewPreapprovedTokenRetire`.
    PreapprovedTokens { tokens: Vec<PreapprovedTokenInfo> },
    /// Pushed to the workspace when a pre-approved token is created, claimed from or retired.
    PreapprovedTokenChanged { token: PreapprovedTokenInfo },

    // Signed mode: review and signers (US8)
    /// Reply to `ListReviews`.
    Reviews { items: Vec<ReviewInfo> },
    /// Reply to `GetReview`, and after a confirmed override or deny.
    Review {
        review: ReviewInfo,
        commits: Vec<ReviewCommit>,
        flags: Vec<ReviewFlag>,
        decisions: Vec<ReviewDecision>,
    },
    /// Reply to `GetReviewDiff`: every changed file, and the requested page of one file.
    ReviewDiff {
        #[ts(type = "string")]
        group: Uuid,
        files: Vec<DiffFile>,
        page: Option<DiffPage>,
    },
    /// Follows the `Preview` of `PreviewOverride` and `PreviewBaseline`.
    OverrideChallenge(OverrideChallenge),
    /// A signed-mode run needs review (pushed to the workspace's approvers).
    ReviewRequested {
        #[ts(type = "string")]
        group: Uuid,
        #[ts(type = "string")]
        run: Uuid,
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// Reply to `ListSigners`, and after a signer change.
    Signers {
        #[ts(type = "string")]
        workspace: Uuid,
        items: Vec<SignerInfo>,
    },

    // Settings, enrolments, admin tokens and the System workspace (spec 060)
    /// Reply to `GetSettings`, and after a confirmed settings update.
    Settings {
        template: String,
        instructions: String,
        /// 0 while no settings have been saved.
        version: i64,
        /// No template has been saved, so `template` is the default.
        is_default: bool,
        /// What `%s` renders to, `host:port`; `None` while the runner listener is off.
        runner_address: Option<String>,
        /// What `%u` renders to.
        public_url: String,
        /// The OIDC role mapping, when one is configured.
        role_mapping: Option<RoleMappingInfo>,
        /// Codes such as `idp_names_no_owner`.
        warnings: Vec<String>,
    },
    /// Reply to `ListEnrollments`, and after a confirmed revoke.
    Enrollments { items: Vec<EnrollmentInfo> },
    /// Reply to `ListAllApiTokens`.
    AllApiTokens { items: Vec<AdminApiTokenInfo> },
    /// Reply to `GetSystem`, and after a confirmed configure or remove.
    System {
        /// `false`: there is no System workspace; the other fields are empty.
        configured: bool,
        #[ts(type = "string | null")]
        workspace: Option<Uuid>,
        allowed_profiles: Vec<String>,
        /// 0 while not configured.
        version: i64,
        #[ts(type = "Array<string>")]
        bindings: Vec<Uuid>,
        #[ts(type = "Array<string>")]
        hosts: Vec<Uuid>,
    },

    // Build identity and the update notice (spec 061)
    /// Reply to `GetKeelBuild`, shaped by role.
    KeelBuild(KeelBuild),
    /// Reply to `GetUpdateStatus` and `CheckForUpdates` for owners, and pushed to owners whenever
    /// the status changes.
    UpdateStatus(UpdateStatus),
    /// Reply to `GetUpdateStatus` for admins who aren't owners, and pushed to them.
    UpdateStatusLine(UpdateStatusLine),

    // Repository catalog and hosts (spec 066)
    /// Reply to `GetCatalog`.
    Catalog(CatalogView),
    /// Reply to `DraftJob`: one `jobs:` entry, with comments where Keel guessed.
    JobDraft { yaml: String, notes: Vec<String> },
    /// Reply to `GetForgeConnection` and a confirmed set or remove. `None`: not configured.
    ForgeConnection(Option<ForgeConnectionInfo>),
    /// Reply to `ProbeForge`.
    ForgeProbe {
        ok: bool,
        can_push: bool,
        message: Option<String>,
    },
    /// Reply to a confirmed `PreviewHostAdd`.
    HostAdded {
        enrollment: EnrollmentIssued,
        change: ChangeOutcome,
    },
    /// Reply to a confirmed `PreviewSopsRecipient` or `PreviewJobPropose`.
    ChangeProposed(ChangeOutcome),

    // Zones and relays (spec 067)
    /// Reply to `ListZones` and a confirmed zone change.
    Zones { items: Vec<ZoneInfo> },
    /// Reply to `ListRelays` and a confirmed relay change.
    Relays { items: Vec<RelayInfo> },
    /// Reply to `GetRelayLinkKeys` and a confirmed link key change.
    RelayLinkKeys { items: Vec<RelayLinkKey> },
    /// Pushed on a relay's live state change, registration, edit or revoke; RTT and stream count
    /// at most every 30 s.
    RelayChanged(RelayInfo),
    /// Pushed when a host's derived reach changed.
    HostReachChanged {
        #[ts(type = "string")]
        host: Uuid,
        reach: HostReach,
    },
    /// Pushed on a host query's answer, refusal or timeout.
    HostQueryAnswered(HostQuery),
    /// Reply to `AskHost`: the query as asked (pending), or with its outcome when Keel could
    /// not send it.
    HostQuery(HostQuery),
    /// Reply to `ListHostQueries`, newest first.
    HostQueries {
        #[ts(type = "string")]
        host: Uuid,
        items: Vec<HostQuery>,
        /// Whether the host's connected runner answers queries (`query-v1`); `None` while it
        /// is not connected.
        query_v1: Option<bool>,
    },
    /// Reply to `ListAudit`, newest first. `next` is the `before` that fetches the following
    /// page, absent on the last one.
    AuditEntries {
        #[ts(type = "string | null")]
        workspace: Option<Uuid>,
        items: Vec<AuditEntryInfo>,
        next: Option<i64>,
    },
}

impl EventEnvelope {
    #[must_use]
    pub fn reply(to: RequestId, event: Event) -> Self {
        Self {
            reply_to: Some(to),
            event,
        }
    }

    #[must_use]
    pub fn push(event: Event) -> Self {
        Self {
            reply_to: None,
            event,
        }
    }
}

impl Event {
    #[must_use]
    pub fn op_error(code: &str, message: impl Into<String>) -> Self {
        Event::OpError {
            code: code.to_owned(),
            message: message.into(),
        }
    }
}
