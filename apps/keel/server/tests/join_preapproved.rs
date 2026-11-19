//! Pre-approved join tokens (spec 070 US2/US3 T026 T037, contracts/join.md): a runner that
//! joins under a listed name no host has claimed becomes a host at once, with the listed
//! profiles narrowed to what it allows; any other join falls back to a pending request flagged
//! with why; the token lives beside the ordinary one, is bounded and needs `Administer`; retiring
//! it or rotating the signing key ends it; and one name admits one claimant.

mod common;
mod join_support;
mod repos;

use join_support::{
    attempt, attempt_allowing, audited, harness, host_profile_names, host_profiles, issue, member,
    names, peer, runner_key,
};
use keel_protocol::{
    Cmd, Event, HostName, MAX_PREAPPROVED_NAMES, MAX_PREAPPROVED_TOKENS, PreapprovedNameSpec,
    PreapprovedNameState, PreapprovedTokenInfo, PreapprovedTokenState,
};
use keel_server::join::JoinOutcome;
use repos::{Harness, op_error, preview};
use uuid::Uuid;

fn spec(name: &str, profiles: &[&str]) -> PreapprovedNameSpec {
    PreapprovedNameSpec {
        name: HostName::new(name).expect("name"),
        profiles: host_profiles(profiles),
    }
}

fn mint_cmd(h: &Harness, hours: u16, list: &[(&str, &[&str])]) -> Cmd {
    Cmd::PreviewJoinTokenPreapprove {
        workspace: h.workspace,
        expires_in_hours: hours,
        names: list.iter().map(|(n, p)| spec(n, p)).collect(),
        auto_converge: None,
    }
}

/// Mints a pre-approved token for `list`, valid 24 hours.
async fn mint(h: &Harness, list: &[(&str, &[&str])]) -> (PreapprovedTokenInfo, String) {
    let (_, out) = h.confirm(mint_cmd(h, 24, list)).await;
    match out.as_slice() {
        [
            Event::Confirmed { .. },
            Event::PreapprovedTokenSecret { info, token },
        ] => (info.clone(), token.0.clone()),
        other => panic!("mint: {other:?}"),
    }
}

async fn list(h: &Harness, include_retired: bool) -> Vec<PreapprovedTokenInfo> {
    match h
        .cmd(Cmd::ListPreapprovedTokens {
            workspace: h.workspace,
            include_retired: Some(include_retired),
        })
        .await
        .as_slice()
    {
        [Event::PreapprovedTokens { tokens }] => tokens.clone(),
        other => panic!("list: {other:?}"),
    }
}

/// The request stored for `name`: (state, via_preapproval, preapproval_miss).
async fn stored(h: &Harness, name: &str) -> (String, bool, Option<String>) {
    sqlx::query_as(
        "select state, via_preapproval, preapproval_miss from join_requests \
         where inventory_name = $1 order by first_seen_at desc limit 1",
    )
    .bind(name)
    .fetch_one(&h.db.owner)
    .await
    .expect("request")
}

fn enrolled(out: &JoinOutcome) -> Uuid {
    match out {
        JoinOutcome::Enrolled { host, .. } => *host,
        other => panic!("expected enrolled, got {other:?}"),
    }
}

#[tokio::test]
async fn a_listed_name_enrols_at_once_with_its_profiles_narrowed() {
    let Some(h) = harness("preapproved_claim").await else {
        return;
    };
    let p = preview(
        &h.cmd(mint_cmd(&h, 24, &[("web-1", &["debian", "web"])]))
            .await,
    );
    assert!(p.step_up);
    assert!(
        p.summary.contains("no one checks its key first"),
        "{}",
        p.summary
    );
    assert_eq!(p.affected, vec!["web-1: debian, web".to_owned()]);

    let (info, token) = mint(&h, &[("web-1", &["debian", "web"]), ("web-2", &["web"])]).await;
    assert_eq!(info.state, PreapprovedTokenState::Active);
    assert!(info.auto_converge);
    assert_eq!(info.names.len(), 2);
    assert!(
        info.names
            .iter()
            .all(|n| n.state == PreapprovedNameState::Waiting)
    );
    let issued = audited(&h, "join_preapproved_token_issued").await;
    let [(target, context)] = issued.as_slice() else {
        panic!("{issued:?}")
    };
    assert_eq!(target["jti"], info.jti.as_str());
    assert_eq!(context["names"], serde_json::json!(["web-1", "web-2"]));
    assert_eq!(context["auto_converge"], true);
    assert!(
        !context.to_string().contains(&token),
        "no token in the audit"
    );

    // The host allows only `debian`: `web` is dropped, and recorded.
    let key = runner_key();
    let host = enrolled(&attempt_allowing(&h, &key, &token, "web-1", &["debian"], &peer(1)).await);
    assert_eq!(host_profile_names(&h, host).await, names(&["debian"]));
    assert_eq!(stored(&h, "web-1").await, ("accepted".into(), true, None));
    let claimed = audited(&h, "join_preapproved_claimed").await;
    let [(target, context)] = claimed.as_slice() else {
        panic!("{claimed:?}")
    };
    assert_eq!(target["host"], host.to_string());
    assert_eq!(context["jti"], info.jti.as_str());
    assert_eq!(context["inventory_name"], "web-1");
    assert_eq!(context["profiles"], serde_json::json!(["debian"]));
    assert_eq!(context["dropped"], serde_json::json!(["web"]));
    assert_eq!(context["source"], "203.0.113.1");
    assert_eq!(context["approved_by"], h.owner.user.id.to_string());

    // The claimer's retry gets its certificate again.
    assert_eq!(
        enrolled(&attempt_allowing(&h, &key, &token, "web-1", &["debian"], &peer(1)).await),
        host
    );

    let tokens = list(&h, false).await;
    let [t] = tokens.as_slice() else {
        panic!("{tokens:?}")
    };
    assert_eq!(t.state, PreapprovedTokenState::Active);
    assert_eq!(t.names[0].state, PreapprovedNameState::Claimed);
    assert_eq!(t.names[0].host, Some(host));
    assert_eq!(t.names[0].dropped, names(&["web"]));
    assert_eq!(t.names[1].state, PreapprovedNameState::Waiting);

    let host2 = enrolled(&attempt(&h, &runner_key(), &token, "web-2", &peer(2)).await);
    assert_eq!(host_profile_names(&h, host2).await, names(&["web"]));
    assert_eq!(list(&h, false).await[0].state, PreapprovedTokenState::Spent);

    // The host says who pre-approved it.
    let out = h.cmd(Cmd::GetHost { host }).await;
    let [Event::Host(detail)] = out.as_slice() else {
        panic!("{out:?}")
    };
    assert_eq!(detail.preapproved_by, info.created_by);
    assert!(detail.preapproved_by.is_some());
    assert_eq!(detail.host.preapproved_by, info.created_by);
}

#[tokio::test]
async fn other_joins_fall_back_to_a_flagged_pending_request() {
    let Some(mut h) = harness("preapproved_miss").await else {
        return;
    };
    let (info, token) = mint(&h, &[("web-1", &["web"]), ("db-9", &[]), ("app-1", &[])]).await;
    let (_, ordinary) = issue(&h).await;

    // A retry of an ordinary token's pending request with the pre-approved token, under a name
    // it does not list: the request now names the pre-approved token, for the badge.
    let key = runner_key();
    let JoinOutcome::Pending(first) = attempt(&h, &key, &ordinary, "other-2", &peer(7)).await
    else {
        panic!("pending")
    };
    assert_eq!(
        attempt(&h, &key, &token, "other-2", &peer(7)).await,
        JoinOutcome::Pending(first)
    );
    let (jti,): (String,) = sqlx::query_as("select jti from join_requests where id = $1")
        .bind(first)
        .fetch_one(&h.db.owner)
        .await
        .expect("jti");
    assert_eq!(jti, info.jti);

    // Not listed.
    assert!(matches!(
        attempt(&h, &runner_key(), &token, "other-1", &peer(1)).await,
        JoinOutcome::Pending(_)
    ));
    assert_eq!(
        stored(&h, "other-1").await,
        ("pending".into(), false, Some("not_listed".into()))
    );
    let fallback = join_support::requests(&h).await;
    let other = fallback
        .iter()
        .find(|r| r.inventory_name == "other-1")
        .expect("listed");
    assert_eq!(other.jti, info.jti);

    // Claimed already: a second key for the same name waits.
    enrolled(&attempt(&h, &runner_key(), &token, "web-1", &peer(2)).await);
    let JoinOutcome::Pending(second) = attempt(&h, &runner_key(), &token, "web-1", &peer(3)).await
    else {
        panic!("pending")
    };
    let (miss,): (Option<String>,) =
        sqlx::query_as("select preapproval_miss from join_requests where id = $1")
            .bind(second)
            .fetch_one(&h.db.owner)
            .await
            .expect("second");
    assert_eq!(miss.as_deref(), Some("claimed"));

    // A host took the name after the token was made.
    sqlx::query(
        "insert into hosts (id, workspace_id, inventory_name, ssh_key_fingerprint, \
         ssh_public_key, allowed_profiles, require_signed, state) \
         values ($1, $2, 'db-9', 'SHA256:other', 'ssh-ed25519 AAAA', '{}', false, 'offline')",
    )
    .bind(Uuid::now_v7())
    .bind(h.workspace)
    .execute(&h.db.owner)
    .await
    .expect("host");
    assert!(matches!(
        attempt(&h, &runner_key(), &token, "db-9", &peer(4)).await,
        JoinOutcome::Pending(_)
    ));
    assert_eq!(
        stored(&h, "db-9").await,
        ("pending".into(), false, Some("name_taken".into()))
    );

    // Turned off: the listed name waits too, and no new token can be made.
    h.app.cfg = std::sync::Arc::new(keel_server::config::Config {
        preapproved_join: false,
        ..(*h.app.cfg).clone()
    });
    assert!(matches!(
        attempt(&h, &runner_key(), &token, "app-1", &peer(5)).await,
        JoinOutcome::Pending(_)
    ));
    assert_eq!(
        stored(&h, "app-1").await,
        ("pending".into(), false, Some("preapproval_disabled".into()))
    );
    let requested = audited(&h, "join_requested").await;
    assert_eq!(
        requested.last().expect("requested").1["preapproval_miss"],
        "preapproval_disabled"
    );
    assert_eq!(
        op_error(&h.cmd(mint_cmd(&h, 24, &[("x-1", &[])])).await),
        "preapproved_join_disabled"
    );

    // An ordinary token's request carries no flag.
    assert!(matches!(
        attempt(&h, &runner_key(), &ordinary, "plain-1", &peer(6)).await,
        JoinOutcome::Pending(_)
    ));
    assert_eq!(stored(&h, "plain-1").await, ("pending".into(), false, None));
}

#[tokio::test]
async fn minting_is_bounded_and_needs_an_admin() {
    let Some(h) = harness("preapproved_refusals").await else {
        return;
    };
    let code = |cmd| async { op_error(&h.cmd(cmd).await) };
    assert_eq!(code(mint_cmd(&h, 0, &[("a-1", &[])])).await, "bad_lifetime");
    assert_eq!(
        code(mint_cmd(&h, 169, &[("a-1", &[])])).await,
        "bad_lifetime"
    );
    assert_eq!(code(mint_cmd(&h, 24, &[])).await, "batch_too_large");
    let many: Vec<String> = (0..=MAX_PREAPPROVED_NAMES)
        .map(|i| format!("n-{i}"))
        .collect();
    let many: Vec<(&str, &[&str])> = many.iter().map(|n| (n.as_str(), &[][..])).collect();
    assert_eq!(code(mint_cmd(&h, 24, &many)).await, "batch_too_large");
    assert_eq!(
        code(mint_cmd(&h, 24, &[("a-1", &[]), ("a-1", &["web"])])).await,
        "name_repeated"
    );
    assert_eq!(
        code(mint_cmd(&h, 24, &[("a-1", &["nope"])])).await,
        "unknown_profile"
    );

    // A full list of 100 names fits in the token.
    let full: Vec<(&str, &[&str])> = many[..MAX_PREAPPROVED_NAMES]
        .iter()
        .map(|(n, _)| (*n, &["debian", "web"][..]))
        .collect();
    let (info, _) = mint(&h, &full).await;
    assert_eq!(info.names.len(), MAX_PREAPPROVED_NAMES);

    // A listed name that is already a host.
    let (_, token) = mint(&h, &[("b-1", &[])]).await;
    enrolled(&attempt(&h, &runner_key(), &token, "b-1", &peer(1)).await);
    assert_eq!(
        code(mint_cmd(&h, 24, &[("b-1", &[])])).await,
        "name_is_host"
    );

    // At most five unexpired at once; an expired one does not count.
    for i in 2..MAX_PREAPPROVED_TOKENS {
        mint(&h, &[(&format!("c-{i}"), &[])]).await;
    }
    assert_eq!(list(&h, false).await.len(), MAX_PREAPPROVED_TOKENS);
    assert_eq!(
        code(mint_cmd(&h, 24, &[("d-1", &[])])).await,
        "preapproved_limit"
    );
    sqlx::query("update join_tokens set expires_at = now() - interval '1 hour' where jti = $1")
        .bind(&info.jti)
        .execute(&h.db.owner)
        .await
        .expect("expire");
    mint(&h, &[("d-1", &[])]).await;

    // Neither viewers nor operators may mint or retire; operators may list (`Operate`).
    for (sub, role) in [("vic", "viewer"), ("otto", "operator")] {
        let m = member(&h, sub, role).await;
        let out = h.cmd_as(&m, mint_cmd(&h, 24, &[("e-1", &[])])).await;
        assert!(matches!(out.as_slice(), [Event::Denied { .. }]), "{out:?}");
        let out = h
            .cmd_as(
                &m,
                Cmd::PreviewPreapprovedTokenRetire {
                    jti: info.jti.clone(),
                },
            )
            .await;
        assert!(matches!(out.as_slice(), [Event::Denied { .. }]), "{out:?}");
        let out = h
            .cmd_as(
                &m,
                Cmd::ListPreapprovedTokens {
                    workspace: h.workspace,
                    include_retired: None,
                },
            )
            .await;
        if role == "viewer" {
            assert!(matches!(out.as_slice(), [Event::Denied { .. }]), "{out:?}");
        } else {
            assert!(
                matches!(out.as_slice(), [Event::PreapprovedTokens { .. }]),
                "{out:?}"
            );
        }
    }
}

#[tokio::test]
async fn retiring_or_expiry_ends_a_token() {
    let Some(h) = harness("preapproved_retire").await else {
        return;
    };
    let (info, token) = mint(&h, &[("web-1", &[]), ("web-2", &[])]).await;
    enrolled(&attempt(&h, &runner_key(), &token, "web-1", &peer(1)).await);

    let (p, out) = h
        .confirm(Cmd::PreviewPreapprovedTokenRetire {
            jti: info.jti.clone(),
        })
        .await;
    assert!(p.step_up);
    assert_eq!(p.affected, names(&["web-2"]));
    assert!(
        matches!(out.as_slice(), [Event::Confirmed { .. }, Event::PreapprovedTokens { tokens }] if tokens.is_empty()),
        "{out:?}"
    );
    let retired = audited(&h, "join_preapproved_token_retired").await;
    let [(target, context)] = retired.as_slice() else {
        panic!("{retired:?}")
    };
    assert_eq!(target["jti"], info.jti.as_str());
    assert_eq!(context["unclaimed"], serde_json::json!(["web-2"]));
    assert_eq!(
        attempt(&h, &runner_key(), &token, "web-2", &peer(2)).await,
        JoinOutcome::Rejected("token_retired".into())
    );
    let all = list(&h, true).await;
    let [t] = all.as_slice() else {
        panic!("{all:?}")
    };
    assert_eq!(t.state, PreapprovedTokenState::Retired);
    assert!(t.retired_at.is_some());
    assert_eq!(t.names[0].state, PreapprovedNameState::Claimed);
    assert_eq!(t.names[1].state, PreapprovedNameState::Retired);
    assert_eq!(
        op_error(
            &h.cmd(Cmd::PreviewPreapprovedTokenRetire {
                jti: info.jti.clone()
            })
            .await
        ),
        "token_retired"
    );
    assert_eq!(
        op_error(
            &h.cmd(Cmd::PreviewPreapprovedTokenRetire {
                jti: "0".repeat(32)
            })
            .await
        ),
        "not_found"
    );

    // Past its expiry, nothing is claimed.
    let (info, token) = mint(&h, &[("web-3", &[])]).await;
    sqlx::query("update join_tokens set expires_at = now() - interval '1 minute' where jti = $1")
        .bind(&info.jti)
        .execute(&h.db.owner)
        .await
        .expect("expire");
    assert!(!matches!(
        attempt(&h, &runner_key(), &token, "web-3", &peer(3)).await,
        JoinOutcome::Enrolled { .. }
    ));
    let t = list(&h, false).await;
    assert_eq!(t[0].state, PreapprovedTokenState::Expired);
    assert_eq!(t[0].names[0].state, PreapprovedNameState::Expired);
}

#[tokio::test]
async fn the_ordinary_token_leaves_pre_approved_ones_alone_and_key_rotation_retires_both() {
    let Some(h) = harness("preapproved_ordinary").await else {
        return;
    };
    issue(&h).await;
    let (_, token) = mint(&h, &[("web-1", &[]), ("web-2", &[])]).await;
    let (_, out) = h
        .confirm(Cmd::PreviewJoinTokenRotate {
            workspace: h.workspace,
            expires_in_days: 7,
        })
        .await;
    assert!(
        matches!(
            out.as_slice(),
            [Event::Confirmed { .. }, Event::JoinTokenSecret { .. }]
        ),
        "{out:?}"
    );
    enrolled(&attempt(&h, &runner_key(), &token, "web-1", &peer(1)).await);
    let (_, out) = h
        .confirm(Cmd::PreviewJoinTokenDisable {
            workspace: h.workspace,
        })
        .await;
    assert!(
        matches!(out.as_slice(), [Event::Confirmed { .. }, Event::JoinToken(i)] if !i.active),
        "{out:?}"
    );
    assert_eq!(
        list(&h, false).await[0].state,
        PreapprovedTokenState::Active
    );

    let (_, out) = h.confirm(Cmd::PreviewJoinSigningKeyRotate).await;
    assert!(
        matches!(
            out.as_slice(),
            [Event::Confirmed { .. }, Event::JoinSigningKey { .. }]
        ),
        "{out:?}"
    );
    assert_eq!(
        attempt(&h, &runner_key(), &token, "web-2", &peer(2)).await,
        JoinOutcome::Closed("unknown_key")
    );
    assert!(list(&h, false).await.is_empty());
    assert_eq!(
        list(&h, true).await[0].state,
        PreapprovedTokenState::Retired
    );
}

#[tokio::test]
async fn two_claims_one_name() {
    let Some(h) = harness("preapproved_race").await else {
        return;
    };
    let (_, token) = mint(&h, &[("web-1", &["debian"])]).await;
    let (a, b) = (runner_key(), runner_key());
    let (pa, pb) = (peer(1), peer(2));
    let (x, y) = tokio::join!(
        attempt(&h, &a, &token, "web-1", &pa),
        attempt(&h, &b, &token, "web-1", &pb),
    );
    let outcomes = [&x, &y];
    assert_eq!(
        outcomes
            .iter()
            .filter(|o| matches!(o, JoinOutcome::Enrolled { .. }))
            .count(),
        1,
        "{outcomes:?}"
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|o| matches!(o, JoinOutcome::Pending(_)))
            .count(),
        1,
        "{outcomes:?}"
    );
    let (n,): (i64,) = sqlx::query_as(
        "select count(*) from join_requests where inventory_name = 'web-1' \
         and state = 'pending' and preapproval_miss = 'claimed'",
    )
    .fetch_one(&h.db.owner)
    .await
    .expect("count");
    assert_eq!(n, 1);
    assert_eq!(audited(&h, "join_preapproved_claimed").await.len(), 1);
}
