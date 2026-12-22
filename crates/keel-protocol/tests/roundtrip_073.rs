//! Spec 073: automations, their plan and reports, on the wire.

use keel_core::uuid::Uuid;
use keel_protocol::*;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::json;

fn round_trip<T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug>(
    value: &T,
) -> serde_json::Value {
    let text = serde_json::to_string(value).unwrap();
    let back: T = serde_json::from_str(&text).unwrap();
    assert_eq!(&back, value, "{text}");
    serde_json::from_str(&text).unwrap()
}

fn id(n: u128) -> Uuid {
    Uuid::from_u128(n)
}

const AT: &str = "2026-12-22T10:00:00Z";

fn spec() -> AutomationSpec {
    AutomationSpec {
        name: "Nightly".into(),
        binding_id: id(3),
        hosts: TargetSelection::Hosts { ids: vec![id(7)] },
        profiles: Some(vec!["base".into()]),
        mode: AutomationMode::Yolo,
        schedule: AutomationSchedule::Weekly {
            days: vec![1, 5],
            hour: 3,
            minute: 30,
            timezone: "Europe/Berlin".into(),
        },
        signoff_days: 90,
    }
}

fn turn() -> AutomationTurn {
    AutomationTurn {
        id: id(20),
        at: AT.into(),
        last_at: AT.into(),
        count: 3,
        kind: AutomationTurnKind::Skipped,
        reason: Some("busy".into()),
        commit: None,
        run_id: None,
        run_state: None,
        drift: Some(DriftCounts {
            in_sync: 1,
            drifted: 2,
            unchecked: 0,
        }),
    }
}

fn info() -> AutomationInfo {
    AutomationInfo {
        id: id(10),
        workspace: id(2),
        spec: spec(),
        state: AutomationState::Paused,
        pause: Some(AutomationPause {
            reason: AutomationPauseReason::RunFailed,
            at: AT.into(),
            run_id: Some(id(30)),
        }),
        author: id(9),
        author_name: "Ana".into(),
        next_at: AT.into(),
        commit: Some("c2".into()),
        rolled_commit: Some("c1".into()),
        signoffs: vec![AutomationSignoff {
            user: id(9),
            name: "Ana".into(),
            at: AT.into(),
            expires_at: AT.into(),
            commit: "c1".into(),
        }],
        signoffs_needed: 1,
        signoffs_held: 1,
        cannot_sign: Some("author".into()),
        last_turn: Some(turn()),
    }
}

fn report() -> CheckReport {
    CheckReport {
        run_id: id(30),
        binding_id: id(3),
        commit: "c1".into(),
        outdated: true,
        profiles: None,
        finished_at: AT.into(),
        counts: DriftCounts::default(),
        hosts: vec![HostCheck {
            host_id: id(7),
            host: "web-1".into(),
            result: HostCheckResult::Drifted,
            failed_job: Some("docker".into()),
            changes: vec![PendingChange {
                job: "base".into(),
                task: "Install packages".into(),
                run_id: id(31),
            }],
            more: 4,
        }],
    }
}

#[test]
fn specs_name_their_mode_and_schedule() {
    let v = round_trip(&spec());
    assert_eq!(v["mode"], "yolo");
    assert_eq!(v["schedule"]["kind"], "weekly");
    let every = round_trip(&AutomationSchedule::Every { minutes: 60 });
    assert_eq!(every, json!({ "kind": "every", "minutes": 60 }));
    assert_eq!(round_trip(&AutomationMode::DryRun), "dry_run");
    assert_eq!(round_trip(&RunTrigger::Automatic), "automatic");
}

#[test]
fn commands_round_trip_under_their_names() {
    let token = PreviewId(id(40));
    for (cmd, name) in [
        (
            Cmd::ListAutomations {
                workspace_id: id(2),
            },
            "list_automations",
        ),
        (
            Cmd::GetAutomation {
                automation_id: id(10),
            },
            "get_automation",
        ),
        (Cmd::GetCheckReport { run_id: id(30) }, "get_check_report"),
        (
            Cmd::PreviewAutomationSave {
                workspace_id: id(2),
                automation_id: None,
                spec: spec(),
            },
            "preview_automation_save",
        ),
        (
            Cmd::PreviewAutomationAction {
                automation_id: id(10),
                action: AutomationAction::SignOff,
            },
            "preview_automation_action",
        ),
        (
            Cmd::PreviewAutomationsHold {
                workspace_id: id(2),
                held: true,
            },
            "preview_automations_hold",
        ),
        (
            Cmd::ConfirmAutomation {
                preview_token: token,
                step_up: None,
            },
            "confirm_automation",
        ),
    ] {
        round_trip(&cmd);
        assert_eq!(cmd.name(), name);
        // Reading is open to API tokens; nothing that changes an automation is.
        let reads = name.starts_with("list_") || name.starts_with("get_");
        assert_eq!(TOKEN_ACTIONS.contains(&name), reads, "{name}");
    }
}

#[test]
fn events_round_trip() {
    for event in [
        Event::Automations {
            workspace_id: id(2),
            held: true,
            automations: vec![info()],
        },
        Event::Automation {
            automation: info(),
            turns: vec![turn()],
            report: Some(report()),
        },
        Event::CheckReport(report()),
        Event::AutomationChanged {
            workspace_id: id(2),
            automation_id: None,
        },
    ] {
        round_trip(&event);
    }
}

#[test]
fn older_targets_expect_no_commit() {
    let old: ConvergeTarget =
        serde_json::from_value(json!({ "binding_id": id(3), "hosts": { "kind": "all" } })).unwrap();
    assert_eq!(old.expect_commit, None);
    let v = serde_json::to_value(&old).unwrap();
    assert!(v.get("expect_commit").is_none());
}
