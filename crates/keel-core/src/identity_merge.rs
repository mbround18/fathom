//! Merging two users into one (spec 069, US2; plan "Core").
//!
//! An owner merges user B (`merge`) into user A (`keep`). This module decides, without I/O, what
//! that does: the refusals, the resulting role, which of B's passkeys need a new name, and which
//! team memberships A gains. Preview and confirm both call [`plan_merge`]; confirm compares
//! [`MergePlan::fingerprint`] with the preview's, so anything that changed in between refuses
//! (`changed_since_preview`).

use std::collections::BTreeSet;

use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::InstanceRole;

/// The longest passkey name the database accepts (`passkeys.name`, characters).
pub const PASSKEY_NAME_MAX: usize = 64;

/// One passkey, by credential id and its user-chosen name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergePasskey {
    pub id: String,
    pub name: String,
}

/// One side of a merge, as read from the database.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeSide {
    pub id: Uuid,
    pub display_name: String,
    pub role: InstanceRole,
    /// `users.disabled_at` is set (a merged user is always disabled too).
    pub disabled: bool,
    /// `users.merged_into`.
    pub merged_into: Option<Uuid>,
    /// Live sign-in identities (`user_identities.id`, `removed_at is null`).
    pub identities: Vec<Uuid>,
    pub passkeys: Vec<MergePasskey>,
    /// Teams the user is a member of.
    pub teams: Vec<Uuid>,
    /// Unrevoked API tokens.
    pub api_tokens: Vec<Uuid>,
    /// Trusted-signer keys whose person (`trusted_signers.user_id`) is the user.
    pub signing_keys: Vec<Uuid>,
}

impl MergeSide {
    fn active_owner(&self) -> bool {
        self.role == InstanceRole::Owner && !self.disabled && self.merged_into.is_none()
    }
}

/// Why a merge is refused. [`MergeRefusal::code`] is the wire and audit spelling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MergeRefusal {
    /// Both sides are the same user.
    SelfMerge,
    /// The user to keep is disabled or was itself merged away.
    KeepNotActive,
    /// The user to merge away was already merged.
    AlreadyMerged,
    /// The merge would leave the instance with no active owner.
    NoOwnerLeft,
}

impl MergeRefusal {
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            MergeRefusal::SelfMerge => "self_merge",
            MergeRefusal::KeepNotActive => "keep_not_active",
            MergeRefusal::AlreadyMerged => "already_merged",
            MergeRefusal::NoOwnerLeft => "no_owner_left",
        }
    }
}

/// One of B's passkeys moving to A, with its new name when B's clashed with one of A's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PasskeyMove {
    pub id: String,
    pub name: String,
    pub renamed_to: Option<String>,
}

/// What a merge of `merge` into `keep` does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergePlan {
    pub keep: Uuid,
    pub merge: Uuid,
    pub keep_role_before: InstanceRole,
    pub merge_role_before: InstanceRole,
    /// The higher of the two roles.
    pub role_after: InstanceRole,
    /// B's live identities, sorted.
    pub identities: Vec<Uuid>,
    /// B's passkeys, sorted by id.
    pub passkeys: Vec<PasskeyMove>,
    /// Teams B is in and A is not: A joins them.
    pub teams_added: Vec<Uuid>,
    /// Teams both are in: B's membership is dropped.
    pub teams_shared: Vec<Uuid>,
    /// B's API tokens, sorted.
    pub api_tokens: Vec<Uuid>,
    /// B's trusted-signer keys, sorted.
    pub signing_keys: Vec<Uuid>,
}

impl MergePlan {
    /// A stable digest (lowercase hex SHA-256) of everything the plan moves and decides. The
    /// same input gives the same fingerprint; any change to a moved set or a role changes it.
    #[must_use]
    pub fn fingerprint(&self) -> String {
        let mut h = Sha256::new();
        let mut field = |tag: &str, value: &str| {
            h.update(tag.as_bytes());
            h.update([0]);
            h.update(value.len().to_be_bytes());
            h.update(value.as_bytes());
        };
        field("v", "1");
        field("keep", &self.keep.to_string());
        field("merge", &self.merge.to_string());
        field("keep_role", self.keep_role_before.as_str());
        field("merge_role", self.merge_role_before.as_str());
        field("role_after", self.role_after.as_str());
        for id in &self.identities {
            field("identity", &id.to_string());
        }
        for p in &self.passkeys {
            field("passkey", &p.id);
            field("passkey_name", &p.name);
            field("passkey_rename", p.renamed_to.as_deref().unwrap_or(""));
        }
        for t in &self.teams_added {
            field("team_added", &t.to_string());
        }
        for t in &self.teams_shared {
            field("team_shared", &t.to_string());
        }
        for t in &self.api_tokens {
            field("token", &t.to_string());
        }
        for k in &self.signing_keys {
            field("signing_key", &k.to_string());
        }
        hex(&h.finalize())
    }
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(String::new(), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

fn rank(r: InstanceRole) -> u8 {
    match r {
        InstanceRole::Owner => 2,
        InstanceRole::Admin => 1,
        InstanceRole::User => 0,
    }
}

/// The higher of two instance roles (owner > admin > user).
#[must_use]
pub fn max_role(a: InstanceRole, b: InstanceRole) -> InstanceRole {
    if rank(b) > rank(a) { b } else { a }
}

/// The first `n` characters of `s`.
fn cut(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// A name for a moved passkey that is not in `taken`: `name` itself when free, else
/// `"<name> (<merged display name>)"` cut to 64 characters, then that numbered (" 2", " 3", …).
fn free_name(name: &str, merged: &str, taken: &BTreeSet<String>) -> Option<String> {
    if !taken.contains(name) {
        return None;
    }
    let base = cut(&format!("{name} ({merged})"), PASSKEY_NAME_MAX);
    if !taken.contains(&base) {
        return Some(base);
    }
    (2u32..)
        .map(|n| {
            let suffix = format!(" {n}");
            let room = PASSKEY_NAME_MAX.saturating_sub(suffix.chars().count());
            format!("{}{suffix}", cut(&base, room))
        })
        .find(|c| !taken.contains(c))
}

fn sorted<T: Ord + Clone>(v: &[T]) -> Vec<T> {
    let mut v = v.to_vec();
    v.sort();
    v.dedup();
    v
}

/// Plans merging `merge` (B) into `keep` (A). `active_owners` is the number of enabled,
/// unmerged owners on the instance right now, both sides included.
///
/// # Errors
///
/// A [`MergeRefusal`], checked in this order: `self_merge`, `keep_not_active`,
/// `already_merged`, `no_owner_left`.
pub fn plan_merge(
    keep: &MergeSide,
    merge: &MergeSide,
    active_owners: usize,
) -> Result<MergePlan, MergeRefusal> {
    if keep.id == merge.id {
        return Err(MergeRefusal::SelfMerge);
    }
    if keep.disabled || keep.merged_into.is_some() {
        return Err(MergeRefusal::KeepNotActive);
    }
    if merge.merged_into.is_some() {
        return Err(MergeRefusal::AlreadyMerged);
    }
    let role_after = max_role(keep.role, merge.role);
    let after = active_owners
        .saturating_sub(usize::from(keep.active_owner()))
        .saturating_sub(usize::from(merge.active_owner()))
        + usize::from(role_after == InstanceRole::Owner);
    if after == 0 {
        return Err(MergeRefusal::NoOwnerLeft);
    }

    let mut taken: BTreeSet<String> = keep.passkeys.iter().map(|p| p.name.clone()).collect();
    let mut moving = merge.passkeys.clone();
    moving.sort_by(|a, b| a.id.cmp(&b.id));
    // B's own names stay taken too: a rename must not collide with a later B passkey.
    taken.extend(moving.iter().map(|p| p.name.clone()));
    let mut passkeys = Vec::with_capacity(moving.len());
    let mut kept_names: BTreeSet<String> = keep.passkeys.iter().map(|p| p.name.clone()).collect();
    for p in moving {
        let renamed_to = if kept_names.contains(&p.name) {
            free_name(&p.name, &merge.display_name, &taken)
        } else {
            None
        };
        let final_name = renamed_to.clone().unwrap_or_else(|| p.name.clone());
        taken.insert(final_name.clone());
        kept_names.insert(final_name);
        passkeys.push(PasskeyMove {
            id: p.id,
            name: p.name,
            renamed_to,
        });
    }

    let keep_teams: BTreeSet<Uuid> = keep.teams.iter().copied().collect();
    let (teams_shared, teams_added): (Vec<Uuid>, Vec<Uuid>) = sorted(&merge.teams)
        .into_iter()
        .partition(|t| keep_teams.contains(t));

    Ok(MergePlan {
        keep: keep.id,
        merge: merge.id,
        keep_role_before: keep.role,
        merge_role_before: merge.role,
        role_after,
        identities: sorted(&merge.identities),
        passkeys,
        teams_added,
        teams_shared,
        api_tokens: sorted(&merge.api_tokens),
        signing_keys: sorted(&merge.signing_keys),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }

    fn side(n: u128, name: &str, role: InstanceRole) -> MergeSide {
        MergeSide {
            id: id(n),
            display_name: name.to_owned(),
            role,
            disabled: false,
            merged_into: None,
            identities: vec![id(n * 100)],
            passkeys: Vec::new(),
            teams: Vec::new(),
            api_tokens: Vec::new(),
            signing_keys: Vec::new(),
        }
    }

    fn pk(id: &str, name: &str) -> MergePasskey {
        MergePasskey {
            id: id.to_owned(),
            name: name.to_owned(),
        }
    }

    use InstanceRole::{Admin, Owner, User};

    #[test]
    fn role_is_the_higher_of_the_two() {
        for (a, b, want) in [
            (User, User, User),
            (User, Admin, Admin),
            (Admin, User, Admin),
            (Admin, Owner, Owner),
            (Owner, User, Owner),
            (User, Owner, Owner),
        ] {
            let plan = plan_merge(&side(1, "a", a), &side(2, "b", b), 1).unwrap();
            assert_eq!(plan.role_after, want, "{a} + {b}");
            assert_eq!(plan.keep_role_before, a);
            assert_eq!(plan.merge_role_before, b);
        }
    }

    #[test]
    fn refusals() {
        let a = side(1, "a", Owner);
        assert_eq!(plan_merge(&a, &a, 1), Err(MergeRefusal::SelfMerge));

        let mut disabled = side(2, "b", User);
        disabled.disabled = true;
        assert_eq!(
            plan_merge(&disabled, &a, 1),
            Err(MergeRefusal::KeepNotActive)
        );

        let mut merged_keep = side(3, "c", User);
        merged_keep.merged_into = Some(id(9));
        merged_keep.disabled = true;
        assert_eq!(
            plan_merge(&merged_keep, &side(4, "d", User), 1),
            Err(MergeRefusal::KeepNotActive)
        );

        let mut merged = side(5, "e", User);
        merged.merged_into = Some(id(1));
        merged.disabled = true;
        assert_eq!(
            plan_merge(&a, &merged, 1),
            Err(MergeRefusal::AlreadyMerged)
        );
        assert_eq!(MergeRefusal::SelfMerge.code(), "self_merge");
        assert_eq!(MergeRefusal::KeepNotActive.code(), "keep_not_active");
        assert_eq!(MergeRefusal::AlreadyMerged.code(), "already_merged");
        assert_eq!(MergeRefusal::NoOwnerLeft.code(), "no_owner_left");
    }

    #[test]
    fn no_owner_left_only_when_the_result_has_none() {
        // Merging the only owner into a user is fine: the kept user becomes owner.
        let plan = plan_merge(&side(1, "a", User), &side(2, "b", Owner), 1).unwrap();
        assert_eq!(plan.role_after, Owner);
        // Two users, the instance's owner elsewhere: fine.
        assert!(plan_merge(&side(1, "a", User), &side(2, "b", User), 1).is_ok());
        // No active owner at all and none made by the merge.
        assert_eq!(
            plan_merge(&side(1, "a", User), &side(2, "b", Admin), 0),
            Err(MergeRefusal::NoOwnerLeft)
        );
        // A disabled owner being merged away is not an active owner; the result has none.
        let mut gone = side(2, "b", Owner);
        gone.disabled = true;
        assert!(plan_merge(&side(1, "a", User), &gone, 0).is_ok());
        // The last active owner merged into a disabled-owner-free instance keeps one owner.
        assert!(plan_merge(&side(1, "a", Owner), &side(2, "b", User), 1).is_ok());
    }

    #[test]
    fn passkey_name_clash_is_renamed_then_numbered() {
        let mut a = side(1, "alice", User);
        a.passkeys = vec![pk("a1", "Laptop"), pk("a2", "Laptop (bob)")];
        let mut b = side(2, "bob", User);
        b.passkeys = vec![pk("b1", "Laptop"), pk("b2", "Phone")];
        let plan = plan_merge(&a, &b, 1).unwrap();
        assert_eq!(
            plan.passkeys,
            vec![
                PasskeyMove {
                    id: "b1".into(),
                    name: "Laptop".into(),
                    renamed_to: Some("Laptop (bob) 2".into()),
                },
                PasskeyMove {
                    id: "b2".into(),
                    name: "Phone".into(),
                    renamed_to: None,
                },
            ]
        );

        let mut a = side(1, "alice", User);
        a.passkeys = vec![pk("a1", "Key")];
        let mut b = side(2, "bob", User);
        b.passkeys = vec![pk("b1", "Key")];
        let plan = plan_merge(&a, &b, 1).unwrap();
        assert_eq!(plan.passkeys[0].renamed_to.as_deref(), Some("Key (bob)"));
    }

    #[test]
    fn passkey_rename_is_cut_to_64_characters() {
        let long = "k".repeat(60);
        let mut a = side(1, "alice", User);
        a.passkeys = vec![pk("a1", &long)];
        let mut b = side(2, "bartholomew", User);
        b.passkeys = vec![pk("b1", &long)];
        let plan = plan_merge(&a, &b, 1).unwrap();
        let renamed = plan.passkeys[0].renamed_to.clone().unwrap();
        assert_eq!(renamed.chars().count(), 64);
        assert!(renamed.starts_with(&format!("{long} (ba")), "{renamed}");

        // A second clash on the cut name is numbered, still within 64.
        a.passkeys.push(pk("a2", &renamed));
        let plan = plan_merge(&a, &b, 1).unwrap();
        let again = plan.passkeys[0].renamed_to.clone().unwrap();
        assert_eq!(again.chars().count(), 64);
        assert!(again.ends_with(" 2"), "{again}");
        assert_ne!(again, renamed);
    }

    #[test]
    fn teams_to_add_are_bs_minus_as() {
        let mut a = side(1, "a", User);
        a.teams = vec![id(10), id(11)];
        let mut b = side(2, "b", User);
        b.teams = vec![id(12), id(11), id(13)];
        let plan = plan_merge(&a, &b, 1).unwrap();
        assert_eq!(plan.teams_added, vec![id(12), id(13)]);
        assert_eq!(plan.teams_shared, vec![id(11)]);
    }

    #[test]
    fn moved_sets_come_from_b() {
        let a = side(1, "a", User);
        let mut b = side(2, "b", User);
        b.identities = vec![id(201), id(200)];
        b.api_tokens = vec![id(31), id(30)];
        b.signing_keys = vec![id(41)];
        let plan = plan_merge(&a, &b, 1).unwrap();
        assert_eq!(plan.identities, vec![id(200), id(201)]);
        assert_eq!(plan.api_tokens, vec![id(30), id(31)]);
        assert_eq!(plan.signing_keys, vec![id(41)]);
    }

    #[test]
    fn fingerprint_is_stable_and_tracks_every_moved_set() {
        let mut a = side(1, "a", User);
        a.teams = vec![id(10)];
        a.passkeys = vec![pk("a1", "Key")];
        let mut b = side(2, "b", Admin);
        b.teams = vec![id(11), id(10)];
        b.passkeys = vec![pk("b1", "Key")];
        b.api_tokens = vec![id(30)];
        b.signing_keys = vec![id(40)];
        let base = plan_merge(&a, &b, 1).unwrap().fingerprint();
        assert_eq!(base.len(), 64);
        assert_eq!(plan_merge(&a, &b, 1).unwrap().fingerprint(), base);

        // Input order does not matter.
        let mut shuffled = b.clone();
        shuffled.teams.reverse();
        assert_eq!(plan_merge(&a, &shuffled, 1).unwrap().fingerprint(), base);

        let changes: Vec<Box<dyn Fn(&mut MergeSide, &mut MergeSide)>> = vec![
            Box::new(|_, b| b.identities.push(id(999))),
            Box::new(|_, b| b.passkeys.push(pk("b2", "Other"))),
            Box::new(|_, b| b.teams.push(id(12))),
            Box::new(|a, _| a.teams.push(id(11))),
            Box::new(|a, _| a.passkeys.clear()),
            Box::new(|_, b| b.api_tokens.push(id(31))),
            Box::new(|_, b| b.signing_keys.clear()),
            Box::new(|_, b| b.role = Owner),
            Box::new(|a, _| a.role = Admin),
        ];
        for (i, change) in changes.iter().enumerate() {
            let (mut a2, mut b2) = (a.clone(), b.clone());
            change(&mut a2, &mut b2);
            let fp = plan_merge(&a2, &b2, 1).unwrap().fingerprint();
            assert_ne!(fp, base, "change {i} kept the fingerprint");
        }
    }
}
