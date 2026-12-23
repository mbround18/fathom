/**
 * Automatic runs (spec 073) for the fake backend: rules kept in memory, answering as the server does.
 *
 * - Making one turns the `automatic_runs` flag on in the build the server reports.
 * - `PreviewAutomationSave` and signing off answer `AutomationPlan` then `Preview`, the other previews
 *   `Preview` alone; only signing off asks for a passkey. `ConfirmAutomation` applies one preview once,
 *   and pushes nothing else: `AutomationChanged` is in its answer.
 * - Saving voids the sign-offs unless only the name or the schedule moved.
 * - `report()` files a check's report; `GetCheckReport` answers `not_found` for a run without one.
 */
import type {
  AutomationInfo,
  AutomationSpec,
  AutomationTurn,
  CheckReport,
  Cmd,
  ConvergePlan,
  Event,
  HostCheck,
} from '../../src/protocol/wire'
import type { FakeBackend } from './fake-backend'
import type { FakeConverge } from './fake-converge'
import { HEAD } from './fake-repos'

export const NEXT = '2099-01-05T02:30:00Z'
export const EXPIRES = '2099-02-01T00:00:00Z'
const AT = '2026-12-01T02:30:00Z'

type Spec = Partial<AutomationSpec>

export function automationSpec(over: Spec = {}): AutomationSpec {
  return {
    name: 'nightly',
    binding_id: 'binding-ops',
    hosts: { kind: 'all' },
    profiles: null,
    mode: 'dry_run',
    schedule: { kind: 'every', minutes: 1440 },
    signoff_days: 30,
    ...over,
  }
}

export function signOff(name: string, commit = HEAD): AutomationInfo['signoffs'][number] {
  return { user: `user-${name.toLowerCase()}`, name, at: AT, expires_at: EXPIRES, commit }
}

export function turn(over: Partial<AutomationTurn> = {}): AutomationTurn {
  return {
    id: 'turn-1',
    at: AT,
    last_at: AT,
    count: 1,
    kind: 'check',
    reason: null,
    commit: HEAD,
    run_id: 'run-check',
    run_state: 'succeeded',
    drift: null,
    ...over,
  }
}

export function hostCheck(host: string, result: HostCheck['result'], over: Partial<HostCheck> = {}): HostCheck {
  return { host_id: `host-${host}`, host, result, failed_job: null, changes: [], more: 0, ...over }
}

export function checkReport(run_id: string, hosts: HostCheck[], over: Partial<CheckReport> = {}): CheckReport {
  const count = (r: HostCheck['result']) => hosts.filter((h) => h.result === r).length
  return {
    run_id,
    binding_id: 'binding-ops',
    commit: HEAD,
    outdated: false,
    profiles: null,
    finished_at: AT,
    counts: { in_sync: count('in_sync'), drifted: count('drifted'), unchecked: count('unchecked') },
    hosts,
    ...over,
  }
}

interface Entry {
  automation: AutomationInfo
  turns: AutomationTurn[]
  report: string | null
}

type Refused = { code: string; message: string } | null

export class FakeAutomations {
  readonly entries: Entry[] = []
  readonly reports = new Map<string, CheckReport>()
  held = false
  /** Sign-offs a mode needs. */
  needs: Record<AutomationSpec['mode'], number> = { dry_run: 0, auto: 1, yolo: 2 }
  /** Refuses the next save or action with this. */
  refuse: Refused = null
  /** Lets the next change through its preview, then refuses it after `Confirmed`, as the server may. */
  refuseLate: Refused = null
  private readonly previews = new Map<string, () => Event[]>()
  private seq = 0
  private readonly backend: FakeBackend
  private readonly converge: FakeConverge
  private readonly workspace: string

  constructor(backend: FakeBackend, converge: FakeConverge, workspace: string) {
    this.backend = backend
    this.converge = converge
    this.workspace = workspace
    backend.updates.status.running.flags = ['automatic_runs']
    for (const type of [
      'ListAutomations',
      'GetAutomation',
      'GetCheckReport',
      'PreviewAutomationSave',
      'PreviewAutomationAction',
      'PreviewAutomationsHold',
      'ConfirmAutomation',
    ] as const)
      backend.on(type, (cmd) => this.respond(cmd))
  }

  add(spec: Spec = {}, over: Partial<AutomationInfo> = {}, rest: Partial<Omit<Entry, 'automation'>> = {}): AutomationInfo {
    const full = automationSpec(spec)
    const needed = this.needs[full.mode]
    const signoffs = over.signoffs ?? []
    const automation: AutomationInfo = {
      id: `auto-${String(++this.seq)}`,
      workspace: this.workspace,
      spec: full,
      state: signoffs.length >= needed ? 'active' : 'awaiting_signoff',
      pause: null,
      author: 'user-ada',
      author_name: 'Ada Lovelace',
      next_at: NEXT,
      commit: HEAD,
      rolled_commit: null,
      signoffs,
      signoffs_needed: needed,
      signoffs_held: signoffs.length,
      cannot_sign: needed === 0 ? 'not_needed' : null,
      last_turn: rest.turns?.[0] ?? null,
      ...over,
    }
    this.entries.push({ automation, turns: rest.turns ?? [], report: rest.report ?? null })
    return automation
  }

  report(report: CheckReport): CheckReport {
    this.reports.set(report.run_id, report)
    return report
  }

  /** Changes one as the server's scheduler would, and pushes that it did. */
  change(id: string, over: Partial<AutomationInfo>): void {
    Object.assign(this.find(id).automation, over)
    this.backend.push(this.changed(id))
  }

  private find(id: string): Entry {
    const entry = this.entries.find((e) => e.automation.id === id)
    if (!entry) throw new Error(`no automatic run ${id}`)
    return entry
  }

  private changed(automation_id: string | null): Event {
    return { type: 'AutomationChanged', data: { workspace_id: this.workspace, automation_id } }
  }

  private plan(spec: AutomationSpec): ConvergePlan {
    return this.converge.planFor({
      binding_id: spec.binding_id,
      hosts: spec.hosts,
      profiles: spec.profiles,
      check: spec.mode === 'dry_run',
    })
  }

  private preview(action: string, summary: string, step_up: boolean, apply: () => Event[]): Event {
    const preview_id = `auto-preview-${String(++this.seq)}`
    this.previews.set(preview_id, apply)
    return { type: 'Preview', data: { preview_id, action, summary, affected: [], step_up, expires_at: EXPIRES } }
  }

  private withPlan(spec: AutomationSpec, voids_signoffs: boolean, expires_at: string | null, preview: Event): Event[] {
    if (preview.type !== 'Preview') throw new Error('not a preview')
    return [
      {
        type: 'AutomationPlan',
        data: {
          preview_token: preview.data.preview_id,
          plan: this.plan(spec),
          next_at: NEXT,
          signoffs_needed: this.needs[spec.mode],
          expires_at,
          voids_signoffs,
        },
      },
      preview,
    ]
  }

  private respond(cmd: Cmd): Event[] {
    const confirmed: Event = {
      type: 'Confirmed',
      data: { preview_id: cmd.type === 'ConfirmAutomation' ? cmd.data.preview_token : `auto-preview-${String(this.seq + 1)}` },
    }
    if (this.refuse && (cmd.type === 'PreviewAutomationSave' || cmd.type === 'PreviewAutomationAction')) {
      const data = this.refuse
      this.refuse = null
      return [{ type: 'OpError', data }]
    }
    switch (cmd.type) {
      case 'ListAutomations':
        return [
          {
            type: 'Automations',
            data: { workspace_id: this.workspace, held: this.held, automations: this.entries.map((e) => e.automation) },
          },
        ]
      case 'GetAutomation': {
        const entry = this.entries.find((e) => e.automation.id === cmd.data.automation_id)
        if (!entry) return [{ type: 'OpError', data: { code: 'not_found', message: 'No such automatic run.' } }]
        const report = entry.report === null ? null : (this.reports.get(entry.report) ?? null)
        return [{ type: 'Automation', data: { automation: entry.automation, turns: entry.turns, report } }]
      }
      case 'GetCheckReport': {
        const report = this.reports.get(cmd.data.run_id)
        return report
          ? [{ type: 'CheckReport', data: report }]
          : [{ type: 'OpError', data: { code: 'not_found', message: 'That run has no check report.' } }]
      }
      case 'PreviewAutomationSave': {
        const { automation_id, spec } = cmd.data
        if (automation_id === null)
          return this.withPlan(
            spec,
            false,
            null,
            this.preview('automation_create', `Make the automatic run ${spec.name}`, false, () => [
              confirmed,
              this.changed(this.add(spec).id),
            ]),
          )
        const a = this.find(automation_id).automation
        const covers = (s: AutomationSpec) => JSON.stringify([s.binding_id, s.hosts, s.profiles, s.mode])
        const voids = a.signoffs.length > 0 && covers(a.spec) !== covers(spec)
        return this.withPlan(
          spec,
          voids,
          null,
          this.preview('automation_update', `Change the automatic run ${spec.name}`, false, () => {
            const needed = this.needs[spec.mode]
            a.spec = spec
            if (voids || needed !== a.signoffs_needed)
              Object.assign(a, { signoffs: [], signoffs_held: 0, state: needed === 0 ? 'active' : 'awaiting_signoff', pause: null })
            a.signoffs_needed = needed
            return [confirmed, this.changed(a.id)]
          }),
        )
      }
      case 'PreviewAutomationAction':
        return this.action(this.find(cmd.data.automation_id), cmd.data.action, confirmed)
      case 'PreviewAutomationsHold': {
        const { held } = cmd.data
        return [
          this.preview('automations_hold', held ? 'Pause all automatic runs' : 'Resume automatic runs', false, () => {
            this.held = held
            return [confirmed, this.changed(null)]
          }),
        ]
      }
      case 'ConfirmAutomation': {
        const apply = this.previews.get(cmd.data.preview_token)
        if (!apply) return [{ type: 'OpError', data: { code: 'preview_stale', message: 'That preview is gone. Preview again.' } }]
        this.previews.delete(cmd.data.preview_token)
        if (this.refuseLate) {
          const data = this.refuseLate
          this.refuseLate = null
          return [
            { type: 'Confirmed', data: { preview_id: cmd.data.preview_token } },
            { type: 'OpError', data },
          ]
        }
        return apply()
      }
      default:
        throw new Error(`fake automations got ${cmd.type}`)
    }
  }

  private action(entry: Entry, action: string, confirmed: Event): Event[] {
    const a = entry.automation
    const { name } = a.spec
    const simple = (summary: string, apply: () => void): Event[] => [
      this.preview(`automation_${action}`, summary, false, () => {
        apply()
        return [confirmed, this.changed(a.id)]
      }),
    ]
    switch (action) {
      case 'sign_off':
        return this.withPlan(
          a.spec,
          false,
          EXPIRES,
          this.preview('automation_sign_off', `Sign off the automatic run ${name}`, true, () => {
            // A sign-off of another commit no longer counts.
            const kept = a.signoffs.filter((s) => s.commit === a.commit)
            a.signoffs = [...kept, signOff(this.backend.me?.display_name ?? 'Someone', a.commit ?? HEAD)]
            a.signoffs_held = a.signoffs.length
            a.cannot_sign = 'already_signed'
            if (a.signoffs_held >= a.signoffs_needed) Object.assign(a, { state: 'active', pause: null })
            else Object.assign(a, { state: 'awaiting_signoff', pause: null })
            return [confirmed, this.changed(a.id)]
          }),
        )
      case 'pause':
        return simple(`Pause ${name}`, () => Object.assign(a, { state: 'paused', pause: { reason: 'person', at: AT, run_id: null } }))
      case 'resume':
        return simple(`Resume ${name}`, () => Object.assign(a, { state: 'active', pause: null }))
      case 'delete':
        return simple(`Delete ${name}`, () => this.entries.splice(this.entries.indexOf(entry), 1))
      default:
        return [
          this.preview('automation_run_now', `Start ${name} now`, false, () => {
            const run_id = this.converge.begin({ ...this.plan(a.spec), check: a.spec.mode !== 'auto' })
            return [confirmed, { type: 'ConvergeStarted', data: { run_id } }, this.changed(a.id)]
          }),
        ]
    }
  }
}
