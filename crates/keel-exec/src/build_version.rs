//! The version a runner or relay reports in its `Hello`, join request and host facts.
//!
//! Every build of one package version used to report the same `0.1.0`, so Keel's Hosts page could
//! not tell a rolled-out runner from the one it replaced. A release build sets
//! `KEEL_BUILD_REVISION` (the commit, as the image's `REVISION`, optionally ending `-dirty`) at
//! compile time; each binary passes it here with its own `CARGO_PKG_VERSION`:
//!
//! ```
//! let v = keel_exec::build_version::build_version(
//!     env!("CARGO_PKG_VERSION"),
//!     option_env!("KEEL_BUILD_REVISION"),
//! );
//! ```

/// How much of the commit to keep: the short form `git log --oneline` prints in this repository.
const SHORT: usize = 8;

/// `pkg`, plus `+<short commit>` (and `.dirty`) as semver build metadata when `revision` is a
/// commit: 7 to 40 hex characters, optionally ending `-dirty`. A missing, empty or malformed
/// revision gives `pkg` alone, so a build never claims a commit it cannot name.
#[must_use]
pub fn build_version(pkg: &str, revision: Option<&str>) -> String {
    let Some(rev) = revision.filter(|r| !r.is_empty()) else {
        return pkg.to_owned();
    };
    let (sha, dirty) = match rev.strip_suffix("-dirty") {
        Some(sha) => (sha, true),
        None => (rev, false),
    };
    if !(7..=40).contains(&sha.len()) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return pkg.to_owned();
    }
    let short = sha[..sha.len().min(SHORT)].to_ascii_lowercase();
    if dirty {
        format!("{pkg}+{short}.dirty")
    } else {
        format!("{pkg}+{short}")
    }
}
