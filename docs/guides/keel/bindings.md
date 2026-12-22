# Bindings and credentials

A binding ties one branch of a repository to a project in a workspace. When the branch moves, Keel
fetches it and starts runs for the jobs whose files changed. Keel reads a private repository with a
credential you add first. This guide covers credentials, including what **Preview credential**
does, and binding a branch.

Everything on the Bindings page needs the Workspace admin role, except reading it and **Sync now**,
which an Operator can use.

## Credentials

A credential is a secret a binding uses to fetch the repository or to run its jobs. Keel stores
the value sealed, never shows it again, and lists only its fingerprint: a short code made from the
value, so you can tell two credentials apart without seeing them.

| Kind | Used for |
|---|---|
| **Git HTTPS token** | Fetching a repository over HTTPS |
| **Git SSH key** | Fetching a repository over SSH |
| **Vault password** | Ansible Vault, for jobs that use it |
| **Environment** | Environment variables for a job |
| **Secret vars** | Secret Ansible variables for a job |

To add one:

1. Open **Pipelines → Bindings** in the workspace you want; see [Switch workspace](workspaces.md#switch-workspace).
2. Under **Credentials**, in **New credential**, enter a **Name**.
3. Choose the **Kind** and paste the **Value**. For a **Git SSH key** you can choose **Generate a key**
   instead; see [Generate a deploy key](#generate-a-deploy-key).
4. Choose **Preview credential**. This is the form's submit button, not a separate kind of
   credential: Keel shows what adding it will change, and nothing is saved yet.
5. Choose **Confirm**, and confirm with your passkey. Keel saves the value and clears the field.

The table lists each credential's **Name**, **Kind**, **Fingerprint**, and the bindings it is
**Granted to**.

A job can use a credential only if it is granted to the job's binding. Open the binding, choose the
credential under **Grant a credential**, and select **Grant**. A job whose manifest names a
credential that isn't granted shows as blocked with `credential_unavailable`. **Revoke** takes a
grant back.

Keel refuses to remove a credential a binding still fetches with.

Keel keeps credential values out of its database, logs and audit entries, but it stores a run's output
as the playbook printed it, and the message of a task that failed. Put `no_log: true` on any task
that could show a secret in either. Of a task's other result fields, Keel keeps only whether it
changed something, its return code and why it was skipped.

### Generate a deploy key

Keel can make the SSH key pair for you, so you don't need `ssh-keygen`.

1. With the **Kind** set to **Git SSH key**, choose **Generate a key**.
2. Pick a **Type**. Use **Ed25519** unless your Git host is too old to accept it; then use **RSA**.
   Change the **Comment** if you want another name for the key on the Git host.
3. Choose **Generate**, then copy the **Public key**. Keel can't show it again.
4. On the Git host, add it to the repository as a deploy key, without write access. On GitHub and
   Forgejo that is the repository's **Settings → Deploy keys**.
5. Choose **Use this key**, then **Preview credential**, and confirm with your passkey.

Your browser makes the key pair and Keel never shows the private key. Nothing is saved until you
confirm. **Generate a key** is also offered when you replace an SSH key's value, and under
**Repository → Source**.

### Replace a credential's value

When a token expires or a key is rotated, replace the value and keep the credential. Its name, its
grants and the bindings that use it stay as they are.

1. Under **Credentials**, choose **Replace value** on the credential's row. If a binding stopped
   syncing because its credential was refused, **Replace the credential's value** on the binding's
   page opens the same form.
2. Paste the **New value** and choose **Preview new value**.
3. Choose **Confirm**, and confirm with your passkey. The old value is gone.
4. Open the binding and choose **Sync now** to check the new value works.

## Bind a repository

Before you start, you need:

- the repository's URL and the branch to follow;
- a credential, if the repository is private (see [Credentials](#credentials));
- for SSH, the server's host key line, as in `known_hosts`;
- a project in the workspace for the binding to belong to. Create one under **Administration →
  Teams** if there is none.

Repositories are added in one place, **Repository → Source**. The workspace's first one is set up
there as its *primary* repository, the one jobs, the catalog and host runs come from (see
[Getting started](getting-started.md#bind-a-repository)). To watch another branch or repository
as well:

1. Open **Repository → Source** and, under **Other branches**, choose **Bind a branch**. From
   **Pipelines → Bindings**, **Bind a branch** takes you there.
2. Pick the **Project**. If the workspace has only one, Keel picks it for you. With none, the form
   links to Teams to create one.
3. Enter the **Repository URL** and the **Branch**. The branch is `main` unless you change it.
4. Choose the **Transport**, **HTTPS** or **SSH**.
5. Choose the **Credential**, or **None (public)**. Only credentials that match the transport are
   listed.
6. For SSH, paste the **Known host line**. Keel needs the server's host key pinned.
7. To have Keel check for changes on a timer as well as on webhooks, set **Poll every (seconds)**.
   Leave it blank to sync only when a webhook arrives.
8. Choose **Preview binding**. Keel fetches the branch once and shows the head it found and whether
   the manifest is valid.
9. Choose **Confirm**. If the workspace had no primary repository yet, this one becomes it.

If a workspace has bindings but none is primary, nothing in it can run. **Repository** then lists
them; choose **Use as primary** on the one jobs should come from.

To have pushes sync the binding, bind a receiver to it. See
[Receivers](receivers.md#create-a-receiver).

### The manifest

Keel learns a repository's jobs from `.keel/jobs.yaml` on the bound branch. It declares the
profiles, the inventories and the jobs. Each job names its playbook, the profiles it runs on and
its inventory, and can list the credentials it needs and the `paths` whose changes start it. A job
without `paths` never starts on a push.

If the manifest is invalid, Keel keeps the jobs from the last valid one and shows the problems on
the binding, with the error `manifest_invalid`.

### The binding's page

Select a binding in the table to see it.

- **Sync stopped**, if the last sync failed; see [When sync stops](#when-sync-stops).
- **Last commit**, **Synced** (the last sync that worked) and **Polling** (or "webhook only").
- **Signed mode**, on or off; see [Signed mode](#signed-mode).
- **Manifest problems**, if there are any.
- **Jobs at** the last commit: each job's **Playbook**, **Profiles**, **Inventory** and **State**.
  A job is **ready**, or **blocked** with the reason.
- The credentials granted to it.

Its buttons:

- **Sync now** fetches the branch straight away.
- **Disable** stops syncs and webhook deliveries for the binding. **Enable** turns them back on.
- **Remove** deletes the binding.

### When sync stops

If Keel can't fetch the branch, the binding says **Sync stopped** in the table, on its own page and
on **Repository → Source**, with the reason and how long ago it last synced. Keel keeps running the
last commit it fetched, so pushes made since then have no effect until sync works again.

| Reason | What to do |
|---|---|
| The repository refused access | The credential may have expired, been revoked or lack access. [Replace its value](#replace-a-credentials-value). GitHub also answers this way for a repository that doesn't exist |
| The credential is missing or can't be used | Keel couldn't read the stored value, or it is the wrong kind for the transport |
| That branch doesn't exist | Check the branch on the Git host |
| Keel couldn't fetch the repository | Anything else, such as the network or the Git host being down. Check the URL and host key |
| The branch's history was rewritten | The binding doesn't allow force pushes, so Keel stays on the commit it had |

### Signed mode

With signed mode on, runs from the binding need every new commit signed by a trusted key. Hosts
that require signed commits (`keel_runner_require_signed`) accept runs only from a binding with
signed mode on. With it off, Keel refuses such a run in the preview, and names the hosts.

A Workspace admin changes it on the binding's page:

- **Turn on** shows what will change, then asks you to confirm. It works while sync is stopped, so
  you can turn it on before fixing a credential and have the waiting commits checked. It is refused
  while one of the binding's jobs uses a managed inventory, which has no signature to check.
- **Turn off** also needs your passkey.

Add your [trusted signers](reviews.md#trusted-signers) before the next run. The first signed-mode
run of each job on a host has no starting commit to compare with, so it waits in **Reviews** as a
baseline.
