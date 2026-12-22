# Implementation Plan: Keel host actions

**Branch**: `072-keel-host-actions` | **Date**: 2026-12-22 | **Spec**: [spec.md](./spec.md)

## Summary

Mostly a web change over what Keel already does. The server gains a narrowing field on the converge
target, kept on the run for its retry, and a stricter approval rule for a run limited to a list.

## Technical Context

Rust (axum, sqlx) in `apps/keel/server`, `crates/keel-core`, `crates/keel-protocol`; React/TypeScript
in `apps/keel/web`; PostgreSQL. No new dependency, no new feature flag (`KEEL_CONVERGE` governs).

## Constitution Check

- **I Explicit mutation**: every action opens the existing preview and confirm. Pass.
- **II One contract**: the wire change is one optional field, defaulted; bindings regenerated. Pass.
- **III Tested at the boundaries**: core and server tests for narrowing, retry and approval; e2e for
  each story. Pass.
- **IV Density scales with width**: 360 px and 1280 px in the e2e specs. Pass.

## Decisions

1. **Name.** Actions, the host panel's section, the dialog and its confirm say "Run profiles".
   "Converge" stays the record's name (run kind, run page, enrolment). Renaming the record too was
   rejected: it touches stored data, links and spec 068's vocabulary for no gain to this story.
2. **Narrow on the server.** `ConvergeTarget.profiles: Option<Vec<String>>`; absent means all. The
   plan uses chosen ∩ assigned. `Some([])` is refused (`no_profiles`). The role rule is unchanged: the
   caller needs Operate over the host as before, whatever they chose.
3. **The chooser sits in the preview.** Its options are the union of the first, un-narrowed plan's
   host profiles. Each toggle asks again; the store takes only the reply to its latest ask.
4. **Kept with the run.** `runs.converge_profiles text[]`, null for all. Retry reads it. The summary
   (passkey prompt, approval) and the audit context name it.
5. **Upgrade is the repository's job named `upgrade`.** No server concept: the web finds it in the
   catalog and opens the start dialog with hosts chosen. Hidden when missing or blocked.
6. **Host choice is the existing `limit`**: names joined by commas. All eligible hosts chosen sends no
   limit. The 256-byte bound stays; the dialog says so when a choice is longer.
7. **Approval of a limited run.** Policies match the limit's text, so `node-1,db-1` could match a lenient
   `node-*` policy, and naming hosts could step around a policy on the job's own limit. The run now
   takes the strictest of: the limit as given, each term, and the job's own limit. It is never looser
   than before. The explanation shown is the strictest one's.
8. **Sync line** is one component over the catalog store, on Hosts and Repository → Jobs.

## Data model

`runs.converge_profiles text[]` (nullable), migration `0024_converge_profiles.sql`. Additive: the
previous image ignores it, so rolling back is safe.

## Contract

```text
ConvergeTarget { binding_id, hosts, check?, profiles?: string[] | null }
OpError no_profiles: "Choose at least one profile."
```

## Validation

- `cargo test -p keel-core policy`, `cargo test -p keel-protocol`, `cargo test -p keel-server --test converge`
- `pnpm --filter @companion/keel-web test`; e2e `tests/e2e/s072`, `tests/e2e/s068`
- Then the `shared` and `keel` gates once on the finished branch.
