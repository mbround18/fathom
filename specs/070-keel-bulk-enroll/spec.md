# Feature Specification: Keel bulk enrolment

**Feature Branch**: `070-keel-bulk-enroll`

**Created**: 2026-11-19

**Status**: Draft

**Input**: Owner request while onboarding a 10-host fleet: every host enrolled with the join
token lands in Hosts → Join requests and has to be accepted and given profiles one at a time.
Decisions confirmed by the owner 2026-11-19: (1) bulk accept of join requests with one passkey
confirmation, profiles prefilled from the repository's group suggestions; (2) pre-approved join
tokens that name the hosts in advance, so a listed host is accepted when it joins, with no
request to review. Specced ahead of 069.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Accept many join requests at once (Priority: P1)

A workspace admin has ten hosts waiting under Join requests. They select them (or "Select all
pending"), choose **Accept selected** and see one preview table: per host, the inventory name,
the key fingerprint, the hostname, OS and architecture the host reported, the profiles it will
get, and any problem. They fix a row or two, untick one they do not recognise, and confirm the
batch with their passkey once. Every accepted host appears in the Hosts list.

**Why this priority**: It is the owner's pain today and keeps a person looking at every host.

**Independent Test**: With five pending requests, bulk-accept four in one confirmation; the four
become hosts with the previewed profiles, the fifth stays pending, and the audit log has four
accepts and one batch entry.

**Acceptance Scenarios**:

1. **Given** pending requests, **When** the admin selects several and chooses Accept selected,
   **Then** the preview lists one row per request and nothing has changed yet.
2. **Given** a request whose inventory name the repository's group mapping suggests profiles for,
   **When** the preview opens, **Then** that row's profiles are the suggestion narrowed to what the
   host allows, and the row says they came from the suggestion.
3. **Given** a request with no suggestion, **When** the preview opens, **Then** its profiles are the
   join token's profiles narrowed to what the host allows (none if the token named none).
4. **Given** the preview, **When** the admin edits a row's name or profiles, **Then** a profile the
   host does not allow cannot be chosen and a name already taken is flagged on that row.
5. **Given** rows with problems (name taken, name repeated in the batch, request no longer
   pending), **When** the admin confirms, **Then** Keel lists the rows it will skip and accepts the
   rest only after the admin agrees to go ahead without them.
6. **Given** the confirm, **When** step-up succeeds, **Then** each accepted host is created as a
   single accept would create it, each accept is audited on its own, and one batch entry records
   who, how many and which.
7. **Given** a user who may view the workspace but not accept a single join request, **When** they
   view Join requests, **Then** they can see requests but not select them for accept.

---

### User Story 2 - Pre-approve the hosts I am about to enrol (Priority: P2)

Before running the enrolment playbook across a fleet, the admin creates a **pre-approved join
token**: a list of inventory names, each with its profiles (prefilled from the repository's
group suggestions), and a short lifetime. Keel warns plainly what this trades away. Each listed
host that joins with the token becomes a host at once, marked "pre-approved by <admin>". When
every name is used, or the token expires or is retired, it stops working.

**Why this priority**: It removes the review step for a planned rollout, at a stated cost, for
admins who choose it.

**Independent Test**: Create a pre-approved token for two names, join two runners with those
names (accepted at once, marked pre-approved) and a third with an unlisted name (lands in Join
requests, flagged), then join a fourth claiming an already-used name (lands in Join requests,
flagged).

**Acceptance Scenarios**:

1. **Given** an admin on Join requests, **When** they choose Create pre-approved token, **Then**
   they enter inventory names (typed or picked from the repository inventory), see each name's
   suggested profiles, choose a lifetime, read the warning, and confirm with step-up; the token is
   shown once.
2. **Given** that warning, **When** it is displayed, **Then** it says that anyone holding the token
   can enrol a machine under a listed name before the real host does, and no one checks the key
   first.
3. **Given** a runner joining with the token under a listed, unused name, **When** it connects,
   **Then** it becomes a host with that name and the listed profiles narrowed to what the host
   allows, the name is marked used, the accept is audited as pre-approved, and the Hosts list shows
   "pre-approved by <admin>".
4. **Given** a runner joining with the token under a name not on the list, or a name already used,
   **When** it connects, **Then** an ordinary pending join request is created, flagged with why it
   was not accepted (not on the list, or name already claimed by a host with fingerprint X).
5. **Given** a pre-approved token, **When** the admin retires it or it expires, **Then** unused names
   can no longer be claimed and later joins with it are refused as with any retired token.
6. **Given** a pre-approved token, **When** the admin opens it, **Then** they see each name with its
   state (waiting, claimed by fingerprint, when) and never the token itself.

---

### User Story 3 - See what a pre-approved token did (Priority: P3)

After the rollout, the admin reviews what happened: which names were claimed, by which key and
from where, and which joins fell back to requests. A host that should not have been accepted can
be revoked as any host is today.

**Why this priority**: It closes the loop on the risk the owner accepted.

**Independent Test**: After User Story 2's test, the token view and audit log show both claims
and both fallbacks with fingerprints and source addresses.

**Acceptance Scenarios**:

1. **Given** a used pre-approved token, **When** the admin opens it, **Then** each claimed name shows
   the fingerprint, source address and time of the claim, and links to the host.
2. **Given** a fallback request, **When** the admin opens Join requests, **Then** the flag explains it
   and links to the token.

---

### Edge Cases

- **Two hosts claim the same listed name at the same moment**: exactly one is accepted; the other
  becomes a flagged pending request.
- **A listed name's profiles exceed what the host allows**: the host gets only the allowed ones; the
  claim is still accepted and the audit entry records what was dropped.
- **A listed name is already a host in the workspace** when the token is created: creation refuses
  that name. If it becomes a host before being claimed, a claim under it falls back to a request.
- **The repository's suggestions change after the token was created**: the token keeps the profiles
  the admin approved; suggestions never assign by themselves.
- **Ordinary and pre-approved tokens together**: the workspace's ordinary join token keeps working
  alongside; a workspace may have at most 5 unexpired pre-approved tokens.
- **A batch accept races a single accept or reject** of the same request: the request is decided
  once; the batch reports it as skipped.
- **Very large batches**: a batch is limited to 100 requests; Select all pending selects the first
  100 and says so.
- **Rotating Keel's join signing key** retires pre-approved tokens with the rest.

## Requirements *(mandatory)*

### Functional Requirements

**Bulk accept**

- **FR-001**: Join requests MUST support selecting several pending requests, and selecting all
  pending (up to 100), for accept.
- **FR-002**: Accept selected MUST show a preview row per request with inventory name, key
  fingerprint, reported hostname, OS and architecture, the profiles to be given and their origin
  (suggestion or token), and any problem.
- **FR-003**: Prefilled profiles MUST be the repository's group suggestion for the name when there
  is one, else the token's profiles, and in every case MUST be narrowed to the profiles the host
  allows. Nothing is assigned without the admin's confirmation.
- **FR-004**: The admin MUST be able to edit each row's name and profiles, and remove rows, before
  confirming; choices outside what the host allows MUST be impossible.
- **FR-005**: Confirm MUST require one step-up for the batch. Rows that fail on confirm (name taken
  or repeated, request no longer pending) MUST be listed, and the rest accepted only after the
  admin agrees.
- **FR-006**: Each accepted request MUST create its host exactly as a single accept does and be
  audited individually; the batch MUST add one audit entry naming every request in it.
- **FR-007**: Bulk accept MUST be available to exactly the roles that may accept a single request.

**Pre-approved tokens**

- **FR-008**: An admin MUST be able to create a pre-approved join token with 1 to 100 inventory
  names, each with its profiles (prefilled from suggestions), and a lifetime of at most 7 days
  (default 24 hours), with step-up. The token is shown once.
- **FR-009**: Creation MUST show the risk warning of User Story 2 scenario 2 and refuse names that
  are already hosts, repeated, or invalid inventory names.
- **FR-010**: A runner joining with an unexpired, unretired pre-approved token under a listed,
  unclaimed name MUST be accepted immediately with that name and the listed profiles narrowed to
  what the host allows, and the name MUST be marked claimed. Each name can be claimed once.
- **FR-011**: Any other join with the token (unlisted name, claimed name, name now a host) MUST
  create an ordinary pending join request flagged with the reason.
- **FR-012**: Every pre-approved accept MUST be audited with the token, the name, the fingerprint,
  the source address and any profiles dropped. The host MUST show "pre-approved by <creator>".
- **FR-013**: Admins MUST be able to view each pre-approved token's names and their claim state,
  and retire the token with step-up; retiring stops further claims and is audited.
- **FR-014**: A workspace MUST have at most 5 unexpired pre-approved tokens; its ordinary join
  token MUST keep working unchanged.
- **FR-015**: Pre-approved tokens MUST otherwise behave as join tokens do today: signed by Keel's
  join signing key, pinned to Keel's host CA, refused when expired or retired, and retired when
  the signing key is rotated.

### Key Entities

- **Join request**: as today, plus a flag and reason when it fell back from a pre-approved token.
- **Pre-approved join token**: a join token with a lifetime, a creator and a list of names.
- **Pre-approved name**: an inventory name on a pre-approved token, its approved profiles, and its
  claim (host, fingerprint, source address, time) once used.
- **Batch accept**: an audited record of one admin confirming several accepts at once.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: An admin accepts 10 pending hosts with suggested profiles in under 2 minutes with one
  passkey prompt, versus 10 prompts today.
- **SC-002**: With a pre-approved token, a 10-host enrolment run finishes with all listed hosts
  enrolled and no join request left to review.
- **SC-003**: No host ever receives a profile it does not allow, by either path, verified by tests
  for each path.
- **SC-004**: Every host accepted through either path can be traced in the audit log to the admin
  who approved it and, for pre-approved hosts, to the key and address that claimed the name.
- **SC-005**: A claim under an unlisted or already-claimed name never creates a host.

## Assumptions

- In bulk accept, "admin" means whoever may accept a single join request today (a workspace
  operator or above). Creating or retiring a pre-approved token takes the stricter role that may
  issue a join token today (workspace admin or owner).
- Each listed name is claimed at most once, and every pre-approved token has an expiry (confirmed
  by the owner 2026-11-19); there is no "any name, N uses" token.
- The repository's group suggestions are the converge suggestions from 068; when converge is off
  there are no suggestions and the token's profiles are used.
- The enrolment playbook needs no change for pre-approved tokens: it already passes a join token
  and the host's inventory name.
- Rejecting in bulk is out of scope; reject stays per request.
- Brochure screenshots are deferred until the owner says all screens are ready.
- Database changes are additive only.
