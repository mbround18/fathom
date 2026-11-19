# Contract: pre-approved join tokens (runner side and token)

This extends [specs/055 contracts/join.md](../../055-ansible-repo-control-plane/contracts/join.md).
Everything there still holds; this file adds one optional claim and one server branch.

## Token

A pre-approved token is an ordinary join token.

- **Form:** three base64url segments, `<header>.<claims>.<signature>`. It matches
  `^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$`.
- **Header:** `{"alg":"EdDSA","typ":"keel-join+jwt","kid":…}`. These values are unchanged.
- **Claims:** every claim from 055 (`iss`, `aud` ∋ `keel-runner`, `sub`, `jti`, `iat`, `exp`,
  `keel.server`, `keel.host_ca`, `keel.origin`, `keel.rp_id`), plus:

  | Claim | Shape | Meaning |
  |---|---|---|
  | `keel.preapproved` | `[{"name": string, "profiles": [string]}]`, 1–100 entries, names unique | The names an admin pre-approved, and the profiles each one gets. Present **only** on a pre-approved token. **Advisory:** the server decides from its own rows, never from this claim. |

- **Not used on pre-approved tokens:** `keel.inventory_name` and `keel.profiles`.
- **Size:** the encoded token is at most 48 KiB. Creation refuses a list that would exceed it.
- **Lifetime:** `exp − iat` is 1–168 hours (default 24).
- **Uses:** each listed name is claimed once. A token is spent when all its names are claimed,
  and dead when it expires, is retired, or the join signing key is rotated.
- **Secrecy:** treat it like any join token. It is safe to store in sops, and is shown once.

**For the keel_runner role (optional):** if `keel.preapproved` lists the host's
`inventory_hostname`, the role may expect `Enrolled` on the first attempt. A name that falls
back (see Claim) behaves like any join today: the runner waits for an operator.

## Claim (server, inside `join_admitted`)

The flow is unchanged up to and including the active-token check. That covers signature,
expiry, jti and hash matching an unretired row, the relay workspace check, and the
already-accepted re-issue. From there, if the token row has `preapproved = true`:

1. Lock `join_preapproved_names (jti, inventory_name = request.inventory_name)` `for update`.
2. If no such row exists, the outcome is `not_listed`.
3. If `claimed_at` is set, the outcome is `claimed`.
4. If a non-revoked host in the workspace already has that name, the outcome is `name_taken`.
5. If `KEEL_PREAPPROVED_JOIN` is off, the outcome is `preapproval_disabled`.
6. Otherwise, **enrol**, in the same transaction:
   - create the host with `profiles ∩ request.allowed_profiles`;
   - insert or update `join_requests` as `accepted` (`decided_by` = token creator,
     `via_preapproval`);
   - mark the name claimed (fingerprint, source, host, request, dropped profiles);
   - audit `join_preapproved_claimed`;
   - issue the certificate as `enrol_accepted` does, and reply `Enrolled`.

   After commit, converge the host if the token's `auto_converge` is set.
7. For outcomes 2–5, store an ordinary pending request with `preapproval_miss = <outcome>`,
   audit `join_requested` with that reason, and reply as for any pending request.

**Guarantees:**
- Two runners claiming one name: the row lock admits exactly one; the other gets `claimed`.
- A host never gets a profile outside its `allowed_profiles`.
- A retry by the host that claimed the name finds its accepted request and gets the certificate
  again.
- A claim never creates a host under an unlisted or already-claimed name.

**Ordinary-token operations do not touch pre-approved tokens:** issue, rotate, disable, and the
one-active rule. Rotating the join signing key retires both kinds.
