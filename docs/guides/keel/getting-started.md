# Getting started

This guide takes a new Keel from empty to its first run. You create a workspace, give people access
to it, enrol a host, create a receiver for your Git host, bind a repository, and push. Each step
links to the guide that covers it in full. Your first run waits for approval, and you approve it
yourself; see [Your first run](#your-first-run).

The first person to sign in becomes the instance **owner**. This guide assumes you are that person,
or an instance admin.

Until the workspace has its first run, **Runs** (where Keel opens) shows these steps as a
checklist, with what is done and where to do the rest; see [The setup checklist](#the-setup-checklist).

Keel shows you every change before making it. You fill in a form, choose **Preview** (or the
form's own preview button), check what will change, and choose **Confirm**. A preview lapses after
5 minutes. Some changes also ask for your passkey in a **Verify it's you** dialog. If you have no
passkey yet, Keel asks you to **Register a passkey** first. You can manage your passkeys from the
account menu, under **Passkeys**.

## Create a workspace

A workspace keeps a set of hosts, bindings, inventories and runs apart from everything else. A
workspace holds projects, and each binding belongs to a project.

1. Open the workspace switcher in the top bar and choose **Create workspace…**.
2. Enter a **Name**, for example `Home lab`. Keel suggests a **Slug**, such as `home-lab`:
   lowercase letters, digits and dashes, up to 63 characters. Change it if you like.
3. Check what Keel will do, and choose **Confirm**.

The new workspace becomes current, and comes with a project called `default`. Every page now shows
this workspace; use the switcher to change it. See [Workspaces](workspaces.md).

## Give people access

People reach a workspace through teams. A team is a group of people, and a grant gives a team one
role in one workspace.

| Role | What it allows |
|---|---|
| Viewer | Seeing the workspace |
| Operator | Also enrolling hosts, syncing bindings, and starting or cancelling runs |
| Approver | Seeing the workspace, and approving or denying runs and reviews |
| Workspace admin | Everything, including bindings, credentials, receivers and trusted signers |

A grant can be limited to some profiles. It then covers only the hosts with one of those
profiles. A grant with no profiles covers the whole workspace.

**Grant yourself access as well.** The Bindings, Receivers, Runs and Reviews pages list only the
workspaces you hold a grant in, even when you are the owner. Until then they say "You have no
workspace yet."

1. In **Administration → Teams**, choose **Create a team** in the **Teams** pane (**New team**
   once there is one).
2. Enter a **Team name**, choose **Preview**, and confirm.
3. Select the team to open it.
4. Choose a **User** and select **Add member**. Add yourself first. People appear in the list once
   they have signed in to Keel.
5. Choose the **Workspace** and a **Role**. For yourself, pick **Workspace admin**. Leave the
   profiles empty to cover the whole workspace, and choose **Add grant**.

Adding a grant asks for your passkey.

## Enroll your first host

A host has to enrol before Keel can run anything on it. You get a one-time token in Keel, then run
your base profile on the host with that token.

1. Open **Infrastructure → Hosts** and choose **Add host**. If the workspace has a primary
   repository, the dialog first offers to add the host to the inventory; when the host is already
   there, choose **Enroll it without changing the inventory**.
2. Check the **Workspace**. It starts on the current one.
3. Enter the **Inventory name**: the host's name in your Ansible inventory, for example `web-01`.
   It must match exactly, because runs find their hosts by this name.
4. Under **Profiles**, keep `base` and add any others this host serves. Press Enter or type a comma
   to add one.
5. Choose **Continue**, check the preview, and choose **Confirm**.
6. Keel shows the **Token** and the **Snippet**. Copy them now: Keel shows them only once, and the
   token works for 15 minutes.
7. On the host, in a checkout of your Ansible repository, run the snippet. The default one asks for
   the token at a hidden prompt, then runs `make keel-node`.
8. Choose **Done**.

When the host connects, it appears in the Hosts table as **online**. If the token expired before
you used it, get a new one from **Settings → Tokens** with **Roll**.

See [Hosts and enrolment](hosts.md#enroll-a-host) for the details.

## Create a receiver

A receiver is the webhook address your Git host calls on each push. Creating one needs the
Workspace admin role.

1. Open **Pipelines → Receivers** in the workspace you want; see [Switch workspace](workspaces.md#switch-workspace).
2. Under **New receiver**, enter a **Name** and choose the **Provider**: GitHub, GitLab,
   Forgejo / Gitea, or Generic (HMAC).
3. Choose **Preview receiver**, check it, and confirm.
4. Copy the **Payload URL** and the **Secret**. The secret is shown only once. Then choose
   **I have copied it**.
5. At your Git host, add a webhook for push events with that URL and secret.

See [Receivers](receivers.md#add-the-webhook-at-your-git-host) for each Git host's settings.

## Bind a repository

A binding ties one branch of your Ansible repository to a project. Keel reads the repository's
`.keel/jobs.yaml` to learn its jobs. The workspace's main repository is its *primary* repository:
the one **Repository** catalogues.

1. Open **Repository**. With no primary repository yet, it shows the setup form.
2. Under **Primary repository**, enter the **Repository URL** and the **Branch**, and pick the
   **Transport**. For SSH, also paste the server's **Known host line**.
3. Pick the **Credential**. If the repository is private and you have none yet, choose **New
   credential…** and enter a **Credential name** and the token or key.
4. Leave **Poll every (seconds)** blank to sync only when a webhook arrives.
5. Choose **Preview repository**, check it, and confirm. Keel binds the branch on the `default`
   project, makes it primary and syncs it.
6. Back on **Receivers**, find your receiver, choose the binding under **Bind to**, and choose
   **Bind**.

Until the first sync builds the catalog, **Repository** shows the sync as it goes: **Fetch the
repository**, **Build the catalog**, then **Ready**, when the tabs fill in. Choose **Sync now** to
sync straight away. If the fetch fails, Keel says why in words (for example, that the branch doesn't
exist on the remote); choose **Check the source** to fix the URL, branch, credential or host key,
then **Try again**. Keel fetches the repository when you add it, so a sync started from the page is
the only one it can show in progress. If Keel fetched the branch but could not build the catalog,
the page says so, and the Keel server log has the reason.

To let Keel open pull requests on this repository, for example when you add a host, also connect
the forge. See [Workspaces](workspaces.md#connect-a-forge). Further branches are bound from
**Repository → Source**; see [Bindings and credentials](bindings.md#bind-a-repository).

## Your first run

Push a commit to the bound branch. Then:

1. On **Receivers**, the push appears under deliveries as **accepted**. Its **Sync** column shows
   **synced** once Keel has fetched the branch.
2. On **Bindings**, open the binding to see the **Last commit** and the jobs found at it.
3. On **Pipelines → Runs**, a run appears for each job whose `paths` match the files you changed.
   A job without `paths` never starts on a push.

A run reaches the hosts in its inventory that the job's `limit` selects, that are enrolled in the
workspace, and that serve one of the job's profiles.

Each workspace starts with an approval policy that asks for one approval before a run goes ahead,
so a new run waits for approval. The **Runs** link shows how many runs are waiting for you. To let
it go ahead:

1. On **Pipelines → Runs**, choose **Waiting for approval** and open the run. It shows the job, the
   hosts, the commit, **Needs 1 approval**, and when its approval window closes.
2. Choose **Approve**, check the preview, and choose **Confirm**. Confirm it's you with your
   passkey if Keel asks.
3. The run is queued, then runs on its hosts.

To stop it instead, choose **Deny**. A run that nobody answers expires after 24 hours. See
[Approving a run](runs.md#approving-a-run) for the details.

If the binding is in signed mode and the new commits are not all signed by a trusted signer, the
run waits for a review instead. See [Reviews and trusted signers](reviews.md#approve-or-deny-a-change).

## The setup checklist

While a workspace has no runs, **Runs** shows **Set up this workspace**: the steps on this page,
in order, and how many are done.

1. **Set up the repository**: the primary repository. Done shows its URL and branch.
2. **Sync it**: Keel has fetched it and built the catalog. Done shows the commit and how many
   playbooks it found. If the last sync failed, the step says why.
3. **Bind a receiver**: a receiver delivers pushes to the repository. This step is optional.
   Without a receiver, Keel checks for new commits at the repository's poll interval.
4. **Add a host**: at least one enrolled host that isn't revoked. Done shows how many.
5. **Start the first run**: once the repository is synced and there is a host, start a job from
   **Repository → Jobs**, or push to the bound branch.

Each unfinished step links to where it is done, and the next one you can take is the highlighted
button. Setting up the repository and receivers needs a workspace admin. Adding hosts, syncing and
starting runs needs an operator or workspace admin. If you can't do a step, the checklist says who
can. Once the workspace has a run, **Runs** lists runs and the checklist goes away.
