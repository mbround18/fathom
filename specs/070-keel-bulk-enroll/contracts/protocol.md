# Contract: web protocol additions (keel-protocol, ts-rs)

These are additions only. Existing commands keep their shapes.

## Commands

| Command | Capability | Reply |
|---|---|---|
| `PreviewJoinAcceptBatch { workspace, rows: [{ request, inventory_name: HostName, profiles: HostProfiles }] (1–100), auto_converge?: bool, skip_failing: bool }` | `Operate`, step-up | The preview checks every row. If any row fails and `skip_failing` is false, the reply is `JoinBatchProblems` and nothing is pending. Otherwise it replies `Preview`, whose `affected` lists every row (name, fingerprint, profiles, origin) and every skipped row. `Confirm` replies `JoinBatchAccepted`, or `JoinBatchProblems` if a re-check failed and `skip_failing` is false (nothing changed). |
| `SuggestJoinProfiles { workspace, names: [HostName] (1–100) }` | `Operate` | `JoinProfileSuggestions`: group suggestions per name. Empty when converge is off. |
| `PreviewJoinTokenPreapprove { workspace, expires_in_hours: u16 (1–168), names: [{ name: HostName, profiles: HostProfiles }] (1–100), auto_converge?: bool }` | `Administer`, step-up | `Preview`, whose summary carries the risk sentence. `Confirm` replies `PreapprovedTokenSecret`, shown once. |
| `ListPreapprovedTokens { workspace, include_retired?: bool }` | `Operate` | `PreapprovedTokens` |
| `PreviewPreapprovedTokenRetire { jti }` | `Administer`, step-up | `Confirm` replies `PreapprovedTokens`. |

**Refusal codes:**
- `batch_too_large`
- `preapproved_limit` (five unexpired tokens already exist)
- `preapproved_join_disabled`
- `token_too_large`
- `name_is_host`
- `name_repeated`
- `bad_lifetime`
- `unknown_profile`

The existing codes from single accept (`not_pending`, `profile_not_allowed`, `name_taken`, …)
apply per row.

## Events and replies

- `JoinBatchProblems { rows: [{ request, inventory_name, problem }] }`, where `problem` is one
  of:
  - `not_pending`
  - `name_taken`
  - `name_repeated`
  - `profile_not_allowed`
  - `key_known`
  - `not_found`
- `JoinBatchAccepted { batch: Uuid, accepted: [JoinRequestInfo], skipped: [{ request, problem }] }`.
  Each accepted request is also pushed to the workspace as `JoinRequestDecided`.
- `JoinProfileSuggestions { suggestions: [{ name, profiles: [String] }] }`
- `PreapprovedTokenSecret { info: PreapprovedTokenInfo, token: JoinTokenSecret }`
- `PreapprovedTokens { tokens: [PreapprovedTokenInfo] }`. It is also pushed to the workspace as
  `PreapprovedTokenChanged` on create, claim and retire.

## Types

```text
PreapprovedTokenInfo {
  jti, workspace, created_by?: String, created_at, expires_at, retired_at?,
  auto_converge: bool,
  state: "active" | "spent" | "expired" | "retired",
  names: [PreapprovedName],
}
PreapprovedName {
  name, profiles: [String],
  state: "waiting" | "claimed" | "expired" | "retired",
  claimed_at?, fingerprint?, source?, host?: Uuid, dropped: [String],
}
```

**Changed:**
- `JoinRequestInfo` adds:
  - `suggested_from: "groups" | "token" | "none"`;
  - `preapproval_miss?: "not_listed" | "claimed" | "name_taken" | "preapproval_disabled"`;
  - `via_preapproval: bool`.

  `suggested_profiles` now prefers group suggestions.
- `HostInfo` and `HostDetail` add `preapproved_by?: String`.
- `JoinTokenInfo` is unchanged and describes the ordinary token only.

All new fields use `#[serde(default)]`, so older web bundles and fakes still parse.
