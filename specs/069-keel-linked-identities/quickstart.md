# Quickstart: validating linked identities (spec 069)

## Targeted tests (agents and while iterating)

```sh
CARGO_BUILD_JOBS=4 cargo test -p keel-core identity_merge
CARGO_BUILD_JOBS=4 cargo test -p keel-protocol
CARGO_BUILD_JOBS=4 cargo test -p keel-server --test identities --test user_merge --test signin
pnpm --filter @companion/keel-web test -- identities
pnpm --filter @companion/keel-web exec playwright test --project s069
```

The DB tests use the throwaway PostgreSQL that the existing keel-server tests start. The full gate (`scripts/ci.sh`) runs once, from the main session, after the batch is merged.

## Scenarios

1. **Backfill (SC-002)**:
   - Load a database with users from three providers, one of them disabled, and apply 0023.
   - Every user has exactly one live identity with their `issuer/subject`.
   - Signing in through each one reaches the same user id with the same role.
2. **US1**:
   - Sign in through GitHub and open **Account → Sign-in methods**.
   - It shows one row: GitHub, the login, the email, linked at the first sign-in, last used now, and "This is your only way in" instead of Remove.
3. **US2**:
   - Users A (GitHub, admin) and B (OIDC, owner), with a team in common and one team each, a passkey named "laptop" on each, and a token on B.
   - As an owner, open People → B → **Merge** → keep A.
   - The preview lists:
     - B's OIDC method;
     - B's passkey renamed "laptop (B)";
     - one team added and one already shared;
     - one token;
     - the role, admin → owner.
   - Confirm with your passkey. Then:
     - People lists A once, with chips for GitHub and OIDC;
     - B is under **Merged**;
     - B's sessions are gone;
     - signing in through B's OIDC account lands as A;
     - an audit entry from before the merge reads "B (merged into A)".
4. **US2 refusals**:
   - An admin who is not an owner sees no Merge, and a direct `PreviewUserMerge` is refused (`owner_only`) and audited.
   - Merging A into itself is refused (`self_merge`); so is merging into a removed user (`keep_not_active`) and merging an already-merged user (`already_merged`).
   - Changing B's teams between preview and confirm gets `changed_since_preview`.
5. **US3**:
   - Signed in through GitHub with a passkey, choose **Add a sign-in method → Discord** and step up. You are sent to Discord.
   - Complete it, and you return to Sign-in methods with "Discord account … added".
   - Sign out, sign in through Discord, and you are the same user.
6. **US3 refusals (SC-004)**:
   - A Discord account that already belongs to C is refused with `belongs_to_other_user`; nothing changes for either user.
   - Reusing the ticket URL, using it after 10 minutes, or using it from another session, as another user, or signed out each give `invalid`/`expired`, and nothing is linked.
   - A user without a passkey is told to add one first.
   - `KEEL_IDENTITY_LINKING=false` gives `link_disabled`.
7. **US4**:
   - With two methods, remove Discord with step-up.
   - A second browser signed in through Discord is signed out.
   - Signing in through that Discord account again creates a new user.
   - The last method can't be removed.
8. **Roles (FR-019)**:
   - With an OIDC role mapping, sign in through the linked GitHub method: the role is unchanged.
   - Sign in through OIDC: the role is recomputed, and the last owner is never demoted.
   - With `required: true`, a GitHub sign-in is still refused, and linking GitHub is refused with `mapping_required`.
