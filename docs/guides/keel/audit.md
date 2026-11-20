# The audit log

Keel records who did what, and when: every change, every approval, and every attempt it refused,
with the reason. **Administration → Audit** shows that record as plain sentences, newest first.

## Read the log

Open **Administration → Audit**. Each entry is one line:

- **When**, as "5 minutes ago". Hover over it for the exact time.
- **Who**: a person by name, a host, a receiver, or **Keel** for what Keel does on its own, such
  as expiring an approval or enrolling a host with a pre-approved token.
- **What** they did, and what it touched. A host, run or binding that still exists is a link to
  it; one that has since been removed is named but not linked.

An entry marked **refused** is an attempt Keel turned down. It says what was attempted and why, for
example "Ada was refused preview host revoke (no grant)".

The log lists 50 entries at a time. Choose **Show older** for the next 50. When the list ends with
**That is the whole log.**, there is nothing older.

## Who can read it

- Anyone with a role in a workspace can read that workspace's log.
- Instance owners and admins can also read every workspace's log at once, together with the
  entries that belong to no workspace: sign-ins, people, teams and Keel's settings.
- An API token reads only its own workspace's log.

Reading a log you have no access to is itself refused, and the refusal is recorded.

## Narrow the log

- **Workspace**: the log follows the workspace picker at the top of the page. Owners and admins
  can choose **All workspaces** beside it; each entry then names its workspace.
- **Kind**: choose one kind of entry, such as **join batch accepted** or **run approved**, to see
  only those. **All kinds** shows everything again.

Both choices stay in the address, so you can bookmark or share a view of the log.

## Bulk enrolment entries

Accepting several join requests at once, and pre-approved tokens, each leave their own entry:

- "accepted 3 join requests at once, skipping 1": a batch accept, with how many requests it
  skipped because they were no longer pending.
- "issued a pre-approved token for 5 hosts" and "retired a pre-approved token with 2 names
  unclaimed".
- "Keel enrolled web-1 with a pre-approved token, approved by Grace": a host that enrolled with a
  pre-approved token. Keel did the enrolment; the person who issued the token approved it.

See [Hosts and enrolment](hosts.md) for how these work.

## What the log keeps

Entries are never edited or deleted, and each is chained to the one before it, so a change to an
old entry would show. Entries never hold secrets: tokens, keys and passwords are left out.
