export type State =
  | 'remote'
  | 'linked'
  | 'install'
  | 'update'
  | 'current'
  | 'off'
  | 'repair'
  | 'conflict'
  | 'skipped'
  | 'unknown'
export type Receipt = {
  label: string
  at: number
  uncertain: boolean
  version: string
  state?: State | 'setup'
  projectId?: string
}
export type RowInfo = {
  request?: Receipt
  bot: string
  reconfirm?: boolean
  partial?: boolean
  observed?: State | 'partial'
  checkedAt?: number
  proof?: string
  source: string
  version: string
  from?: string | null
  to: string
  state: State
  error?: string
}
export type OrcaProject = {
  id: string
  name: string
  target: string
  hostName?: string
  unavailable?: boolean
  declined?: boolean
}
export type PairedHost = { id: string; name: string }
export type Project = {
  request?: Receipt
  target: string
  source: string
  from?: string
  projects: OrcaProject[]
  state: 'setup' | 'update' | 'ready' | 'pending' | 'error'
  partial?: boolean
  skipped?: boolean
  url?: string
  private?: boolean
  error?: string
  warning?: string
}
export type Source = {
  name: string
  head: string
  version?: string
  time: number
  error?: string
  all: boolean
  github: boolean
  includedBots: string[]
  excludedBots: string[]
  excludedProjects: OrcaProject[]
  candidate?: OrcaProject
  targets: OrcaProject[]
  onlyBots: string[] | null
}
export type Snapshot = {
  revision: number
  focused: string | null
  scope: { kind: 'none' | 'loading' | 'unavailable' } | { kind: 'bot' | 'project'; id: string; name?: string }
  epoch: number
  skipped: RowInfo[]
  problems: string[]
  unavailable: boolean
  bots: { id: string; name: string }[]
  rows: RowInfo[]
  sources: Source[]
  projects: Project[]
  checking?: number
  warnings: string[]
}
export type Selection = {
  source: string
  version?: string
  to?: string
  state?: State
  projectState?: 'setup' | 'update'
  from?: string | null
  proof?: string
  partial?: boolean
  private?: boolean
}
export type Change = Selection & {
  action:
    | 'add'
    | 'remove'
    | 'github'
    | 'selectProject'
    | 'ignoreProject'
    | 'restoreProject'
    | 'skipProject'
    | 'resumeProject'
    | 'clearBot'
    | 'expandBots'
    | 'requestSetup'
    | 'requestUpdate'
    | 'requestBot'
    | 'deferBot'
    | 'deferProject'
    | 'skip'
    | 'resume'
    | 'toggle'
    | 'default'
  target?: string
  projectId?: string
  declined?: boolean
  bot?: string
  additional?: Selection[]
  deferred?: Selection[]
  retryAt?: number
  value?: boolean
}

export type SettingsTarget = { source: string } | { add: true }
declare module 'orca' {
  interface PluginRequests {
    'packages.candidates': {
      input: { source: string; hostId?: string }
      output: { projects: OrcaProject[]; warnings: string[]; hosts?: PairedHost[] }
    }
    'packages.navigate': {
      input: { panel: 'settings'; target?: SettingsTarget } | { panel: 'panel' }
      output: { opened: boolean }
    }
    'packages.read': { input: { refresh: boolean }; output: Snapshot & { settingsTarget?: SettingsTarget } }
    'packages.act': {
      input: Change & { revision: number; epoch: number }
      output: { data: Snapshot; note?: string; error?: string }
    }
  }
  interface PluginPanelEvents {
    'packages.changed': Snapshot
    'packages.showNotifications': Record<string, never>
  }
}
