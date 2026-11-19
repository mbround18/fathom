//! The version a runner or relay reports: its package version, plus the commit it was built from
//! when the build named one, so Keel can tell two builds of the same package version apart.

use keel_exec::build_version::build_version;

#[test]
fn no_revision_is_the_package_version() {
    assert_eq!(build_version("0.1.0", None), "0.1.0");
    assert_eq!(build_version("0.1.0", Some("")), "0.1.0");
}

#[test]
fn a_revision_adds_its_short_form_as_build_metadata() {
    assert_eq!(
        build_version("0.1.0", Some("13aab2b1aec11ed6ce97efb1a123094ee3fb406f")),
        "0.1.0+13aab2b1"
    );
}

#[test]
fn a_short_revision_is_kept_whole() {
    assert_eq!(build_version("0.1.0", Some("13aab2b")), "0.1.0+13aab2b");
}

#[test]
fn a_dirty_tree_says_so() {
    assert_eq!(
        build_version(
            "0.1.0",
            Some("13aab2b1aec11ed6ce97efb1a123094ee3fb406f-dirty")
        ),
        "0.1.0+13aab2b1.dirty"
    );
}

#[test]
fn upper_case_hex_is_lowered() {
    assert_eq!(
        build_version("0.1.0", Some("13AAB2B1AEC1")),
        "0.1.0+13aab2b1"
    );
}

#[test]
fn a_malformed_revision_is_ignored() {
    for bad in [
        "xyz1234",
        "13aab2",
        "13aab2b1 ",
        "-dirty",
        "13aab2b1+x",
        &"a".repeat(41),
    ] {
        assert_eq!(build_version("0.1.0", Some(bad)), "0.1.0", "{bad:?}");
    }
}

#[test]
fn the_result_fits_the_servers_version_column() {
    let v = build_version("0.1.0", Some(&format!("{}-dirty", "a".repeat(40))));
    assert!(v.len() <= 64, "{v}");
}
