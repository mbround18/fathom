# Feature Specification: Ballast SOPS key manager (age keys)

**Feature Branch**: `071-ballast-sops-keys`

**Created**: 2026-11-20

**Status**: Draft

**Input**: User description: "a sops manager in ballast allowing sops key generation and secure
storage and public key sharing". Motivating case: the `discord-iac` repo encrypts
`secrets.enc.env` to a single age key that exists on one laptop (backed up by hand to a password
manager). Adding a second machine, a backup recipient or a CI identity today means copying
`age1…` strings by hand into `.sops.yaml` and running `sops updatekeys` per file.

**Builds on**: spec 056 (Ballast: namespaces, redb stores, Secret Artifacts, audit, roles, FR-005
"never persist plaintext"), and follows spec 059's rules for sealing, reveal step-up and fail-closed
behavior so the two converge when 059 lands (see "Relationship to 059").

## Summary

Ballast becomes the place where SOPS **age identities** are generated, sealed at rest, released to
their owners under step-up, and where their **public recipients** are published and grouped into
named recipient sets that render straight into `.sops.yaml`. Decryption of user files stays on the
client: Ballast holds keys and recipient metadata, never the plaintext of a SOPS file.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Generate an age key that is never only on one laptop (Priority: P1)

As an operator, I generate an age identity in Ballast (or import my existing `keys.txt` entry).
Ballast seals the private key at rest, shows me the public recipient, and lets me pull the identity
onto a machine with the CLI.

**Why this priority**: The single-copy key is the failure this feature exists to remove.

**Independent Test**: Generate a key in the UI, run `ballast key pull <name>` on a clean machine,
and decrypt a file encrypted to the shown recipient with stock `sops`. Inspect redb, audit and logs:
the private key string appears in none of them.

**Acceptance Scenarios**:

1. **Given** a signed-in user, **When** they generate a key named `laptop`, **Then** Ballast shows
   the `age1…` recipient and fingerprint, and stores the identity sealed.
2. **Given** an existing `AGE-SECRET-KEY-1…` line, **When** the user imports it, **Then** Ballast
   derives and shows the recipient before saving, refuses a malformed key with a clear error, and
   refuses a duplicate fingerprint.
3. **Given** a stored key, **When** the user runs `ballast key pull laptop`, **Then** the CLI
   completes a passkey step-up (device flow), appends the identity to
   `~/.config/sops/age/keys.txt` (or `$SOPS_AGE_KEY_FILE`) with mode 0600, skips it if the
   fingerprint is already present, and Ballast audits the release.
4. **Given** the seal is unavailable, **When** any key operation runs, **Then** Ballast refuses
   (fail closed) and never falls back to storing or serving unsealed material.

---

### User Story 2 - Share public keys without sharing anything else (Priority: P1)

As an operator, I share my recipient with a collaborator or a CI system by link, and they can
encrypt to me without an account.

**Why this priority**: Public-key exchange is the other half of the manual process today.

**Independent Test**: Mark a key "public", fetch its share URL unauthenticated with `curl`, and
encrypt a file with `sops --age $(curl …)`. A non-public key's URL returns 404, not 403.

**Acceptance Scenarios**:

1. **Given** a key with visibility `public`, **When** anyone fetches `/keys/<fingerprint>.age`,
   **Then** they get exactly one line, the `age1…` recipient, as `text/plain`.
2. **Given** visibility `namespace`, **When** a member of that namespace views the directory,
   **Then** they see the recipient; non-members see nothing and cannot tell it exists.
3. **Given** a user imports a collaborator's **public** recipient only, **Then** Ballast stores it
   as an external recipient (no private half, marked as such) with who added it and when.
4. **Given** a shared recipient, **When** it is viewed, **Then** the fingerprint, owner, creation
   date and status (active / retiring / revoked) are shown, so a reader can check it out of band.

---

### User Story 3 - Recipient sets render `.sops.yaml` (Priority: P1)

As an operator, I group recipients into named sets (`discord-iac`, `homelab-admins`) and get a
ready `.sops.yaml` creation rule, so repos stop hand-maintaining recipient strings.

**Why this priority**: This is where the manual copy-paste and drift actually happen.

**Independent Test**: Create a set with two recipients, run
`ballast sops config discord-iac > .sops.yaml`, encrypt a file, and decrypt it with either key.

**Acceptance Scenarios**:

1. **Given** a set, **When** rendered, **Then** Ballast outputs a valid `.sops.yaml` rule
   (configurable `path_regex`, default `\.enc\.(env|ya?ml|json)$`) listing every active recipient
   in the set, comma-joined, in stable order.
2. **Given** a set whose membership changed since a tracked artifact (056 Secret Artifact) was last
   encrypted, **Then** Ballast flags that artifact as "needs rekey" with the recipients added and
   removed.
3. **Given** `ballast sops rekey <file>` run locally, **Then** the CLI rewrites `.sops.yaml` from the
   set and runs `sops updatekeys -y <file>` with the user's own local identity; Ballast records the
   new artifact fingerprint and lineage. Ballast never receives the file's plaintext.

---

### User Story 4 - Machine identities for CI (Priority: P2)

As an operator, I create a namespace-owned key for CI and issue a scoped, expiring release token, so
a pipeline can decrypt without a human's key.

**Why this priority**: Needed for CI plans on infra repos; not needed to fix the single-copy problem.

**Independent Test**: Create a machine key, issue a token valid for one namespace and 1 hour, fetch
the identity from CI with the token, and confirm the fetch is audited and a second fetch after
expiry fails.

**Acceptance Scenarios**:

1. **Given** a machine key, **When** an admin issues a release token, **Then** the token is shown
   once, bound to that key, with an expiry (default 24 h, max 90 d) and optional source-IP allowlist.
2. **Given** a valid token, **When** CI calls the release endpoint, **Then** Ballast returns the
   identity, audits consumer, key, token id and source, and never logs the identity.
3. **Given** an approval policy on the key, **When** a token is requested, **Then** a second,
   different admin must approve before the token is issued.

---

### User Story 5 - Rotate, retire and revoke keys (Priority: P2)

As an operator, I rotate a key, see which artifacts still depend on the old one, and retire it once
nothing does.

**Independent Test**: Rotate `laptop`, observe affected artifacts listed, rekey them, and retire the
old key; Ballast then refuses to release it.

**Acceptance Scenarios**:

1. **Given** a rotation, **Then** a new key is generated, replaces the old one in every set it
   belonged to, and the old key enters `retiring` (still releasable to its owner for rekeying).
2. **Given** a `retiring` key with no remaining dependent artifacts, **When** retired, **Then** it
   becomes `revoked` and is never released again; its public recipient stays visible as revoked.
3. **Given** a revoke of a possibly-leaked key, **Then** Ballast warns that revocation does not undo
   past exposure: every secret value in affected artifacts must be rotated, and lists them.

---

### User Story 6 - Back up and recover (Priority: P2)

As an owner, I export an encrypted backup of my keys and restore it on a fresh Ballast.

**Acceptance Scenarios**:

1. **Given** an export, **Then** the bundle is age-encrypted to a user-chosen recovery recipient
   or passphrase (scrypt), contains identities and metadata, and the export is audited.
2. **Given** a restore, **Then** fingerprints are verified, duplicates skipped, and the import is
   audited per key.

### Edge Cases

- Importing a `keys.txt` with several identities and comments: each identity is offered separately;
  comments are ignored.
- A recipient in a set belongs to a deleted user: the set shows it as orphaned and refuses to render
  until it is removed or reassigned.
- CLI pull to a keys file that is world-readable: the CLI refuses and says how to fix permissions.
- Two operators edit a set at once: writes serialize per namespace (056 FR-007); the second sees a
  conflict, not a silent overwrite.
- Clock skew on release tokens: expiry is checked server-side only.
- Seal key lost: keys are unrecoverable by design; the UI states this at setup and pushes backup
  (User Story 6).

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Ballast MUST generate age X25519 identities using a maintained Rust implementation
  (`age` crate) and MUST support importing existing `AGE-SECRET-KEY-1…` identities and public-only
  `age1…` recipients.
- **FR-002**: Ballast MUST store private identities sealed at rest with envelope encryption: a
  per-key data key encrypted under a Sealer port. The first Sealer adapter is a local master key
  file (as Keel's `secrets/master.key`); later adapters are spec 059 and cloud KMS.
- **FR-003**: Ballast MUST NOT write a private identity to redb unsealed, to any log, audit record,
  error message, metric, trace attribute or panic output (extends 056 FR-005).
- **FR-004**: Releasing a private identity to a person MUST require an authenticated session plus a
  passkey step-up (reuse `web-passkeys`), and MUST be audited with actor, key, client and outcome.
- **FR-005**: Releasing to a machine MUST require a scoped, expiring release token bound to one key;
  tokens MUST be stored hashed and shown only once.
- **FR-006**: Keys MUST have an owner (a user or a namespace), a visibility (`private`, `namespace`,
  `public`) and a status (`active`, `retiring`, `revoked`). Only `active` and `retiring` keys can be
  released; only the owner (or a namespace admin for namespace keys) can release.
- **FR-007**: Ballast MUST serve public recipients for `public` keys unauthenticated at
  `/keys/<fingerprint>.age` and for sets at `/sets/<namespace>/<set>.sops.yaml` when the set is
  marked public; anything not public MUST return 404.
- **FR-008**: Ballast MUST provide recipient sets per namespace and render them to `.sops.yaml`
  creation rules accepted by sops 3.x.
- **FR-009**: Ballast MUST link recipient sets to tracked Secret Artifacts (056) and compute
  "needs rekey" from the recipients recorded at the artifact's last encryption.
- **FR-010**: SOPS file decryption and `updatekeys` MUST run client-side (CLI). The server MUST NOT
  accept or store SOPS plaintext.
- **FR-011**: Ballast MUST support rotate, retire and revoke, preserving the public recipient and
  history of revoked keys.
- **FR-012**: Ballast MUST support encrypted export/import of keys (age to a recovery recipient, or
  scrypt passphrase).
- **FR-013**: Every key lifecycle event (generate, import, release, share-visibility change, set
  change, rotate, revoke, export, import, token issue/use) MUST be audited append-only (`audit-log`).
- **FR-014**: Ballast MUST fail closed: no seal, no audit write, or no step-up means no release.
- **FR-015**: Approval policies (second, different admin) MUST be configurable per key for release
  token issuance and for export.
- **FR-016**: The CLI MUST provide `key gen|import|list|pull|share|rotate|revoke`,
  `set create|add|remove|show`, `sops config <set>` and `sops rekey <file>`, and MUST never print
  private material except to the keys file it writes.

### Architecture

- Agnostic core crate `ballast-keys` (no I/O): Key, Recipient, RecipientSet, ReleaseToken,
  lifecycle rules, `.sops.yaml` rendering, needs-rekey computation.
- Ports (traits): `KeyGenerator`, `Sealer`, `KeyStore`, `RecipientDirectory`, `AuditSink`,
  `StepUp`.
- Adapters: `ballast-keys-age` (generation/parsing), `ballast-keys-sealer-local` (master key file),
  redb store under the namespace stores of 056; later `ballast-keys-sealer-suite` (059).
- Server routes and UI live in the Ballast app; the CLI is a thin binary over the same core.
- Follow the suite conventions: `web-auth` sign-in, `web-passkeys` step-up, `audit-log`, shared
  `packages/ui` and theme.

### Key Entities

- **Age Identity**: sealed private key, fingerprint (recipient hash), owner, visibility, status,
  created/rotated timestamps, predecessor/successor links.
- **Recipient**: public `age1…` string, fingerprint, source (`generated`, `imported`, `external`),
  owner, status.
- **Recipient Set**: namespace, name, ordered recipients, `path_regex`, visibility.
- **Release Token**: hashed secret, key, scope, expiry, allowlist, issuer, approver, last use.
- **Key Event**: audit entry for any lifecycle action.

### Non-goals

- PGP, AWS KMS, GCP KMS, Azure Key Vault or HashiCorp Vault as SOPS key types (future adapters).
- Server-side decryption or editing of SOPS files.
- Storing application secret values; that is spec 059.
- Hardware tokens (`age-plugin-yubikey`) in v1; leave room in the KeyGenerator port.

## Relationship to 059

When 059 exists, sealed identities move into it as secrets of kind `age-identity`, and the
`Sealer`/`KeyStore` adapters switch to 059. Ballast keeps the recipient directory, sets,
`.sops.yaml` rendering and needs-rekey tracking. Rules here (step-up on reveal, fail closed, no
values in audit) are chosen to match 059 so the move changes adapters only.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: Generate → pull → decrypt with stock `sops` on a new machine in under 60 seconds.
- **SC-002**: A test grep of redb files, audit logs and server logs after a full lifecycle finds
  zero `AGE-SECRET-KEY-` strings.
- **SC-003**: Every release (person or machine) has exactly one audit record.
- **SC-004**: `.sops.yaml` rendered from a set is accepted by sops 3.x without edits, and
  `sops updatekeys` against it yields a file decryptable by every active member.
- **SC-005**: Unauthenticated requests for non-public keys or sets are indistinguishable (404) from
  requests for nonexistent ones.
- **SC-006**: Rotating a key that ten tracked artifacts depend on lists all ten as needs-rekey.

## Assumptions

- Single Ballast instance per operator or team; no cross-instance key federation in v1.
- Users already sign in to Ballast (056 FR-016) and have at least one passkey enrolled.
- The CLI talks to Ballast over TLS; device-flow sign-in is acceptable for step-up from a terminal.
- `sops` and `age` binaries are the user's own; Ballast does not ship them.
