//! Keel's versioned command/event protocol, defined in Rust with generated TypeScript.
//!
//! Spec 055 (Keel). Wire-only types; `tests/export_bindings.rs` writes the TypeScript bindings to
//! `apps/keel/web/src/protocol/generated/`, and `tests/roundtrip.rs` round-trips every variant.

pub mod audit;
pub mod binding;
pub mod cmd;
pub mod event;
pub mod passkey;
pub mod types;

pub use audit::{AUDIT_KINDS, AuditDecision, AuditEntryInfo, MAX_AUDIT_PAGE};
pub use binding::{
    ActiveStatus, BindingInfo, BindingSpec, BindingUpdate, BranchName, CredentialGrantInfo,
    CredentialInfo, CredentialKind, DeliveryDecision, DeliveryInfo, DeliveryRefusal, Instant,
    JobSummary, KnownHost, ManifestProblem, ObjectName, ReceiverInfo, ReceiverProvider, RepoUrl,
    SecretValue, SyncState, Transport,
};
pub use cmd::{Cmd, CmdEnvelope, Hello, TOKEN_ACTIONS};
pub use event::{Event, EventEnvelope};
pub use passkey::{
    AssertionCredential, AssertionResponse, AttestationCredential, AttestationResponse, CeremonyId,
    CredProps, MAX_PASSKEY_NAME_CHARS, PasskeyAssertion, PasskeyCredential, PasskeyExtensions,
    PasskeyInfo, PasskeyName, PasskeyPurpose, PasskeyRefusedReason, PasskeyRequest,
    PasskeyResponse, PasskeyTransport, PublicKeyType, RecoveryCode, Verification,
};
pub use types::{
    B64Url, ClientName, CsrfToken, InstanceRole, Me, MeGrant, Preview, PreviewId, RequestId,
    TeamRole,
};

// Inventories (US4)
pub mod inventory;
pub use inventory::{
    InventoryChange, InventoryChangeKind, InventoryHostInfo, InventoryInfo, InventoryProblem,
    InventoryRevisionInfo, InventoryRevisionSummary, InventorySource, InventoryStatus,
    InventoryText, MAX_INVENTORY_TEXT_BYTES, RevisionStatus,
};

// Governance (US6)
pub mod governance;
pub use governance::{
    ActionName, AdminApiTokenInfo, ApiTokenInfo, ApiTokenState, GrantInfo, GrantProfiles,
    IdentityInfo, Label, MAX_GRANT_PROFILES, MAX_LABEL_CHARS, MAX_TOKEN_ACTIONS, MAX_TOKEN_DAYS,
    ProfileName, ProjectInfo, Provider, RoleMappingInfo, RoleSource, Slug, TeamInfo,
    TeamMemberInfo, TokenActions, TokenSecret, UserInfo, UserRef, WorkspaceInfo,
};

// Runs (US2)
pub mod run;
pub use run::{
    ApprovalEntry, ApprovalReason, FirstFailure, HostPhase, HostStats, JobInfo, LogStream,
    MAX_APPROVAL_REASON_CHARS, ParamView, Pattern, PolicyCheck, PolicyInfo, PolicySpec,
    RunApproval, RunHostInfo, RunInfo, RunKind, RunPhase, RunReason, RunSummary, RunTrigger,
    WorkspaceCount,
};

// Automatic runs (spec 073)
pub mod automation;
pub use automation::{
    AutomationAction, AutomationInfo, AutomationMode, AutomationPause, AutomationPauseReason,
    AutomationRef, AutomationSchedule, AutomationSignoff, AutomationSpec, AutomationState,
    AutomationTurn, AutomationTurnKind, CheckReport, DriftCounts, HostCheck, HostCheckResult,
    HostDrift, PendingChange,
};

// Converge (spec 068)
pub mod converge;
pub use converge::{
    ApprovalTerms, CheckState, ConvergeHostState, ConvergeHostSummary, ConvergeHostView,
    ConvergePlan, ConvergeStepView, ConvergeTarget, ConvergeView, HostPlan, HostProfilesChange,
    HostProfilesPreview, PlannedStep, ProfileSuggestion, RequiredCheck, ReviewGroupSummary,
    RunCheckView, StepRefusal, StepRefusalReason, StepSkip, StepSkipReason, StepState,
    SuggestionAction, TargetSelection,
};

/// The version a client states in `Hello.protocol_version`.
pub mod host;
pub use host::{
    DEFAULT_JOIN_TOKEN_DAYS, DEFAULT_PREAPPROVED_HOURS, EnrollToken, EnrollmentInfo,
    EnrollmentState, HostCertInfo, HostDetail, HostInfo, HostName, HostProfiles, HostStatus,
    JoinBatchProblem, JoinBatchRow, JoinBatchSkip, JoinComment, JoinProfileSuggestion,
    JoinRequestInfo, JoinRequestState, JoinRowProblem, JoinTokenInfo, JoinTokenSecret, MAX_BATCH,
    MAX_HOST_PROFILES, MAX_JOIN_TOKEN_DAYS, MAX_PREAPPROVED_HOURS, MAX_PREAPPROVED_NAMES,
    MAX_PREAPPROVED_TOKENS, OutsideRunInfo, PreapprovalMiss, PreapprovedName, PreapprovedNameSpec,
    PreapprovedNameState, PreapprovedTokenInfo, PreapprovedTokenState, SshCaInfo, SshCaKind,
    SshCaState, SuggestedFrom,
};

pub const PROTOCOL_VERSION: u32 = 1;

// Signed mode: review and signers (US8)
pub mod review;
pub use review::{
    BaselineHosts, CommitSha, DiffFile, DiffPage, DiffStatus, MAX_BASELINE_HOSTS,
    MAX_REPO_PATH_BYTES, MAX_REVIEW_COMMENT_CHARS, MAX_SIGNER_KEY_BYTES, OverrideChallenge,
    RepoPath, ReviewComment, ReviewCommit, ReviewDecision, ReviewFlag, ReviewFlagKind, ReviewInfo,
    ReviewReason, ReviewState, SignatureStatus, SignerInfo, SignerKey, SignerKind,
};

// Build identity, the update notice and self-update (spec 061)
pub mod update;
pub use update::{
    AvailableImage, KeelBuild, LastUpdateRun, UpdateCheckState, UpdateError, UpdateOutcome,
    UpdatePath, UpdateStatus, UpdateStatusLine,
};

// Workspaces, the repository catalog and hosts (spec 066)
pub mod repository;
pub use repository::{
    ApiBase, CatalogGroup, CatalogInventory, CatalogInventoryKind, CatalogPlay, CatalogPlaybook,
    CatalogProblem, CatalogRole, CatalogSecrets, CatalogSkipped, CatalogView, ChangeOutcome,
    EnrollmentIssued, ForgeConnectionInfo, ForgeProvider, GroupName, HostDecrypt, HostGroups,
    HostInventoryStatus, MAX_API_BASE_BYTES, MAX_HOST_GROUPS, RepositorySpec, SopsDrift, SopsFile,
    SopsRule,
};

// Zones, relays, runner paths and host queries (spec 067)
pub mod relay;
pub use relay::{
    HostQuery, HostReach, MAX_ZONE_DESCRIPTION_CHARS, QueryKind, QueryOutcome, RelayInfo,
    RelayLinkKey, RelayLinkKeyState, RelayState, RunnerPath, ZoneDescription, ZoneInfo, ZoneName,
};
