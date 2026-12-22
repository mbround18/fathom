//! Keel's agnostic domain: policy, runs, approvals, rollback, inventory and ports. No I/O.
//!
//! Spec 055 (Keel). Modules not yet filled are placeholders for later phases.

pub mod approval;
pub mod authz;
pub mod automation;
pub mod catalog;
pub mod converge;
pub mod domain;
pub mod enroll_template;
pub mod env_names;
pub mod identity_merge;
pub mod inventory;
pub mod inventory_edit;
pub mod join;
pub mod manifest;
pub mod migration;
pub mod policy;
pub mod ports;
pub mod repo_url;
pub mod rollback;
pub mod run;
pub mod target;

/// Re-exported so wire crates use the same `Uuid` without their own dependency.
pub use uuid;

pub use domain::{
    ApiTokenId, AuditEventId, GrantId, HostId, InstanceRole, Origin, ParseError, ProjectId, RunId,
    Slug, TeamId, TeamRole, UserId, WorkspaceId,
};
