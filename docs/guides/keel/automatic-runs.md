# Automatic runs

An automatic run lets Keel run profiles on your hosts by itself. You choose the hosts, the profiles,
a schedule and how far it may go. This guide covers the three modes, reading a drift report, signing
off, and what makes an automatic run stop.

Automatic runs are off until whoever runs Keel starts it with `KEEL_AUTOMATIC_RUNS=true`.
`KEEL_CONVERGE=true` is needed as well.

## The three modes

| Mode | On its schedule | When the repository gets a new commit | Sign-off |
|---|---|---|---|
| **Dry run** | Checks the hosts and reports what would change | Nothing; the next check uses it | Usually none; only if an approval policy covers checks |
| **Auto** | Runs for real | Pauses until someone signs off again | What the approval policy asks for, at least one |
| **YOLO** | Checks the hosts, then runs the ones that drifted | Rolls the commit out right away | As Auto, and each by a workspace admin |

Start with **Dry run**. It never changes a host, so it is a safe way to see what the other two would
do.

In **YOLO**, anyone who can push to the branch can change the hosts, and nobody looks first. When
a scheduled check finds drift, a real run follows within a minute, only on the hosts that drifted. So a
change someone made by hand is undone. A check you start with **Check now** only reports.

If a task reports a change on every run, even when nothing is different, each scheduled check counts as
drift and each is followed by a run. Give such a task a `changed_when`, or use a longer schedule.

## Create one

1. Open **Automatic runs** and create one. You need to be able to start runs in the workspace.
2. Choose the repository, the hosts, the profiles and the mode.
3. Set the schedule: every so many minutes, hours or days, or at a time on chosen weekdays. A
   weekday time follows its time zone, also when the clocks change.
4. Read the plan, then confirm.

If it needs no sign-off, it starts with its next turn. Otherwise nothing runs until it is signed off.

## Read a drift report

A host has **drifted** when a check finds something that a real run would change. Each check gives a
report with every host in one of three groups:

- **Drifted**, with the tasks that would change something. The report names the tasks only; open the
  run for the details.
- **In sync**: a real run would change nothing.
- **Couldn't check**: the check could not finish there, so it says nothing about drift. The report names
  the step that failed.

**Hosts** marks the hosts that have drifted. The mark goes when a full run succeeds on the host, or
when a check of all its profiles finds nothing to change.

To make the changes, choose **Apply these changes** on the report. Keel shows the plan for a real
run and starts it once you confirm, with the usual approval. If the repository has a newer commit
than the report, check again first.

## Sign one off

A sign-off is approval in advance: runs it covers start without asking anyone. Open the automatic
run, read what it covers, sign it off and confirm with your passkey.

- For **Auto**, you need to be able to approve runs. The sign-off covers one commit and one plan.
- For **YOLO**, you need to be a workspace admin. The sign-off covers every later commit.
- If the approval policy has four-eyes, whoever last changed the automatic run can't sign it.
- A sign-off lasts 90 days unless you chose otherwise, up to 365. Sign again before then to renew it.
- It stops counting as soon as the person who gave it loses the role it needs.

Changing the hosts, profiles, mode, repository or how long sign-offs last clears the sign-offs. A new
name or schedule keeps them.

Sign-offs replace the approval, not the other checks. In [signed mode](reviews.md) a commit without a
trusted signature still waits for review, and hosts still refuse unsigned work.

## When it pauses

A paused automatic run starts nothing, and its page says why:

| Why | What to do |
|---|---|
| Someone paused it | **Resume** |
| The repository has a new commit (Auto) | Look at the new plan and sign off again |
| The hosts, their profiles or the inventory changed (Auto) | Look at the new plan and sign off again |
| A sign-off expired, or its signer lost the role | Have someone who may sign it off |
| The approval policy asks for more sign-offs | Get the missing ones |
| Its last real run failed, was cancelled or was denied | Open that run, fix the cause, then **Resume** |

Resuming does not repeat a run that failed. In YOLO, a commit that arrived during the pause rolls out
as soon as you resume.

**Pause all** stops every automatic run in the workspace at once. Runs that have started go on; cancel
those on their own page.

## Turns it skips

An automatic run never takes a host away from a run that is under way. It skips the turn, and the
history on its page says so. It also skips when automatic runs are paused for the workspace, and when
a weekday time is more than an hour late, for example because Keel was down. YOLO keeps trying to
roll out a commit until the hosts are free.

To take a turn at once, choose **Run now** for Auto, or **Check now** for the other two.

## Audit

[The audit log](audit.md) records each creation, change, sign-off, pause, resume, start and skipped
turn. A run that was started automatically names the automatic run and who signed it off.
