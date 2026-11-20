//! Round-trip tests for reading the audit log (spec 055 T115): `ListAudit` and `AuditEntries`.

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

#[test]
fn list_audit_round_trips_and_defaults() {
    let cmd = Cmd::ListAudit {
        workspace: Some(Uuid::from_u128(2)),
        actions: vec!["host_revoked".into()],
        before: Some(41),
        limit: Some(20),
    };
    let v = round_trip(&cmd);
    assert_eq!(v["type"], "ListAudit");
    assert_eq!(cmd.name(), "list_audit");
    assert!(!cmd.is_streaming());
    assert!(TOKEN_ACTIONS.contains(&"list_audit"));

    let bare: Cmd = serde_json::from_value(json!({"type": "ListAudit", "data": {}})).unwrap();
    assert_eq!(
        bare,
        Cmd::ListAudit {
            workspace: None,
            actions: vec![],
            before: None,
            limit: None,
        }
    );
}

#[test]
fn audit_entries_round_trip() {
    let ev = Event::AuditEntries {
        workspace: None,
        items: vec![AuditEntryInfo {
            seq: 7,
            id: Uuid::from_u128(9),
            at: "2026-11-20T10:00:00Z".into(),
            actor: "system".into(),
            actor_name: None,
            action: "join_preapproved_claimed".into(),
            workspace: Some(Uuid::from_u128(2)),
            workspace_name: Some("Web".into()),
            target: json!({"host": Uuid::from_u128(3).to_string()}),
            decision: AuditDecision::Denied,
            reason: Some("token_scope".into()),
            context: json!({}),
            names: json!({"host": "web-1"}),
        }],
        next: Some(7),
    };
    let v = round_trip(&ev);
    assert_eq!(v["data"]["items"][0]["decision"], "denied");
}

#[test]
fn audit_kinds_are_unique_and_snake_dotted() {
    let mut seen = std::collections::BTreeSet::new();
    for k in AUDIT_KINDS {
        assert!(seen.insert(*k), "{k} listed twice");
        assert!(
            !k.is_empty()
                && k.bytes().all(|b| b.is_ascii_lowercase()
                    || b.is_ascii_digit()
                    || b == b'_'
                    || b == b'.'),
            "{k}"
        );
    }
}
