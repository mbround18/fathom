# Quickstart: validating Keel bulk enrolment

## Prerequisites

- The dev stack is up (`make keel-dev` or the kind `fathom-dev` cluster).
- A workspace whose binding's manifest has a `groups:` mapping, with converge on
  (`KEEL_CONVERGE=true`).
- `keel-runner` built locally. Run several runners with distinct keys
  (`KEEL_RUNNER_STATE_DIR=/tmp/r1 …`).

## Targeted checks (what agents run)

```sh
CARGO_BUILD_JOBS=4 cargo test -p keel-core join converge::profiles_for_new_host
CARGO_BUILD_JOBS=4 cargo test -p keel-protocol
CARGO_BUILD_JOBS=4 cargo test -p keel-exec join_token
CARGO_BUILD_JOBS=4 cargo test -p keel-server --test join_batch --test join_preapproved --test join
pnpm --filter keel-web test -- join
pnpm --filter keel-web exec playwright test tests/e2e/s070
```

## Scenario 1: bulk accept (US1)

1. Join five runners with the ordinary token. Five pending requests appear.
2. Select four and choose **Accept selected**. Rows whose names are in a group show profiles
   marked "from groups"; the rest show "from token". A profile outside a host's
   `allowed_profiles` cannot be ticked.
3. Rename one row to an existing host's name. The row shows **name taken**.
4. Confirm. Keel lists the problem row; choose **Accept the other 3** and complete one passkey
   prompt.
5. **Expect:**
   - three hosts with the previewed profiles;
   - two requests still pending;
   - the audit log has three `join_accepted` entries and one `join_batch_accepted`, each with the
     same batch id.

## Scenario 2: pre-approved token (US2)

1. Join requests → **Create pre-approved token**. Enter `web-1` and `web-2`; profiles prefill
   from groups. Keep 24 hours, read the warning, and confirm with your passkey. Copy the token,
   which is shown once.
2. Run runners as `web-1` and `web-2` with that token. Each is enrolled on its first attempt, and
   Hosts shows "pre-approved by <you>".
3. Run a runner as `db-9` with the token. It lands in Join requests flagged **not on the list**.
4. Run another new key as `web-1`. It lands flagged **already claimed by SHA256:…**.
5. Retire the token. Another join with it is refused (`token_retired`).

## Scenario 3: review (US3)

- Open the token. `web-1` and `web-2` show fingerprint, source address, time, and a host link.
- The fallback badges on `db-9` and the second `web-1` link to the token.
- Audit has `join_preapproved_claimed` ×2, carrying `approved_by`.

## Edge checks

- **Concurrent claim:** the DB test `two_claims_one_name` runs two transactions; exactly one
  host exists afterwards.
- **Ceiling:** a listed profile that the host doesn't allow is dropped, and `dropped` is in the
  audit entry.
- **Rotations:** rotating the ordinary token leaves pre-approved tokens active. Rotating the join
  signing key retires both kinds.
- **Kill switch:** with `KEEL_PREAPPROVED_JOIN=false`, creation is refused and claims fall back
  with `preapproval_disabled`.
