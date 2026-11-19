# Sign-in methods and merging people

A sign-in method is one account at GitHub, Discord or your OpenID Connect identity provider that
signs you in to Keel. Each person can have several, so you reach the same Keel account, with the
same role, teams and passkeys, however you sign in.

Keel never links two accounts on its own, even when their email addresses match. You add a method
yourself, or an owner merges two people.

## See how you sign in

Open the account menu and choose **Sign-in methods**. Each row shows:

- the provider and the account name it reported;
- the email address, when the provider shares one;
- when the method was added and when it was last used;
- **This session** on the method you signed in with this time;
- **Role set by your identity provider** on an identity-provider method when [roles come from your identity
  provider](oidc-roles.md).

On People, each person shows a chip per sign-in method.

## Add a sign-in method

You need a passkey first, because adding a method asks for one. If you have none, the page links to
**Passkeys**.

1. On **Sign-in methods**, choose **Add a sign-in method** and pick the provider.
2. Check what you're about to do and confirm with your passkey.
3. Keel sends you to the provider. Sign in there with the account you want to add.
4. You come back to **Sign-in methods** with a message saying what happened.

The link Keel sends you to works once, for ten minutes, and only from the browser session that
asked for it. Adding a method never signs you in as someone else and never ends your current
session.

| Message | What it means |
|---|---|
| … added. You can sign in with it now. | The method is yours from now on. |
| Already one of your sign-in methods | Nothing changed. |
| Belongs to another Keel user | That account already signs in as someone else. Nothing changed for either of you. An owner can merge the two people. |
| Only accepts your organisation's identity provider | Your instance [requires a role match](oidc-roles.md#when-a-match-is-required), so GitHub and Discord can't be added. |
| Adding sign-in methods is turned off | An administrator switched adding methods off (see below). |
| Expired or was already used | Start again from **Add a sign-in method**. Nothing changed. |

## Remove a sign-in method

Choose **Remove** on the row and confirm with your passkey. Every session that was signed in
through that method ends; other sessions, including the one you're using if it came through
another method, carry on.

You can't remove your last method: the row says **This is your only way in** instead.

Removing a method doesn't delete it from history. If that account signs in again later, Keel treats
it as a new person.

## Merge two people (owners)

When the same person ended up with two Keel accounts, for example one from GitHub and one from your
identity provider, an owner can merge them.

1. On **People**, choose **Merge** (the merge icon) on the account to fold away.
2. Pick the account to keep.
3. Check the preview and confirm with your passkey.

The preview lists everything that moves to the kept account:

- its sign-in methods;
- its passkeys, renamed when the kept account already has one with the same name, such as
  "laptop (Bea)";
- the teams it belongs to (teams both are in stay as one membership);
- its API tokens and trusted-signer keys;
- the role before and after: the kept account gets the higher of the two.

Once you confirm, the merged-away account's sessions end and it can't sign in. Signing in through
any of its methods now reaches the kept account. It is listed under **Merged** at the foot of People, and in run
approvals and reviews its name reads "Bea (merged into Ada)", so history still says who did what.

Keel refuses a merge that would leave the instance without an owner, merges into an account that
is disabled or already merged, and a merge whose accounts changed between the preview and your
confirmation. Only owners can merge; an admin's attempt is refused and recorded in the audit log.

## Names and roles

- **Your name** comes from the method you first signed in with, or from your identity provider.
  Signing in through a method you added later doesn't rename you.
- **Your role**: with roles from your identity provider, only a sign-in through the identity
  provider changes your role. Signing in through GitHub or Discord leaves it as it is.

## Turning adding methods off

Set `KEEL_IDENTITY_LINKING=false` (or `--identity-linking=false`). People can no longer add methods;
the list, removing a method and merging keep working. Every add, remove and merge is recorded in
the audit log either way.
