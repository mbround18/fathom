# Feature Specification: Keel automatic runs

**Feature Branch**: `keel-automatic-runs`

**Created**: 2026-12-22

**Status**: Draft

**Input**: The owner, 2026-12-22: automatic runs in three modes. **Dry run** "compiles a list of what
would change in a nice UI in check mode", shows drift and lets the author trigger the full run.
**Auto** runs with "a standing authorization, but if the ansible git changes it pauses". **YOLO**
"once fully signed off will roll out changes when git changes and check things on a schedule".

## User Scenarios & Testing *(mandatory)*

### User Story 1 - See what has drifted, and fix it (Priority: P1)

An operator sets up an automatic run in Dry run mode: which hosts, which profiles, how often. On
each turn Keel checks the hosts without changing them and compiles a report: for each host, the
tasks that would change something. The operator opens the report, sees two drifted hosts, and
chooses **Apply these changes**, which opens the plan they already know for those two hosts.

**Why this priority**: It is the first mode the owner asked for, it changes nothing by itself, and the
other two modes stand on its schedule and its report.

**Independent Test**: Make a Dry run automatic run over two hosts, one of which would change; let its
time come; the report names that host's tasks and shows the other in sync; applying runs on the
drifted host only.

**Acceptance Scenarios**:

1. **Given** a workspace with a synced repository, **When** an operator makes an automatic run,
   **Then** they choose its name, hosts, profiles, mode and schedule, and see when it will next run
   before confirming.
2. **Given** a Dry run whose time has come, **When** it runs, **Then** every host is checked, nothing on
   the hosts changes, and the report lists for each host the tasks that would change.
3. **Given** a report, **When** the operator reads it, **Then** each host is marked in sync, drifted or
   couldn't check (with the reason), and the page says that check mode can't foresee every task.
4. **Given** a drifted report, **When** the operator chooses Apply these changes, **Then** the usual plan
   opens for the drifted hosts, and the usual approval, passkey and signing rules apply.
5. **Given** the repository has changed since the check, **When** they choose Apply these changes,
   **Then** Keel says the report is out of date and offers to check again.
6. **Given** a host that drifted in its latest check, **When** someone opens the host list, **Then** the
   host is marked as drifted and can be filtered for; a later successful full run clears the mark.
7. **Given** a policy that asks for approval of check runs, **When** the automatic run is made, **Then**
   it is signed off once, not on every turn.

---

### User Story 2 - Run on a schedule under a standing sign-off (Priority: P1)

An operator sets an automatic run to Auto. It waits until an approver signs off exactly what it will
do: this commit, these hosts, these steps. From then on it runs for real on its schedule. When
anything in the repository changes, it pauses and says so, until the new version is signed off.

**Why this priority**: This is the unattended run users asked for, with the owner's own safety rule.

**Independent Test**: Sign off an Auto run; let its time come twice, both run without anyone; push a
commit; the next turn doesn't run, and the automatic run shows as paused with the reason.

**Acceptance Scenarios**:

1. **Given** a new Auto run, **When** nobody has signed it off, **Then** it never runs, and it shows whose
   sign-off it is waiting for.
2. **Given** an approver, **When** they open the sign-off, **Then** they see the commit, every host and every
   step it covers, the schedule and when the sign-off expires, and confirm with a passkey.
3. **Given** a signed Auto run, **When** its time comes, **Then** it runs for real without a further approval,
   and the run names the automatic run and who signed it.
4. **Given** a signed Auto run, **When** the repository moves to another commit, **Then** it pauses with the
   reason "the repository changed" and shows both commits.
5. **Given** a signed Auto run, **When** its hosts, their profiles or the inventory change so that it would do
   something other than what was signed, **Then** it pauses with that reason.
6. **Given** a paused Auto run, **When** an approver signs off the new version, **Then** it continues.
7. **Given** a full run that failed, **When** the next turn comes, **Then** it is paused with a link to the
   failed run, until an operator resumes it.

---

### User Story 3 - Roll out every change (YOLO) (Priority: P2)

A small team trusts its repository. An admin signs off a YOLO automatic run. From then on, a new
commit on the bound branch is rolled out to the hosts by itself, and the schedule checks the hosts
in between and fixes the drift it finds.

**Why this priority**: The most power and the most risk; it needs both others to exist.

**Independent Test**: Fully sign off a YOLO run; push a commit; the hosts are run at that commit without
anyone; let its schedule come; the hosts are checked, and only a drifted one is run.

**Acceptance Scenarios**:

1. **Given** a YOLO run, **When** it is saved or signed, **Then** the dialog says plainly that anyone who can
   push to that branch can change those hosts with no further approval.
2. **Given** a YOLO run that needs two sign-offs, **When** one is given, **Then** it still doesn't run and shows
   1 of 2.
3. **Given** a fully signed YOLO run, **When** a new commit is synced, **Then** that commit is rolled out once.
4. **Given** several commits while a rollout is open, **When** it ends, **Then** one rollout of the newest follows.
5. **Given** a fully signed YOLO run, **When** its scheduled time comes, **Then** the hosts are checked and the
   report shows drift; then the drifted hosts, and no others, are run for real, once per check.
6. **Given** a signed-mode workspace and an unsigned commit, **When** the rollout is due, **Then** it waits for the
   normal review: a standing sign-off never replaces it.
7. **Given** someone who isn't an admin of the workspace, **When** they try to sign off a YOLO run, **Then** it is
   refused with that reason.

---

### User Story 4 - Stay in control (Priority: P2)

Someone is in the middle of an incident and wants every automatic run to stop. One switch pauses all
of them in the workspace. For each one, anybody who can see the workspace can see what it did, when
it runs next and why it isn't running.

**Independent Test**: With one automatic run due, pause all; nothing starts; turn it back on; only the
next time counts, missed ones aren't made up.

**Acceptance Scenarios**:

1. **Given** automatic runs of any mode, **When** an operator pauses all, **Then** none starts a run until
   they are turned back on, and runs already going continue.
2. **Given** an automatic run, **When** its mode, hosts, profiles or repository are changed, **Then** its
   sign-offs are void and it must be signed again.
3. **Given** a sign-off whose signer has lost the right to give it, or whose policy now asks for more, or
   which has expired, **When** the next turn comes, **Then** it pauses with that reason.
4. **Given** any of making, changing, signing, pausing, resuming, deleting, starting or skipping, **When** the
   audit is read, **Then** each is there, with who or what did it.
5. **Given** an operator, **When** they choose Run now, **Then** the automatic run takes its turn at once under
   the same rules.

### Edge Cases

- The previous run of the same automatic run is still open, or a host is busy: this turn is skipped and
  recorded. It never queues up behind itself, and never displaces a run a person has waiting.
- A YOLO rollout that finds a host busy isn't lost: it is tried again until it runs or a newer commit takes over.
- Keel was down at the scheduled time: an interval runs once after the start; a time of day more than an hour
  ago is skipped. Missed turns are never made up one by one.
- Clock changes: a time of day is local to its chosen time zone; on a day it doesn't exist it runs at the
  shifted time, and on a day it occurs twice it runs once.
- No host is left that can be run, or the repository can't be planned: the turn is recorded as skipped with
  the reason.
- Deleting the repository's binding deletes its automatic runs; the preview of that deletion says so.
- A check of some profiles only can mark a host as drifted, but can't clear a mark left by a fuller check.
- The report never shows the contents of a change, which can hold secrets: it shows task names and links to
  the run's log.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Operators MUST be able to make, change, pause, resume, delete and run now an automatic run with a
  name, a repository, hosts (all, or chosen), profiles (all, or chosen), a mode and a schedule. Every one of
  these goes through a preview and a confirmation.
- **FR-002**: A schedule MUST be either every N minutes, hours or days (15 minutes at least, 30 days at most),
  or a time of day on chosen weekdays in a named time zone. The next time MUST be shown.
- **FR-003**: Dry run MUST only ever check. It MUST never change a host.
- **FR-004**: Auto MUST run for real only while signed off, and only what was signed: the commit, the inventory
  and the hosts with their steps. Any difference MUST pause it before anything starts.
- **FR-005**: YOLO MUST, only while fully signed off, roll out a commit newer than the last one it rolled out,
  and MUST check on its schedule and then run, once per check, the hosts that check found drifted. A check
  started by hand MUST only report. Signing off MUST NOT itself start a rollout.
- **FR-006**: The number of sign-offs and the rule that the author can't sign MUST come from the workspace's approval
  policies. Auto and YOLO MUST need at least one sign-off, by passkey, even where the policies ask for none.
- **FR-007**: A YOLO sign-off MUST come from a workspace admin or an instance owner or admin; other sign-offs from
  anyone who can approve a run of those hosts.
- **FR-008**: A sign-off MUST expire: 90 days unless a shorter or longer time (1 to 365 days) is chosen.
- **FR-009**: Changing anything but the name or the schedule MUST void every sign-off.
- **FR-010**: Each turn MUST check again that the sign-offs still hold (FR-004, FR-006 to FR-008), and MUST pause with
  the reason when they don't.
- **FR-011**: A sign-off MUST NOT replace the review of unsigned commits in signed mode, nor required commit checks.
- **FR-012**: A full run that fails MUST pause its automatic run. A check that fails MUST NOT; its report says so.
- **FR-013**: A check's report MUST show, for each host, in sync, drifted or couldn't check, and for a drifted host
  the tasks that would change by step. It MUST NOT show the contents of a change.
- **FR-014**: A drifted report MUST offer Apply these changes for the drifted hosts, under the normal rules, and MUST
  refuse when the repository has moved since the check.
- **FR-015**: The host list and a host's page MUST show drift from the host's latest check, and when that was.
- **FR-016**: Operators MUST be able to pause all automatic runs of a workspace at once, and turn them back on.
- **FR-017**: A run started automatically MUST say so wherever runs are shown, and link to its automatic run.
- **FR-018**: Every change, sign-off, automatic pause and start MUST be audited; a run of skipped turns with the same
  reason is audited once.
- **FR-019**: The feature MUST have a switch of its own for the installation, off by default.
- **FR-020**: Every page MUST work at 360 px with no sideways scrolling and by keyboard and screen reader.

### Key Entities

- **Automatic run**: what runs (repository, hosts, profiles), its mode, schedule, state (waiting for sign-off,
  on, paused and why), next time and last result.
- **Sign-off**: who, when, until when, and exactly what it covers.
- **Check report**: for one check, each host's result and the tasks that would change.

## Success Criteria *(mandatory)*

- **SC-001**: An operator goes from nothing to a scheduled dry run in under 2 minutes.
- **SC-002**: From a drifted report, starting the full run on the drifted hosts takes 3 actions at most.
- **SC-003**: In 100% of tested cases, an automatic run whose repository, hosts, steps, policy or signers changed in a way
  its mode doesn't allow starts nothing.
- **SC-004**: A due automatic run starts within 1 minute of its time; a YOLO rollout within 1 minute of the sync.
- **SC-005**: For any automatic run that isn't running, its page says why in one sentence and offers what to do next.

## Assumptions

- YOLO corrects the drift its schedule finds (owner, 2026-12-22). A failed fix pauses it, like any failed run.
- "The author" who triggers the full run is any operator, as for every run today.
- Keel's own sync decides when git has changed; no new webhook is added.

## Out of Scope

- Scheduling the `upgrade` and `clean` jobs or any other single job: spec 068 keeps them manual.
- Staged rollouts (one host first), automatic rollback, and notifications outside Keel.
