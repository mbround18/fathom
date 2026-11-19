//! Bulk accept (spec 070 US1 T015, contracts/join.md): a clean batch creates every host as a
//! single accept would, with one `join_accepted` per row and one `join_batch_accepted`; a
//! failing row stops the batch unless failing rows are skipped; a re-check at confirm catches a
//! request decided in between; the batch is bounded, needs `Operate` and a step-up; and the
//! `groups:` suggestions come back for names that are not hosts yet.

mod common;
mod join_support;
mod repos;

use join_support::{
    attempt, audited, harness, host_profile_names, host_profiles, issue, member, peer, pending,
    requests, runner_key, stale, with_groups,
};
use keel_protocol::{
    Cmd, Event, HostName, JoinBatchRow, JoinProfileSuggestion, JoinRequestState, JoinRowProblem,
    MAX_BATCH,
};
use keel_server::join::JoinOutcome;
use repos::{Harness, op_error, preview};
use uuid::Uuid;

fn row(request: Uuid, name: &str, profiles: &[&str]) -> JoinBatchRow {
    JoinBatchRow {
        request,
        inventory_name: HostName::new(name).expect("name"),
        profiles: host_profiles(profiles),
    }
}

fn batch(h: &Harness, rows: Vec<JoinBatchRow>, skip_failing: bool) -> Cmd {
    Cmd::PreviewJoinAcceptBatch {
        workspace: h.workspace,
        rows,
        auto_converge: None,
        skip_failing,
    }
}

/// Confirms a preview and returns what followed `Confirmed`.
async fn confirm(h: &Harness, cmd: Cmd) -> Vec<Event> {
    let (_, out) = h.confirm(cmd).await;
    match out.split_first() {
        Some((Event::Confirmed { .. }, rest)) => rest.to_vec(),
        _ => panic!("confirm: {out:?}"),
    }
}

async fn host_named(h: &Harness, name: &str) -> Option<Uuid> {
    sqlx::query_as::<_, (Uuid,)>(
        "select id from hosts where workspace_id = $1 and inventory_name = $2",
    )
    .bind(h.workspace)
    .bind(name)
    .fetch_optional(&h.db.owner)
    .await
    .expect("host")
    .map(|r| r.0)
}

async fn host_count(h: &Harness) -> i64 {
    sqlx::query_as::<_, (i64,)>("select count(*) from hosts where workspace_id = $1")
        .bind(h.workspace)
        .fetch_one(&h.db.owner)
        .await
        .expect("count")
        .0
}

#[tokio::test]
async fn a_clean_batch_creates_every_host_with_its_profiles() {
    let Some(h) = harness("join_batch_clean").await else {
        return;
    };
    let (_, token) = issue(&h).await;
    let mut rows = Vec::new();
    for (i, name) in ["db-1", "db-2", "web-1", "web-2"].iter().enumerate() {
        let id = pending(&h, &token, name, u8::try_from(i).expect("small") + 1).await;
        let profiles: &[&str] = if name.starts_with("web") {
            &["debian", "web"]
        } else {
            &["debian"]
        };
        rows.push(row(id, name, profiles));
    }
    let ids: Vec<Uuid> = rows.iter().map(|r| r.request).collect();
    let p = preview(&h.cmd(batch(&h, rows.clone(), false)).await);
    assert!(p.step_up);
    assert_eq!(p.affected.len(), 4, "{:?}", p.affected);
    assert!(
        p.affected[0].starts_with("db-1: key SHA256:"),
        "{:?}",
        p.affected
    );
    let out = confirm(&h, batch(&h, rows, false)).await;
    let [
        Event::JoinBatchAccepted {
            batch,
            accepted,
            skipped,
        },
    ] = out.as_slice()
    else {
        panic!("{out:?}")
    };
    assert!(skipped.is_empty());
    assert_eq!(accepted.iter().map(|r| r.id).collect::<Vec<_>>(), ids);
    assert!(
        accepted
            .iter()
            .all(|r| r.state == JoinRequestState::Accepted)
    );
    for name in ["db-1", "db-2"] {
        let host = host_named(&h, name).await.expect("host");
        assert_eq!(host_profile_names(&h, host).await, ["debian"]);
    }
    for name in ["web-1", "web-2"] {
        let host = host_named(&h, name).await.expect("host");
        assert_eq!(host_profile_names(&h, host).await, ["debian", "web"]);
    }
    let rows = audited(&h, "join_accepted").await;
    assert_eq!(rows.len(), 4);
    assert!(
        rows.iter()
            .all(|(_, c)| c["batch"] == serde_json::json!(batch))
    );
    let entries = audited(&h, "join_batch_accepted").await;
    let [(target, context)] = entries.as_slice() else {
        panic!("{entries:?}")
    };
    assert_eq!(target["workspace"], serde_json::json!(h.workspace));
    assert_eq!(context["batch"], serde_json::json!(batch));
    assert_eq!(context["requests"].as_array().map(Vec::len), Some(4));
    assert_eq!(context["accepted"].as_array().map(Vec::len), Some(4));
    assert_eq!(context["skipped"], serde_json::json!([]));
    assert_eq!(context["auto_converge"], serde_json::json!(true));
    h.finish().await;
}

#[tokio::test]
async fn an_accepted_runner_gets_its_certificate_next_time() {
    let Some(h) = harness("join_batch_enrol").await else {
        return;
    };
    let (_, token) = issue(&h).await;
    let key = runner_key();
    let JoinOutcome::Pending(id) = attempt(&h, &key, &token, "db-1", &peer(1)).await else {
        panic!("pending")
    };
    let out = confirm(&h, batch(&h, vec![row(id, "db-1", &["debian"])], false)).await;
    assert!(
        matches!(out.as_slice(), [Event::JoinBatchAccepted { .. }]),
        "{out:?}"
    );
    let next = attempt(&h, &key, &token, "db-1", &peer(1)).await;
    assert!(matches!(next, JoinOutcome::Enrolled { .. }), "{next:?}");
    h.finish().await;
}

#[tokio::test]
async fn a_failing_row_stops_the_batch_unless_skipped() {
    let Some(h) = harness("join_batch_problems").await else {
        return;
    };
    let (_, token) = issue(&h).await;
    let a = pending(&h, &token, "db-1", 1).await;
    let b = pending(&h, &token, "db-2", 2).await;
    let c = pending(&h, &token, "db-3", 3).await;
    // `b` and `c` share a name; `small-1` asks for a profile its host does not allow.
    let restricted = attempt_restricted(&h, &token).await;
    let rows = vec![
        row(a, "db-1", &["debian"]),
        row(b, "same", &["debian"]),
        row(c, "same", &["debian"]),
        row(restricted, "small-1", &["web"]),
    ];
    let out = h.cmd(batch(&h, rows.clone(), false)).await;
    let [Event::JoinBatchProblems { rows: bad }] = out.as_slice() else {
        panic!("{out:?}")
    };
    let got: Vec<(Uuid, JoinRowProblem)> = bad.iter().map(|p| (p.request, p.problem)).collect();
    assert_eq!(
        got,
        [
            (b, JoinRowProblem::NameRepeated),
            (c, JoinRowProblem::NameRepeated),
            (restricted, JoinRowProblem::ProfileNotAllowed),
        ]
    );
    assert_eq!(host_count(&h).await, 0);

    let out = confirm(&h, batch(&h, rows, true)).await;
    let [
        Event::JoinBatchAccepted {
            accepted, skipped, ..
        },
    ] = out.as_slice()
    else {
        panic!("{out:?}")
    };
    assert_eq!(accepted.iter().map(|r| r.id).collect::<Vec<_>>(), [a]);
    assert_eq!(
        skipped
            .iter()
            .map(|s| (s.request, s.problem))
            .collect::<Vec<_>>(),
        [
            (b, JoinRowProblem::NameRepeated),
            (c, JoinRowProblem::NameRepeated),
            (restricted, JoinRowProblem::ProfileNotAllowed),
        ]
    );
    assert_eq!(host_count(&h).await, 1);
    let entries = audited(&h, "join_batch_accepted").await;
    let [(_, context)] = entries.as_slice() else {
        panic!("{entries:?}")
    };
    assert_eq!(context["skipped"][0]["reason"], "name_repeated");
    assert_eq!(context["skipped"][2]["reason"], "profile_not_allowed");
    h.finish().await;
}

/// A pending request whose host allows only `debian`.
async fn attempt_restricted(h: &Harness, token: &str) -> Uuid {
    match join_support::attempt_allowing(h, &runner_key(), token, "small-1", &["debian"], &peer(9))
        .await
    {
        JoinOutcome::Pending(id) => id,
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn taken_names_known_keys_and_missing_requests_are_problems() {
    let Some(h) = harness("join_batch_taken").await else {
        return;
    };
    let (_, token) = issue(&h).await;
    let first = pending(&h, &token, "db-1", 1).await;
    let out = confirm(&h, batch(&h, vec![row(first, "db-1", &["debian"])], false)).await;
    assert!(matches!(out.as_slice(), [Event::JoinBatchAccepted { .. }]));
    let second = pending(&h, &token, "db-2", 2).await;
    let missing = Uuid::now_v7();
    let out = h
        .cmd(batch(
            &h,
            vec![
                row(second, "db-1", &["debian"]),
                row(first, "db-9", &["debian"]),
                row(missing, "db-8", &["debian"]),
            ],
            false,
        ))
        .await;
    let [Event::JoinBatchProblems { rows: bad }] = out.as_slice() else {
        panic!("{out:?}")
    };
    let got: Vec<JoinRowProblem> = bad.iter().map(|p| p.problem).collect();
    assert_eq!(
        got,
        [
            JoinRowProblem::NameTaken,
            JoinRowProblem::NotPending,
            JoinRowProblem::NotFound,
        ]
    );
    h.finish().await;
}

#[tokio::test]
async fn a_request_decided_between_preview_and_confirm_is_caught() {
    let Some(h) = harness("join_batch_recheck").await else {
        return;
    };
    let (_, token) = issue(&h).await;
    let a = pending(&h, &token, "db-1", 1).await;
    let b = pending(&h, &token, "db-2", 2).await;
    let rows = vec![row(a, "db-1", &["debian"]), row(b, "db-2", &["debian"])];

    // Without skipping: nothing changes and the problems come back.
    let p = preview(&h.cmd(batch(&h, rows.clone(), false)).await);
    let (_, out) = h
        .confirm(Cmd::PreviewJoinReject {
            request: b,
            comment: None,
        })
        .await;
    assert!(matches!(
        out.as_slice(),
        [Event::Confirmed { .. }, Event::JoinRequestDecided { .. }]
    ));
    let out = h
        .cmd(Cmd::Confirm {
            preview_id: p.preview_id,
            step_up: None,
        })
        .await;
    let [
        Event::Confirmed { .. },
        Event::JoinBatchProblems { rows: bad },
    ] = out.as_slice()
    else {
        panic!("{out:?}")
    };
    assert_eq!(bad.len(), 1);
    assert_eq!(
        (bad[0].request, bad[0].problem),
        (b, JoinRowProblem::NotPending)
    );
    assert_eq!(host_count(&h).await, 0);
    assert!(audited(&h, "join_batch_accepted").await.is_empty());

    // Skipping: the rest is accepted.
    let c = pending(&h, &token, "db-3", 3).await;
    let rows = vec![row(a, "db-1", &["debian"]), row(c, "db-3", &["debian"])];
    let p = preview(&h.cmd(batch(&h, rows, true)).await);
    let (_, out) = h
        .confirm(Cmd::PreviewJoinReject {
            request: c,
            comment: None,
        })
        .await;
    assert!(matches!(
        out.as_slice(),
        [Event::Confirmed { .. }, Event::JoinRequestDecided { .. }]
    ));
    let out = h
        .cmd(Cmd::Confirm {
            preview_id: p.preview_id,
            step_up: None,
        })
        .await;
    let [
        Event::Confirmed { .. },
        Event::JoinBatchAccepted {
            accepted, skipped, ..
        },
    ] = out.as_slice()
    else {
        panic!("{out:?}")
    };
    assert_eq!(accepted.iter().map(|r| r.id).collect::<Vec<_>>(), [a]);
    assert_eq!(skipped.len(), 1);
    assert_eq!(
        (skipped[0].request, skipped[0].problem),
        (c, JoinRowProblem::NotPending)
    );
    h.finish().await;
}

#[tokio::test]
async fn the_batch_is_bounded_and_its_profiles_must_exist() {
    let Some(h) = harness("join_batch_bounds").await else {
        return;
    };
    let rows: Vec<JoinBatchRow> = (0..=MAX_BATCH)
        .map(|i| row(Uuid::now_v7(), &format!("h-{i}"), &["debian"]))
        .collect();
    assert_eq!(
        op_error(&h.cmd(batch(&h, rows, false)).await),
        "batch_too_large"
    );
    assert_eq!(
        op_error(&h.cmd(batch(&h, Vec::new(), false)).await),
        "batch_too_large"
    );
    let (_, token) = issue(&h).await;
    let a = pending(&h, &token, "db-1", 1).await;
    let out = h
        .cmd(batch(&h, vec![row(a, "db-1", &["nonesuch"])], false))
        .await;
    assert_eq!(op_error(&out), "unknown_profile");
    h.finish().await;
}

#[tokio::test]
async fn a_viewer_is_denied_and_a_stale_session_must_step_up() {
    let Some(h) = harness("join_batch_authz").await else {
        return;
    };
    let (_, token) = issue(&h).await;
    let a = pending(&h, &token, "db-1", 1).await;
    let rows = vec![row(a, "db-1", &["debian"])];
    let viewer = member(&h, "vic", "viewer").await;
    let out = h.cmd_as(&viewer, batch(&h, rows.clone(), false)).await;
    assert!(matches!(out.as_slice(), [Event::Denied { .. }]), "{out:?}");
    let out = h
        .cmd_as(
            &viewer,
            Cmd::SuggestJoinProfiles {
                workspace: h.workspace,
                names: vec![HostName::new("web-1").expect("name")],
            },
        )
        .await;
    assert!(matches!(out.as_slice(), [Event::Denied { .. }]), "{out:?}");

    // An operator may bulk accept, as for a single accept.
    let operator = member(&h, "otto", "operator").await;
    let p = preview(&h.cmd_as(&operator, batch(&h, rows.clone(), false)).await);
    assert!(p.step_up);

    let p = preview(&h.cmd(batch(&h, rows, false)).await);
    stale(&h).await;
    let out = h
        .cmd(Cmd::Confirm {
            preview_id: p.preview_id,
            step_up: None,
        })
        .await;
    assert!(
        matches!(out.as_slice(), [Event::PasskeyEnrolmentRequired]),
        "{out:?}"
    );
    assert_eq!(host_count(&h).await, 0);
    assert_eq!(requests(&h).await[0].state, JoinRequestState::Pending);
    h.finish().await;
}

#[tokio::test]
async fn suggestions_come_from_the_repository_groups() {
    let Some(mut h) = harness("join_batch_suggest").await else {
        return;
    };
    let _src = with_groups(&mut h).await;
    let out = h
        .cmd(Cmd::SuggestJoinProfiles {
            workspace: h.workspace,
            names: vec![
                HostName::new("web-1").expect("name"),
                HostName::new("db-1").expect("name"),
            ],
        })
        .await;
    let [Event::JoinProfileSuggestions { suggestions }] = out.as_slice() else {
        panic!("{out:?}")
    };
    assert_eq!(
        suggestions,
        &[JoinProfileSuggestion {
            name: "web-1".to_owned(),
            profiles: vec!["k3s-master".to_owned(), "keel-node".to_owned()],
        }]
    );
    h.finish().await;
}

#[tokio::test]
async fn with_converge_off_there_are_no_suggestions() {
    let Some(h) = harness("join_batch_suggest_off").await else {
        return;
    };
    let out = h
        .cmd(Cmd::SuggestJoinProfiles {
            workspace: h.workspace,
            names: vec![HostName::new("web-1").expect("name")],
        })
        .await;
    assert!(
        matches!(out.as_slice(), [Event::JoinProfileSuggestions { suggestions }] if suggestions.is_empty()),
        "{out:?}"
    );
    h.finish().await;
}
