import { defineCheck } from 'orca/testing'
import type { Snapshot } from './protocol'

const name = 'demo-org/agentic-stack'
const game = { id: 'orca-game', name: 'ゲーム試作', target: 'sample/game-demo' }
const entry = { source: name, version: 'next', to: '34567890' }
export const demo: Snapshot = {
  revision: 0,
  epoch: 1,
  scope: { kind: 'bot', id: 'a' },
  skipped: [],
  problems: [],
  unavailable: false,
  focused: 'a',
  bots: [
    { id: 'a', name: '企画メモ' },
    { id: 'b', name: '記事編集' },
  ],
  sources: [
    {
      name,
      head: entry.to,
      version: entry.version,
      time: 1_798_000_000_000,
      all: true,
      github: true,
      excludedBots: [],
      includedBots: [],
      excludedProjects: [],
      targets: [game],
      onlyBots: null,
    },
  ],
  rows: [
    { ...entry, bot: 'a', state: 'install', from: null },
    { ...entry, bot: 'b', state: 'update', from: '12345678' },
  ],
  projects: [{ source: name, target: game.target, projects: [game], state: 'setup', private: true }],
  warnings: [],
}
const collection = ['demo-org/agentic-stack', 'sample/writing-tools', 'studio/game-design']
export const selection: Snapshot = {
  ...demo,
  sources: collection.map((name) => ({ ...demo.sources[0], name })),
  rows: collection.map((source) => ({ ...demo.rows[0], source })),
  projects: [],
}
export const projectSelection: Snapshot = {
  ...selection,
  scope: { kind: 'project', id: game.id, name: game.name },
  focused: null,
  rows: [],
  projects: collection.map((source) => ({ ...demo.projects[0], source, private: false })),
}
const check = (data: Snapshot) => ({ requests: { 'packages.read': () => data } })
export default defineCheck({
  linkedPartial: check({
    ...demo,
    scope: { kind: 'bot', id: 'paired:desktop:a' },
    focused: 'paired:desktop:a',
    bots: [{ id: 'paired:desktop:a', name: 'Editor (Desktop)' }],
    rows: [
      { ...entry, bot: 'paired:desktop:a', state: 'install', links: 'keep', partial: true, proof: 'preview' },
    ],
    projects: [],
  }),
  linkedUpdate: check({
    ...demo,
    rows: [{ ...entry, bot: 'a', state: 'update', links: 'copy', proof: 'preview' }],
    projects: [],
  }),
  quickStart: check({
    ...selection,
    bots: [{ id: 'a', name: 'Game Design' }],
    sources: [{ ...demo.sources[0], name: 'game-dev-rta-club/agentic-stack' }, selection.sources[1]],
    rows: [
      { ...demo.rows[0], source: 'game-dev-rta-club/agentic-stack' },
      { ...selection.rows[1], state: 'update', from: '01234567' },
    ],
  }),
  firstLaunch: check({
    ...demo,
    scope: { kind: 'none' },
    focused: null,
    sources: [],
    rows: [],
    projects: [],
    bots: [],
  }),
  singlePackage: check({
    ...demo,
    bots: [{ id: 'a', name: 'test' }],
    sources: [{ ...demo.sources[0], name: 'game-dev-rta-club/agentic-stack' }],
    rows: [{ ...demo.rows[0], source: 'game-dev-rta-club/agentic-stack' }],
    projects: [],
  }),
  installList: check(selection),
  packageChoices: check({
    ...selection,
    sources: [...selection.sources, { ...demo.sources[0], name: 'studio/ui-review' }],
    rows: [...selection.rows, { ...demo.rows[0], source: 'studio/ui-review' }].map((r, i) =>
      i % 2 ? { ...r, state: 'update', from: '01234567' } : r,
    ),
  }),
  mixedList: check({
    ...selection,
    rows: selection.rows.map((r, i) => (i === 2 ? { ...r, state: 'update', from: '01234567' } : r)),
  }),
  projectList: check(projectSelection),
  mixedProject: check({
    ...projectSelection,
    projects: projectSelection.projects.map((p, i) =>
      i === 1 ? { ...p, state: 'update', from: '01234567' } : p,
    ),
  }),
  projectWithPartial: check({
    ...projectSelection,
    projects: [
      projectSelection.projects[0],
      { ...projectSelection.projects[1], state: 'update', from: '01234567' },
      { ...projectSelection.projects[2], partial: true },
    ],
  }),
  longNames: check({
    ...selection,
    rows: selection.rows.map((r, i) =>
      i === 0
        ? { ...r, source: 'other-team/extra-long-package-name-for-sidebar-notifications' }
        : i === 1
          ? { ...r, source: 'very-long-organization-name-for-testing/writing-tools' }
          : r,
    ),
  }),
  retryBot: check({
    ...demo,
    projects: [],
    rows: [
      {
        ...demo.rows[0],
        request: {
          version: 'next',
          state: 'install',
          at: Date.now() - 120000,
          uncertain: false,
          label: 'ホームチャットに依頼済み',
        },
      },
    ],
  }),
  retryProject: check({
    ...projectSelection,
    projects: [
      {
        ...projectSelection.projects[0],
        request: {
          version: 'next',
          state: 'setup',
          at: Date.now() - 120000,
          uncertain: false,
          label: 'codex に依頼済み（packages-112233-44556677）',
        },
      },
    ],
  }),
  fromSettings: { ...check(demo), persisted: { plugin: { settingsOpen: true } } },
  notifications: check({ ...demo, rows: [demo.rows[0]], projects: [] }),
  partial: check({ ...demo, rows: [{ ...demo.rows[0], partial: true }], projects: [] }),
  repair: check({ ...demo, rows: [{ ...demo.rows[0], state: 'repair' }], projects: [] }),
  reconfirmCurrent: check({
    ...demo,
    rows: [{ ...demo.rows[0], state: 'current', reconfirm: true }],
    projects: [],
  }),
  current: check({ ...demo, rows: [{ ...demo.rows[0], state: 'current' }], projects: [] }),
  linked: check({ ...demo, rows: [{ ...demo.rows[0], state: 'linked' }], projects: [] }),
  update: check({ ...demo, rows: [{ ...demo.rows[1], bot: 'a' }], projects: [] }),
  unavailable: check({ ...demo, scope: { kind: 'unavailable' }, rows: [], projects: [] }),
  disabled: check({
    ...demo,
    scope: { kind: 'project', id: game.id, name: game.name },
    rows: [],
    projects: [],
    sources: [{ ...demo.sources[0], github: false, targets: [] }],
  }),
  excluded: check({
    ...demo,
    rows: [{ ...demo.rows[0], state: 'off' }],
    sources: [{ ...demo.sources[0], excludedBots: ['a'] }],
    projects: [],
  }),
  ready: check({
    ...demo,
    scope: { kind: 'project', id: game.id },
    rows: [],
    projects: [{ ...demo.projects[0], state: 'ready' }],
  }),
  loading: check({ ...demo, scope: { kind: 'loading' }, rows: [], projects: [] }),
  unselected: check({ ...demo, scope: { kind: 'none' }, rows: [], projects: [] }),
  setup: check({ ...demo, scope: { kind: 'project', id: game.id }, rows: [] }),
  partialProject: check({
    ...demo,
    scope: { kind: 'project', id: game.id },
    rows: [],
    projects: [{ ...demo.projects[0], partial: true }],
  }),
  projectUpdate: check({
    ...demo,
    scope: { kind: 'project', id: game.id },
    rows: [],
    projects: [{ ...demo.projects[0], state: 'update' }],
  }),
  projectSkipped: check({
    ...demo,
    scope: { kind: 'project', id: game.id },
    rows: [],
    projects: [{ ...demo.projects[0], state: 'update', skipped: true }],
  }),
  projectPending: check({
    ...demo,
    scope: { kind: 'project', id: game.id },
    rows: [],
    projects: [{ ...demo.projects[0], state: 'pending', url: 'https://github.com/sample/game-demo/pull/1' }],
  }),
  candidate: check({
    ...demo,
    scope: { kind: 'project', id: game.id },
    rows: [],
    projects: [{ ...demo.projects[0], private: false }],
    sources: [{ ...demo.sources[0], targets: [], candidate: game }],
  }),
  remoteInstall: check({
    ...demo,
    bots: [{ id: 'b', name: '記事編集（Mac mini）' }],
    rows: [{ ...entry, bot: 'b', state: 'install', checkedAt: demo.sources[0].time }],
    scope: { kind: 'bot', id: 'b' },
    projects: [],
  }),
  remoteUpdate: check({
    ...demo,
    bots: [{ id: 'b', name: '記事編集（Mac mini）' }],
    rows: [{ ...entry, bot: 'b', state: 'update', checkedAt: demo.sources[0].time }],
    scope: { kind: 'bot', id: 'b' },
    projects: [],
    sources: [{ ...demo.sources[0], includedBots: ['b'] }],
  }),
  remote: check({
    ...demo,
    bots: [{ id: 'b', name: '記事編集（Mac mini）' }],
    scope: { kind: 'bot', id: 'b' },
    rows: [{ ...entry, bot: 'b', state: 'remote' }],
    projects: [],
  }),
  receipts: check({
    ...demo,
    rows: [
      {
        ...entry,
        bot: 'a',
        state: 'install',
        request: {
          version: entry.version,
          at: Date.now() - 120000,
          uncertain: true,
          label: '送信結果を確認できません',
        },
      },
      {
        ...entry,
        bot: 'b',
        state: 'remote',
        request: {
          version: entry.version,
          at: Date.now() - 120000,
          uncertain: false,
          label: 'ホームチャットで受付済み（送信時は順番待ち）',
        },
      },
    ],
    projects: [
      {
        ...demo.projects[0],
        request: {
          version: entry.version,
          at: Date.now() - 120000,
          uncertain: false,
          label: 'claude に依頼済み（packages-112233-44556677）',
        },
      },
    ],
  }),
  skipped: check({
    ...demo,
    projects: [],
    rows: [{ ...entry, bot: 'a', state: 'skipped', observed: 'update' }],
  }),
  failed: check({
    ...demo,
    projects: [],
    rows: [
      { ...entry, bot: 'a', state: 'conflict', error: 'example に独自の変更があります。上書きしません。' },
    ],
  }),
  offline: check({
    ...demo,
    projects: [],
    rows: [],
    problems: [name],
    sources: [{ ...demo.sources[0], error: 'gh の認証とアクセス権をご確認ください。 (HTTP 403)' }],
  }),
  empty: check({ ...demo, projects: [], rows: [], sources: [] }),
})
