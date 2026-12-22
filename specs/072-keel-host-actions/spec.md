# Feature Specification: Keel host actions

**Feature Branch**: `072-keel-host-actions`

**Created**: 2026-12-22

**Status**: Draft

**Input**: User feedback on the deployed Keel: "theres no easy way for me to run a profile on a
host or a simple upgrade or sync or scheduled automatic sync". Scope confirmed by the owner
2026-12-22: plainly named actions to run a host's profiles and to upgrade it, a choice of
profiles and of hosts, and "Sync now" where people start runs. Schedules are a later decision.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Run a profile on a host (Priority: P1)

An operator opens a host, or ticks a few hosts in the list, and sees **Run profiles**. It opens
the plan Keel already makes: which jobs would run on which host. They untick the profiles they
don't want this time, the plan follows, and they confirm as they do today.

**Why this priority**: The function exists under a name the user did not recognise ("Converge"),
and it always runs every profile. This is the first thing they asked for.

**Independent Test**: On a host with two profiles, open Run profiles, keep one, confirm; only that
profile's jobs run, on that host only.

**Acceptance Scenarios**:

1. **Given** a host with profiles, **When** an operator opens it, **Then** a Run profiles action is
   there, with the last time its profiles were run.
2. **Given** several hosts ticked in the list, **When** the operator chooses Run profiles, **Then**
   one plan covers them all and offers every profile any of them has, all ticked.
3. **Given** the plan, **When** the operator unticks a profile, **Then** the plan is worked out again
   for the profiles left, and a plan for an earlier choice can't be confirmed.
4. **Given** a selection where one host has none of the chosen profiles, **When** the plan is shown,
   **Then** that host is listed as left out, with that reason, and the others still run.
5. **Given** one profile left ticked, **When** the operator tries to untick it, **Then** it stays
   ticked: a plan always has at least one profile.
6. **Given** a run made with a choice of profiles, **When** its failed steps are retried, **Then** the
   retry covers the same choice and not the host's other profiles.
7. **Given** a run made with a choice, **When** someone reads its audit entry or its approval
   request, **Then** the chosen profiles are named.

---

### User Story 2 - Upgrade a host (Priority: P1)

An operator wants to patch one machine, or a few. On the host, or on the selection, they choose
**Upgrade**. Keel opens the workspace's upgrade job with those hosts already chosen; the operator
may switch to a check first, reviews, and starts it.

**Why this priority**: It is the second thing the user asked for, and today the upgrade job can only
be started for the whole fleet.

**Independent Test**: With an upgrade job covering three hosts, choose Upgrade on one; the review
names one host and the run reaches only it.

**Acceptance Scenarios**:

1. **Given** a repository with an `upgrade` job, **When** an operator opens a host the job covers,
   **Then** an Upgrade action is there and opens that job for that host only.
2. **Given** several hosts ticked, **When** the operator chooses Upgrade, **Then** the ticked hosts
   the job covers are chosen, and any it doesn't cover are named as left out.
3. **Given** a repository with no `upgrade` job, or a blocked one, **When** a host is opened, **Then**
   no Upgrade action is shown there; the guide says how to add the job.
4. **Given** any job a person starts by hand, **When** the start dialog opens from the jobs list,
   **Then** it offers all hosts the job covers (the default) or a choice of them.
5. **Given** "choose hosts" with none chosen, **When** the operator tries to review, **Then** the
   dialog asks for at least one host and starts nothing.
6. **Given** a run limited to several hosts, **When** Keel decides whether it needs approval, **Then**
   it needs the strictest approval any one of those hosts, or the job's own limit, would need.

---

### User Story 3 - Get the latest repository first (Priority: P2)

Before running anything, an operator checks that Keel has their latest commit. Where runs are
started they see when the repository was last synced, and **Sync now**.

**Why this priority**: Without it people run an old commit, or leave for another page to sync.

**Independent Test**: Push a commit, press Sync now on the Hosts page; the time and the commit
change without leaving the page.

**Acceptance Scenarios**:

1. **Given** a synced repository, **When** an operator is on the Hosts page or the jobs list, **Then**
   they see how long ago it was synced, the commit, and Sync now.
2. **Given** Sync now was pressed, **When** the sync is under way, **Then** the control says so and
   can't be pressed again; when it ends, the time and commit are the new ones.
3. **Given** a sync that failed, **When** it is shown, **Then** the reason is there in words, with the
   last good sync's time.
4. **Given** a person who may view but not operate, **When** they look, **Then** they see the time and
   the commit but no Sync now.

### Edge Cases

- A host's profiles change between the plan and the confirm: the plan is worked out again before
  anything starts, as today.
- A chosen profile is removed from the repository or from the host before the confirm: it is
  dropped from the plan; if nothing is left, nothing starts and the reason is given.
- Quick ticking: only the answer to the latest choice is ever shown as confirmable.
- Every host the job covers is chosen one by one: this is the same as "all hosts the job covers".
- More hosts are chosen than one run can name: the dialog says so before review and starts nothing.
- A chosen host is revoked before the start: it is left out; if none remain, nothing starts.
- No repository is connected yet: no sync line, no Upgrade; the existing set-up guidance shows.
- On a phone (360 px) all three actions are reachable without sideways scrolling.

## Requirements *(mandatory)*

### Functional Requirements

**Run profiles**

- **FR-001**: The action that runs a host's assigned profiles MUST be called "Run profiles" on a host,
  on a selection of hosts, and in the dialog it opens.
- **FR-002**: The dialog MUST say under which name the result is listed in Runs ("converge").
- **FR-003**: The dialog MUST offer the profiles the selected hosts have, all chosen at first, and let
  the operator narrow them to one or several.
- **FR-004**: A choice MUST only narrow. It MUST NOT run a profile on a host that isn't assigned it,
  and naming none MUST be refused.
- **FR-005**: The plan MUST be worked out again on every change of choice, and only the plan for the
  current choice may be confirmed.
- **FR-006**: Hosts left with nothing to run by the choice MUST be listed with that reason.
- **FR-007**: The choice MUST be kept with the run, used by its retry, and named in its audit entry and
  in what the approver and the passkey prompt show.
- **FR-008**: Runs started without a choice (enrolment, other clients) MUST behave as before.

**Upgrade and choosing hosts**

- **FR-009**: When the workspace's repository has a startable job named `upgrade`, a host the job covers,
  and a selection with at least one such host, MUST offer Upgrade to operators.
- **FR-010**: Upgrade MUST open the normal start dialog for that job with exactly those hosts chosen,
  and MUST name selected hosts it leaves out.
- **FR-011**: The start dialog for any job MUST offer "all hosts the job covers" (default) or chosen hosts,
  listing only hosts the job covers.
- **FR-012**: The review MUST state which hosts the run reaches before anything starts.
- **FR-013**: The dialog MUST refuse an empty choice, and one too long for a single run, with a reason.
- **FR-014**: Limiting a run to hosts MUST NOT loosen its approval: the strictest terms among the
  limit as a whole, each host or group it names, and the job's own limit apply.

**Sync**

- **FR-015**: The Hosts page and the jobs list MUST show when the repository was last synced and the
  commit, and offer Sync now to operators.
- **FR-016**: The line MUST show a sync under way, and a failed one with its reason.

**Unchanged rules**

- **FR-017**: Preview, confirm, passkey, approval, signed-mode and role rules MUST stay as they are for
  every action here. No action starts anything without the existing review.

### Key Entities

- **Profile choice**: the profiles an operator kept for one run; absent means all. Belongs to the
  run and its retries, never to the host.
- **Host choice**: the hosts one job run is limited to; absent means all the job covers.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: From an open host, an operator reaches the review of one profile's run in at most three
  clicks, and of an upgrade in at most two.
- **SC-002**: A run with a choice of profiles or hosts reaches no profile and no host outside it, in
  100% of the tested cases, retries included.
- **SC-003**: No tested choice of hosts gets easier approval than its strictest single host.
- **SC-004**: An operator can sync and see the new commit without leaving the page they start runs on.
- **SC-005**: Every action works at 360 px width and by keyboard.

## Assumptions

- "Upgrade" means the repository's own job of that name. Keel doesn't invent one: what an upgrade
  does stays in the owner's repository.
- "Converge" stays as the name of the record (run kind, run page, enrolment options), so old runs
  and links read the same.
- The existing server switch for converge governs Run profiles; no new switch is needed.
- The host's profiles stay as assigned; choosing fewer for a run doesn't change them.

## Out of Scope

- **Schedules** (automatic sync, converge or upgrade at a set time). An unattended run has nobody to
  confirm it, so the owner first has to decide who approves it, what it may do in signed mode, and
  whether the upgrade and clean jobs, manual-only by spec 068, may ever run unattended.
- Choosing hosts by group or pattern in the dialog.
