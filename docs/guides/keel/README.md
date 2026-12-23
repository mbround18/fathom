# Keel user guides

Keel runs Ansible against your hosts from a browser. Each workspace binds a repository of playbooks
and inventories, hosts enrol with a one-time token and connect back to Keel, and runs are reviewed
before they change anything.

New to Keel? Start with [Getting started](getting-started.md).

| Guide | What it covers |
|---|---|
| [Getting started](getting-started.md) | From an empty Keel to the first run: workspace, access, host, receiver, binding |
| [Workspaces](workspaces.md) | Switching and creating workspaces, the primary repository and the forge connection |
| [The repository catalog](repository.md) | Playbooks, roles, inventory and sops files in the primary repository, and drafting a job |
| [Hosts and enrolment](hosts.md) | Enrolling or adding a host, age keys, checking the host CA fingerprint and running the base profile |
| [Relays](relays.md) | Reaching hosts in networks that can't reach Keel: zones, registering a relay, and what a relay can't do |
| [Receivers](receivers.md) | Creating a receiver, adding its webhook at your Git host, and reading deliveries |
| [Bindings and credentials](bindings.md) | Repository credentials and binding a branch |
| [Runs and approval](runs.md) | Running profiles, an upgrade or a job on chosen hosts, run states, approval policies, approving or denying a run, four-eyes and expiry |
| [Automatic runs](automatic-runs.md) | Checking hosts for drift on a schedule, and running by itself in Auto or YOLO: sign-offs, pauses and skipped turns |
| [Reviews and trusted signers](reviews.md) | The early check, trusted signers, and approving or denying a change |
| [Inventory](inventory.md) | Managed and repository inventory |
| [The enrolment snippet](enrollment-template.md) | The command shown when a host is enrolled: placeholders, the default and examples |
| [Instance roles from your identity provider](oidc-roles.md) | Mapping OIDC claims to owner, admin and user, and what owners see |
| [Sign-in methods and merging people](sign-in.md) | Signing in with several accounts, adding and removing a method, and owners merging two people |
| [The System workspace](system-workspace.md) | Letting the instance owner run Ansible against Keel's own host |
| [Keeping Keel up to date](updates.md) | Which build runs, update checks, updating from the card or by hand, and rolling back |
| [The audit log](audit.md) | Who did what and when: reading, narrowing and sharing the audit log, and who may read it |
