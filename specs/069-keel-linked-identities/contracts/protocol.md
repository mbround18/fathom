# Protocol contract: linked identities (spec 069)

All types live in `crates/keel-protocol`, with ts-rs bindings regenerated into the web app. Commands go over the existing socket; `Preview*` commands reply `Preview` and run on `Confirm`, with step-up, exactly as the existing governance previews do.

## Types

```rust
pub enum Provider { Github, Discord, Oidc }          // serde snake_case

pub struct IdentityInfo {
    pub id: Uuid,
    pub provider: Provider,
    pub account_name: String,
    pub email: Option<String>,
    pub linked_at: String,          // RFC 3339 UTC
    pub last_used_at: Option<String>,
    /// This method's provider sets the instance role (OIDC with a role mapping).
    pub sets_role: bool,
    /// The caller's current session came through this method.
    pub current: bool,
}

pub struct UserRef { pub id: Uuid, pub display_name: String }
```

`UserInfo` (governance.rs) gains:

- `sign_in: Vec<Provider>`, from live identities, sorted and with duplicates kept (two GitHub accounts show twice);
- `merged_into: Option<UserRef>`.

`Me` gains `identities: u32`, the count of live methods, so the shell can label the menu without a second round trip.

History readers (audit entry actor, run requester and approvers, review approvers) gain `merged_into_name: Option<String>` beside the display name they already return.

## Commands

| Command | Who | Step-up | Result |
|---|---|---|---|
| `ListIdentities` | any signed-in user (own methods only) | no | `Identities { items }` |
| `PreviewIdentityLink { provider }` | any signed-in user with a passkey | on Confirm | `IdentityLinkReady { url }` |
| `PreviewIdentityRemove { identity }` | the identity's user | on Confirm | `Identities { items }` |
| `PreviewUserMerge { keep, merge }` | owner | on Confirm | `Users { items }` |

Refusals reuse `Denied { code }` / `OpError { code, message }`:

- **Link:**
  - `no_passkey` (preview: "Add a passkey first");
  - `link_disabled`;
  - `mapping_required`;
  - `unknown_provider`.
- **Remove:**
  - `last_method`;
  - `not_found` (also for another user's identity: no oracle).
- **Merge:**
  - `owner_only`;
  - `self_merge`;
  - `keep_not_active`;
  - `already_merged`;
  - `no_owner_left`;
  - `changed_since_preview`;
  - `not_found`.

The merge preview `Draft.summary` names both users and lists:

- each identity (provider and account name);
- each passkey, with its new name if renamed;
- teams added and teams already shared;
- API tokens;
- signing keys;
- the role before and after.

## Events

- `Identities { items: Vec<IdentityInfo> }`: a reply to `ListIdentities`, and pushed to the user's own sockets after a link, remove or merge changes their methods.
- `IdentityLinkReady { url: String }`: the reply to a confirmed link. The client sets `window.location` to `url` at once. The ticket in it is single-use and lasts 10 minutes.
- `Users { items }`: unchanged shape (with the new fields); pushed to admins after a merge.

Command names for `Cmd::name()`:

- `list_identities`;
- `preview_identity_link`;
- `preview_identity_remove`;
- `preview_user_merge`.

The three previews join the step-up command list.
