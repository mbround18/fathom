//! Spec 073: automatic runs. Dry run reports what would change, Auto runs under standing
//! sign-offs until the repository moves, YOLO rolls out each new commit. Time is a test clock and
//! turns are taken by calling the poller.

mod common;
mod converge_support;
mod repos;

use std::sync::Arc;

use converge_support::Fixture;
use keel_core::ports::TestClock;
use keel_exec::fake::{FakeRunner, Script};
use keel_protocol::{
    AutomationAction, AutomationInfo, AutomationMode, AutomationPauseReason, AutomationSchedule,
    AutomationSpec, AutomationState, AutomationTurn, AutomationTurnKind, CheckReport, Cmd, Event,
    HostCheckResult, TargetSelection,
};
use keel_server::automations::poll_once;
use keel_server::config::Config;
use keel_server::signin::Established;
use repos::{op_error, sign_in};
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

struct Fx {
    f: Fixture,
    clock: Arc<TestClock>,
}

type Shown = (AutomationInfo, Vec<AutomationTurn>, Option<CheckReport>);

impl Fx {
    async fn new(test: &str, approval: bool) -> Option<Self> {
        let mut f = Fixture::new(test, approval).await?;
        f.h.app.cfg = Arc::new(Config {
            automatic_runs: true,
            ..(*f.h.app.cfg).clone()
        });
        let clock = Arc::new(TestClock::new(OffsetDateTime::now_utc()));
        f.h.app.clock = clock.clone();
        Some(Self { f, clock })
    }

    /// Runners whose every step ends with `exit` after reporting one changed task on node-1.
    async fn runners(&self, exit: i32, drift: bool) -> Vec<keel_exec::fake::FakeHandle> {
        self.f
            .attach(|name, id| {
                let mut script = Script::finish(exit);
                if drift && name == "node-1" {
                    script = script.event(format!(
                        r#"{{"v":1,"event":"changed","host":"{name}","task":"Write config","task_id":"t2","action":"template","ignore_errors":false,"result":{{"changed":true,"diff":"hunter2"}}}}"#
                    ));
                }
                FakeRunner::new(id.to_string()).default_script(script)
            })
            .await
    }

    fn spec(&self, mode: AutomationMode) -> AutomationSpec {
        AutomationSpec {
            name: "Nightly".into(),
            binding_id: self.f.binding,
            hosts: TargetSelection::All,
            profiles: None,
            mode,
            schedule: AutomationSchedule::Every { minutes: 60 },
            signoff_days: 90,
        }
    }

    async fn preview_as(&self, who: &Established, cmd: Cmd) -> Vec<Event> {
        self.f.h.cmd_as(who, cmd).await
    }

    /// Previews `cmd` and confirms it as `who`; answers the confirmation's events.
    async fn done_as(&self, who: &Established, cmd: Cmd) -> Vec<Event> {
        let out = self.preview_as(who, cmd).await;
        let Some(Event::Preview(p)) = out.last() else {
            panic!("expected a preview, got {out:?}");
        };
        self.f.h.step_up(who).await;
        self.f
            .h
            .cmd_as(
                who,
                Cmd::ConfirmAutomation {
                    preview_token: p.preview_id,
                    step_up: None,
                },
            )
            .await
    }

    async fn done(&self, cmd: Cmd) -> Vec<Event> {
        self.done_as(&self.f.h.owner, cmd).await
    }

    fn save_cmd(&self, id: Option<Uuid>, spec: AutomationSpec) -> Cmd {
        Cmd::PreviewAutomationSave {
            workspace_id: self.f.h.workspace,
            automation_id: id,
            spec,
        }
    }

    async fn save(&self, id: Option<Uuid>, spec: AutomationSpec) -> Uuid {
        match self.done(self.save_cmd(id, spec)).await.as_slice() {
            [
                Event::Confirmed { .. },
                Event::AutomationChanged {
                    automation_id: Some(id),
                    ..
                },
            ] => *id,
            other => panic!("save: {other:?}"),
        }
    }

    fn action(id: Uuid, action: AutomationAction) -> Cmd {
        Cmd::PreviewAutomationAction {
            automation_id: id,
            action,
        }
    }

    async fn act(&self, id: Uuid, action: AutomationAction) -> Vec<Event> {
        let out = self.done(Self::action(id, action)).await;
        assert!(
            matches!(out.first(), Some(Event::Confirmed { .. })),
            "{action:?}: {out:?}"
        );
        out
    }

    async fn show(&self, id: Uuid) -> Shown {
        match self
            .f
            .h
            .cmd(Cmd::GetAutomation { automation_id: id })
            .await
            .as_slice()
        {
            [
                Event::Automation {
                    automation,
                    turns,
                    report,
                },
            ] => (automation.clone(), turns.clone(), report.clone()),
            other => panic!("get automation: {other:?}"),
        }
    }

    async fn poll(&self) {
        poll_once(&self.f.h.app).await.expect("poll");
    }

    /// An hour passes and the poller looks.
    async fn hour(&self) {
        self.clock.advance(Duration::minutes(61));
        self.poll().await;
    }

    /// Waits for the run of the latest turn and answers its state.
    async fn ran(&self, id: Uuid) -> (Uuid, String) {
        let (_, turns, _) = self.show(id).await;
        let run = turns
            .first()
            .and_then(|t| t.run_id)
            .unwrap_or_else(|| panic!("no run: {turns:?}"));
        (run, self.f.ended(run).await.0)
    }

    async fn push(&self, n: u32) -> String {
        let commit = self.f.src.commit("notes.txt", &n.to_string(), "notes");
        self.f.src.push();
        let out = self
            .f
            .h
            .cmd(Cmd::SyncBinding {
                binding: self.f.binding,
            })
            .await;
        assert!(
            matches!(out.as_slice(), [Event::BindingSynced { .. }]),
            "{out:?}"
        );
        commit
    }

    async fn member(&self, name: &str, role: &str) -> Established {
        let est = sign_in(&self.f.h.app, name, name).await;
        let team = Uuid::now_v7();
        let owner = &self.f.h.db.owner;
        for (sql, id) in [
            ("insert into teams (id, name) values ($1, $2::text)", team),
            (
                "with m as (insert into team_members (team_id, user_id) \
                   select t.id, $1 from teams t where t.name = $2) select 1",
                est.user.id,
            ),
        ] {
            sqlx::query(sql)
                .bind(id)
                .bind(name)
                .execute(owner)
                .await
                .expect("team");
        }
        sqlx::query("insert into grants (id, team_id, workspace_id, role) values ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(team)
            .bind(self.f.h.workspace)
            .bind(role)
            .execute(owner)
            .await
            .expect("grant");
        est
    }

    async fn sql(&self, sql: &'static str) {
        sqlx::query(sql)
            .execute(&self.f.h.db.owner)
            .await
            .expect("sql");
    }

    async fn drifted(&self) -> Vec<(String, bool)> {
        sqlx::query_as("select inventory_name, coalesce(drifted, false) from hosts order by 1")
            .fetch_all(&self.f.h.db.owner)
            .await
            .expect("hosts")
    }

    async fn audited(&self, action: &str) -> usize {
        self.f
            .h
            .audit_actions()
            .await
            .iter()
            .filter(|(a, _)| a == action)
            .count()
    }

    async fn finish(self) {
        self.f.h.finish().await;
    }
}

fn paused(a: &AutomationInfo) -> Option<AutomationPauseReason> {
    (a.state == AutomationState::Paused)
        .then(|| a.pause.as_ref().map(|p| p.reason))
        .flatten()
}

#[tokio::test]
async fn a_dry_run_reports_drift_and_a_real_run_clears_it() {
    let Some(x) = Fx::new("auto_dry", false).await else {
        return;
    };
    let _r = x.runners(0, true).await;
    let id = x.save(None, x.spec(AutomationMode::DryRun)).await;
    let (a, turns, report) = x.show(id).await;
    assert_eq!(a.state, AutomationState::Active, "no policy asks for more");
    assert_eq!(a.signoffs_needed, 0);
    assert!(turns.is_empty() && report.is_none());
    x.poll().await;
    assert!(x.show(id).await.1.is_empty(), "not due yet");

    x.hour().await;
    let (run, state) = x.ran(id).await;
    assert_eq!(state, "succeeded");
    let (_, turns, report) = x.show(id).await;
    assert_eq!(turns[0].kind, AutomationTurnKind::Check);
    let report = report.expect("report");
    assert_eq!(report.run_id, run);
    assert!(!report.outdated);
    assert_eq!((report.counts.drifted, report.counts.in_sync), (1, 1));
    assert_eq!(report.hosts[0].host, "node-1", "drift first");
    assert_eq!(report.hosts[0].result, HostCheckResult::Drifted);
    assert_eq!(report.hosts[0].changes[0].task, "Write config");
    assert!(
        !serde_json::to_string(&report)
            .expect("json")
            .contains("hunter2"),
        "task names only"
    );
    let info = match x.f.h.cmd(Cmd::GetRun { run }).await.as_slice() {
        [Event::Run { run, .. }] => run.clone(),
        other => panic!("run: {other:?}"),
    };
    assert_eq!(info.automation.expect("names it").name, "Nightly");
    assert!(info.check);
    assert_eq!(
        x.drifted().await,
        [("master-1".into(), false), ("node-1".into(), true)]
    );

    // The author triggers the full run for exactly what the check looked at.
    let mut target = x.f.target();
    target.expect_commit = Some(report.commit.clone());
    let (token, _) = x.f.plan(Cmd::PreviewConverge(target.clone())).await;
    let real = x.f.confirm(token).await;
    assert_eq!(x.f.ended(real).await.0, "succeeded");
    assert!(x.drifted().await.iter().all(|(_, d)| !d), "applied");

    // Once the repository moved, that check no longer says what would happen.
    x.push(1).await;
    assert!(x.show(id).await.2.expect("report").outdated);
    let out = x.f.h.cmd(Cmd::PreviewConverge(target)).await;
    assert_eq!(op_error(&out), "check_outdated");
    x.finish().await;
}

#[tokio::test]
async fn auto_runs_under_sign_offs_and_pauses_when_the_repository_moves() {
    let Some(x) = Fx::new("auto_auto", true).await else {
        return;
    };
    let _r = x.runners(0, false).await;
    let id = x.save(None, x.spec(AutomationMode::Auto)).await;
    let (a, ..) = x.show(id).await;
    assert_eq!(a.state, AutomationState::AwaitingSignoff);
    assert!(a.signoffs_needed >= 1);
    x.hour().await;
    assert!(x.show(id).await.1.is_empty(), "nothing runs unsigned");
    let out = x.f.h.cmd(Fx::action(id, AutomationAction::RunNow)).await;
    assert_eq!(op_error(&out), "not_signed");

    // An operator can't sign; the owner can, with a passkey.
    let op = x.member("olga", "operator").await;
    let out = x
        .preview_as(&op, Fx::action(id, AutomationAction::SignOff))
        .await;
    assert!(matches!(out.as_slice(), [Event::Denied { .. }]), "{out:?}");
    let out = x.f.h.cmd(Fx::action(id, AutomationAction::SignOff)).await;
    match out.as_slice() {
        [Event::AutomationPlan { expires_at, .. }, Event::Preview(p)] => {
            assert!(expires_at.is_some() && p.step_up);
        }
        other => panic!("sign-off preview: {other:?}"),
    }
    x.act(id, AutomationAction::SignOff).await;
    let (a, ..) = x.show(id).await;
    assert_eq!(a.state, AutomationState::Active);
    assert_eq!(a.cannot_sign.as_deref(), Some("already_signed"));

    x.hour().await;
    let (run, state) = x.ran(id).await;
    assert_eq!(state, "succeeded", "no further approval");
    let (_, turns, _) = x.show(id).await;
    assert_eq!(turns[0].kind, AutomationTurnKind::Run);
    let (trigger, signers): (String, Vec<String>) =
        sqlx::query_as("select trigger, automation_signers from runs where id = $1")
            .bind(run)
            .fetch_one(&x.f.h.db.owner)
            .await
            .expect("run");
    assert_eq!(trigger, "automatic");
    assert_eq!(signers.len(), 1);

    let commit = x.push(1).await;
    x.poll().await;
    let (a, turns, _) = x.show(id).await;
    assert_eq!(paused(&a), Some(AutomationPauseReason::CommitChanged));
    assert_eq!(turns.len(), 1, "the new commit did not run");
    x.hour().await;
    assert_eq!(x.show(id).await.1.len(), 1, "nor later");

    // Signing the new commit off sets it going again.
    x.act(id, AutomationAction::SignOff).await;
    let (a, ..) = x.show(id).await;
    assert_eq!(a.state, AutomationState::Active);
    assert_eq!(a.signoffs.len(), 1);
    assert_eq!(a.signoffs[0].commit, commit);
    x.hour().await;
    assert_eq!(x.ran(id).await.1, "succeeded");

    // A sign-off runs out.
    x.sql("update automation_signoffs set expires_at = signed_at + interval '1 minute'")
        .await;
    x.hour().await;
    let (a, ..) = x.show(id).await;
    assert_eq!(paused(&a), Some(AutomationPauseReason::SignoffExpired));
    assert_eq!(x.audited("automation.start").await, 2);
    x.finish().await;
}

#[tokio::test]
async fn auto_pauses_when_a_signer_loses_the_role_or_the_plan_changes() {
    let Some(x) = Fx::new("auto_signer", true).await else {
        return;
    };
    let _r = x.runners(0, false).await;
    let ann = x.member("ann", "approver").await;
    let id = x.save(None, x.spec(AutomationMode::Auto)).await;
    let sign = || Fx::action(id, AutomationAction::SignOff);
    x.done_as(&ann, sign()).await;
    assert_eq!(x.show(id).await.0.state, AutomationState::Active);
    sqlx::query("delete from team_members where user_id = $1")
        .bind(ann.user.id)
        .execute(&x.f.h.db.owner)
        .await
        .expect("remove");
    x.hour().await;
    let (a, turns, _) = x.show(id).await;
    assert_eq!(paused(&a), Some(AutomationPauseReason::SignerLost));
    assert!(turns.is_empty());

    // Signed off by someone who may; then a host's profiles change under it.
    x.act(id, AutomationAction::SignOff).await;
    assert_eq!(x.show(id).await.0.state, AutomationState::Active);
    sqlx::query("delete from host_profiles where host_id = $1")
        .bind(x.f.master)
        .execute(&x.f.h.db.owner)
        .await
        .expect("profiles");
    x.hour().await;
    let (a, ..) = x.show(id).await;
    assert_eq!(paused(&a), Some(AutomationPauseReason::PlanChanged));

    // A plan that changes between the preview and the yes is not signed.
    let out = x.f.h.cmd(sign()).await;
    let Some(Event::Preview(p)) = out.last() else {
        panic!("{out:?}");
    };
    x.push(7).await;
    let out =
        x.f.h
            .cmd(Cmd::ConfirmAutomation {
                preview_token: p.preview_id,
                step_up: None,
            })
            .await;
    assert_eq!(op_error(&out[1..]), "plan_changed");
    x.finish().await;
}

#[tokio::test]
async fn yolo_rolls_out_each_commit_once_and_checks_on_its_schedule() {
    let Some(x) = Fx::new("auto_yolo", true).await else {
        return;
    };
    let _r = x.runners(0, false).await;
    let id = x.save(None, x.spec(AutomationMode::Yolo)).await;
    // An approver is not enough for commits nobody has seen.
    let ann = x.member("ann", "approver").await;
    let out = x
        .preview_as(&ann, Fx::action(id, AutomationAction::SignOff))
        .await;
    assert!(matches!(out.as_slice(), [Event::Denied { .. }]), "{out:?}");
    x.act(id, AutomationAction::SignOff).await;
    x.poll().await;
    assert!(
        x.show(id).await.1.is_empty(),
        "the commit signed at is where it starts from"
    );

    let commit = x.push(1).await;
    x.poll().await;
    x.poll().await;
    assert_eq!(x.ran(id).await.1, "succeeded");
    x.poll().await;
    let (a, turns, _) = x.show(id).await;
    assert_eq!(turns.len(), 1, "once: {turns:?}");
    assert_eq!(turns[0].kind, AutomationTurnKind::Run);
    assert_eq!(a.rolled_commit.as_deref(), Some(commit.as_str()));
    assert_eq!(
        a.state,
        AutomationState::Active,
        "a commit does not pause it"
    );

    x.hour().await;
    assert_eq!(x.ran(id).await.1, "succeeded");
    let (_, turns, report) = x.show(id).await;
    assert_eq!(turns[0].kind, AutomationTurnKind::Check);
    assert_eq!(report.expect("report").counts.in_sync, 2);

    // Run now is a check as well.
    match x.act(id, AutomationAction::RunNow).await.as_slice() {
        [
            Event::Confirmed { .. },
            Event::ConvergeStarted { run_id },
            Event::AutomationChanged { .. },
        ] => {
            assert_eq!(x.f.ended(*run_id).await.0, "succeeded");
            assert_eq!(x.show(id).await.1[0].kind, AutomationTurnKind::Check);
        }
        other => panic!("run now: {other:?}"),
    }
    x.finish().await;
}

#[tokio::test]
async fn yolo_fixes_the_drift_its_scheduled_check_finds_once() {
    let Some(x) = Fx::new("auto_yolo_drift", true).await else {
        return;
    };
    let _r = x.runners(0, true).await;
    // Drift that a dry run found is not for YOLO to fix the moment it is signed off.
    let id = x.save(None, x.spec(AutomationMode::DryRun)).await;
    x.act(id, AutomationAction::SignOff).await;
    x.hour().await;
    x.ran(id).await;
    x.save(Some(id), x.spec(AutomationMode::Yolo)).await;
    x.act(id, AutomationAction::SignOff).await;
    x.poll().await;
    assert_eq!(x.show(id).await.1.len(), 1, "signing off starts nothing");

    // Neither is what a person's own check finds.
    x.clock.advance(Duration::minutes(1));
    x.act(id, AutomationAction::RunNow).await;
    x.ran(id).await;
    x.poll().await;
    assert_eq!(x.show(id).await.1.len(), 2, "a check by hand only reports");

    x.hour().await;
    let (check, state) = x.ran(id).await;
    assert_eq!(state, "succeeded");
    assert_eq!(x.show(id).await.1[0].kind, AutomationTurnKind::Check);

    // "Pause all" keeps the fix waiting.
    x.sql("update workspaces set automations_held_at = now()")
        .await;
    x.poll().await;
    assert_eq!(x.show(id).await.1[0].run_id, Some(check));
    x.sql("update workspaces set automations_held_at = null")
        .await;

    x.poll().await;
    let (fix, state) = x.ran(id).await;
    assert_eq!(state, "succeeded");
    let (a, turns, _) = x.show(id).await;
    assert_eq!(turns.len(), 4, "{turns:?}");
    assert_eq!(turns[0].kind, AutomationTurnKind::Run);
    assert_eq!(turns[0].reason.as_deref(), Some("drift"));
    assert_eq!(a.state, AutomationState::Active);
    let hosts: Vec<String> =
        sqlx::query_scalar("select unnest(resolved_hosts) from runs where id = $1")
            .bind(fix)
            .fetch_all(&x.f.h.db.owner)
            .await
            .expect("hosts");
    assert_eq!(hosts, ["node-1"], "only the host that drifted");
    assert!(x.drifted().await.iter().all(|(_, d)| !d), "fixed");
    x.poll().await;
    x.poll().await;
    assert_eq!(x.show(id).await.1.len(), 4, "once per check");
    x.finish().await;
}

#[tokio::test]
async fn yolo_leaves_drift_alone_when_somebody_got_there_first() {
    let Some(x) = Fx::new("auto_yolo_stale", true).await else {
        return;
    };
    let _r = x.runners(0, true).await;
    let id = x.save(None, x.spec(AutomationMode::Yolo)).await;
    x.act(id, AutomationAction::SignOff).await;

    // Paused and resumed after the check: the next check decides.
    x.hour().await;
    x.ran(id).await;
    x.clock.advance(Duration::minutes(1));
    x.act(id, AutomationAction::Pause).await;
    x.poll().await;
    x.act(id, AutomationAction::Resume).await;
    x.poll().await;
    assert_eq!(x.show(id).await.1.len(), 1, "an old check is not acted on");

    // Fixed by a person in the meantime.
    x.hour().await;
    x.ran(id).await;
    x.sql("update hosts set drifted = false").await;
    x.poll().await;
    assert_eq!(x.show(id).await.1.len(), 2);

    // A new commit goes to every host instead.
    x.hour().await;
    x.ran(id).await;
    x.push(1).await;
    x.poll().await;
    x.ran(id).await;
    x.poll().await;
    let (_, turns, _) = x.show(id).await;
    assert_eq!(turns.len(), 4, "{turns:?}");
    assert_eq!(turns[0].reason, None, "a rollout, not a fix");
    x.finish().await;
}

#[tokio::test]
async fn a_failed_rollout_pauses_and_is_not_repeated() {
    let Some(x) = Fx::new("auto_failed", true).await else {
        return;
    };
    let _r = x.runners(2, false).await;
    let id = x.save(None, x.spec(AutomationMode::Yolo)).await;
    x.act(id, AutomationAction::SignOff).await;
    x.push(1).await;
    x.poll().await;
    let (run, state) = x.ran(id).await;
    assert_eq!(state, "failed");
    x.poll().await;
    let (a, ..) = x.show(id).await;
    assert_eq!(paused(&a), Some(AutomationPauseReason::RunFailed));
    assert_eq!(a.pause.expect("pause").run_id, Some(run));

    x.act(id, AutomationAction::Resume).await;
    x.poll().await;
    let (a, turns, _) = x.show(id).await;
    assert_eq!(
        a.state,
        AutomationState::Active,
        "the same failure counts once"
    );
    assert_eq!(turns.len(), 1, "and is not replayed");
    // The next commit is another matter.
    x.push(2).await;
    x.poll().await;
    assert_eq!(x.show(id).await.1.len(), 2);
    x.ran(id).await;
    x.finish().await;
}

#[tokio::test]
async fn it_never_displaces_a_run_and_a_held_workspace_starts_nothing() {
    let Some(x) = Fx::new("auto_busy", false).await else {
        return;
    };
    let _r =
        x.f.attach(|_, id| FakeRunner::new(id.to_string()).default_script(Script::hang()))
            .await;
    let id = x.save(None, x.spec(AutomationMode::DryRun)).await;
    let mine = x.f.start().await;
    x.hour().await;
    x.hour().await;
    let (_, turns, _) = x.show(id).await;
    assert_eq!(turns.len(), 1, "the same reason is one entry: {turns:?}");
    assert_eq!(turns[0].kind, AutomationTurnKind::Skipped);
    assert_eq!(turns[0].reason.as_deref(), Some("busy"));
    assert_eq!(turns[0].count, 2);
    assert_eq!(x.audited("automation.skip").await, 1);
    let open: bool = sqlx::query_scalar("select ended_at is null from runs where id = $1")
        .bind(mine)
        .fetch_one(&x.f.h.db.owner)
        .await
        .expect("run");
    assert!(open, "a person's run goes on");

    let hold = |held| Cmd::PreviewAutomationsHold {
        workspace_id: x.f.h.workspace,
        held,
    };
    x.done(hold(true)).await;
    x.hour().await;
    let (a, turns, _) = x.show(id).await;
    assert_eq!(turns[0].reason.as_deref(), Some("held"));
    assert_eq!(a.state, AutomationState::Active);
    let out = x.f.h.cmd(Fx::action(id, AutomationAction::RunNow)).await;
    assert_eq!(op_error(&out), "held");
    match x
        .f
        .h
        .cmd(Cmd::ListAutomations {
            workspace_id: x.f.h.workspace,
        })
        .await
        .as_slice()
    {
        [
            Event::Automations {
                held, automations, ..
            },
        ] => {
            assert!(*held);
            assert_eq!(automations.len(), 1);
        }
        other => panic!("list: {other:?}"),
    }
    x.done(hold(false)).await;
    assert_eq!(x.audited("automation.release").await, 1);
    x.finish().await;
}

#[tokio::test]
async fn editing_voids_sign_offs_only_when_it_does_something_else() {
    let Some(x) = Fx::new("auto_edit", true).await else {
        return;
    };
    let _r = x.runners(0, false).await;
    let mut spec = x.spec(AutomationMode::Auto);
    let id = x.save(None, spec.clone()).await;
    x.act(id, AutomationAction::SignOff).await;
    spec.name = "Weekly".into();
    spec.schedule = AutomationSchedule::Weekly {
        days: vec![7, 1],
        hour: 3,
        minute: 30,
        timezone: "Europe/London".into(),
    };
    x.save(Some(id), spec.clone()).await;
    let (a, ..) = x.show(id).await;
    assert_eq!(a.state, AutomationState::Active);
    assert_eq!(a.signoffs.len(), 1);
    assert!(matches!(&a.spec.schedule,
        AutomationSchedule::Weekly { days, hour: 3, minute: 30, .. } if days == &[1, 7]));

    // More than an hour late is not made up for a time of the week.
    x.sql("update automations set next_at = next_at - interval '8 days'")
        .await;
    x.poll().await;
    let (a, turns, _) = x.show(id).await;
    let next = OffsetDateTime::parse(&a.next_at, &time::format_description::well_known::Rfc3339)
        .expect("next");
    assert!(next > keel_core::ports::Clock::now(&*x.clock));
    assert_eq!(turns[0].reason.as_deref(), Some("late"));

    // A pause survives a new name; other hosts want new sign-offs.
    x.act(id, AutomationAction::Pause).await;
    spec.name = "Sundays".into();
    x.save(Some(id), spec.clone()).await;
    let (a, ..) = x.show(id).await;
    assert_eq!(paused(&a), Some(AutomationPauseReason::Person));
    spec.hosts = TargetSelection::Hosts {
        ids: vec![x.f.node],
    };
    let out = x.f.h.cmd(x.save_cmd(Some(id), spec.clone())).await;
    assert!(
        matches!(
            out.first(),
            Some(Event::AutomationPlan {
                voids_signoffs: true,
                ..
            })
        ),
        "{out:?}"
    );
    x.save(Some(id), spec.clone()).await;
    let (a, ..) = x.show(id).await;
    assert_eq!(a.state, AutomationState::AwaitingSignoff);
    assert!(a.signoffs.is_empty() && a.pause.is_none());

    // What can't be saved.
    let refused = async |s: AutomationSpec| op_error(&x.f.h.cmd(x.save_cmd(None, s)).await);
    assert_eq!(refused(spec.clone()).await, "name_taken");
    spec.name = "Other".into();
    spec.schedule = AutomationSchedule::Every { minutes: 1 };
    assert_eq!(refused(spec.clone()).await, "invalid_schedule");
    spec.schedule = AutomationSchedule::Weekly {
        days: vec![1],
        hour: 3,
        minute: 0,
        timezone: "Mars/Base".into(),
    };
    assert_eq!(refused(spec).await, "invalid_timezone");

    // Removing the binding names what goes with it.
    let out =
        x.f.h
            .cmd(Cmd::PreviewBindingRemove {
                binding: x.f.binding,
            })
            .await;
    match out.as_slice() {
        [Event::Preview(p)] => assert!(p.summary.contains("Sundays"), "{}", p.summary),
        other => panic!("{other:?}"),
    }
    x.act(id, AutomationAction::Delete).await;
    let out = x.f.h.cmd(Cmd::GetAutomation { automation_id: id }).await;
    assert_eq!(op_error(&out), "not_found");
    x.finish().await;
}

#[tokio::test]
async fn four_eyes_keeps_the_author_from_signing_and_others_only_look() {
    let Some(x) = Fx::new("auto_eyes", false).await else {
        return;
    };
    let _r = x.runners(0, false).await;
    sqlx::query(
        "update approval_policies set requires_approval = true, four_eyes = true where priority = 1",
    )
    .execute(&x.f.h.db.owner)
    .await
    .expect("policy");
    let id = x.save(None, x.spec(AutomationMode::Auto)).await;
    let (a, ..) = x.show(id).await;
    assert_eq!(a.cannot_sign.as_deref(), Some("author"));
    let sign = Fx::action(id, AutomationAction::SignOff);
    assert_eq!(op_error(&x.f.h.cmd(sign.clone()).await), "four_eyes");
    let ann = x.member("ann", "approver").await;
    x.done_as(&ann, sign.clone()).await;
    assert_eq!(x.show(id).await.0.state, AutomationState::Active);

    let vic = x.member("vic", "viewer").await;
    let look = x
        .preview_as(&vic, Cmd::GetAutomation { automation_id: id })
        .await;
    assert!(matches!(look.as_slice(), [Event::Automation { .. }]));
    for cmd in [
        x.save_cmd(None, x.spec(AutomationMode::DryRun)),
        sign,
        Fx::action(id, AutomationAction::Pause),
        Fx::action(id, AutomationAction::RunNow),
        Cmd::PreviewAutomationsHold {
            workspace_id: x.f.h.workspace,
            held: true,
        },
    ] {
        let out = x.preview_as(&vic, cmd).await;
        assert!(matches!(out.as_slice(), [Event::Denied { .. }]), "{out:?}");
    }
    x.finish().await;
}

#[tokio::test]
async fn a_check_that_could_not_finish_proves_nothing_and_does_not_pause() {
    let Some(x) = Fx::new("auto_unchecked", false).await else {
        return;
    };
    let _r = x.runners(2, false).await;
    x.sql("update hosts set drifted = true, drift_checked_at = now()")
        .await;
    let id = x.save(None, x.spec(AutomationMode::DryRun)).await;
    x.hour().await;
    assert_eq!(x.ran(id).await.1, "failed");
    x.poll().await;
    let (a, _, report) = x.show(id).await;
    assert_eq!(
        a.state,
        AutomationState::Active,
        "only a real run pauses it"
    );
    let report = report.expect("report");
    assert_eq!(report.counts.unchecked, 2);
    assert!(report.hosts.iter().all(|h| h.failed_job.is_some()));
    assert!(x.drifted().await.iter().all(|(_, d)| *d), "still drifted");
    x.finish().await;
}
