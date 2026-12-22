//! Round-trip tests for bulk enrolment (spec 070 T005, contracts/protocol.md): the batch accept,
//! profile suggestions and pre-approved join tokens, and the new request and host fields.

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

fn profiles(names: &[&str]) -> HostProfiles {
    HostProfiles(
        names
            .iter()
            .map(|n| ProfileName::new(*n).unwrap())
            .collect(),
    )
}

fn host(name: &str) -> HostName {
    HostName::new(name).unwrap()
}

fn join_request() -> JoinRequestInfo {
    JoinRequestInfo {
        id: id(7),
        workspace: id(2),
        fingerprint: "SHA256:abc".into(),
        inventory_name: "web-9".into(),
        allowed_profiles: vec!["base".into(), "web".into()],
        suggested_profiles: vec!["web".into()],
        require_signed: false,
        hostname: "web-9".into(),
        os: "Debian GNU/Linux 13".into(),
        arch: "x86_64".into(),
        runner_version: "0.1.0".into(),
        source: "203.0.113.9".into(),
        state: JoinRequestState::Pending,
        reason: None,
        comment: None,
        jti: "0".repeat(32),
        first_seen_at: "2026-11-17T10:00:00Z".into(),
        last_seen_at: "2026-11-17T10:01:00Z".into(),
        decided_by: None,
        decided_at: None,
        host: None,
        suggested_from: SuggestedFrom::Groups,
        preapproval_miss: Some(PreapprovalMiss::NotListed),
        via_preapproval: false,
    }
}

fn token_info() -> PreapprovedTokenInfo {
    PreapprovedTokenInfo {
        jti: "a".repeat(32),
        workspace: id(2),
        created_by: Some("Ada".into()),
        created_at: "2026-11-19T10:00:00Z".into(),
        expires_at: "2026-11-20T10:00:00Z".into(),
        retired_at: None,
        auto_converge: true,
        state: PreapprovedTokenState::Active,
        names: vec![
            PreapprovedName {
                name: "web-1".into(),
                profiles: vec!["web".into()],
                state: PreapprovedNameState::Claimed,
                claimed_at: Some("2026-11-19T10:05:00Z".into()),
                fingerprint: Some("SHA256:abc".into()),
                source: Some("203.0.113.9".into()),
                host: Some(id(1)),
                dropped: vec!["db".into()],
            },
            PreapprovedName {
                name: "web-2".into(),
                profiles: vec![],
                state: PreapprovedNameState::Waiting,
                claimed_at: None,
                fingerprint: None,
                source: None,
                host: None,
                dropped: vec![],
            },
        ],
    }
}

#[test]
fn the_limits_are_the_contracts() {
    assert_eq!(MAX_BATCH, 100);
    assert_eq!(MAX_PREAPPROVED_NAMES, 100);
    assert_eq!(MAX_PREAPPROVED_HOURS, 168);
    assert_eq!(DEFAULT_PREAPPROVED_HOURS, 24);
    assert_eq!(MAX_PREAPPROVED_TOKENS, 5);
}

#[test]
fn bulk_enrolment_commands() {
    let all = vec![
        (
            Cmd::PreviewJoinAcceptBatch {
                workspace: id(2),
                rows: vec![
                    JoinBatchRow {
                        request: id(7),
                        inventory_name: host("web-1"),
                        profiles: profiles(&["web"]),
                    },
                    JoinBatchRow {
                        request: id(8),
                        inventory_name: host("web-2"),
                        profiles: profiles(&[]),
                    },
                ],
                auto_converge: Some(false),
                skip_failing: true,
            },
            "preview_join_accept_batch",
        ),
        (
            Cmd::SuggestJoinProfiles {
                workspace: id(2),
                names: vec![host("web-1"), host("db-1")],
            },
            "suggest_join_profiles",
        ),
        (
            Cmd::PreviewJoinTokenPreapprove {
                workspace: id(2),
                expires_in_hours: DEFAULT_PREAPPROVED_HOURS,
                names: vec![PreapprovedNameSpec {
                    name: host("web-1"),
                    profiles: profiles(&["web"]),
                }],
                auto_converge: None,
            },
            "preview_join_token_preapprove",
        ),
        (
            Cmd::ListPreapprovedTokens {
                workspace: id(2),
                include_retired: Some(true),
            },
            "list_preapproved_tokens",
        ),
        (
            Cmd::PreviewPreapprovedTokenRetire {
                jti: "a".repeat(32),
            },
            "preview_preapproved_token_retire",
        ),
    ];
    for (c, name) in &all {
        round_trip(c);
        assert_eq!(c.name(), *name);
        assert!(!c.is_streaming());
        assert!(!TOKEN_ACTIONS.contains(name), "{name}");
    }
    let v = round_trip(&all[0].0);
    assert_eq!(v["data"]["rows"][0]["inventory_name"], "web-1");
    assert_eq!(v["data"]["skip_failing"], true);
}

#[test]
fn optional_command_fields_may_be_left_out() {
    let c: Cmd = serde_json::from_value(json!({
        "type": "PreviewJoinAcceptBatch",
        "data": {
            "workspace": id(2),
            "rows": [{"request": id(7), "inventory_name": "web-1", "profiles": []}],
            "skip_failing": false
        }
    }))
    .unwrap();
    let Cmd::PreviewJoinAcceptBatch { auto_converge, .. } = c else {
        panic!("{c:?}");
    };
    assert_eq!(auto_converge, None);
    let c: Cmd = serde_json::from_value(
        json!({"type": "ListPreapprovedTokens", "data": {"workspace": id(2)}}),
    )
    .unwrap();
    assert_eq!(
        c,
        Cmd::ListPreapprovedTokens {
            workspace: id(2),
            include_retired: None
        }
    );
}

#[test]
fn command_inputs_are_checked() {
    let batch = |row: serde_json::Value| {
        serde_json::from_value::<Cmd>(json!({
            "type": "PreviewJoinAcceptBatch",
            "data": {"workspace": id(2), "rows": [row], "skip_failing": false}
        }))
    };
    assert!(
        batch(json!({"request": id(7), "inventory_name": "web-1", "profiles": ["web"]})).is_ok()
    );
    assert!(batch(json!({"request": id(7), "inventory_name": "-web", "profiles": []})).is_err());
    assert!(
        batch(json!({"request": id(7), "inventory_name": "web-1", "profiles": ["a", "a"]}))
            .is_err(),
        "duplicate profiles"
    );
    assert!(
        batch(json!({"request": id(7), "inventory_name": "web-1", "profiles": [], "x": 1}))
            .is_err(),
        "unknown row field"
    );
    let name = |entry: serde_json::Value| {
        serde_json::from_value::<Cmd>(json!({
            "type": "PreviewJoinTokenPreapprove",
            "data": {"workspace": id(2), "expires_in_hours": 24, "names": [entry]}
        }))
    };
    assert!(name(json!({"name": "web-1", "profiles": ["web"]})).is_ok());
    assert!(name(json!({"name": "web 1", "profiles": []})).is_err());
    assert!(name(json!({"name": "web-1", "profiles": [], "extra": true})).is_err());
}

#[test]
fn bulk_enrolment_events() {
    let events = vec![
        Event::JoinBatchProblems {
            rows: vec![
                JoinBatchProblem {
                    request: id(7),
                    inventory_name: "web-1".into(),
                    problem: JoinRowProblem::NameRepeated,
                },
                JoinBatchProblem {
                    request: id(8),
                    inventory_name: "web-1".into(),
                    problem: JoinRowProblem::KeyKnown,
                },
            ],
        },
        Event::JoinBatchAccepted {
            batch: id(9),
            accepted: vec![JoinRequestInfo {
                state: JoinRequestState::Accepted,
                host: Some(id(1)),
                ..join_request()
            }],
            skipped: vec![JoinBatchSkip {
                request: id(8),
                problem: JoinRowProblem::NotPending,
            }],
        },
        Event::JoinProfileSuggestions {
            suggestions: vec![JoinProfileSuggestion {
                name: "web-1".into(),
                profiles: vec!["debian".into(), "web".into()],
            }],
        },
        Event::PreapprovedTokenSecret {
            info: token_info(),
            token: JoinTokenSecret("h.c.s".into()),
        },
        Event::PreapprovedTokens {
            tokens: vec![token_info()],
        },
        Event::PreapprovedTokenChanged {
            token: token_info(),
        },
    ];
    for e in &events {
        round_trip(e);
    }
    let v = round_trip(&events[0]);
    assert_eq!(v["data"]["rows"][0]["problem"], "name_repeated");
    let v = round_trip(&events[5]);
    assert_eq!(v["data"]["token"]["state"], "active");
    assert_eq!(v["data"]["token"]["names"][0]["state"], "claimed");
}

#[test]
fn every_row_problem_has_its_wire_code() {
    use keel_core::join::RowProblem;
    for p in [
        RowProblem::NotPending,
        RowProblem::NameTaken,
        RowProblem::NameRepeated,
        RowProblem::ProfileNotAllowed,
        RowProblem::KeyKnown,
        RowProblem::NotFound,
    ] {
        let wire = JoinRowProblem::from(p);
        assert_eq!(serde_json::to_value(wire).unwrap(), json!(p.code()));
    }
}

#[test]
fn request_fields_round_trip_and_old_json_still_parses() {
    let v = round_trip(&join_request());
    assert_eq!(v["suggested_from"], "groups");
    assert_eq!(v["preapproval_miss"], "not_listed");
    assert_eq!(v["via_preapproval"], false);
    for miss in [
        PreapprovalMiss::NotListed,
        PreapprovalMiss::Claimed,
        PreapprovalMiss::NameTaken,
        PreapprovalMiss::PreapprovalDisabled,
    ] {
        round_trip(&JoinRequestInfo {
            preapproval_miss: Some(miss),
            ..join_request()
        });
    }
    // A request from before spec 070: no suggested_from, preapproval_miss or via_preapproval.
    let mut old = serde_json::to_value(join_request()).unwrap();
    for k in ["suggested_from", "preapproval_miss", "via_preapproval"] {
        old.as_object_mut().unwrap().remove(k);
    }
    let r: JoinRequestInfo = serde_json::from_value(old).unwrap();
    assert_eq!(r.suggested_from, SuggestedFrom::None);
    assert_eq!(r.preapproval_miss, None);
    assert!(!r.via_preapproval);
}

#[test]
fn hosts_say_who_pre_approved_them_and_old_json_still_parses() {
    let h = HostInfo {
        id: id(1),
        workspace: id(2),
        inventory_name: "web-1".into(),
        state: HostStatus::Online,
        profiles: vec!["web".into()],
        allowed_profiles: vec!["web".into()],
        require_signed: false,
        runner_version: None,
        ansible_version: None,
        enrolled_at: "2026-11-19T10:05:00Z".into(),
        last_seen_at: None,
        revoked_at: None,
        changed_outside: false,
        age_recipient: None,
        inventory_status: HostInventoryStatus::Unknown,
        zone: None,
        reach: HostReach::Disconnected,
        converge: None,
        suggestions: 0,
        preapproved_by: Some("Ada".into()),
        drift: None,
    };
    let v = round_trip(&h);
    assert_eq!(v["preapproved_by"], "Ada");
    let d = HostDetail {
        host: h.clone(),
        python_version: None,
        override_quorum: None,
        ledger_head: None,
        certs: vec![],
        outside_runs: vec![],
        preapproved_by: Some("Ada".into()),
    };
    assert_eq!(round_trip(&d)["preapproved_by"], "Ada");

    let mut old = serde_json::to_value(&h).unwrap();
    old.as_object_mut().unwrap().remove("preapproved_by");
    let back: HostInfo = serde_json::from_value(old.clone()).unwrap();
    assert_eq!(back.preapproved_by, None);
    let mut old_detail = serde_json::to_value(&d).unwrap();
    let obj = old_detail.as_object_mut().unwrap();
    obj.remove("preapproved_by");
    obj.insert("host".into(), old);
    let back: HostDetail = serde_json::from_value(old_detail).unwrap();
    assert_eq!(back.preapproved_by, None);
    assert_eq!(back.host.preapproved_by, None);
}

#[test]
fn the_pre_approved_token_never_shows_in_debug_output() {
    let e = Event::PreapprovedTokenSecret {
        info: token_info(),
        token: JoinTokenSecret("eyJhbGc.topsecret.sig".into()),
    };
    assert!(!format!("{e:?}").contains("topsecret"));
    let t = JoinTokenSecret("eyJhbGc.topsecret.sig".into());
    assert!(!format!("{t:?}").contains("topsecret"));
}
