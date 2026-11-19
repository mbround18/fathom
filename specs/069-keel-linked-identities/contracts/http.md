# HTTP contract: the link round trip (spec 069)

## `GET /auth/link/{ticket}`

- Needs the session cookie. There is no CSRF token: it is a top-level navigation whose ticket is itself the unguessable, single-use secret, bound to the session.
- Server checks, all inside one `update link_attempts … returning`:
  - `ticket_sha256` matches;
  - `started_at is null`;
  - `expires_at > now()`;
  - `user_id` is the session's user;
  - `session_id` is the session's id.
- **Success:** `started_at = now()`, then the provider's ordinary `authorize` is called with the normal callback URL. The login store entry's return path is `link:<attempt id>`. The answer is a 303 to the provider, with the login cookie.
- **Failure** (any check): a 303 to `/account/sign-in?link=invalid` (or `expired` when only the time failed). It is audited `identity_link` denied, and nothing changes.
- With `KEEL_IDENTITY_LINKING=false`: a 303 to `/account/sign-in?link=link_disabled`.

## `GET /auth/callback/{provider}` (existing, one new branch)

After `logins.finish` succeeds and the provider exchange completes:

- **Return path `/`:** unchanged sign-in.
- **Return path `link:<id>`:**
  1. Look up the attempt. It must be started, not completed and unexpired, its provider must equal `{provider}`, and the request's session cookie must name the attempt's session (the same user, still live).
  2. With the attempt row locked:
     - **Identity already live for this user:** outcome `already_yours`, and `last_used_at` is not changed.
     - **Identity live for another user:** `belongs_to_other_user`.
     - **Provider is not `oidc` and a `required` role mapping is configured:** `mapping_required`.
     - **Otherwise:** insert `user_identities (linked_via = 'link')`, giving `linked`.
  3. Set `completed_at` and `outcome`, and audit, in the same transaction.
  4. Answer with a 303 to `/account/sign-in?link=<outcome>`, clearing the login cookie. **No new session is opened, and the existing one is not modified.** Provider tokens are dropped.

A link callback without a live session (signed out meanwhile) answers `link=invalid` and signs no one in.

## Outcome copy (web)

| outcome | banner |
|---|---|
| `linked` | "<Provider> account <name> added. You can sign in with it now." |
| `already_yours` | "That <Provider> account is already one of your sign-in methods." |
| `belongs_to_other_user` | "That <Provider> account belongs to another Keel user. An owner can merge the two users on People." |
| `mapping_required` | "This Keel instance only accepts sign-ins through your organisation's identity provider." |
| `link_disabled` | "Adding sign-in methods is turned off on this Keel instance." |
| `expired` / `invalid` | "That sign-in link has expired or was already used. Nothing was changed." |
