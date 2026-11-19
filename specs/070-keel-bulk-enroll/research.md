# Research: Keel bulk enrolment

## R1. Who may bulk-accept and who may pre-approve

- **Decision:**
  - Bulk accept needs `Capability::Operate`, the same as a single `PreviewJoinAccept`.
  - Creating and retiring a pre-approved token needs `Capability::Administer`, the same as issuing a join token.
  - Listing needs `Operate`.
- **Rationale:** FR-007 asks for the same roles as a single accept. A pre-approved token both issues a token and accepts in advance, so it takes the stricter of the two: today only Administer may issue a token.
- **Alternatives:** owner only for pre-approval. Rejected: workspace admins already control who may join.
- Spec wording ("admin") has been aligned to these capabilities (US1 scenario 7, Assumptions).

## R2. Where pre-approved tokens live

- **Decision:**
  - Store them in `join_tokens` with a new `preapproved boolean not null default false` column.
  - Replace the partial unique index `join_tokens_one_active (workspace_id) where retired_at is null` with `join_tokens_one_active_ordinary ... where retired_at is null and not preapproved`.
  - Names go in a new table, `join_preapproved_names`.
- **Rationale:**
  - `join_requests.jti` references `join_tokens`, so fallback requests need the token there.
  - Verification (`active` check by jti + hash + expiry), signing-key rotation and refusal auditing all work unchanged.
  - Replacing an index loses no data and keeps every existing row valid, which is within the "additive only" rule's intent. It is called out in the migration header.
- **Alternatives:** a separate token table. Rejected: it would duplicate verification and need a second FK path from requests.
- **Follow-on:** the ordinary-token code paths (`has_active`, `pending_for_active`, `token_info`, rotate, disable) must filter `not preapproved`, or rotating the ordinary token would retire pre-approved ones. A DB test covers this.

## R3. Token shape and the ansible role

- **Decision:**
  - Keep `alg: EdDSA` and `typ: keel-join+jwt`.
  - Keep every existing claim.
  - Add one optional claim, `keel.preapproved: [{ "name": string, "profiles": [string] }]`.
- **Rationale:**
  - keel_runner's `token.yml` (per the ansible peer, 2026-11-19) asserts the 3-segment base64url form, `alg`, `typ`, `aud ∋ keel-runner`, a future `exp`, and non-empty `keel.server` / `keel.host_ca` / `keel.origin`.
  - A new `typ` would be refused by every current checkout.
  - `JoinClaims` has no `deny_unknown_fields`, so current runners ignore the new claim.
  - The claim is advisory only. The server decides from its own rows, never from the claim.
- **Size:**
  - 100 names at up to 253 bytes plus profiles could approach the 64 KiB first-frame cap.
  - Creation refuses a token whose encoded length exceeds 48 KiB, and says to split the list.
  - Typical: 10 names ≈ 1.5 KiB.

## R4. Profile suggestions for a host that does not exist yet

- **Decision:**
  - New pure `keel_core::converge::profiles_for_new_host(groups, m)`, which keeps the `Add` suggestions of `suggest(groups, &[], m)`.
  - The adapter `join::group_profiles(app, ws, names)` takes the union over the workspace's bindings, using `repo_catalog::stored_manifest` plus `inventory::pin_latest` per job inventory, as `sync::refresh_suggestions` does.
- **Rationale:** it is the same mapping the 068 suggestions use, so a host gets on day one what converge would later suggest. A host in no group gets nothing from this path.
- **Precedence:** a suggestion for the name wins; otherwise the token's profiles are used (FR-003). Either way the result is narrowed to `allowed_profiles`. `suggested_from: groups | token | none` is shown per row.
- **Cost:** computed per list call for pending requests only, with manifests cached per call. Fine at ≤ 50 pending (`join_pending_max`).

## R5. Batch semantics

- **Decision:**
  - `PreviewJoinAcceptBatch { workspace, rows, auto_converge, skip_failing }`.
  - The preview checks every row (pending, name free, name unique in batch, profiles ⊆ allowed, key unknown).
  - If any row fails and `skip_failing` is false, the reply is `JoinBatchProblems { rows }` and no pending op is created.
  - The UI shows the problems and offers "Accept the other N", which resends with `skip_failing: true`.
  - On confirm, everything runs in one transaction that locks every request `for update` in id order (no deadlock with single accepts):
    - rows that now fail are skipped when `skip_failing` is set;
    - otherwise the transaction rolls back and the reply lists the problems.
- **Rationale:** FR-005 says the rest proceed only if the operator agrees. One transaction gives all-or-nothing when they did not agree.
- **Audit:**
  - one `join_accepted` per row, with the same context as a single accept plus `"batch": <id>`;
  - one `join_batch_accepted` entry with `requests`, `accepted`, `skipped`.
- **Converge:** after commit, `converge::on_enrolled` runs for each host when `auto_converge` is set. Failures are logged, as today.

## R6. Claim algorithm and races

- **Decision:**
  - After the existing `active` check, a token row with `preapproved = true` locks `join_preapproved_names (jti, inventory_name)` `for update`.
  - It enrols only if all of the following hold:
    - the name is listed and unclaimed;
    - the workspace has no non-revoked host of that name;
    - the flag is on;
    - the key is unknown (already checked earlier).
  - Enrolling inserts the host, inserts or updates the `join_requests` row as `accepted` (with `decided_by` = token creator and `via_preapproval = true`), marks the name claimed, audits `join_preapproved_claimed`, then hands the transaction to `enrol_accepted` for the certificate.
  - In every other case it creates or updates a pending request with `preapproval_miss` set: `not_listed`, `claimed`, `name_taken` or `preapproval_disabled`.
- **Race:** the row lock serialises two claims of one name. The second sees `claimed_at` set and falls back.
- **Retry by the same host:** if the request is already `accepted`, the existing branch re-issues the certificate before the claim branch is reached. That is idempotent.
- **Actor:**
  - The claim is audited with actor `System` and context `{ approved_by: <creator user id>, jti, name, fingerprint, source, profiles, dropped }`.
  - The host shows "pre-approved by <creator display name>", read from the accepted request.

## R7. Lifetime and limits

- **Decision:**
  - Lifetime is given in hours: default 24, range 1–168.
  - At most 5 unexpired, unretired pre-approved tokens per workspace, checked under the existing join advisory lock at mint.
  - 1–100 names, each a valid inventory name, unique in the token, and not already a non-revoked host at creation.
  - Profiles must exist in the workspace.
- **Rationale:** the spec's defaults. A short life limits the window in which a leaked token can claim names.

## R8. Feature flag

- **Decision:** a runtime flag, `KEEL_PREAPPROVED_JOIN` / `--preapproved-join`, default `true`.
  - Off: creation is refused (`preapproved_join_disabled`), and claims fall back with `preapproval_disabled`.
  - Listing and retiring still work.
- **Rationale:** a kill switch for an owner who regrets the trade, without retiring tokens one by one. It follows the global rule that flags are runtime-driven.
