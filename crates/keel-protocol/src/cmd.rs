//! Client → server frames (contracts/protocol.md, "Envelopes" and "Commands").
//!
//! Parsing is not authorisation: the server authorises each command against the session's
//! current `authz_epoch` at the time of the command.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use keel_core::uuid::Uuid;

use crate::binding::{
    BindingSpec, BindingUpdate, CredentialKind, DeliveryDecision, Instant, ObjectName,
    ReceiverProvider, SecretValue,
};
use crate::passkey::{PasskeyAssertion, PasskeyPurpose, PasskeyResponse, RecoveryCode};
use crate::types::{B64Url, ClientName, CsrfToken, PreviewId, RequestId};
// Inventories (US4)
use crate::inventory::InventoryText;
// Governance (US6)
use crate::governance::{ApiTokenState, GrantProfiles, Label, Provider, Slug, TokenActions};
use crate::types::{InstanceRole, TeamRole};
// Runs (US2)
use crate::automation::{AutomationAction, AutomationSpec};
use crate::converge::{ConvergeTarget, HostProfilesChange, SuggestionAction};
use crate::run::{ApprovalReason, Pattern, PolicySpec, RunPhase};
// Hosts and the SSH CAs (US7)
use crate::governance::ProfileName;
use crate::host::{
    EnrollmentState, HostName, HostProfiles, JoinBatchRow, JoinComment, JoinRequestState,
    PreapprovedNameSpec, SshCaKind,
};
// Workspaces, the repository catalog and hosts (spec 066)
use crate::repository::{ApiBase, ForgeProvider, HostGroups, RepositorySpec};
// Zones and relays (spec 067)
use crate::relay::{QueryKind, ZoneDescription, ZoneName};
// Signed mode: review and signers (US8)
use crate::governance::Label as SignerLabel;
use crate::review::{
    BaselineHosts, CommitSha, RepoPath, ReviewComment, ReviewState, SignerKey, SignerKind,
};

/// The first frame on a WebSocket. A wrong `csrf_token` closes with 4403; a missing or expired
/// session with 4401; another `protocol_version` with 4400.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct Hello {
    /// [`crate::PROTOCOL_VERSION`] the client was built against.
    pub protocol_version: u32,
    /// Free-form client name and version, for the audit context.
    pub client: ClientName,
    /// The session's CSRF token (from the `__Host-keel_csrf` cookie).
    pub csrf_token: CsrfToken,
}

/// Every frame after `Hello`, and the body of `POST /api/v1/cmd`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct CmdEnvelope {
    pub id: RequestId,
    pub cmd: Cmd,
}

/// Commands. Results arrive as events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", content = "data", deny_unknown_fields)]
pub enum Cmd {
    /// `Me`.
    GetMe,
    // Bindings and receivers (US1)
    /// `Bindings`: the workspace's repository bindings.
    ListBindings {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `Binding`: one binding with its jobs.
    GetBinding {
        #[ts(type = "string")]
        binding: Uuid,
    },
    /// `Preview` after a test fetch (with signed mode, it lists unsigned recent commits).
    /// `Confirm` replies `Binding`.
    PreviewBindingCreate(BindingSpec),
    /// `Preview`; `Confirm` replies `Binding`.
    PreviewBindingUpdate(BindingUpdate),
    /// `Preview`; turning signed mode off needs step-up. `Confirm` replies `Binding`.
    PreviewSignedMode {
        #[ts(type = "string")]
        binding: Uuid,
        on: bool,
    },
    /// `Preview` (step-up) of replacing the binding's required forge check contexts (spec 068
    /// US7), and its check timeout when given. An empty list requires none. Refused
    /// `checks_unsupported` when the workspace's forge cannot report commit statuses. Needs
    /// `Administer` in the binding's workspace. `Confirm` replies `Binding`.
    PreviewRequiredChecks {
        #[ts(type = "string")]
        binding_id: Uuid,
        contexts: Vec<String>,
        /// Seconds a run waits for the checks before it ends `checks_timeout` (60 to 86400).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        timeout_secs: Option<u32>,
    },
    /// `Preview` listing the queued and pending runs it cancels (`binding_disabled`).
    PreviewBindingDisable {
        #[ts(type = "string")]
        binding: Uuid,
    },
    /// `Preview`; `Confirm` replies `Binding`.
    PreviewBindingEnable {
        #[ts(type = "string")]
        binding: Uuid,
    },
    /// `Preview`; `Confirm` removes the binding, its receiver links and its mirror.
    PreviewBindingRemove {
        #[ts(type = "string")]
        binding: Uuid,
    },
    /// Fetch now. Replies `BindingSynced`, or `OpError`.
    SyncBinding {
        #[ts(type = "string")]
        binding: Uuid,
    },
    /// `Receivers`.
    ListReceivers {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `Preview` (step-up); `Confirm` replies `ReceiverSecret` once.
    PreviewReceiverCreate {
        #[ts(type = "string")]
        workspace: Uuid,
        name: ObjectName,
        provider: ReceiverProvider,
    },
    /// `Preview` (step-up); `Confirm` replies `ReceiverSecret` once. The previous secret keeps
    /// verifying for `previous_valid_for` seconds (default 24 h).
    PreviewReceiverRotate {
        #[ts(type = "string")]
        receiver: Uuid,
        #[serde(default)]
        previous_valid_for: Option<u32>,
    },
    /// `Preview`; `Confirm` replies `Receivers`.
    PreviewReceiverDisable {
        #[ts(type = "string")]
        receiver: Uuid,
    },
    /// `Preview`; `Confirm` replies `Receivers`.
    PreviewReceiverRemove {
        #[ts(type = "string")]
        receiver: Uuid,
    },
    /// `Preview` (step-up); `Confirm` replies `Receivers`.
    PreviewReceiverBind {
        #[ts(type = "string")]
        receiver: Uuid,
        #[ts(type = "string")]
        binding: Uuid,
    },
    /// `Preview`; `Confirm` replies `Receivers`.
    PreviewReceiverUnbind {
        #[ts(type = "string")]
        receiver: Uuid,
        #[ts(type = "string")]
        binding: Uuid,
    },
    /// `Deliveries`, newest first (at most 200).
    ListDeliveries {
        #[ts(type = "string")]
        workspace: Uuid,
        #[serde(default)]
        #[ts(type = "string | null")]
        receiver: Option<Uuid>,
        #[serde(default)]
        #[ts(type = "string | null")]
        binding: Option<Uuid>,
        #[serde(default)]
        decision: Option<DeliveryDecision>,
        #[serde(default)]
        from: Option<Instant>,
        #[serde(default)]
        to: Option<Instant>,
    },
    /// `Credentials`: names, kinds, fingerprints and grants. Never values.
    ListCredentials {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `Preview` (step-up); `Confirm` replies `Credentials`.
    PreviewCredentialCreate {
        #[ts(type = "string")]
        workspace: Uuid,
        name: ObjectName,
        kind: CredentialKind,
        value: SecretValue,
    },
    /// `Preview` (step-up); `Confirm` replies `Credentials`.
    PreviewCredentialRotate {
        #[ts(type = "string")]
        credential: Uuid,
        value: SecretValue,
    },
    /// `Preview` (step-up). Empty `profiles`: every profile. `Confirm` replies `Credentials`.
    PreviewCredentialGrant {
        #[ts(type = "string")]
        credential: Uuid,
        #[ts(type = "string")]
        binding: Uuid,
        profiles: Vec<ObjectName>,
    },
    /// `Preview` (step-up); `Confirm` replies `Credentials`.
    PreviewCredentialRevoke {
        #[ts(type = "string")]
        credential: Uuid,
        #[ts(type = "string")]
        binding: Uuid,
    },
    /// `Preview`, or `OpError {credential_in_use}` while a pending or queued run needs it.
    PreviewCredentialRemove {
        #[ts(type = "string")]
        credential: Uuid,
    },
    // Inventories (US4)
    /// `Inventories`.
    ListInventories {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `InventoryRevision`: revision `seq` (the newest when absent), with the history.
    GetInventoryRevision {
        #[ts(type = "string")]
        inventory: Uuid,
        #[serde(default)]
        seq: Option<u32>,
    },
    /// `InventoryDiff` from revision `from` to revision `to`.
    DiffInventory {
        #[ts(type = "string")]
        inventory: Uuid,
        from: u32,
        to: u32,
    },
    /// `Preview` of a new managed inventory, or `OpError {inventory_invalid}`. `var_schema` is a
    /// JSON Schema (as JSON text) for each host's vars. Repository inventories come from the
    /// manifest. `Confirm` replies `InventoryRevision`.
    PreviewInventoryCreate {
        #[ts(type = "string")]
        workspace: Uuid,
        name: ObjectName,
        content: InventoryText,
        #[serde(default)]
        var_schema: Option<InventoryText>,
    },
    /// `Preview` of a new revision of a managed inventory. `OpError {stale_base}` unless
    /// `base_seq` is the newest; `{inventory_invalid}` when the content fails validation;
    /// `{no_change}` when it equals the newest. `Confirm` replies `InventoryRevision`.
    PreviewInventoryEdit {
        #[ts(type = "string")]
        inventory: Uuid,
        base_seq: u32,
        content: InventoryText,
    },
    /// `Preview` of a new revision equal to revision `seq`. `Confirm` replies `InventoryRevision`.
    PreviewInventoryRestore {
        #[ts(type = "string")]
        inventory: Uuid,
        seq: u32,
    },
    /// `Preview`; a deprecated inventory accepts no new runs. `Confirm` replies `Inventories`.
    PreviewInventoryDeprecate {
        #[ts(type = "string")]
        inventory: Uuid,
    },
    /// `InventoryValidation`: a dry run that stores nothing. With `inventory`, its var schema
    /// applies; a draft `var_schema` (JSON text) applies instead, and its own problems are
    /// reported under `schema`.
    ValidateInventory {
        #[ts(type = "string")]
        workspace: Uuid,
        content: InventoryText,
        #[serde(default)]
        #[ts(type = "string | null")]
        inventory: Option<Uuid>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        var_schema: Option<InventoryText>,
    },
    /// `Preview` of a managed inventory's var schema; `None` removes it. `OpError
    /// {inventory_invalid}` when the newest revision fails it, `{schema_invalid}` when it is not a
    /// JSON object, `{no_change}` when it equals the current one. `Confirm` replies
    /// `InventoryRevision`.
    PreviewInventorySchema {
        #[ts(type = "string")]
        inventory: Uuid,
        #[serde(default)]
        var_schema: Option<InventoryText>,
    },
    /// Carry out a `Preview`. `step_up` is required when the preview said so and the session has
    /// not verified within the step-up window. Replies `Confirmed` plus the command's own result.
    Confirm {
        preview_id: PreviewId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        step_up: Option<PasskeyAssertion>,
    },

    // Passkeys, as in Depths (spec 054). Session callers only.
    /// `Verification`.
    GetVerification,
    /// `PasskeyChallenge`, answered with `PasskeyFinish`.
    PasskeyBegin { purpose: PasskeyPurpose },
    /// `PasskeyRegistered` (then `Verification`), `Verification`, or `PasskeyRefused`.
    PasskeyFinish(PasskeyResponse),
    /// `Passkeys`: the person's own.
    ListPasskeys,
    /// `Preview` (always `step_up`); `Confirm` removes it and ends the person's other sessions.
    /// `PasskeyRefused {last_passkey}` for the last one.
    PreviewPasskeyRemove { id: B64Url },
    /// `Verification` (with `recovering`), or `PasskeyRefused {recovery_invalid}`. Removes every
    /// passkey and ends the person's other sessions.
    RecoverPasskeys { code: RecoveryCode },

    // Governance (US6). Instance-wide commands are for instance owners and admins, sessions
    // only; workspace-scoped ones need `ws_admin` there. Confirms reply the updated list.
    /// `Workspaces`: every workspace for instance admins, otherwise the ones the caller holds a
    /// grant on (a token: its own).
    ListWorkspaces,
    /// `Preview`. Instance admins.
    PreviewWorkspaceCreate { slug: Slug, name: Label },
    /// `Preview`: rename. `ws_admin` on the workspace.
    PreviewWorkspaceUpdate {
        #[ts(type = "string")]
        workspace: Uuid,
        name: Label,
    },
    /// `Preview` naming everyone who loses access. Instance admins; narrowing.
    PreviewWorkspaceArchive {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `Preview`. `ws_admin` on the workspace.
    PreviewProjectCreate {
        #[ts(type = "string")]
        workspace: Uuid,
        slug: Slug,
        name: Label,
    },
    /// `Preview` (workspace admin) of setting or clearing the primary binding. `Confirm` replies
    /// `Workspaces` (spec 066).
    PreviewWorkspacePrimary {
        #[ts(type = "string")]
        workspace: Uuid,
        #[serde(default)]
        #[ts(type = "string | null")]
        binding: Option<Uuid>,
    },
    /// `Preview` (workspace admin): create a binding on the `default` project and make it
    /// primary. `Confirm` replies `Binding`, then syncs. Validated as `PreviewBindingCreate`.
    PreviewWorkspaceRepository {
        #[ts(type = "string")]
        workspace: Uuid,
        spec: RepositorySpec,
    },
    /// `ForgeConnection`. View.
    GetForgeConnection {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `Preview` (workspace admin) of setting or replacing the forge connection. `Confirm`
    /// replies `ForgeConnection`.
    PreviewForgeConnection {
        #[ts(type = "string")]
        workspace: Uuid,
        provider: ForgeProvider,
        /// Defaults from the primary binding's URL and the provider.
        #[serde(default)]
        api_base: Option<ApiBase>,
        /// A `forge_token` credential in the same workspace.
        #[ts(type = "string")]
        credential: Uuid,
    },
    /// `Preview` (workspace admin) of removing the forge connection.
    PreviewForgeRemove {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `ForgeProbe`. Reads only.
    ProbeForge {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `Teams`: every team for instance admins, otherwise the caller's own teams and those
    /// granted on workspaces the caller administers.
    ListTeams,
    /// `Preview`. Instance admins.
    PreviewTeamCreate { name: Label },
    /// `Preview` naming the user and what they gain. Instance admins.
    PreviewTeamMemberAdd {
        #[ts(type = "string")]
        team: Uuid,
        #[ts(type = "string")]
        user: Uuid,
    },
    /// `Preview`. Instance admins; narrowing.
    PreviewTeamMemberRemove {
        #[ts(type = "string")]
        team: Uuid,
        #[ts(type = "string")]
        user: Uuid,
    },
    /// `Preview` (step-up) listing the team's members. `ws_admin` on the workspace. Empty
    /// `profiles` grants the whole workspace.
    PreviewGrantAdd {
        #[ts(type = "string")]
        team: Uuid,
        #[ts(type = "string")]
        workspace: Uuid,
        role: TeamRole,
        #[serde(default)]
        profiles: GrantProfiles,
    },
    /// `Preview` listing the team's members. `ws_admin` on the grant's workspace; narrowing.
    PreviewGrantRemove {
        #[ts(type = "string")]
        grant: Uuid,
    },
    /// `Users`. Instance admins.
    ListUsers,
    /// `Preview` (step-up). Instance admins; only an owner makes or unmakes an owner. The last
    /// owner cannot be demoted.
    PreviewUserRole {
        #[ts(type = "string")]
        user: Uuid,
        role: InstanceRole,
    },
    /// `Preview` (step-up): disables the user, ends their sessions, drops their memberships and
    /// revokes their tokens. Instance admins; only an owner removes an owner; never the last
    /// owner, never oneself.
    PreviewUserRemove {
        #[ts(type = "string")]
        user: Uuid,
    },
    // Sign-in methods (spec 069)
    /// `Identities`: the caller's own live sign-in methods. Sessions only.
    ListIdentities,
    /// `Preview` (step-up); `Confirm` replies `IdentityLinkReady` with a single-use,
    /// 10-minute URL the browser follows to the provider. Any signed-in user with a passkey.
    PreviewIdentityLink { provider: Provider },
    /// `Preview` (step-up); `Confirm` removes one of the caller's own methods, ends the
    /// sessions that started through it and replies `Identities`. Never the last method.
    PreviewIdentityRemove {
        #[ts(type = "string")]
        identity: Uuid,
    },
    /// `Preview` (step-up) listing everything that moves; `Confirm` merges `merge` into `keep`
    /// and replies `Users`. Owners only.
    PreviewUserMerge {
        #[ts(type = "string")]
        keep: Uuid,
        #[ts(type = "string")]
        merge: Uuid,
    },
    /// `ApiTokens`: the caller's own. Sessions only.
    ListApiTokens,
    /// `Preview` (step-up); `Confirm` replies `ApiTokenCreated` with the secret, once. The token
    /// acts as the caller, narrowed to `workspace` and `actions`. Sessions only.
    PreviewApiTokenCreate {
        name: Label,
        #[ts(type = "string")]
        workspace: Uuid,
        actions: TokenActions,
        /// 1 to 366.
        expires_in_days: u16,
    },
    /// `Preview`. The token's owner, or an instance admin. Sessions only.
    PreviewApiTokenRevoke {
        #[ts(type = "string")]
        token: Uuid,
    },
    // Runs (US2)
    /// `Runs`: the workspace's runs, newest first (at most 200), filtered. Filtered to
    /// `pending_approval`, oldest first: the longest-waiting run comes first.
    ListRuns {
        #[ts(type = "string")]
        workspace: Uuid,
        #[serde(default)]
        #[ts(type = "string | null")]
        binding: Option<Uuid>,
        /// A host's inventory name.
        #[serde(default)]
        host: Option<ObjectName>,
        #[serde(default)]
        #[ts(type = "string | null")]
        actor: Option<Uuid>,
        #[serde(default)]
        state: Option<RunPhase>,
        #[serde(default)]
        from: Option<Instant>,
        #[serde(default)]
        to: Option<Instant>,
    },
    /// `Run`: one run with its hosts.
    GetRun {
        #[ts(type = "string")]
        run: Uuid,
    },
    /// `RunSubscribed`, then the run's stored `RunEvent`/`RunLog` after `from_seq` in order,
    /// then live ones until the run ends or `UnsubscribeRun`. WebSocket only.
    SubscribeRun {
        #[ts(type = "string")]
        run: Uuid,
        #[serde(default)]
        from_seq: u64,
    },
    UnsubscribeRun {
        #[ts(type = "string")]
        run: Uuid,
    },
    /// `Preview` naming the pinned commit, inventory revision and hosts; `Confirm` replies `Run`.
    PreviewRunStart {
        #[ts(type = "string")]
        job: Uuid,
        #[serde(default)]
        limit: Option<Pattern>,
        /// Values for the job's declared params (spec 068).
        #[serde(default)]
        params: std::collections::BTreeMap<String, String>,
        /// Run `ansible-playbook --check` (spec 068).
        #[serde(default)]
        check: bool,
    },
    /// `Preview`; `Confirm` sends `Cancel` to the run's hosts and replies `RunState`.
    PreviewCancel {
        #[ts(type = "string")]
        run: Uuid,
    },
    /// `ConvergePlan` and its `Preview` (spec 068): each host's steps, the combined approval
    /// terms, and the held converges it replaces. `ConfirmConverge` carries it out.
    PreviewConverge(ConvergeTarget),
    /// Carries out a `PreviewConverge`: replies `Confirmed` and `ConvergeStarted`.
    ConfirmConverge {
        preview_token: PreviewId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        step_up: Option<PasskeyAssertion>,
    },
    /// `ConvergePlan` and its `Preview` of retrying a finished converge on the hosts that did not
    /// succeed: at its commit, or at the binding's newest with `replan`.
    PreviewConvergeRetry {
        #[ts(type = "string")]
        run_id: Uuid,
        #[serde(default)]
        replan: bool,
    },
    /// Carries out a `PreviewConvergeRetry`: replies `Confirmed` and `ConvergeStarted`.
    ConfirmConvergeRetry {
        preview_token: PreviewId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        step_up: Option<PasskeyAssertion>,
    },
    /// Cancels a converge: steps not yet run are cancelled, running ones are sent `Cancel`.
    /// Replies `Converge`.
    CancelConverge {
        #[ts(type = "string")]
        run_id: Uuid,
    },
    /// `Converge`: the parent run, each host's state and steps.
    GetConverge {
        #[ts(type = "string")]
        run_id: Uuid,
    },
    // Automatic runs (spec 073). Every command answers `feature_disabled` unless
    // `KEEL_AUTOMATIC_RUNS` and `KEEL_CONVERGE` are on.
    /// `Automations`: the workspace's, by name.
    ListAutomations {
        #[ts(type = "string")]
        workspace_id: Uuid,
    },
    /// `Automation`: one, with its latest turns and check report.
    GetAutomation {
        #[ts(type = "string")]
        automation_id: Uuid,
    },
    /// `CheckReport`: what a finished check converge found.
    GetCheckReport {
        #[ts(type = "string")]
        run_id: Uuid,
    },
    /// `AutomationPlan` and its `Preview` of making (`automation_id` absent) or changing an
    /// automation. Changing anything but its name and schedule voids its sign-offs. Needs
    /// `Operate`.
    PreviewAutomationSave {
        #[ts(type = "string")]
        workspace_id: Uuid,
        #[serde(default)]
        #[ts(type = "string | null")]
        automation_id: Option<Uuid>,
        spec: AutomationSpec,
    },
    /// `Preview` of acting on an automation; `sign_off` answers its `AutomationPlan` first.
    PreviewAutomationAction {
        #[ts(type = "string")]
        automation_id: Uuid,
        action: AutomationAction,
    },
    /// `Preview` of holding (or letting go) every automation of the workspace. Needs `Operate`.
    PreviewAutomationsHold {
        #[ts(type = "string")]
        workspace_id: Uuid,
        held: bool,
    },
    /// Carries out any of the three previews above: replies `Confirmed` and `AutomationChanged`.
    ConfirmAutomation {
        preview_token: PreviewId,
        #[serde(default)]
        step_up: Option<PasskeyAssertion>,
    },
    /// `Preview` (step-up) of approving a run held for approval (spec 064). `Confirm` replies
    /// `Run`. Needs `Approve` in the run's workspace.
    PreviewRunApprove {
        #[ts(type = "string")]
        run: Uuid,
    },
    /// `Preview` (step-up) of denying a run held for approval (spec 064). `Confirm` replies `Run`.
    /// Needs `Approve` in the run's workspace.
    PreviewRunDeny {
        #[ts(type = "string")]
        run: Uuid,
        #[serde(default)]
        reason: Option<ApprovalReason>,
    },
    /// `PendingApprovals`: per workspace, the held runs the caller could approve now (spec 064).
    CountPendingApprovals,
    /// `Jobs`: the binding's current jobs.
    ListJobs {
        #[ts(type = "string")]
        binding: Uuid,
    },
    /// `Policies`: the workspace's approval policies, by priority.
    ListPolicies {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `Preview` (step-up); `Confirm` replies `Policies`. The catch-all cannot be narrowed.
    PreviewPolicyUpsert(PolicySpec),
    /// `Preview` (step-up); `Confirm` replies `Policies`. The catch-all cannot be removed.
    PreviewPolicyRemove {
        #[ts(type = "string")]
        policy: Uuid,
    },
    /// `PolicyExplanation`: which policy a run of `job` with `limit` would get, and why.
    ExplainPolicy {
        #[ts(type = "string")]
        job: Uuid,
        #[serde(default)]
        limit: Option<Pattern>,
    },

    // Hosts and the SSH CAs (US7)
    /// `Hosts`: the workspace's enrolled hosts. `drift: true` keeps those
    /// whose latest check found changes (spec 073).
    ListHosts {
        #[ts(type = "string")]
        workspace: Uuid,
        #[serde(default)]
        profile: Option<ProfileName>,
        #[serde(default)]
        drift: Option<bool>,
        /// Only hosts that did (`true`) or did not (`false`) change outside Keel.
        #[serde(default)]
        changed_outside: Option<bool>,
    },
    /// `Host`: profiles, allowed profiles, signed-mode policy, ledger head, certificates and the
    /// newest runs outside Keel.
    GetHost {
        #[ts(type = "string")]
        host: Uuid,
    },
    /// `Preview`; `Confirm` replies `HostEnrollment` with the one-time token.
    PreviewHostEnroll {
        #[ts(type = "string")]
        workspace: Uuid,
        inventory_name: HostName,
        profiles: HostProfiles,
        /// Converge the host to its profiles once it enrolls (spec 068 US2, when `KEEL_CONVERGE`
        /// is on). Absent means yes.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        auto_converge: Option<bool>,
    },
    /// `Preview` (step-up); `Confirm` revokes the host's certificates (KRL), closes its session
    /// and replies `Host`.
    PreviewHostRevoke {
        #[ts(type = "string")]
        host: Uuid,
    },
    /// Spec 068 US3: `HostProfilesPreview`, then `Preview` (step-up, workspace admin); the
    /// generic `Confirm` sets the host's profiles, re-issues its certificate and replies `Host`.
    PreviewHostProfiles(HostProfilesChange),
    /// `ProfileSuggestions`: open (undismissed) suggestions in `workspace`, or for one host.
    ListProfileSuggestions {
        #[ts(type = "string")]
        workspace: Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "string")]
        host_id: Option<Uuid>,
    },
    /// Hides a suggestion until the groups behind it change (workspace admin). Replies
    /// `ProfileSuggestions` for that host.
    DismissProfileSuggestion {
        #[ts(type = "string")]
        host_id: Uuid,
        profile: String,
        action: SuggestionAction,
    },
    /// `SshCa`: CA fingerprints and the `@cert-authority` line for `keel_runner_host_ca`.
    GetSshCa,
    /// `Preview` (instance admin, step-up); `Confirm` replies `SshCa`.
    PreviewSshCaRotate { kind: SshCaKind },

    // Join tokens and join requests (contracts/join.md)
    /// `JoinRequests`: the workspace's join requests, newest first. `Operate`.
    ListJoinRequests {
        #[ts(type = "string")]
        workspace: Uuid,
        #[serde(default)]
        state: Option<JoinRequestState>,
    },
    /// `Preview` (step-up); `Confirm` creates the host as an enrollment token would (its
    /// certificate is issued at the runner's next attempt) and replies `JoinRequestDecided`.
    PreviewJoinAccept {
        #[ts(type = "string")]
        request: Uuid,
        inventory_name: HostName,
        profiles: HostProfiles,
        /// Whether Keel converges the host to `profiles` once accepted (spec 068 FR-006, when
        /// converge is on). Absent means yes, as for `PreviewHostEnroll`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        auto_converge: Option<bool>,
    },
    /// `Preview`; `Confirm` rejects the request and replies `JoinRequestDecided`.
    PreviewJoinReject {
        #[ts(type = "string")]
        request: Uuid,
        #[serde(default)]
        comment: Option<JoinComment>,
    },
    /// `JoinToken`: the workspace's join token, never the token itself. `Operate`.
    GetJoinToken {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `Preview` (step-up, `Administer`); `Confirm` replies `JoinTokenSecret` once. Refused
    /// while the workspace has an active token: rotate it instead.
    PreviewJoinTokenIssue {
        #[ts(type = "string")]
        workspace: Uuid,
        /// 1 to 365.
        expires_in_days: u16,
        #[serde(default)]
        inventory_name: Option<HostName>,
        #[serde(default)]
        profiles: Option<HostProfiles>,
    },
    /// `Preview` (step-up, `Administer`); `Confirm` retires the active token, rejects the
    /// requests made with it (`token_rotated`) and replies `JoinTokenSecret` with a new one.
    PreviewJoinTokenRotate {
        #[ts(type = "string")]
        workspace: Uuid,
        /// 1 to 365.
        expires_in_days: u16,
    },
    /// `Preview` (step-up, `Administer`); `Confirm` retires the active token, rejects its
    /// pending requests and replies `JoinToken`.
    PreviewJoinTokenDisable {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `Preview` (instance admin, step-up); `Confirm` replaces Keel's join signing key, so every
    /// workspace's join token stops working, and replies `JoinSigningKey`.
    PreviewJoinSigningKeyRotate,

    // Bulk enrolment (spec 070, contracts/protocol.md)
    /// `Preview` (`Operate`, step-up) of accepting 1 to 100 pending requests at once. When a row
    /// fails and `skip_failing` is false, replies `JoinBatchProblems` and nothing is pending.
    /// `Confirm` accepts the rows in one transaction and replies `JoinBatchAccepted` (or
    /// `JoinBatchProblems`, changing nothing, if a re-check failed and `skip_failing` is false).
    /// The row count is checked by the handler (`batch_too_large`).
    PreviewJoinAcceptBatch {
        #[ts(type = "string")]
        workspace: Uuid,
        rows: Vec<JoinBatchRow>,
        /// As for `PreviewJoinAccept`: absent means yes.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        auto_converge: Option<bool>,
        /// Accept the rows that pass and skip the rest.
        skip_failing: bool,
    },
    /// `JoinProfileSuggestions` (`Operate`): the `groups:` suggestion for 1 to 100 names that are
    /// not hosts yet.
    SuggestJoinProfiles {
        #[ts(type = "string")]
        workspace: Uuid,
        names: Vec<HostName>,
    },
    /// `Preview` (`Administer`, step-up) of a pre-approved join token for 1 to 100 names, valid
    /// 1 to 168 hours. `Confirm` replies `PreapprovedTokenSecret` once.
    PreviewJoinTokenPreapprove {
        #[ts(type = "string")]
        workspace: Uuid,
        expires_in_hours: u16,
        names: Vec<PreapprovedNameSpec>,
        /// Converge claimed hosts to their profiles. Absent means yes.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        auto_converge: Option<bool>,
    },
    /// `PreapprovedTokens` (`Operate`): the workspace's pre-approved join tokens, newest first.
    ListPreapprovedTokens {
        #[ts(type = "string")]
        workspace: Uuid,
        /// Include retired tokens. Absent means no.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        include_retired: Option<bool>,
    },
    /// `Preview` (`Administer`, step-up); `Confirm` retires the token, so its unclaimed names
    /// can no longer be claimed, and replies `PreapprovedTokens`.
    PreviewPreapprovedTokenRetire { jti: String },

    // Signed mode: review and signers (US8)
    /// `Reviews`: review groups the caller may see, newest first.
    ListReviews {
        #[serde(default)]
        #[ts(type = "string | null")]
        workspace: Option<Uuid>,
        #[serde(default)]
        state: Option<ReviewState>,
    },
    /// `Review`: commits with their signature status, flags and decisions.
    GetReview {
        #[ts(type = "string")]
        group: Uuid,
    },
    /// `ReviewDiff`: the changed files; with `path`, one page of that file's diff.
    GetReviewDiff {
        #[ts(type = "string")]
        group: Uuid,
        #[serde(default)]
        path: Option<RepoPath>,
        #[serde(default)]
        page: Option<u32>,
    },
    /// `Preview` then `OverrideChallenge`. `Confirm` must carry the passkey assertion over that
    /// challenge (a recent step-up does not stand in for it). Replies `Review`.
    PreviewOverride {
        #[ts(type = "string")]
        group: Uuid,
        comment: ReviewComment,
    },
    /// `Preview`; `Confirm` denies the group and the run. Replies `Review`.
    PreviewOverrideDeny {
        #[ts(type = "string")]
        group: Uuid,
        comment: ReviewComment,
    },
    /// The first signed-mode run on hosts with no base. `Preview` then `OverrideChallenge`, as
    /// for an override; `Confirm` replies `Run`.
    PreviewBaseline {
        #[ts(type = "string")]
        binding: Uuid,
        #[ts(type = "string")]
        job: Uuid,
        hosts: BaselineHosts,
        commit: CommitSha,
        comment: ReviewComment,
    },
    /// `Signers`: Keel's trusted signers for the early check.
    ListSigners {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `Preview` (step-up); `Confirm` replies `Signers`.
    PreviewSignerAdd {
        #[ts(type = "string")]
        workspace: Uuid,
        kind: SignerKind,
        public_key: SignerKey,
        label: SignerLabel,
        #[serde(default)]
        #[ts(type = "string | null")]
        user: Option<Uuid>,
    },
    /// `Preview` (step-up); `Confirm` replies `Signers`.
    PreviewSignerRemove {
        #[ts(type = "string")]
        signer: Uuid,
    },

    // Settings, enrolments, admin tokens and the System workspace (spec 060). Sessions only.
    /// `Settings`. Instance admins.
    GetSettings,
    /// `Preview` (step-up); `Confirm` replies `Settings`, or `OpError { code: "settings_conflict" }`
    /// when `version` is stale. Instance admins.
    PreviewSettingsUpdate {
        template: String,
        instructions: String,
        version: i64,
    },
    /// `Enrollments`: every enrolment token, newest first, filtered. Instance admins.
    ListEnrollments {
        #[serde(default)]
        state: Option<EnrollmentState>,
        #[serde(default)]
        #[ts(type = "string | null")]
        workspace: Option<Uuid>,
    },
    /// `Preview` (step-up); `Confirm` replies `Enrollments`. Instance admins.
    PreviewEnrollmentRevoke {
        #[ts(type = "string")]
        enrollment: Uuid,
    },
    /// `Preview` (step-up); `Confirm` revokes the token if still pending and replies
    /// `HostEnrollment` with a new one. Instance admins.
    PreviewEnrollmentRoll {
        #[ts(type = "string")]
        enrollment: Uuid,
    },
    /// `AllApiTokens`: every user's tokens, filtered. Instance admins.
    ListAllApiTokens {
        #[serde(default)]
        #[ts(type = "string | null")]
        holder: Option<Uuid>,
        #[serde(default)]
        state: Option<ApiTokenState>,
    },
    /// `System`. Instance owners.
    GetSystem,
    /// `Preview` (step-up); `Confirm` creates or un-archives the System workspace and replies
    /// `System`, or `OpError { code: "system_conflict" }` when `version` is stale. Instance owners.
    PreviewSystemConfigure {
        allowed_profiles: HostProfiles,
        version: i64,
    },
    /// `Preview` (step-up); `Confirm` revokes the System workspace's hosts, disables its bindings,
    /// archives it and replies `System`. Instance owners.
    PreviewSystemRemove,

    // Build identity, update notice and self-update (spec 061). Sessions only.
    /// `KeelBuild`, shaped by role. Anyone signed in.
    GetKeelBuild,
    /// `UpdateStatus` (owners) or `UpdateStatusLine` (admins). Users get
    /// `Denied { reason: "admin_only" }`.
    GetUpdateStatus,
    /// `UpdateStatus` with `state: checking`, then pushes the result. `OpError { code:
    /// "update_check_off" }` when checks are off, `"update_check_too_soon"` within a minute of the
    /// last manual check. Instance owners.
    CheckForUpdates,
    /// `Me`. `OpError { code: "invalid_digest" }` unless `digest` is `sha256:` and 64 lowercase hex
    /// characters. Instance owners.
    DismissUpdateDot { digest: String },
    /// `Preview` (step-up); `Confirm` replies `Run`, for the new update run or the one already in
    /// progress. Every refusal is audited as `keel_update_refused`. Instance owners.
    PreviewKeelUpdate { digest: String },

    // Repository catalog and hosts (spec 066)
    /// `Catalog` for the workspace's primary binding, with per-host decrypt state. View.
    GetCatalog {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `JobDraft`. View. Pure: stores nothing.
    DraftJob {
        #[ts(type = "string")]
        workspace: Uuid,
        playbook: RepoPath,
    },
    /// `Preview` (Operate) of adding a host: enrolment plus an inventory change. `Confirm` replies
    /// `HostAdded`.
    PreviewHostAdd {
        #[ts(type = "string")]
        workspace: Uuid,
        inventory_name: HostName,
        groups: HostGroups,
        profiles: HostProfiles,
        /// The inventory file to edit; defaults to the manifest's.
        #[serde(default)]
        inventory: Option<RepoPath>,
    },
    /// `Preview` (workspace admin) of proposing a host's age key as a sops recipient. `Confirm`
    /// replies `ChangeProposed`.
    PreviewSopsRecipient {
        #[ts(type = "string")]
        host: Uuid,
    },
    /// `Preview` (workspace admin) of proposing a job draft. `Confirm` replies `ChangeProposed`.
    PreviewJobPropose {
        #[ts(type = "string")]
        workspace: Uuid,
        playbook: RepoPath,
        name: ObjectName,
    },

    // Zones and relays (spec 067)
    /// `Zones`: the workspace's zones with host and relay counts. View.
    ListZones {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `Preview` (workspace admin); `Confirm` replies `Zones`.
    PreviewZoneCreate {
        #[ts(type = "string")]
        workspace: Uuid,
        name: ZoneName,
        description: ZoneDescription,
    },
    /// `Preview` (workspace admin); `Confirm` replies `Zones`.
    PreviewZoneUpdate {
        #[ts(type = "string")]
        zone: Uuid,
        name: ZoneName,
        description: ZoneDescription,
    },
    /// `Preview` (workspace admin) listing the hosts and relays that block removal; `Confirm`
    /// replies `Zones`, or `OpError { code: "zone_in_use" }` while anything still uses it.
    PreviewZoneRemove {
        #[ts(type = "string")]
        zone: Uuid,
    },
    /// `Preview` (workspace admin) of moving a host into `zone` (`None`: direct); `Confirm`
    /// replies `Hosts`.
    PreviewHostZone {
        #[ts(type = "string")]
        host: Uuid,
        #[ts(type = "string | null")]
        zone: Option<Uuid>,
    },
    /// `Relays`: the workspace's relays, revoked ones included. View.
    ListRelays {
        #[ts(type = "string")]
        workspace: Uuid,
    },
    /// `Preview` (workspace admin, step-up) showing the host key fingerprint and Keel's
    /// relay-link key line to pin; `Confirm` replies `Relays`.
    PreviewRelayRegister {
        #[ts(type = "string")]
        workspace: Uuid,
        #[ts(type = "string")]
        zone: Uuid,
        name: ZoneName,
        dial_address: String,
        /// The relay's `ssh-ed25519` host key line.
        host_key: String,
        #[ts(type = "string | null")]
        host: Option<Uuid>,
    },
    /// `Preview` (workspace admin, step-up); `Confirm` replies `Relays`. A new address or host
    /// key restarts the link.
    PreviewRelayUpdate {
        #[ts(type = "string")]
        relay: Uuid,
        #[ts(type = "string")]
        zone: Uuid,
        name: ZoneName,
        dial_address: String,
        host_key: String,
        #[ts(type = "string | null")]
        host: Option<Uuid>,
    },
    /// `Preview` (workspace admin) listing the hosts connected through it; `Confirm` replies
    /// `Relays`.
    PreviewRelayRevoke {
        #[ts(type = "string")]
        relay: Uuid,
    },
    /// `Preview` (workspace admin, step-up) of clearing a quarantine, with its reason, time and
    /// the refusals since; `Confirm` replies `Relays`.
    PreviewRelayRelease {
        #[ts(type = "string")]
        relay: Uuid,
    },
    /// `RelayLinkKeys`: public lines only. Instance admin.
    GetRelayLinkKeys,
    /// `Preview` (instance admin, step-up) of a new pending link key; `Confirm` replies
    /// `RelayLinkKeys`.
    PreviewRelayLinkKeyRotate,
    /// `Preview` (instance admin, step-up) of making a pending key the active one (the active key
    /// retires); `Confirm` replies `RelayLinkKeys`.
    PreviewRelayLinkKeyActivate { fingerprint: String },
    /// `Preview` (instance admin, step-up) of retiring a pending key; `Confirm` replies
    /// `RelayLinkKeys`.
    PreviewRelayLinkKeyRetire { fingerprint: String },

    // Host queries (spec 067 US5)
    /// Asks `host`'s runner a read-only question: replies `HostQuery` (pending), then pushes
    /// `HostQueryAnswered`. A host that is offline or whose runner lacks `query-v1` gets the
    /// `HostQuery` with its outcome (`disconnected`, `no_capability`) at once. Workspace
    /// `Operate`.
    AskHost {
        #[ts(type = "string")]
        host: Uuid,
        kind: QueryKind,
        /// `unit` for `unit_state`, `path` for `path_free`; nothing for the others.
        #[serde(default)]
        params: std::collections::BTreeMap<String, String>,
    },
    /// `HostQueries`: `host`'s newest queries, at most `limit` (at most 200). View.
    ListHostQueries {
        #[ts(type = "string")]
        host: Uuid,
        #[serde(default)]
        limit: Option<u32>,
    },
    // The audit log (spec 055 T115)
    /// `AuditEntries`: newest first, at most `limit` (default 50, at most
    /// [`crate::audit::MAX_AUDIT_PAGE`]), older than `before` (a `seq`) when given. With a
    /// `workspace`, that workspace's entries (View); without one, every entry, the instance's
    /// own included (instance admins). `actions` narrows to those actions when not empty.
    ListAudit {
        #[serde(default)]
        #[ts(type = "string | null")]
        workspace: Option<Uuid>,
        #[serde(default)]
        actions: Vec<String>,
        #[serde(default)]
        before: Option<i64>,
        #[serde(default)]
        limit: Option<u32>,
    },
}

/// The commands an API token may be scoped to, by [`Cmd::name`]: reads only, for now. Anything
/// else, including any command added later, is refused to tokens until it is listed here. A
/// write belongs here only by a deliberate choice; passkey and token management never do.
pub const TOKEN_ACTIONS: &[&str] = &[
    "get_me",
    // Bindings and receivers (US1)
    "list_bindings",
    "get_binding",
    "list_receivers",
    "list_deliveries",
    "list_credentials",
    // Inventories (US4)
    "list_inventories",
    "get_inventory_revision",
    "diff_inventory",
    "validate_inventory",
    // Governance (US6)
    "list_workspaces",
    "list_teams",
    "list_users",
    // Runs (US2)
    "list_runs",
    "get_run",
    "get_converge",
    "list_automations",
    "get_automation",
    "get_check_report",
    "list_jobs",
    "list_policies",
    "explain_policy",
    // Hosts and the SSH CAs (US7)
    "list_hosts",
    "get_host",
    "get_ssh_ca",
    "list_join_requests",
    // Signed mode: review and signers (US8)
    "list_reviews",
    "get_review",
    "get_review_diff",
    "list_signers",
    // Repository catalog (spec 066): reads that store nothing.
    "get_catalog",
    "draft_job",
    // Zones and relays (spec 067)
    "list_zones",
    "list_relays",
    "list_host_queries",
    // The audit log (spec 055 T115)
    "list_audit",
];

impl Cmd {
    /// The command's name, as audited and as `Denied.action` reports it.
    #[must_use]
    pub const fn name(&self) -> &'static str {
        match self {
            Cmd::GetMe => "get_me",
            // Bindings and receivers (US1)
            Cmd::ListBindings { .. } => "list_bindings",
            Cmd::GetBinding { .. } => "get_binding",
            Cmd::PreviewBindingCreate(_) => "preview_binding_create",
            Cmd::PreviewBindingUpdate(_) => "preview_binding_update",
            Cmd::PreviewSignedMode { .. } => "preview_signed_mode",
            Cmd::PreviewRequiredChecks { .. } => "preview_required_checks",
            Cmd::PreviewBindingDisable { .. } => "preview_binding_disable",
            Cmd::PreviewBindingEnable { .. } => "preview_binding_enable",
            Cmd::PreviewBindingRemove { .. } => "preview_binding_remove",
            Cmd::SyncBinding { .. } => "sync_binding",
            Cmd::ListReceivers { .. } => "list_receivers",
            Cmd::PreviewReceiverCreate { .. } => "preview_receiver_create",
            Cmd::PreviewReceiverRotate { .. } => "preview_receiver_rotate",
            Cmd::PreviewReceiverDisable { .. } => "preview_receiver_disable",
            Cmd::PreviewReceiverRemove { .. } => "preview_receiver_remove",
            Cmd::PreviewReceiverBind { .. } => "preview_receiver_bind",
            Cmd::PreviewReceiverUnbind { .. } => "preview_receiver_unbind",
            Cmd::ListDeliveries { .. } => "list_deliveries",
            Cmd::ListCredentials { .. } => "list_credentials",
            Cmd::PreviewCredentialCreate { .. } => "preview_credential_create",
            Cmd::PreviewCredentialRotate { .. } => "preview_credential_rotate",
            Cmd::PreviewCredentialGrant { .. } => "preview_credential_grant",
            Cmd::PreviewCredentialRevoke { .. } => "preview_credential_revoke",
            Cmd::PreviewCredentialRemove { .. } => "preview_credential_remove",
            // Inventories (US4)
            Cmd::ListInventories { .. } => "list_inventories",
            Cmd::GetInventoryRevision { .. } => "get_inventory_revision",
            Cmd::DiffInventory { .. } => "diff_inventory",
            Cmd::PreviewInventoryCreate { .. } => "preview_inventory_create",
            Cmd::PreviewInventoryEdit { .. } => "preview_inventory_edit",
            Cmd::PreviewInventoryRestore { .. } => "preview_inventory_restore",
            Cmd::PreviewInventoryDeprecate { .. } => "preview_inventory_deprecate",
            Cmd::ValidateInventory { .. } => "validate_inventory",
            Cmd::PreviewInventorySchema { .. } => "preview_inventory_schema",
            Cmd::Confirm { .. } => "confirm",
            Cmd::GetVerification => "get_verification",
            Cmd::PasskeyBegin { .. } => "passkey_begin",
            Cmd::PasskeyFinish(_) => "passkey_finish",
            Cmd::ListPasskeys => "list_passkeys",
            Cmd::PreviewPasskeyRemove { .. } => "preview_passkey_remove",
            Cmd::RecoverPasskeys { .. } => "recover_passkeys",
            // Governance (US6)
            Cmd::ListWorkspaces => "list_workspaces",
            Cmd::PreviewWorkspaceCreate { .. } => "preview_workspace_create",
            Cmd::PreviewWorkspaceUpdate { .. } => "preview_workspace_update",
            Cmd::PreviewWorkspaceArchive { .. } => "preview_workspace_archive",
            Cmd::PreviewWorkspacePrimary { .. } => "preview_workspace_primary",
            Cmd::PreviewWorkspaceRepository { .. } => "preview_workspace_repository",
            Cmd::GetForgeConnection { .. } => "get_forge_connection",
            Cmd::PreviewForgeConnection { .. } => "preview_forge_connection",
            Cmd::PreviewForgeRemove { .. } => "preview_forge_remove",
            Cmd::ProbeForge { .. } => "probe_forge",
            Cmd::PreviewProjectCreate { .. } => "preview_project_create",
            Cmd::ListTeams => "list_teams",
            Cmd::PreviewTeamCreate { .. } => "preview_team_create",
            Cmd::PreviewTeamMemberAdd { .. } => "preview_team_member_add",
            Cmd::PreviewTeamMemberRemove { .. } => "preview_team_member_remove",
            Cmd::PreviewGrantAdd { .. } => "preview_grant_add",
            Cmd::PreviewGrantRemove { .. } => "preview_grant_remove",
            Cmd::ListUsers => "list_users",
            Cmd::PreviewUserRole { .. } => "preview_user_role",
            Cmd::PreviewUserRemove { .. } => "preview_user_remove",
            Cmd::ListIdentities => "list_identities",
            Cmd::PreviewIdentityLink { .. } => "preview_identity_link",
            Cmd::PreviewIdentityRemove { .. } => "preview_identity_remove",
            Cmd::PreviewUserMerge { .. } => "preview_user_merge",
            Cmd::ListApiTokens => "list_api_tokens",
            Cmd::PreviewApiTokenCreate { .. } => "preview_api_token_create",
            Cmd::PreviewApiTokenRevoke { .. } => "preview_api_token_revoke",
            // Runs (US2)
            Cmd::ListRuns { .. } => "list_runs",
            Cmd::GetRun { .. } => "get_run",
            Cmd::SubscribeRun { .. } => "subscribe_run",
            Cmd::UnsubscribeRun { .. } => "unsubscribe_run",
            Cmd::PreviewRunStart { .. } => "preview_run_start",
            Cmd::PreviewCancel { .. } => "preview_cancel",
            Cmd::PreviewConverge(_) => "preview_converge",
            Cmd::ConfirmConverge { .. } => "confirm_converge",
            Cmd::PreviewConvergeRetry { .. } => "preview_converge_retry",
            Cmd::ConfirmConvergeRetry { .. } => "confirm_converge_retry",
            Cmd::CancelConverge { .. } => "cancel_converge",
            Cmd::GetConverge { .. } => "get_converge",
            Cmd::ListAutomations { .. } => "list_automations",
            Cmd::GetAutomation { .. } => "get_automation",
            Cmd::GetCheckReport { .. } => "get_check_report",
            Cmd::PreviewAutomationSave { .. } => "preview_automation_save",
            Cmd::PreviewAutomationAction { .. } => "preview_automation_action",
            Cmd::PreviewAutomationsHold { .. } => "preview_automations_hold",
            Cmd::ConfirmAutomation { .. } => "confirm_automation",
            Cmd::PreviewRunApprove { .. } => "preview_run_approve",
            Cmd::PreviewRunDeny { .. } => "preview_run_deny",
            Cmd::CountPendingApprovals => "count_pending_approvals",
            Cmd::ListJobs { .. } => "list_jobs",
            Cmd::ListPolicies { .. } => "list_policies",
            Cmd::PreviewPolicyUpsert(_) => "preview_policy_upsert",
            Cmd::PreviewPolicyRemove { .. } => "preview_policy_remove",
            Cmd::ExplainPolicy { .. } => "explain_policy",
            // Hosts and the SSH CAs (US7)
            Cmd::ListHosts { .. } => "list_hosts",
            Cmd::GetHost { .. } => "get_host",
            Cmd::PreviewHostEnroll { .. } => "preview_host_enroll",
            Cmd::PreviewHostRevoke { .. } => "preview_host_revoke",
            Cmd::PreviewHostProfiles(_) => "preview_host_profiles",
            Cmd::ListProfileSuggestions { .. } => "list_profile_suggestions",
            Cmd::DismissProfileSuggestion { .. } => "dismiss_profile_suggestion",
            Cmd::GetSshCa => "get_ssh_ca",
            Cmd::PreviewSshCaRotate { .. } => "preview_ssh_ca_rotate",
            Cmd::ListJoinRequests { .. } => "list_join_requests",
            Cmd::PreviewJoinAccept { .. } => "preview_join_accept",
            Cmd::PreviewJoinReject { .. } => "preview_join_reject",
            Cmd::GetJoinToken { .. } => "get_join_token",
            Cmd::PreviewJoinTokenIssue { .. } => "preview_join_token_issue",
            Cmd::PreviewJoinTokenRotate { .. } => "preview_join_token_rotate",
            Cmd::PreviewJoinTokenDisable { .. } => "preview_join_token_disable",
            Cmd::PreviewJoinSigningKeyRotate => "preview_join_signing_key_rotate",
            Cmd::PreviewJoinAcceptBatch { .. } => "preview_join_accept_batch",
            Cmd::SuggestJoinProfiles { .. } => "suggest_join_profiles",
            Cmd::PreviewJoinTokenPreapprove { .. } => "preview_join_token_preapprove",
            Cmd::ListPreapprovedTokens { .. } => "list_preapproved_tokens",
            Cmd::PreviewPreapprovedTokenRetire { .. } => "preview_preapproved_token_retire",
            // Signed mode: review and signers (US8)
            Cmd::ListReviews { .. } => "list_reviews",
            Cmd::GetReview { .. } => "get_review",
            Cmd::GetReviewDiff { .. } => "get_review_diff",
            Cmd::PreviewOverride { .. } => "preview_override",
            Cmd::PreviewOverrideDeny { .. } => "preview_override_deny",
            Cmd::PreviewBaseline { .. } => "preview_baseline",
            Cmd::ListSigners { .. } => "list_signers",
            Cmd::PreviewSignerAdd { .. } => "preview_signer_add",
            Cmd::PreviewSignerRemove { .. } => "preview_signer_remove",
            // Settings, enrolments, admin tokens and the System workspace (spec 060)
            Cmd::GetSettings => "get_settings",
            Cmd::PreviewSettingsUpdate { .. } => "preview_settings_update",
            Cmd::ListEnrollments { .. } => "list_enrollments",
            Cmd::PreviewEnrollmentRevoke { .. } => "preview_enrollment_revoke",
            Cmd::PreviewEnrollmentRoll { .. } => "preview_enrollment_roll",
            Cmd::ListAllApiTokens { .. } => "list_all_api_tokens",
            Cmd::GetSystem => "get_system",
            Cmd::PreviewSystemConfigure { .. } => "preview_system_configure",
            Cmd::PreviewSystemRemove => "preview_system_remove",
            // Build identity, update notice and self-update (spec 061)
            Cmd::GetKeelBuild => "get_keel_build",
            Cmd::GetUpdateStatus => "get_update_status",
            Cmd::CheckForUpdates => "check_for_updates",
            Cmd::DismissUpdateDot { .. } => "dismiss_update_dot",
            Cmd::PreviewKeelUpdate { .. } => "preview_keel_update",
            // Repository catalog and hosts (spec 066)
            Cmd::GetCatalog { .. } => "get_catalog",
            Cmd::DraftJob { .. } => "draft_job",
            Cmd::PreviewHostAdd { .. } => "preview_host_add",
            Cmd::PreviewSopsRecipient { .. } => "preview_sops_recipient",
            Cmd::PreviewJobPropose { .. } => "preview_job_propose",
            // Zones and relays (spec 067)
            Cmd::ListZones { .. } => "list_zones",
            Cmd::PreviewZoneCreate { .. } => "preview_zone_create",
            Cmd::PreviewZoneUpdate { .. } => "preview_zone_update",
            Cmd::PreviewZoneRemove { .. } => "preview_zone_remove",
            Cmd::PreviewHostZone { .. } => "preview_host_zone",
            Cmd::ListRelays { .. } => "list_relays",
            Cmd::PreviewRelayRegister { .. } => "preview_relay_register",
            Cmd::PreviewRelayUpdate { .. } => "preview_relay_update",
            Cmd::PreviewRelayRevoke { .. } => "preview_relay_revoke",
            Cmd::PreviewRelayRelease { .. } => "preview_relay_release",
            Cmd::GetRelayLinkKeys => "get_relay_link_keys",
            Cmd::PreviewRelayLinkKeyRotate => "preview_relay_link_key_rotate",
            Cmd::PreviewRelayLinkKeyActivate { .. } => "preview_relay_link_key_activate",
            Cmd::PreviewRelayLinkKeyRetire { .. } => "preview_relay_link_key_retire",
            Cmd::AskHost { .. } => "ask_host",
            Cmd::ListHostQueries { .. } => "list_host_queries",
            Cmd::ListAudit { .. } => "list_audit",
        }
    }

    /// Streaming commands (subscriptions) only work over the WebSocket; `POST /api/v1/cmd`
    /// refuses them with `use_websocket`.
    #[must_use]
    pub const fn is_streaming(&self) -> bool {
        match self {
            Cmd::GetMe
            // Bindings and receivers (US1)
            | Cmd::ListBindings { .. }
            | Cmd::GetBinding { .. }
            | Cmd::PreviewBindingCreate(_)
            | Cmd::PreviewBindingUpdate(_)
            | Cmd::PreviewSignedMode { .. }
            | Cmd::PreviewRequiredChecks { .. }
            | Cmd::PreviewBindingDisable { .. }
            | Cmd::PreviewBindingEnable { .. }
            | Cmd::PreviewBindingRemove { .. }
            | Cmd::SyncBinding { .. }
            | Cmd::ListReceivers { .. }
            | Cmd::PreviewReceiverCreate { .. }
            | Cmd::PreviewReceiverRotate { .. }
            | Cmd::PreviewReceiverDisable { .. }
            | Cmd::PreviewReceiverRemove { .. }
            | Cmd::PreviewReceiverBind { .. }
            | Cmd::PreviewReceiverUnbind { .. }
            | Cmd::ListDeliveries { .. }
            | Cmd::ListCredentials { .. }
            | Cmd::PreviewCredentialCreate { .. }
            | Cmd::PreviewCredentialRotate { .. }
            | Cmd::PreviewCredentialGrant { .. }
            | Cmd::PreviewCredentialRevoke { .. }
            | Cmd::PreviewCredentialRemove { .. }
            // Inventories (US4)
            | Cmd::ListInventories { .. }
            | Cmd::GetInventoryRevision { .. }
            | Cmd::DiffInventory { .. }
            | Cmd::PreviewInventoryCreate { .. }
            | Cmd::PreviewInventoryEdit { .. }
            | Cmd::PreviewInventoryRestore { .. }
            | Cmd::PreviewInventoryDeprecate { .. }
            | Cmd::ValidateInventory { .. }
            | Cmd::PreviewInventorySchema { .. }
            | Cmd::Confirm { .. }
            | Cmd::GetVerification
            | Cmd::PasskeyBegin { .. }
            | Cmd::PasskeyFinish(_)
            | Cmd::ListPasskeys
            | Cmd::PreviewPasskeyRemove { .. }
            | Cmd::RecoverPasskeys { .. } => false,
            // Governance (US6)
            Cmd::ListWorkspaces
            | Cmd::PreviewWorkspaceCreate { .. }
            | Cmd::PreviewWorkspaceUpdate { .. }
            | Cmd::PreviewWorkspaceArchive { .. }
            | Cmd::PreviewWorkspacePrimary { .. }
            | Cmd::PreviewWorkspaceRepository { .. }
            | Cmd::GetForgeConnection { .. }
            | Cmd::PreviewForgeConnection { .. }
            | Cmd::PreviewForgeRemove { .. }
            | Cmd::ProbeForge { .. }
            | Cmd::PreviewProjectCreate { .. }
            | Cmd::ListTeams
            | Cmd::PreviewTeamCreate { .. }
            | Cmd::PreviewTeamMemberAdd { .. }
            | Cmd::PreviewTeamMemberRemove { .. }
            | Cmd::PreviewGrantAdd { .. }
            | Cmd::PreviewGrantRemove { .. }
            | Cmd::ListUsers
            | Cmd::PreviewUserRole { .. }
            | Cmd::PreviewUserRemove { .. }
            | Cmd::ListIdentities
            | Cmd::PreviewIdentityLink { .. }
            | Cmd::PreviewIdentityRemove { .. }
            | Cmd::PreviewUserMerge { .. }
            | Cmd::ListApiTokens
            | Cmd::PreviewApiTokenCreate { .. }
            | Cmd::PreviewApiTokenRevoke { .. } => false,
            // Runs (US2)
            Cmd::SubscribeRun { .. } | Cmd::UnsubscribeRun { .. } => true,
            Cmd::ListRuns { .. }
            | Cmd::GetRun { .. }
            | Cmd::PreviewRunStart { .. }
            | Cmd::PreviewCancel { .. }
            | Cmd::PreviewConverge(_)
            | Cmd::ConfirmConverge { .. }
            | Cmd::PreviewConvergeRetry { .. }
            | Cmd::ConfirmConvergeRetry { .. }
            | Cmd::CancelConverge { .. }
            | Cmd::GetConverge { .. }
            | Cmd::ListAutomations { .. }
            | Cmd::GetAutomation { .. }
            | Cmd::GetCheckReport { .. }
            | Cmd::PreviewAutomationSave { .. }
            | Cmd::PreviewAutomationAction { .. }
            | Cmd::PreviewAutomationsHold { .. }
            | Cmd::ConfirmAutomation { .. }
            | Cmd::PreviewRunApprove { .. }
            | Cmd::PreviewRunDeny { .. }
            | Cmd::CountPendingApprovals
            | Cmd::ListJobs { .. }
            | Cmd::ListPolicies { .. }
            | Cmd::PreviewPolicyUpsert(_)
            | Cmd::PreviewPolicyRemove { .. }
            | Cmd::ExplainPolicy { .. } => false,
            // Hosts and the SSH CAs (US7)
            Cmd::ListHosts { .. }
            | Cmd::GetHost { .. }
            | Cmd::PreviewHostEnroll { .. }
            | Cmd::PreviewHostRevoke { .. }
            | Cmd::PreviewHostProfiles(_)
            | Cmd::ListProfileSuggestions { .. }
            | Cmd::DismissProfileSuggestion { .. }
            | Cmd::GetSshCa
            | Cmd::PreviewSshCaRotate { .. } => false,
            // Join tokens and join requests (contracts/join.md)
            Cmd::ListJoinRequests { .. }
            | Cmd::PreviewJoinAccept { .. }
            | Cmd::PreviewJoinReject { .. }
            | Cmd::GetJoinToken { .. }
            | Cmd::PreviewJoinTokenIssue { .. }
            | Cmd::PreviewJoinTokenRotate { .. }
            | Cmd::PreviewJoinTokenDisable { .. }
            | Cmd::PreviewJoinSigningKeyRotate
            | Cmd::PreviewJoinAcceptBatch { .. }
            | Cmd::SuggestJoinProfiles { .. }
            | Cmd::PreviewJoinTokenPreapprove { .. }
            | Cmd::ListPreapprovedTokens { .. }
            | Cmd::PreviewPreapprovedTokenRetire { .. } => false,
            // Signed mode: review and signers (US8)
            Cmd::ListReviews { .. }
            | Cmd::GetReview { .. }
            | Cmd::GetReviewDiff { .. }
            | Cmd::PreviewOverride { .. }
            | Cmd::PreviewOverrideDeny { .. }
            | Cmd::PreviewBaseline { .. }
            | Cmd::ListSigners { .. }
            | Cmd::PreviewSignerAdd { .. }
            | Cmd::PreviewSignerRemove { .. } => false,
            // Settings, enrolments, admin tokens and the System workspace (spec 060)
            Cmd::GetSettings
            | Cmd::PreviewSettingsUpdate { .. }
            | Cmd::ListEnrollments { .. }
            | Cmd::PreviewEnrollmentRevoke { .. }
            | Cmd::PreviewEnrollmentRoll { .. }
            | Cmd::ListAllApiTokens { .. }
            | Cmd::GetSystem
            | Cmd::PreviewSystemConfigure { .. }
            | Cmd::PreviewSystemRemove => false,
            // Build identity, update notice and self-update (spec 061)
            Cmd::GetKeelBuild
            | Cmd::GetUpdateStatus
            | Cmd::CheckForUpdates
            | Cmd::DismissUpdateDot { .. }
            | Cmd::PreviewKeelUpdate { .. } => false,
            // Repository catalog and hosts (spec 066)
            Cmd::GetCatalog { .. }
            | Cmd::DraftJob { .. }
            | Cmd::PreviewHostAdd { .. }
            | Cmd::PreviewSopsRecipient { .. }
            | Cmd::PreviewJobPropose { .. } => false,
            // Zones and relays (spec 067)
            Cmd::ListZones { .. }
            | Cmd::PreviewZoneCreate { .. }
            | Cmd::PreviewZoneUpdate { .. }
            | Cmd::PreviewZoneRemove { .. }
            | Cmd::PreviewHostZone { .. }
            | Cmd::ListRelays { .. }
            | Cmd::PreviewRelayRegister { .. }
            | Cmd::PreviewRelayUpdate { .. }
            | Cmd::PreviewRelayRevoke { .. }
            | Cmd::PreviewRelayRelease { .. }
            | Cmd::GetRelayLinkKeys
            | Cmd::PreviewRelayLinkKeyRotate
            | Cmd::PreviewRelayLinkKeyActivate { .. }
            | Cmd::PreviewRelayLinkKeyRetire { .. }
            | Cmd::AskHost { .. }
            | Cmd::ListHostQueries { .. } => false,
            Cmd::ListAudit { .. } => false,
        }
    }
}
