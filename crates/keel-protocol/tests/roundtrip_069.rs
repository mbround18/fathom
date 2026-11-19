//! Round-trip tests for linked sign-in identities (spec 069 T006, contracts/protocol.md): the
//! sign-in method types, the four commands, the two events and the new user and history fields.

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

#[test]
fn provider_spelling_and_issuer() {
    for (p, s) in [
        (Provider::Github, "github"),
        (Provider::Discord, "discord"),
        (Provider::Oidc, "oidc"),
    ] {
        assert_eq!(round_trip(&p), json!(s));
        assert_eq!(p.as_str(), s);
        assert_eq!(s.parse::<Provider>(), Ok(p));
    }
    assert!("gitlab".parse::<Provider>().is_err());
    assert_eq!(Provider::of_issuer("https://github.com"), Provider::Github);
    assert_eq!(
        Provider::of_issuer("https://discord.com"),
        Provider::Discord
    );
    assert_eq!(
        Provider::of_issuer("https://idp.example.com/realms/home"),
        Provider::Oidc
    );
}

#[test]
fn commands() {
    let cases = [
        (
            Cmd::ListIdentities,
            json!({"type": "ListIdentities"}),
            "list_identities",
        ),
        (
            Cmd::PreviewIdentityLink {
                provider: Provider::Discord,
            },
            json!({"type": "PreviewIdentityLink", "data": {"provider": "discord"}}),
            "preview_identity_link",
        ),
        (
            Cmd::PreviewIdentityRemove { identity: id(3) },
            json!({"type": "PreviewIdentityRemove", "data": {"identity": id(3)}}),
            "preview_identity_remove",
        ),
        (
            Cmd::PreviewUserMerge {
                keep: id(1),
                merge: id(2),
            },
            json!({"type": "PreviewUserMerge", "data": {"keep": id(1), "merge": id(2)}}),
            "preview_user_merge",
        ),
    ];
    for (cmd, wire, name) in cases {
        assert_eq!(round_trip(&cmd), wire);
        assert_eq!(cmd.name(), name);
        assert!(!cmd.is_streaming(), "{name}");
        assert!(!TOKEN_ACTIONS.contains(&name), "{name} is session-only");
    }
}

#[test]
fn identities_events() {
    let item = IdentityInfo {
        id: id(10),
        provider: Provider::Oidc,
        account_name: "ada".into(),
        email: Some("ada@example.org".into()),
        linked_at: "2026-11-19T10:00:00Z".into(),
        last_used_at: None,
        sets_role: true,
        current: false,
    };
    let v = round_trip(&Event::Identities { items: vec![item] });
    assert_eq!(
        v,
        json!({"type": "Identities", "data": {"items": [{
            "id": id(10), "provider": "oidc", "account_name": "ada",
            "email": "ada@example.org", "linked_at": "2026-11-19T10:00:00Z",
            "last_used_at": null, "sets_role": true, "current": false,
        }]}})
    );
    let v = round_trip(&Event::IdentityLinkReady {
        url: "/auth/link/abc".into(),
    });
    assert_eq!(
        v,
        json!({"type": "IdentityLinkReady", "data": {"url": "/auth/link/abc"}})
    );
}

#[test]
fn user_info_sign_in_and_merged_into() {
    let user = UserInfo {
        id: id(2),
        display_name: "Ada (old)".into(),
        email: None,
        instance_role: InstanceRole::User,
        disabled: true,
        teams: vec![],
        created: "2026-10-27T12:00:00Z".into(),
        role_source: RoleSource::Keel,
        sign_in: vec![Provider::Github, Provider::Github, Provider::Oidc],
        merged_into: Some(UserRef {
            id: id(1),
            display_name: "Ada".into(),
        }),
    };
    let v = round_trip(&user);
    assert_eq!(v["sign_in"], json!(["github", "github", "oidc"]));
    assert_eq!(
        v["merged_into"],
        json!({"id": id(1), "display_name": "Ada"})
    );

    // Older payloads without the new fields still parse.
    let mut old = v.clone();
    old.as_object_mut().unwrap().remove("sign_in");
    old.as_object_mut().unwrap().remove("merged_into");
    let back: UserInfo = serde_json::from_value(old).unwrap();
    assert!(back.sign_in.is_empty());
    assert_eq!(back.merged_into, None);
}

#[test]
fn history_names_carry_merged_into() {
    let entry = ApprovalEntry {
        user: id(2),
        name: "Ada (old)".into(),
        merged_into_name: Some("Ada".into()),
        role: Some("approver".into()),
        at: "2026-11-19T10:00:00Z".into(),
        reason: None,
    };
    assert_eq!(round_trip(&entry)["merged_into_name"], "Ada");
    let decision = ReviewDecision {
        approver: "Ada (old)".into(),
        merged_into_name: Some("Ada".into()),
        approve: true,
        comment: None,
        at: "2026-11-19T10:00:00Z".into(),
        expires_at: None,
    };
    assert_eq!(round_trip(&decision)["merged_into_name"], "Ada");
}
