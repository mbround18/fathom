//! `keel_protocol::AUDIT_KINDS` is the list of every action the server records, and the web
//! renders a sentence for each one. This keeps the list honest against the source:
//!
//! - every action written as a literal in an `audit::Entry` is on it, and
//! - every kind on it still appears as a literal somewhere in `src/`.
//!
//! Actions passed through a helper (`set_column`, `audit_write`, `governance::record`, ...) are
//! only caught by the second check, so add a new one to the list by hand.

use std::fs;
use std::path::Path;

use keel_protocol::AUDIT_KINDS;

fn sources(dir: &Path, out: &mut Vec<(String, String)>) {
    for entry in fs::read_dir(dir).expect("read src") {
        let path = entry.expect("entry").path();
        if path.is_dir() {
            sources(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            let text = fs::read_to_string(&path).expect("read file");
            out.push((path.display().to_string(), text));
        }
    }
}

fn all_sources() -> Vec<(String, String)> {
    let mut out = Vec::new();
    sources(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut out);
    assert!(!out.is_empty());
    out
}

/// The literal `action` of each `Entry { .. }` in `text`.
fn entry_actions(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    for (at, _) in text.match_indices("Entry {") {
        let block = &text[at..];
        let block = &block[..block.find('}').unwrap_or(block.len())];
        let Some(i) = block.find("action: \"") else {
            continue;
        };
        let rest = &block[i + "action: \"".len()..];
        if let Some(end) = rest.find('"') {
            found.push(rest[..end].to_owned());
        }
    }
    found
}

#[test]
fn every_literal_entry_action_is_a_kind() {
    let mut missing = Vec::new();
    for (file, text) in all_sources() {
        for action in entry_actions(&text) {
            if !AUDIT_KINDS.contains(&action.as_str()) {
                missing.push(format!("{file}: {action}"));
            }
        }
    }
    assert!(
        missing.is_empty(),
        "add these to keel_protocol::AUDIT_KINDS: {missing:#?}"
    );
}

#[test]
fn every_kind_is_still_written_somewhere() {
    let sources = all_sources();
    let stale: Vec<&str> = AUDIT_KINDS
        .iter()
        .copied()
        .filter(|k| {
            let quoted = format!("\"{k}\"");
            !sources.iter().any(|(_, text)| text.contains(&quoted))
        })
        .collect();
    assert!(
        stale.is_empty(),
        "no longer in apps/keel/server/src: {stale:?}"
    );
}

#[test]
fn the_scan_finds_entries() {
    let found: usize = all_sources()
        .iter()
        .map(|(_, t)| entry_actions(t).len())
        .sum();
    assert!(found > 50, "found only {found} literal entries");
}
