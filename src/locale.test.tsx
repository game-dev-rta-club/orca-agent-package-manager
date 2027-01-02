import { assert, test, mount, mockHost } from 'orca/testing'
import * as panel from './panel'
import * as settings from './settings'
import { demo, selection, projectSelection } from './panel.check.ts'
import type { Change, Snapshot } from './protocol'
import { catalogs, interpolate } from './locales/index.mjs'

const botName = 'Design $& {name}'
const bot = { id: 'a', name: botName }
const source = selection.sources[0].name
const initial = {
  ...selection,
  bots: [bot],
  rows: selection.rows.map((row, i) => (i ? { ...row, state: 'update' as const } : row)),
}
const project = {
  ...projectSelection,
  scope: { kind: 'project' as const, id: 'orca-game', name: 'Game' },
  projects: projectSelection.projects.map((p, i) => ({
    ...p,
    projects: [{ ...p.projects[0], name: 'Game' }],
    state: i ? ('update' as const) : ('setup' as const),
  })),
}

async function show(entry: typeof panel, snapshot: Snapshot, locale: string) {
  const calls: Change[] = []
  const host = mockHost({
    requests: {
      'packages.read': () => snapshot,
      'packages.act': (input) => {
        calls.push(input)
        return { data: snapshot, note: catalogs.ja.msgSavedSkips }
      },
      'packages.navigate': () => ({ opened: true }),
    },
  })
  const view = await mount(entry, { host, locale })
  return {
    view,
    calls,
    async finish() {
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.warnings, [])
      assert.deepEqual(view.refusals, [])
      await view.unmount()
    },
  }
}

for (const [locale, copy] of Object.entries(catalogs)) {
  test('worker messages and stored receipts keep their arguments — ' + locale, async () => {
    const fields = {
      first: 'tools/alpha',
      second: 'design/beta',
      skill: 'writer',
      agent: 'codex',
      workspace: 'packages-012345-6789abcd',
      path: 'skills/demo/SKILL.md',
      name: botName,
    }
    const keys = (Object.keys(catalogs.ja) as (keyof typeof catalogs.ja)[]).filter((key) =>
      key.startsWith('msg'),
    )
    const warnings = keys.map((key) => interpolate(catalogs.ja[key], fields))
    warnings.push(
      catalogs.ja.msgSavedBefore + catalogs.ja.msgPossible,
      'Test Mac　' + catalogs.ja.msgNoRemote,
    )
    const { view, finish } = await show(settings, { ...demo, warnings }, locale)
    try {
      const rendered = JSON.stringify(view.tree())
      for (const key of keys) {
        const text = interpolate(copy[key], fields)
        assert.ok(rendered.includes(JSON.stringify(text)), key)
      }
      const separator = locale === 'ja' ? '' : ' '
      assert.ok(rendered.includes(copy.msgSavedBefore + separator + copy.msgPossible))
      assert.ok(rendered.includes('Test Mac' + (locale === 'ja' ? '　' : ' · ') + copy.msgNoRemote))
    } finally {
      await finish()
    }
  })

  test('localized package choices, skipped versions, settings and diagnostics — ' + locale, async () => {
    for (const [isProject, data] of [
      [false, initial],
      [true, project],
    ] as const) {
      const { view, calls, finish } = await show(panel, data, locale)
      try {
        assert.ok(view.find({ text: copy.packages }))
        assert.ok(view.find({ label: copy.refresh }))
        assert.ok(view.find({ text: copy.install }))
        assert.ok(view.find({ text: copy.update }))
        assert.ok(view.find({ text: isProject ? 'Game' : botName }))
        const other = data.sources[1].name
        const option = (name: string) => ({ type: 'Button' as const, testId: 'defer:' + name })
        assert.ok(view.find({ text: isProject ? copy.askAgent : copy.askBot }))
        await view.press(option(source))
        await view.press(option(other))
        assert.ok(view.find({ text: copy.noMore }))
        assert.ok(view.find({ text: copy.nextVersion }))
        assert.equal(calls.length, 0)
        await view.press({ text: isProject ? copy.askAgent : copy.askBotUpdate })
        assert.equal(calls.length, 1)
        assert.ok(!('locale' in calls[0]))
        assert.equal(calls[0].source, data.sources[2].name)
        assert.equal(calls[0].action, isProject ? 'requestUpdate' : 'requestBot')
        assert.deepEqual(
          calls[0].deferred?.map((row) => row.source),
          [source, other],
        )
        await view.post('packages.changed', {
          ...data,
          problems: [source],
          sources: [{ ...data.sources[0], error: catalogs.ja.msgAuth + ' (HTTP 403)' }],
        })
        assert.ok(view.find({ text: copy.msgAuth + ' (HTTP 403)' }))
        if (locale !== 'ja') assert.ok(!/[ぁ-んァ-ヶ]/.test(JSON.stringify(view.tree())))
      } finally {
        await finish()
      }
    }
    const { view, calls, finish } = await show(
      settings,
      {
        ...demo,
        bots: [bot, { id: 'legacy-123abc', name: 'legacy-123abc' }],
        botLabels: [{ id: 'prev', name: 'Design Studio' }],
        sources: [
          { ...demo.sources[0], includedBots: ['a', 'prev'], excludedBots: ['legacy-123abc'], targets: [] },
        ],
        warnings: [interpolate(catalogs.ja.msgBotRecord, { name: botName }), 'unrecognized diagnostic'],
      },
      locale,
    )
    try {
      assert.ok(view.find({ text: copy.repositories }))
      assert.ok(view.find({ text: interpolate(copy.msgBotRecord, { name: botName }) }))
      assert.ok(view.find({ text: 'unrecognized diagnostic' }))
      assert.ok(view.find({ label: copy.autoBots }))
      assert.ok(view.find({ label: copy.autoProjects }))
      await view.toggle({ type: 'Collapsible', testId: 'conversations:' + source })
      assert.ok(view.find({ text: copy.include }))
      assert.equal(view.find({ text: copy.exclude }), null)
      assert.ok(view.find({ text: botName }))
      assert.ok(view.find({ text: 'Design Studio' }))
      assert.ok(view.find({ text: copy.lastKnown }))
      const earlier = { type: 'Collapsible' as const, testId: 'earlier:' + source }
      assert.equal(view.find(earlier)?.props.title, copy.previousBots)
      assert.equal(view.find({ text: '123abc' }), null)
      await view.toggle(earlier)
      assert.ok(view.find({ text: copy.exclude }))
      assert.ok(view.find({ text: copy.previousBotsHint }))
      assert.ok(view.find({ text: '123abc' }))
      assert.equal(calls.length, 0)
      await view.press({ text: copy.addRepo })
      await view.type({ label: copy.sourceRepo }, 'acme/skills', { submit: true })
      assert.equal(calls[0].source, 'acme/skills')
      assert.equal(calls[0].action, 'add')
      assert.ok(!('locale' in calls[0]))
    } finally {
      await finish()
    }
  })
}
test('new installation has an Add repository shortcut with no workspace', async () => {
  const { view, calls, finish } = await show(
    panel,
    { ...demo, scope: { kind: 'none' }, sources: [], rows: [], projects: [] },
    'it-IT',
  )
  try {
    assert.ok(view.find({ text: catalogs.en.blank }))
    await view.press({ text: catalogs.en.addRepo })
    assert.deepEqual(calls, [])
  } finally {
    await finish()
  }
})
