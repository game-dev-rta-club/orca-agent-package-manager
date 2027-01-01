import { defineCheck } from 'orca/testing'
import type { Snapshot, SettingsTarget } from './protocol'
import { demo, selection } from './panel.check.ts'

const game = demo.sources[0].targets[0]
const settings = (data: Snapshot, settingsTarget?: SettingsTarget) => ({
  requests: { 'packages.read': () => (settingsTarget ? { ...data, settingsTarget } : data) },
})
const sample: Snapshot = {
  ...demo,
  sources: [
    {
      ...demo.sources[0],
      name: 'game-dev-rta-club/agentic-stack',
      directory: 'skills',
      available: ['instructions', 'scripts'],
      folders: ['instructions'],
      includedBots: ['a'],
      excludedBots: ['b'],
      excludedProjects: [{ id: 'test', name: '実験用', target: 'sample/other' }],
      targets: [game],
    },
    { ...demo.sources[0], name: 'sample/writing-tools', github: false, targets: [] },
  ],
}
export default defineCheck({
  folders: settings({ ...demo, sources: [{ ...sample.sources[0], folders: [] }] }),
  settings: settings(sample),
  conversations: settings(sample, { source: sample.sources[0].name }),
  saved: settings(
    {
      ...demo,
      bots: [{ id: 'a', name: 'ゲームの仕様を一緒に整理する（デスクトップ）' }],
      sources: [
        {
          ...sample.sources[0],
          includedBots: ['a', 'past-1', 'past-2', 'past-3', 'past-4', 'past-5', 'past-6', 'b'],
          excludedBots: ['test2'],
          targets: [],
          excludedProjects: [],
        },
      ],
    },
    { source: sample.sources[0].name },
  ),
  many: settings({
    ...selection,
    sources: [
      ...selection.sources,
      {
        ...demo.sources[0],
        name: 'sample-studio/an-example-of-a-very-long-repository-name-for-a-set-of-skills',
        github: false,
      },
    ],
  }),
  missing: settings(
    {
      ...demo,
      bots: [...demo.bots, { id: 'unknown-id', name: 'unknown-id' }],
      botLabels: [{ id: 'unavailable-id', name: 'ゲームデザイン（MacBook）' }],
      skipped: [{ ...demo.rows[1], state: 'skipped' }],
      sources: [
        { ...demo.sources[0], includedBots: ['a', 'b', 'unknown-id'], excludedBots: ['unavailable-id'] },
      ],
    },
    { source: demo.sources[0].name },
  ),
  fresh: settings({ ...demo, sources: [{ ...demo.sources[0], github: false, targets: [] }] }),
  unanswered: settings(
    { ...demo, sources: [{ ...demo.sources[0], targets: [] }] },
    { source: demo.sources[0].name },
  ),
  paired: settings(
    {
      ...demo,
      sources: [
        {
          ...demo.sources[0],
          targets: [
            game,
            { ...game, id: 'paired:mac:game', hostName: 'MacBook' },
            { ...game, id: 'paired:imac:offline', hostName: 'iMac', unavailable: true },
          ],
        },
      ],
    },
    { source: demo.sources[0].name },
  ),
  blank: settings({ ...demo, projects: [], rows: [], sources: [] }),
  add: settings({ ...demo, sources: [] }, { add: true }),
})
