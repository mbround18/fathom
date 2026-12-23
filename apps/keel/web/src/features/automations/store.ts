/**
 * Automatic runs (spec 073): a workspace's list, one automation with its turns and newest check
 * report, and the check report of any run.
 *
 * Every change goes through the shared preview → confirm dialog (`@/app/change/store`), confirmed
 * with `ConfirmAutomation`. Saving and signing off answer an `AutomationPlan` before the `Preview`;
 * it is kept here for the dialog's `PlanDetail`. `AutomationChanged` answers the confirm and is
 * pushed to the workspace's viewers, so whatever is on screen reads itself again.
 */
import type { ComponentType } from 'react'
import { create } from 'zustand'

import { navigate } from '@companion/ui/kit'

import { useChange } from '@/app/change/store'
import { onReconnected, onServerEvent } from '@/app/connection'
import { loadList, type Refusal } from '@/app/load'
import type {
  AutomationAction,
  AutomationInfo,
  AutomationSpec,
  AutomationTurn,
  CheckReport,
  Cmd,
  Event,
} from '@/protocol/wire'

import { refusalHint, turnWord } from './derive'

/** What saving or signing off covers, sent beside its preview. */
export type AutomationPlan = Extract<Event, { type: 'AutomationPlan' }>['data']

export const PATH = '/automatic-runs'

export interface AutomationDetail {
  automation: AutomationInfo
  /** Newest first. */
  turns: AutomationTurn[]
  report: CheckReport | null
}

export interface AutomationsState {
  workspace: string | null
  /** `null` until the workspace's list has answered. */
  automations: AutomationInfo[] | null
  held: boolean
  failed: Refusal | null
  /** The automation open on its page or in the editor. */
  open: string | null
  detail: AutomationDetail | null
  detailFailed: Refusal | null
  /** The plan the open save or sign-off is about. */
  plan: AutomationPlan | null
  /** What the open dialog is about: the automation as it would be. */
  subject: { spec: AutomationSpec; signing: boolean } | null

  load: (workspace: string) => void
  /** Opens one automation, or none. */
  watch: (automation: string | null) => void
  save: (workspace: string, automation: string | null, spec: AutomationSpec, Detail: ComponentType) => void
  act: (automation: AutomationInfo, action: AutomationAction, Detail?: ComponentType) => void
  hold: (workspace: string, held: boolean) => void
}

/** A refusal can still follow `Confirmed`: only this says it happened. */
const DONE = 'AutomationChanged'

const confirmWith = (preview_token: string, step_up: Extract<Cmd, { type: 'ConfirmAutomation' }>['data']['step_up'] | undefined): Cmd => ({
  type: 'ConfirmAutomation',
  data: { preview_token, step_up: step_up ?? null },
})

function readList(workspace: string): void {
  const still = () => useAutomations.getState().workspace === workspace
  loadList(
    { type: 'ListAutomations', data: { workspace_id: workspace } },
    (e) => (e.type === 'Automations' ? e.data : undefined),
    {
      loaded: ({ automations, held }) => {
        if (still()) useAutomations.setState({ automations, held, failed: null })
      },
      failed: (failed) => {
        if (still()) useAutomations.setState({ failed })
      },
    },
  )
}

function readDetail(id: string): void {
  const still = () => useAutomations.getState().open === id
  loadList(
    { type: 'GetAutomation', data: { automation_id: id } },
    (e) => (e.type === 'Automation' ? e.data : undefined),
    {
      loaded: (detail) => {
        if (still()) useAutomations.setState({ detail, detailFailed: null })
      },
      failed: (detailFailed) => {
        if (still()) useAutomations.setState({ detailFailed })
      },
    },
  )
}

const TITLE: Record<AutomationAction, (name: string) => string> = {
  sign_off: (n) => `Sign off ${n}`,
  pause: (n) => `Pause ${n}`,
  resume: (n) => `Resume ${n}`,
  delete: (n) => `Delete ${n}`,
  run_now: (n) => `Run ${n} now`,
}

const CONFIRM: Record<AutomationAction, string> = {
  sign_off: 'Sign off',
  pause: 'Pause',
  resume: 'Resume',
  delete: 'Delete',
  run_now: 'Run now',
}

/** Closes the dialog and goes to `path`: the change has a page of its own to show. */
function goTo(path: string): void {
  useChange.getState().dismiss()
  navigate(path)
}

function keepPlan(event: Event): void {
  if (event.type === 'AutomationPlan') useAutomations.setState({ plan: event.data })
}

export const useAutomations = create<AutomationsState>()((set, get) => ({
  workspace: null,
  automations: null,
  held: false,
  failed: null,
  open: null,
  detail: null,
  detailFailed: null,
  plan: null,
  subject: null,

  load: (workspace) => {
    if (get().workspace !== workspace) set({ workspace, automations: null, held: false })
    set({ failed: null })
    readList(workspace)
  },
  watch: (open) => {
    set({ open, detail: null, detailFailed: null })
    if (open !== null) readDetail(open)
  },
  save: (workspace, automation, spec, Detail) => {
    set({ plan: null, subject: { spec, signing: false } })
    useChange.getState().propose(
      automation === null ? 'New automatic run' : `Change ${spec.name}`,
      { type: 'PreviewAutomationSave', data: { workspace_id: workspace, automation_id: automation, spec } },
      (event) => {
        if (event.type === 'AutomationChanged' && event.data.automation_id !== null) goTo(`${PATH}/${event.data.automation_id}`)
      },
      { Detail, size: 'xl', confirmLabel: 'Save', confirmWith, doneOn: DONE, onPreviewReply: keepPlan, explain: refusalHint },
    )
  },
  act: (automation, action, Detail) => {
    const { id, spec } = automation
    const signing = action === 'sign_off'
    set({ plan: null, subject: signing ? { spec, signing } : null })
    const check = action === 'run_now' && turnWord(spec.mode) === 'check'
    useChange.getState().propose(
      check ? `Check ${spec.name} now` : TITLE[action](spec.name),
      { type: 'PreviewAutomationAction', data: { automation_id: id, action } },
      (event) => {
        if (event.type === 'ConvergeStarted') goTo(`/runs/${event.data.run_id}`)
        else if (action === 'delete' && event.type === 'AutomationChanged') goTo(PATH)
      },
      {
        confirmLabel: check ? 'Check now' : CONFIRM[action],
        confirmWith,
        doneOn: DONE,
        onPreviewReply: keepPlan,
        explain: refusalHint,
        ...(signing ? { size: 'xl' as const, ...(Detail ? { Detail } : {}) } : {}),
        ...(action === 'delete' || (signing && spec.mode === 'yolo') ? { tone: 'destructive' as const } : {}),
      },
    )
  },
  hold: (workspace, held) => {
    useChange.getState().propose(
      held ? 'Pause all automatic runs' : 'Resume all automatic runs',
      { type: 'PreviewAutomationsHold', data: { workspace_id: workspace, held } },
      undefined,
      { confirmLabel: held ? 'Pause all' : 'Resume all', confirmWith },
    )
  },
}))

/** Reads again whatever is on screen. */
function refresh(): void {
  const { workspace, open } = useAutomations.getState()
  if (workspace !== null) readList(workspace)
  if (open !== null) readDetail(open)
}

onServerEvent(({ event }) => {
  const { workspace, open, detail } = useAutomations.getState()
  if (event.type === 'AutomationChanged') {
    const { workspace_id, automation_id } = event.data
    if (workspace_id === workspace) readList(workspace)
    if (open !== null && (automation_id === open || automation_id === null)) readDetail(open)
  } else if (event.type === 'RunState' && open !== null && detail?.turns.some((t) => t.run_id === event.data.run)) {
    readDetail(open)
  }
})

onReconnected(refresh)
