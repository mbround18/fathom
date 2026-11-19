# Feature Specification: Keel linked sign-in identities

**Feature Branch**: `069-keel-linked-identities`

**Created**: 2026-11-18

**Status**: Draft

**Input**: User description: "Can we merge the users? And give the user facets about how they sign in on the profile." Today
every sign-in identity (a provider plus that provider's account id) is its own Keel user. The
owner signed in through two providers and now appears twice on the People page: once with a
role set in Keel, once with a role from the identity provider. Decisions confirmed by the owner
2026-11-18: (1) people link sign-in methods themselves, and an owner can merge two existing
users; never link automatically by email; (2) with an identity-provider role mapping, the role
is still recomputed at each sign-in through that provider, and other providers leave it alone.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - See how I sign in (Priority: P1)

A signed-in person opens their account and sees a **Sign-in methods** section. It lists each
way they can sign in to Keel: the provider (GitHub, Discord or the organisation's identity
provider), the account name and email that provider reported, when it was linked and when it
was last used. Their passkeys remain listed on the account as before.

**Why this priority**: It answers "how do I get in?" and is the base the other stories build
on. Every existing user has exactly one method, so it ships safely on its own.

**Independent Test**: Sign in through one provider, open the account page, and see one method
with that provider's account name, its link time and a last-used time of the current sign-in.

**Acceptance Scenarios**:

1. **Given** a user who signed in with GitHub, **When** they open their account, **Then** Sign-in
   methods shows one row: GitHub, the GitHub login and email, linked at the user's first sign-in,
   last used now.
2. **Given** a user whose role comes from the identity provider, **When** they open their
   account, **Then** that method's row says the role is set by the identity provider.
3. **Given** a user with one method, **When** they look at it, **Then** it cannot be removed and
   says why (it is their only way in).

---

### User Story 2 - Merge two users who are the same person (Priority: P1)

An owner sees the same person listed twice on the People page and merges them. They pick the
user to keep and the user to merge into it, see a preview of exactly what moves, and confirm
with their passkey. Afterwards the People page lists one person who can sign in through both
providers.

**Why this priority**: This is the owner's problem today (two "mbround18" rows). Linking alone
cannot fix it, because both identities already belong to users.

**Independent Test**: Create two users through two providers, merge one into the other, then
sign in through each provider and land as the kept user with both users' teams and passkeys.

**Acceptance Scenarios**:

1. **Given** two active users A and B, **When** an owner chooses Merge on B and picks A to keep,
   **Then** the preview lists B's sign-in methods, passkeys, team memberships, API tokens and the
   resulting instance role, and nothing has changed yet.
2. **Given** that preview, **When** the owner confirms with step-up, **Then** B's sign-in methods,
   passkeys, team memberships and API tokens belong to A, A's instance role is the higher of the
   two, B is shown as merged into A (not deleted), every session B had ends, and one audit entry
   records the merge with both users and what moved.
3. **Given** the merge is done, **When** the person signs in through the provider that used to
   belong to B, **Then** they are signed in as A.
4. **Given** a past run, review or audit entry made by B, **When** anyone opens it, **Then** it
   still shows B's name and notes that B was merged into A.
5. **Given** A and B are both on the same team, **When** they are merged, **Then** A is on that
   team once.
6. **Given** an admin who is not an owner, **When** they open the People page, **Then** they see no
   Merge action; a direct attempt is refused and audited.

---

### User Story 3 - Add a sign-in method to my account (Priority: P2)

A signed-in person adds another provider to their own account. They choose **Add a sign-in
method**, confirm with their passkey, pick a provider and complete that provider's sign-in.
The new method appears in their list, and signing in through it later lands them in the same
account.

**Why this priority**: It stops new duplicates from appearing, without an owner having to step
in each time.

**Independent Test**: Signed in through provider X with a passkey, add provider Y, sign out, sign
in through Y and land as the same user.

**Acceptance Scenarios**:

1. **Given** a signed-in user with a passkey, **When** they choose Add a sign-in method, **Then**
   Keel asks for step-up before sending them to any provider.
2. **Given** step-up done, **When** they complete provider Y's sign-in with an account Keel has
   never seen, **Then** that identity is linked to them, the link is audited, and they return to
   their account page with the new method listed.
3. **Given** provider Y's account already belongs to another Keel user, **When** they complete its
   sign-in, **Then** nothing is linked, and Keel explains that the account belongs to another user
   and an owner can merge the two.
4. **Given** the link flow was started, **When** the person abandons it or comes back after it
   expired, **Then** nothing is linked and they are still signed in as before.
5. **Given** a user without a passkey, **When** they choose Add a sign-in method, **Then** Keel
   tells them to add a passkey first.

---

### User Story 4 - Remove a sign-in method (Priority: P3)

A person removes a provider they no longer use. They confirm with their passkey and the method
disappears; signing in through that provider afterwards creates no access to their account.

**Why this priority**: It completes the lifecycle but is rarely needed.

**Independent Test**: With two methods, remove one; sign in through the removed provider and do
not land in the account.

**Acceptance Scenarios**:

1. **Given** a user with two methods, **When** they remove one with step-up, **Then** it is gone,
   the removal is audited, and their other sessions that came from that method end.
2. **Given** a removed method, **When** someone signs in through that provider account again,
   **Then** they are treated as a new person, under the usual rules for new sign-ins.

---

### Edge Cases

- **Last owner**: a merge that would leave no active owner is refused (merging away the only
  owner into a non-owner gives the kept user owner, so it is allowed; the refusal is only for a
  result with zero active owners).
- **Merging into a removed user**: the kept user must be active; the merged-away user may be
  active or removed.
- **Self-merge or a user already merged**: refused.
- **Identity-provider roles after a merge**: the kept user's role is recomputed at their next
  sign-in through the identity provider, which may lower the role the merge gave them; that
  change is audited as it is today. The last active owner is still never demoted.
- **A merge while the merged-away user is mid-request**: their sessions end; their in-flight
  request is refused at its next check, as with any session revoked today.
- **Same provider twice**: a person may link two accounts from the same provider (for example
  two GitHub logins); each is its own method.
- **The provider changes the reported name or email**: the method's row shows what the provider
  reported at its most recent use; it never changes which user the identity belongs to.
- **Matching emails**: two users with the same email are never linked or merged automatically,
  and Keel does not suggest a merge from email alone.

## Requirements *(mandatory)*

### Functional Requirements

**Sign-in methods**

- **FR-001**: A Keel user MUST be able to have one or more sign-in methods. A sign-in method is
  one account at one provider, and it belongs to exactly one user.
- **FR-002**: Signing in through a method MUST sign the person in as the user it belongs to. A
  sign-in through an account no user has MUST create a new user, as today.
- **FR-003**: Every existing user MUST start with exactly the one method they have today, with
  nothing to do for the person or an operator, and no existing sign-in may change which user it
  reaches.
- **FR-004**: The account area MUST show a Sign-in methods section listing each method: the
  provider, the account name and email the provider last reported, linked at, and last used.
- **FR-005**: A method whose provider sets the user's role MUST say so.
- **FR-006**: Keel MUST never link accounts or merge users because their emails match.

**Linking (self-service)**

- **FR-007**: A signed-in user MUST be able to add a method, with step-up first.
- **FR-008**: The provider flow started for linking MUST only ever attach to the user who started
  it, expire after 10 minutes, and be usable once.
- **FR-009**: Linking an account that already belongs to another user MUST be refused with a
  message pointing to an owner merge; nothing changes for either user.
- **FR-010**: Linking and refused linking attempts MUST be audited with the provider and account
  name, never with provider tokens.

**Removing**

- **FR-011**: A user MUST be able to remove a method only when at least one other method remains,
  with step-up. It MUST be audited, and sessions that started through that method MUST end.

**Merging (owner only)**

- **FR-012**: Only an owner MUST be able to merge two users, through Preview then Confirm with
  step-up. The preview MUST list exactly what will move and the resulting instance role, and
  confirm MUST refuse if anything changed since the preview.
- **FR-013**: A merge MUST move the merged-away user's methods, passkeys, team memberships (no
  duplicates) and API tokens to the kept user. Workspace access follows from team membership.
- **FR-014**: The kept user's instance role MUST become the higher of the two users' roles.
- **FR-015**: The merged-away user MUST stay on record, marked as merged into the kept user, able
  to do nothing, and every session they had MUST end. History attributed to them MUST still name
  them and show where they were merged to.
- **FR-016**: A merge MUST be refused when it would leave no active owner, when both are the same
  user, when the kept user is not active, or when the merged-away user was already merged.
- **FR-017**: A merge MUST be one audited change: both users, what moved and the role before and
  after, all or nothing.
- **FR-018**: The People page MUST offer Merge only to owners.

**Roles**

- **FR-019**: With an identity-provider role mapping, signing in through that provider MUST
  recompute the instance role as today. Signing in through any other method MUST leave the role
  unchanged. The People page MUST keep showing that the role comes from the identity provider
  for any user with such a method.
- **FR-020**: The last active owner MUST never be demoted or merged away.

### Key Entities

- **User**: a person in Keel, with a display name, email, instance role and status. Status now
  includes "merged into" another user.
- **Sign-in method**: one account at one provider, belonging to one user, with the account name
  and email last reported, linked at and last used.
- **Link attempt**: a short-lived, one-use record that ties a provider sign-in started for
  linking to the user who started it.
- **Merge**: an audited change recording the kept user, the merged-away user and what moved.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: After the owner merges their two "mbround18" users, the People page lists them once,
  and they reach the same account through both providers.
- **SC-002**: Every user that exists before the upgrade signs in exactly as before, reaching the
  same account with the same role, with no action from anyone.
- **SC-003**: A person can add a second sign-in method in under a minute, including step-up and
  the provider's sign-in.
- **SC-004**: No sequence of sign-ins, links or abandoned link attempts attaches an account to a
  user other than the one who started the link, verified by tests that try each refusal path.
- **SC-005**: Every link, refused link, removal and merge appears in the audit log.

## Assumptions

- Step-up uses the existing passkey verification, so adding or removing a method needs a passkey;
  a merge needs the owner's passkey.
- Display name and email on the user stay as they are; a merge keeps the kept user's.
- Teams and grants are Keel-local today (no identity-provider-managed teams), so moving team
  memberships is a plain move.
- Undoing a merge is out of scope; the preview and the audit entry are the safeguard.
- The People page's existing role controls and removal stay as they are.
- Brochure screenshots are deferred until the owner says all screens are ready.
- Database changes are additive only, as in every Keel migration.
