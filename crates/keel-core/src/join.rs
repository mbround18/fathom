//! Join decisions that need no I/O (spec 070): narrowing profiles to what a host allows, and the
//! per-row checks of a bulk accept. The server adapter adds the checks that need the database
//! (`not_pending`, `key_known`, `not_found`) and reports them with the same [`RowProblem`].

use std::collections::{BTreeMap, BTreeSet};

/// Why a row of a bulk accept cannot be accepted. The wire code is [`RowProblem::code`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RowProblem {
    /// The request is no longer pending (decided, expired or withdrawn).
    NotPending,
    /// A non-revoked host in the workspace already has the name.
    NameTaken,
    /// Two or more rows of the batch give the same name. Every such row is flagged.
    NameRepeated,
    /// A profile is outside the host's `allowed_profiles`.
    ProfileNotAllowed,
    /// The host's key already belongs to an enrolled host.
    KeyKnown,
    /// No such request in the workspace.
    NotFound,
}

impl RowProblem {
    /// The snake_case code the protocol carries.
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::NotPending => "not_pending",
            Self::NameTaken => "name_taken",
            Self::NameRepeated => "name_repeated",
            Self::ProfileNotAllowed => "profile_not_allowed",
            Self::KeyKnown => "key_known",
            Self::NotFound => "not_found",
        }
    }
}

/// `profiles` split into those `allowed` permits (`kept`) and the rest (`dropped`), each in the
/// order given. A host never gets a profile outside its `allowed_profiles`.
#[must_use]
pub fn narrow(profiles: &[String], allowed: &[String]) -> (Vec<String>, Vec<String>) {
    let allowed: BTreeSet<&str> = allowed.iter().map(String::as_str).collect();
    profiles
        .iter()
        .cloned()
        .partition(|p| allowed.contains(p.as_str()))
}

/// One row of a bulk accept, as the operator left it in the preview.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchRow {
    /// The inventory name the host will have.
    pub name: String,
    /// The profiles it will get.
    pub profiles: Vec<String>,
    /// The host's own ceiling, from its join request.
    pub allowed: Vec<String>,
}

/// The pure checks of a bulk accept, one entry per row in order: `None` for a row that passes,
/// else its first problem. In order of precedence:
///
/// 1. `NameTaken`: the name is in `taken` (the workspace's non-revoked host names);
/// 2. `NameRepeated`: another row gives the same name (both rows are flagged);
/// 3. `ProfileNotAllowed`: a profile is outside the row's `allowed`.
#[must_use]
pub fn check_batch(rows: &[BatchRow], taken: &BTreeSet<String>) -> Vec<Option<RowProblem>> {
    let mut seen: BTreeMap<&str, usize> = BTreeMap::new();
    for r in rows {
        *seen.entry(r.name.as_str()).or_default() += 1;
    }
    rows.iter()
        .map(|r| {
            if taken.contains(&r.name) {
                Some(RowProblem::NameTaken)
            } else if seen.get(r.name.as_str()).copied().unwrap_or(0) > 1 {
                Some(RowProblem::NameRepeated)
            } else if !narrow(&r.profiles, &r.allowed).1.is_empty() {
                Some(RowProblem::ProfileNotAllowed)
            } else {
                None
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| (*x).to_owned()).collect()
    }

    fn row(name: &str, profiles: &[&str], allowed: &[&str]) -> BatchRow {
        BatchRow {
            name: name.into(),
            profiles: s(profiles),
            allowed: s(allowed),
        }
    }

    #[test]
    fn narrow_keeps_the_allowed_in_order_and_returns_the_rest() {
        let (kept, dropped) = narrow(
            &s(&["web", "debian", "db", "audit"]),
            &s(&["audit", "debian", "web"]),
        );
        assert_eq!(kept, s(&["web", "debian", "audit"]));
        assert_eq!(dropped, s(&["db"]));
        let (kept, dropped) = narrow(&s(&["a", "b"]), &[]);
        assert!(kept.is_empty());
        assert_eq!(dropped, s(&["a", "b"]));
        let (kept, dropped) = narrow(&[], &s(&["a"]));
        assert!(kept.is_empty() && dropped.is_empty());
    }

    #[test]
    fn a_clean_batch_passes() {
        let rows = [
            row("web-1", &["web"], &["web", "debian"]),
            row("web-2", &[], &[]),
            row("db-1", &["debian"], &["debian"]),
        ];
        let taken = BTreeSet::from(["old-1".to_owned()]);
        assert_eq!(check_batch(&rows, &taken), vec![None, None, None]);
        assert!(check_batch(&[], &taken).is_empty());
    }

    #[test]
    fn a_name_given_twice_flags_both_rows() {
        let rows = [
            row("web-1", &[], &[]),
            row("web-2", &[], &[]),
            row("web-1", &[], &[]),
        ];
        assert_eq!(
            check_batch(&rows, &BTreeSet::new()),
            vec![
                Some(RowProblem::NameRepeated),
                None,
                Some(RowProblem::NameRepeated)
            ]
        );
    }

    #[test]
    fn a_name_already_a_host_is_taken() {
        let rows = [row("web-1", &[], &[]), row("web-2", &[], &[])];
        let taken = BTreeSet::from(["web-2".to_owned()]);
        assert_eq!(
            check_batch(&rows, &taken),
            vec![None, Some(RowProblem::NameTaken)]
        );
    }

    #[test]
    fn a_profile_outside_the_ceiling_is_refused() {
        let rows = [
            row("web-1", &["web", "db"], &["web"]),
            row("web-2", &["web"], &["web"]),
        ];
        assert_eq!(
            check_batch(&rows, &BTreeSet::new()),
            vec![Some(RowProblem::ProfileNotAllowed), None]
        );
    }

    #[test]
    fn codes_are_the_wire_names() {
        let all = [
            (RowProblem::NotPending, "not_pending"),
            (RowProblem::NameTaken, "name_taken"),
            (RowProblem::NameRepeated, "name_repeated"),
            (RowProblem::ProfileNotAllowed, "profile_not_allowed"),
            (RowProblem::KeyKnown, "key_known"),
            (RowProblem::NotFound, "not_found"),
        ];
        for (p, code) in all {
            assert_eq!(p.code(), code);
        }
    }
}
