//! Automatic runs (spec 073): schedule bounds, whether standing sign-offs still hold, and what a
//! check found on a host. Pure rules: the server supplies the clock, the signers' current rights
//! and the plan.

use std::collections::BTreeSet;

use sha2::{Digest, Sha256};
use thiserror::Error;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

/// The shortest interval: 15 minutes.
pub const MIN_EVERY_MINUTES: u32 = 15;
/// The longest interval: 30 days.
pub const MAX_EVERY_MINUTES: u32 = 30 * 24 * 60;
/// How long a sign-off holds unless chosen otherwise.
pub const DEFAULT_SIGNOFF_DAYS: u16 = 90;
/// The longest a sign-off may hold.
pub const MAX_SIGNOFF_DAYS: u16 = 365;
/// A time of day missed by more than this is skipped, not caught up.
pub const LATE: Duration = Duration::HOUR;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Only ever checks.
    DryRun,
    /// Runs exactly what was signed off, on its schedule.
    Auto,
    /// Rolls out every new commit; checks on its schedule and fixes the drift that finds.
    Yolo,
}

impl Mode {
    /// Whether the mode ever changes a host.
    #[must_use]
    pub fn changes_hosts(self) -> bool {
        self != Self::DryRun
    }

    /// Sign-offs needed: what the policies ask for, and at least one when hosts are changed.
    #[must_use]
    pub fn signoffs_needed(self, requires_approval: bool, approvals_needed: u16) -> u16 {
        let asked = if requires_approval {
            approvals_needed.max(1)
        } else {
            0
        };
        if self.changes_hosts() {
            asked.max(1)
        } else {
            asked
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum ScheduleError {
    #[error("Run at least 15 minutes and at most 30 days apart.")]
    Interval,
    #[error("Choose at least one day of the week.")]
    Days,
    #[error("Choose a time between 00:00 and 23:59.")]
    Time,
    #[error("A sign-off lasts between 1 and 365 days.")]
    SignoffDays,
}

/// # Errors
///
/// The interval is out of bounds.
pub fn check_every(minutes: u32) -> Result<(), ScheduleError> {
    if (MIN_EVERY_MINUTES..=MAX_EVERY_MINUTES).contains(&minutes) {
        Ok(())
    } else {
        Err(ScheduleError::Interval)
    }
}

/// `days` are ISO weekdays (1 = Monday). The time zone is the database's to check.
///
/// # Errors
///
/// No day, an unknown or repeated day, or a time that does not exist.
pub fn check_weekly(days: &[u8], hour: u8, minute: u8) -> Result<(), ScheduleError> {
    let distinct: BTreeSet<u8> = days.iter().copied().collect();
    if days.is_empty() || distinct.len() != days.len() || !days.iter().all(|d| (1..=7).contains(d))
    {
        return Err(ScheduleError::Days);
    }
    if hour > 23 || minute > 59 {
        return Err(ScheduleError::Time);
    }
    Ok(())
}

/// # Errors
///
/// Out of bounds.
pub fn check_signoff_days(days: u16) -> Result<(), ScheduleError> {
    if (1..=MAX_SIGNOFF_DAYS).contains(&days) {
        Ok(())
    } else {
        Err(ScheduleError::SignoffDays)
    }
}

/// The turn after `due` for an interval: on the same beat, and always after `now`, so turns
/// missed while the server was down count once.
#[must_use]
pub fn next_every(due: OffsetDateTime, minutes: u32, now: OffsetDateTime) -> OffsetDateTime {
    let step = i64::from(minutes.max(1)) * 60;
    let behind = (now - due).whole_seconds().max(0);
    due + Duration::seconds(step * (behind / step + 1))
}

/// One sign-off with its signer's rights as they are now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Signoff {
    pub user: Uuid,
    pub expires_at: OffsetDateTime,
    /// Of what was signed ([`fingerprint`]).
    pub fingerprint: String,
    pub commit: String,
    /// The signer may still approve runs in the workspace.
    pub may_approve: bool,
    /// The signer still administers the workspace.
    pub administers: bool,
}

/// What a turn is held against.
#[derive(Debug, Clone, Copy)]
pub struct Terms<'a> {
    pub mode: Mode,
    pub needed: u16,
    pub four_eyes: bool,
    /// Who last changed what the automation does.
    pub author: Uuid,
    pub commit: &'a str,
    pub fingerprint: &'a str,
    pub now: OffsetDateTime,
}

/// Why sign-offs do not carry a turn, most telling first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unsigned {
    /// Never fully signed off.
    Missing,
    /// The repository moved since (Auto).
    CommitChanged,
    /// The hosts, their steps or the inventory changed since (Auto).
    PlanChanged,
    Expired,
    /// A signer may no longer sign this off.
    SignerLost,
    /// The policies ask for more now.
    PolicyStricter,
}

impl Signoff {
    /// Whether this sign-off counts now.
    fn holds(&self, t: &Terms<'_>) -> Result<(), Unsigned> {
        if t.mode == Mode::Auto {
            if self.commit != t.commit {
                return Err(Unsigned::CommitChanged);
            }
            if self.fingerprint != t.fingerprint {
                return Err(Unsigned::PlanChanged);
            }
        }
        if self.expires_at <= t.now {
            return Err(Unsigned::Expired);
        }
        let may = if t.mode == Mode::Yolo {
            self.administers
        } else {
            self.may_approve
        };
        if !may {
            return Err(Unsigned::SignerLost);
        }
        if t.four_eyes && self.user == t.author {
            return Err(Unsigned::PolicyStricter);
        }
        Ok(())
    }
}

/// How many distinct people's sign-offs count now.
#[must_use]
pub fn holding(signoffs: &[Signoff], t: &Terms<'_>) -> u16 {
    let who: BTreeSet<Uuid> = signoffs
        .iter()
        .filter(|s| s.holds(t).is_ok())
        .map(|s| s.user)
        .collect();
    u16::try_from(who.len()).unwrap_or(u16::MAX)
}

/// Whether the standing sign-offs carry a turn now.
///
/// # Errors
///
/// Too few hold; why.
pub fn authorize(signoffs: &[Signoff], t: &Terms<'_>) -> Result<(), Unsigned> {
    if holding(signoffs, t) >= t.needed {
        return Ok(());
    }
    if signoffs.is_empty() {
        return Err(Unsigned::Missing);
    }
    Err(signoffs
        .iter()
        .find_map(|s| s.holds(t).err())
        .unwrap_or(Unsigned::PolicyStricter))
}

/// A digest of exactly what a plan would run: the commit, the inventory revision, and each host
/// with its steps in order. Hosts may come in any order.
#[must_use]
pub fn fingerprint(commit: &str, revision: Uuid, hosts: &[(Uuid, Vec<String>)]) -> String {
    let mut hosts: Vec<_> = hosts.iter().collect();
    hosts.sort_by_key(|h| h.0);
    let doc = serde_json::json!({ "commit": commit, "revision": revision, "hosts": hosts });
    Sha256::digest(doc.to_string().as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// What a check found on one host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckResult {
    InSync,
    Drifted,
    /// The check did not get through every step and saw no change before that.
    Unchecked,
}

/// A change seen is drift even when a later step could not be checked.
#[must_use]
pub fn check_result(changes: usize, every_step_done: bool) -> CheckResult {
    match (changes, every_step_done) {
        (1.., _) => CheckResult::Drifted,
        (0, true) => CheckResult::InSync,
        (0, false) => CheckResult::Unchecked,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: OffsetDateTime = OffsetDateTime::UNIX_EPOCH;

    fn id(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }

    fn signed(user: u128) -> Signoff {
        Signoff {
            user: id(user),
            expires_at: NOW + Duration::DAY,
            fingerprint: "f1".into(),
            commit: "c1".into(),
            may_approve: true,
            administers: true,
        }
    }

    fn terms(mode: Mode, needed: u16) -> Terms<'static> {
        Terms {
            mode,
            needed,
            four_eyes: false,
            author: id(1),
            commit: "c1",
            fingerprint: "f1",
            now: NOW,
        }
    }

    #[test]
    fn changing_hosts_always_takes_a_signoff() {
        assert_eq!(Mode::DryRun.signoffs_needed(false, 1), 0);
        assert_eq!(Mode::DryRun.signoffs_needed(true, 2), 2);
        assert_eq!(Mode::Auto.signoffs_needed(false, 0), 1);
        assert_eq!(Mode::Yolo.signoffs_needed(true, 3), 3);
        assert_eq!(Mode::Auto.signoffs_needed(true, 0), 1);
    }

    #[test]
    fn schedule_bounds() {
        assert!(check_every(14).is_err() && check_every(15).is_ok());
        assert!(check_every(43_200).is_ok() && check_every(43_201).is_err());
        assert!(check_weekly(&[1, 7], 23, 59).is_ok());
        for days in [&[][..], &[0], &[8], &[2, 2]] {
            assert_eq!(check_weekly(days, 1, 0), Err(ScheduleError::Days));
        }
        assert_eq!(check_weekly(&[1], 24, 0), Err(ScheduleError::Time));
        assert_eq!(check_weekly(&[1], 0, 60), Err(ScheduleError::Time));
        assert!(check_signoff_days(0).is_err() && check_signoff_days(366).is_err());
        assert!(check_signoff_days(DEFAULT_SIGNOFF_DAYS).is_ok());
    }

    #[test]
    fn missed_intervals_count_once_and_keep_the_beat() {
        let due = NOW - Duration::minutes(1);
        assert_eq!(next_every(due, 15, NOW), NOW + Duration::minutes(14));
        assert_eq!(
            next_every(NOW - Duration::minutes(100), 30, NOW),
            NOW + Duration::minutes(20)
        );
        assert_eq!(next_every(NOW, 30, NOW), NOW + Duration::minutes(30));
    }

    #[test]
    fn auto_holds_only_for_exactly_what_was_signed() {
        let t = terms(Mode::Auto, 1);
        assert_eq!(authorize(&[], &t), Err(Unsigned::Missing));
        assert_eq!(authorize(&[signed(2)], &t), Ok(()));
        let moved = Terms {
            commit: "c2",
            fingerprint: "f2",
            ..t
        };
        assert_eq!(
            authorize(&[signed(2)], &moved),
            Err(Unsigned::CommitChanged)
        );
        let replanned = Terms {
            fingerprint: "f2",
            ..t
        };
        assert_eq!(
            authorize(&[signed(2)], &replanned),
            Err(Unsigned::PlanChanged)
        );
    }

    #[test]
    fn yolo_and_dry_run_hold_across_commits() {
        for mode in [Mode::Yolo, Mode::DryRun] {
            let t = Terms {
                commit: "c2",
                fingerprint: "f2",
                ..terms(mode, 1)
            };
            assert_eq!(authorize(&[signed(2)], &t), Ok(()));
        }
    }

    #[test]
    fn yolo_takes_an_admin() {
        let approver = Signoff {
            administers: false,
            ..signed(2)
        };
        let t = terms(Mode::Yolo, 1);
        assert_eq!(
            authorize(std::slice::from_ref(&approver), &t),
            Err(Unsigned::SignerLost)
        );
        assert_eq!(authorize(&[approver], &terms(Mode::Auto, 1)), Ok(()));
    }

    #[test]
    fn a_signoff_lapses_with_time_rights_and_policy() {
        let t = terms(Mode::Auto, 1);
        let late = Signoff {
            expires_at: NOW,
            ..signed(2)
        };
        assert_eq!(authorize(&[late], &t), Err(Unsigned::Expired));
        let lost = Signoff {
            may_approve: false,
            ..signed(2)
        };
        assert_eq!(authorize(&[lost], &t), Err(Unsigned::SignerLost));
        let two = Terms { needed: 2, ..t };
        assert_eq!(authorize(&[signed(2)], &two), Err(Unsigned::PolicyStricter));
        // The same person twice is one sign-off.
        assert_eq!(
            authorize(&[signed(2), signed(2)], &two),
            Err(Unsigned::PolicyStricter)
        );
        assert_eq!(authorize(&[signed(2), signed(3)], &two), Ok(()));
        let eyes = Terms {
            four_eyes: true,
            ..t
        };
        assert_eq!(
            authorize(&[signed(1)], &eyes),
            Err(Unsigned::PolicyStricter)
        );
        assert_eq!(authorize(&[signed(2)], &eyes), Ok(()));
    }

    #[test]
    fn nothing_needed_needs_nothing() {
        assert_eq!(authorize(&[], &terms(Mode::DryRun, 0)), Ok(()));
    }

    #[test]
    fn a_fingerprint_follows_steps_not_host_order() {
        let a = (id(1), vec!["base".to_owned(), "web".to_owned()]);
        let b = (id(2), vec!["base".to_owned()]);
        let f = fingerprint("c", id(9), &[a.clone(), b.clone()]);
        assert_eq!(f, fingerprint("c", id(9), &[b.clone(), a.clone()]));
        assert_eq!(f.len(), 64);
        let swapped = (id(1), vec!["web".to_owned(), "base".to_owned()]);
        assert_ne!(f, fingerprint("c", id(9), &[swapped, b.clone()]));
        assert_ne!(f, fingerprint("d", id(9), &[a.clone(), b.clone()]));
        assert_ne!(f, fingerprint("c", id(8), &[a, b]));
    }

    #[test]
    fn a_change_is_drift_even_when_the_check_broke_off() {
        assert_eq!(check_result(2, false), CheckResult::Drifted);
        assert_eq!(check_result(0, true), CheckResult::InSync);
        assert_eq!(check_result(0, false), CheckResult::Unchecked);
    }
}
