import { assert, test, mount, mockHost, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import * as settings from './settings'
import { demo, selection, projectSelection } from './panel.check.ts'
import type { Change, Snapshot, SettingsTarget } from './protocol'

const choice = (i: number) => selection.rows[i].source
const option = (source: string, id: 'request' | 'defer') => ({ type: 'Button', testId: id + ':' + source })

// The check and the highlight must always identify the same option, even when
// a refreshed row needs a new decision and neither side should be marked.
function selected(view: TestPanel, source: string) {
  const sides = (['request', 'defer'] as const).map((id) => {
    const button = view.find(option(source, id))
    assert.ok(button)
    const checked = button?.props.icon === 'check'
    const highlight = view.find({ type: 'Box', testId: 'highlight:' + id + ':' + source })
    assert.equal(button?.props.variant, 'ghost')
    assert.equal(highlight?.props.border, checked ? 'accent' : false)
    assert.equal(highlight?.props.background, checked ? 'accent' : 'none')
    return checked ? id : ''
  })
  assert.ok(!sides[0] || !sides[1])
  return sides[0] || sides[1]
}
function checkChoices(view: TestPanel, source: string, action: string) {
  const value = selected(view, source)
  const label = value === 'request' ? action : value === 'defer' ? 'しない' : '未選択'
  assert.equal(
    view.find({ type: 'Toolbar', testId: 'choice:' + source })?.label,
    source + ' の操作（' + label + '）',
  )
  assert.equal(view.find(option(source, 'request'))?.text, action)
  assert.equal(view.find(option(source, 'defer'))?.text, 'しない')
}
const saveDeferrals = { text: '見送りを確定' }

const website = { id: 'orca-web', name: 'サイト', target: 'sample/web' }
const laptop = { id: 'mac', name: 'MacBook' }
const portable = { ...website, id: 'paired:mac:orca-web', hostName: laptop.name }
const conversations = (name = demo.sources[0].name) => ({
  type: 'Collapsible',
  testId: 'conversations:' + name,
})
type Initial = Snapshot & { settingsTarget?: SettingsTarget }
function showSettings(initial: Initial = demo, afterChange: Snapshot = initial) {
  return show(afterChange, undefined, settings, initial)
}
async function show(
  afterChange = demo,
  error?: string,
  entry: typeof panel = panel,
  initial: Initial = demo,
  open = true,
) {
  const routes: unknown[] = []
  const calls: Change[] = []
  const host = mockHost({
    requests: {
      'packages.read': () => initial,
      'packages.navigate': (input) => {
        routes.push(input)
        return { opened: open }
      },
      'packages.act': (input) => {
        calls.push(input as Change)
        return { data: afterChange, ...(error ? { error } : { note: '保存しました。' }) }
      },
    },
  })
  const view = await mount(entry, { host, locale: 'ja-JP', persisted: { plugin: { settingsOpen: true } } })
  return {
    view,
    calls,
    routes,
    finish: async () => {
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.refusals, [])
      assert.deepEqual(view.warnings, [])
      await view.unmount()
    },
  }
}
test('通知から対象のbotと版を指定して実行する', async () => {
  const { view, calls, finish } = await show()
  await view.post('packages.changed', { ...demo, rows: [demo.rows[0]], projects: [] })
  assert.equal(view.find({ text: '対象にしない' }), null)
  await view.press({ label: 'demo-org/agentic-stack のbot通知設定' })
  assert.equal(calls.length, 0)
  assert.equal(view.find({ text: '対象にしない' }), null)
  await view.press(option(choice(0), 'defer'))
  assert.equal(calls.length, 0)
  await view.press(saveDeferrals)
  await view.post('packages.changed', { ...demo, rows: [demo.rows[0]], projects: [] })
  await view.press({ text: 'インストールをbotに依頼' })
  await view.post('packages.changed', { ...demo, rows: [demo.rows[1]], projects: [] })
  await view.press(option(choice(0), 'defer'))
  await view.press(saveDeferrals)
  await view.post('packages.changed', { ...demo, rows: [demo.rows[1]], projects: [] })
  await view.press({ text: '更新をbotに依頼' })
  await view.press({ text: 'インストールをagentに依頼' })
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(
    calls.map((c) => c.action),
    ['deferBot', 'requestBot', 'deferBot', 'requestBot', 'requestSetup'],
  )
  assert.equal(calls[0].state, 'install')
  assert.equal(calls[2].state, 'update')
  assert.equal(calls[1].bot, 'a')
  assert.equal(calls[2].bot, 'b')
  assert.equal(calls[3].version, 'next')
  assert.equal(calls[3].bot, 'b')
  assert.equal(calls[3].state, 'update')
  assert.equal(calls[4].target, 'sample/game-demo')
  assert.equal(calls[4].projectId, 'orca-game')
  await finish()
})

test('新規と更新が2件ずつあるときの全16通りをbotとプロジェクトで確定する', async () => {
  const names = [...selection.sources.map((s) => s.name), 'studio/ui-review']
  for (const project of [false, true]) {
    const data = {
      ...(project ? projectSelection : selection),
      sources: names.map((name) => ({ ...demo.sources[0], name })),
      rows: project
        ? []
        : names.map((source, i) => ({
            ...demo.rows[i % 2],
            bot: 'a',
            source,
          })),
      projects: project
        ? names.map((source, i) => ({
            ...demo.projects[0],
            source,
            state: i % 2 ? ('update' as const) : ('setup' as const),
          }))
        : [],
    }
    const { view, calls, finish } = await show(data)
    await view.post('packages.changed', data)
    for (let mask = 0; mask < 16; mask++) {
      const chosen = names.filter((_, i) => mask & (1 << i))
      const skipped = names.filter((name) => !chosen.includes(name))
      const command = project
        ? 'インストールをagentに依頼'
        : chosen.some((name) => names.indexOf(name) % 2 === 0)
          ? 'インストールをbotに依頼'
          : '更新をbotに依頼'
      for (const source of skipped) await view.press(option(source, 'defer'))
      for (const [i, name] of names.entries()) {
        assert.equal(selected(view, name), chosen.includes(name) ? 'request' : 'defer')
        checkChoices(view, name, i % 2 ? '更新する' : 'インストールする')
      }
      const expected = (update: boolean) =>
        skipped.filter((name) => (names.indexOf(name) % 2 === 1) === update).length
      assert.equal(view.findAll({ type: 'Text', text: '今後は通知しない' }).length, expected(false))
      assert.equal(view.findAll({ type: 'Text', text: '次の版で通知' }).length, expected(true))
      assert.equal(calls.length, mask)
      assert.equal(!!view.find({ text: command }), !!chosen.length)
      assert.equal(!!view.find(saveDeferrals), !chosen.length)
      if (!chosen.length) {
        assert.equal(view.find({ text: /PACKAGE_SOURCE_TOKEN|マージ後に反映/ }), null)
        assert.equal(view.find(saveDeferrals)?.props.icon, undefined)
      }
      await view.press(chosen.length ? { text: command } : saveDeferrals)
      assert.equal(calls.length, mask + 1)
      const input = calls[mask]
      const primary = [input, ...(input.additional || [])].map((p) => p.source)
      assert.deepEqual(primary, chosen.length ? chosen : skipped)
      assert.deepEqual(
        (input.deferred || []).map((p) => p.source),
        chosen.length ? skipped : [],
      )
      if (chosen.length) {
        const setup = names.indexOf(chosen[0]) % 2 === 0
        assert.equal(input.action, project ? (setup ? 'requestSetup' : 'requestUpdate') : 'requestBot')
      } else assert.equal(input.action, project ? 'deferProject' : 'deferBot')
      // The mock shows the same rows again, as after restoring notifications.
      assert.ok(names.every((name) => selected(view, name) === 'request'))
    }
    await finish()
  }
})

test('「しない」で見送り期間を示し、選び直すと元の状態に戻す。配布元と版は右端の詳細で読める', async () => {
  for (const project of [false, true]) {
    const { view, calls, finish } = await show()
    const source = selection.rows[1].source
    const mixed = project
      ? {
          ...projectSelection,
          projects: [
            projectSelection.projects[0],
            { ...projectSelection.projects[1], state: 'update' as const, from: '12345678' },
          ],
        }
      : { ...selection, rows: [selection.rows[0], { ...demo.rows[1], bot: 'a', source }] }
    await view.post('packages.changed', mixed)
    assert.ok(view.find({ text: '未インストール' }))
    assert.ok(view.find({ text: '更新あり' }))
    assert.equal(view.find({ text: /12345678|34567890/ }), null)
    await view.press(option(choice(0), 'defer'))
    assert.ok(view.find({ text: '今後は通知しない' }))
    assert.ok(view.find({ text: '更新あり' }))
    await view.press(option(choice(1), 'defer'))
    assert.ok(view.find({ text: '次の版で通知' }))
    assert.ok(view.find(saveDeferrals))
    const more = { label: source + (project ? ' のプロジェクト通知設定' : ' のbot通知設定') }
    await view.press(more)
    assert.ok(view.find({ type: 'Text', text: source }))
    assert.ok(view.find({ text: '12345678 → 34567890' }))
    await view.press(more)
    assert.equal(view.find({ text: /12345678|34567890/ }), null)
    assert.equal(selected(view, choice(1)), 'defer')
    for (const i of [0, 1]) await view.press(option(choice(i), 'request'))
    assert.ok(view.find({ text: '未インストール' }))
    assert.ok(view.find({ text: '更新あり' }))
    assert.equal(view.find({ text: /今後は通知しない|次の版で通知/ }), null)
    assert.equal(view.find(saveDeferrals), null)
    assert.deepEqual(calls, [])
    await finish()
  }
})

test('プロジェクトの差分はリポジトリ単位で更新し、見送りはこの版だけにする', async () => {
  const { view, calls, finish } = await show()
  const item = { ...projectSelection.projects[0], state: 'update' as const }
  await view.post('packages.changed', { ...projectSelection, projects: [item] })
  assert.ok(view.find({ text: '更新あり' }))
  assert.ok(view.find({ text: '🔴' }))
  checkChoices(view, choice(0), '更新する')
  assert.ok(view.find({ text: 'インストールをagentに依頼' }))
  await view.press({ label: item.source + ' のプロジェクト通知設定' })
  assert.equal(view.find({ text: /Actions|毎日更新を確認/ }), null)
  await view.press(option(choice(0), 'defer'))
  assert.equal(view.find({ text: '🔴' }), null)
  assert.ok(view.find({ text: '次の版で通知' }))
  assert.equal(view.find({ text: '今後は通知しない' }), null)
  assert.equal(calls.length, 0)
  await view.press(saveDeferrals)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'deferProject')
  assert.equal(calls[0].projectState, 'update')
  await finish()
})

test('プロジェクトでの選択は同じ対象の新しいagentにまとめて渡す。最新の項目を混ぜない', async () => {
  const { view, calls, finish } = await show(projectSelection)
  const list = {
    ...projectSelection,
    projects: projectSelection.projects.map((p, i) => (i === 1 ? { ...p, state: 'ready' as const } : p)),
  }
  await view.post('packages.changed', list)
  const button = { text: 'インストールをagentに依頼' }
  assert.equal(view.findAll(button).length, 1)
  assert.equal(view.find({ text: '設定PRを新しいagentに依頼' }), null)
  await view.press(button)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'requestSetup')
  assert.equal(calls[0].projectId, 'orca-game')
  assert.equal(calls[0].target, 'sample/game-demo')
  assert.deepEqual(
    calls[0].additional?.map((x) => x.source),
    ['studio/game-design'],
  )
  await view.post('packages.changed', {
    ...projectSelection,
    projects: projectSelection.projects.map((p) => ({ ...p, state: 'update' })),
  })
  await view.press(option(choice(0), 'defer'))
  await view.press({ text: 'インストールをagentに依頼' })
  assert.equal(calls[1].action, 'requestUpdate')
  assert.equal(calls[1].deferred?.[0].projectState, 'update')
  assert.equal(calls[1].deferred?.[0].source, selection.rows[0].source)
  assert.equal(calls[1].source, 'sample/writing-tools')
  assert.deepEqual(
    calls[1].additional?.map((x) => x.source),
    ['studio/game-design'],
  )
  await finish()
})
test('プロジェクトでも新規と更新は同じ選択欄。更新だけ残せば新規分の表示と操作を外す', async () => {
  const list = {
    ...projectSelection,
    projects: projectSelection.projects.map((p, i) =>
      i === 0 ? { ...p, state: 'update' as const, private: true } : p,
    ),
  }
  const { view, calls, finish } = await show(list)
  await view.post('packages.changed', list)
  const button = { text: 'インストールをagentに依頼' }
  assert.equal(view.findAll({ type: 'Button', text: /依頼/ }).length, 1)
  assert.ok(view.find({ text: /新しいagentが個別にPR作成/ }))
  assert.equal(view.find({ text: /GitHub Actions/ }), null)
  assert.equal(view.find({ text: /PACKAGE_SOURCE_TOKEN/ }), null)
  await view.press(button)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'requestUpdate')
  assert.equal(calls[0].projectState, 'update')
  assert.deepEqual(
    calls[0].additional?.map((x) => x.projectState),
    ['setup', 'setup'],
  )
  await view.press(option(choice(1), 'defer'))
  await view.press(option(choice(2), 'defer'))
  assert.equal(view.find({ text: /新しいagentが個別にPR作成/ }), null)
  assert.ok(view.find({ text: '新しいagentがPRを作成 · マージ後に反映' }))
  await view.press(button)
  assert.equal(calls[1].projectState, 'update')
  assert.deepEqual(
    calls[1].deferred?.map((item) => item.projectState),
    ['setup', 'setup'],
  )
  assert.equal(calls[1].additional, undefined)
  await finish()
})
test('表示を再取得しても選択を保持し、版の変化や追加された配布元を勝手に送らない', async () => {
  const { view, calls, finish } = await show()
  const [first, second, third] = selection.rows
  const snapshot = { ...selection, rows: [first, second] }
  await view.post('packages.changed', snapshot)
  await view.press(option(choice(1), 'defer'))
  await view.post('packages.changed', snapshot)
  assert.equal(selected(view, choice(1)), 'defer')
  await view.post('packages.changed', { ...snapshot, rows: [{ ...first, version: 'latest' }, second, third] })
  for (const i of [0, 2]) {
    assert.equal(selected(view, choice(i)), '')
    checkChoices(view, choice(i), 'インストールする')
  }
  assert.ok(view.find({ text: /新しい項目の操作/ }))
  assert.equal(view.find({ text: 'インストールをbotに依頼' })?.props.disabled, true)
  await view.press(option(choice(0), 'request'))
  await view.press(option(choice(2), 'defer'))
  assert.equal(selected(view, choice(0)), 'request')
  assert.equal(selected(view, choice(2)), 'defer')
  assert.equal(view.find({ text: 'インストールをbotに依頼' })?.props.disabled, false)
  await view.post('packages.changed', { ...selection, epoch: 2 })
  assert.equal(selected(view, choice(1)), 'request')
  assert.deepEqual(calls, [])
  await finish()
})
test('ほかの設定変更で確定できなかった場合も、見送りを依頼に変えない', async () => {
  const error = '設定が変わりました。再確認してください。'
  const { view, calls, finish } = await show({ ...selection, revision: selection.revision + 1 }, error)
  await view.post('packages.changed', selection)
  await view.press(option(choice(1), 'defer'))
  await view.press({ text: 'インストールをbotに依頼' })
  assert.ok(view.find({ text: error }))
  assert.equal(selected(view, choice(1)), 'defer')
  await view.press({ text: 'インストールをbotに依頼' })
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].deferred, calls[0].deferred)
  assert.equal(calls[1].deferred?.[0].source, selection.rows[1].source)
  await finish()
})
test('botとプロジェクトの再依頼はボタン1回でその1件だけを受付時刻付きで送信する', async () => {
  const { view, calls, finish } = await show()
  const receipt = { version: 'next', at: 100, uncertain: false, label: '受付済み' }
  const row = selection.rows[0]
  await view.post('packages.changed', {
    ...selection,
    rows: [{ ...row, request: { ...receipt, state: 'install' } }, selection.rows[1]],
  })
  assert.ok(view.find({ text: 'インストール依頼済み' }))
  await view.press({ text: '再依頼する' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'requestBot')
  assert.equal(calls[0].bot, row.bot)
  assert.equal(calls[0].source, row.source)
  assert.equal(calls[0].retryAt, receipt.at)
  assert.equal(calls[0].additional, undefined)
  const project = projectSelection.projects[0]
  const request = { ...receipt, state: 'update' as const, uncertain: true, projectId: 'orca-game' }
  const state = { ...projectSelection, projects: [{ ...project, state: 'update' as const, request }] }
  await view.post('packages.changed', state)
  assert.ok(view.find({ text: '送信結果不明' }))
  await view.press({ text: '再依頼する' })
  assert.equal(calls.length, 2)
  assert.equal(calls[1].action, 'requestUpdate')
  assert.equal(calls[1].target, project.target)
  assert.equal(calls[1].projectId, request.projectId)
  assert.equal(calls[1].retryAt, receipt.at)
  await view.post('packages.changed', {
    ...state,
    projects: [{ ...project, request: { ...request, projectId: 'other' } }],
  })
  assert.equal(view.find({ text: '再依頼する' }), null)
  await finish()
})
test('手元と別端末でリンク移行も通常の更新と同じ操作になり、見送りだけでは依頼しない', async () => {
  for (const id of ['a', 'paired:mac:other']) {
    const { view, calls, finish } = await show()
    const { from, ...row } = demo.rows[1]
    await view.post('packages.changed', {
      ...selection,
      scope: { kind: 'bot', id },
      bots: [{ name: 'Bot', id }],
      rows: [{ ...row, bot: id, proof: 'example' }],
    })
    checkChoices(view, choice(0), '更新する')
    assert.ok(view.find({ text: '🔴' }))
    assert.equal(view.find({ text: /リンク|バックアップ|コピー|インストールをbotに依頼/ }), null)
    assert.ok(view.find({ text: '更新をbotに依頼' }))
    await view.press(option(choice(0), 'defer'))
    assert.equal(view.find({ text: /更新をbotに依頼|🔴/ }), null)
    assert.ok(view.find({ text: '次の版で通知' }))
    assert.equal(calls.length, 0)
    await finish()
  }
})

test('ペアリング先の選択は配布元ごとに別の照合結果を維持する', async () => {
  const { view, calls, finish } = await show()
  const id = 'paired:mac:other'
  const rows = selection.rows.map(({ from, ...r }, i) => ({ ...r, bot: id, proof: 'proof-' + i }))
  await view.post('packages.changed', {
    ...selection,
    scope: { kind: 'bot', id },
    bots: [{ name: 'ペアリング先', id }],
    rows,
  })
  assert.equal(view.findAll({ type: 'Text', text: '🔴' }).length, 3)
  await view.press(option(choice(1), 'defer'))
  assert.equal(view.findAll({ type: 'Text', text: '🔴' }).length, 2)
  await view.press({ text: 'インストールをbotに依頼' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].bot, id)
  assert.equal(calls[0].proof, 'proof-0')
  assert.equal(calls[0].deferred?.[0].proof, 'proof-1')
  assert.deepEqual(
    calls[0].additional?.map((row) => row.proof),
    ['proof-2'],
  )
  await finish()
})

test('選択中の側をもう一度押してもチェックは外れず、切り替えても左右の幅は変わらない', async () => {
  const { view, calls, finish } = await show(selection, undefined, panel, selection)
  const source = choice(0)
  const widths = () =>
    ['request', 'defer'].map(
      (id) => view.find({ type: 'Box', testId: 'highlight:' + id + ':' + source })?.props.width,
    )
  const initial = widths()
  assert.ok(initial.every((w) => typeof w === 'number' && w > 0))
  for (const side of ['request', 'defer', 'defer', 'request'] as const) {
    await view.press(option(source, side))
    assert.equal(selected(view, source), side)
    assert.equal(selected(view, choice(1)), 'request')
    assert.deepEqual(widths(), initial)
    assert.deepEqual(calls, [])
  }
  await finish()
})

test('依頼と見送りを1回で確定する。左右の選択だけでは通知の設定を変えない', async () => {
  const { view, calls, finish } = await show(selection)
  await view.post('packages.changed', selection)
  const button = { text: 'インストールをbotに依頼' }
  assert.equal(view.findAll(button).length, 1)
  assert.equal(view.find({ type: 'Checkbox' }), null)
  assert.equal(
    view.find({ text: /全選択|選択解除|すべて見送り|まとめて選択|全て依頼|件選択|選択を確定/ }),
    null,
  )
  for (const i of [0, 1, 2]) {
    checkChoices(view, choice(i), 'インストールする')
    assert.equal(selected(view, choice(i)), 'request')
  }
  await view.press(option(choice(1), 'defer'))
  assert.equal(selected(view, choice(1)), 'defer')
  await view.press(option(choice(1), 'request'))
  assert.equal(selected(view, choice(1)), 'request')
  await view.press(option(choice(1), 'defer'))
  assert.equal(view.find(button)?.props.disabled, false)
  await view.press({ label: 'sample/writing-tools のbot通知設定' })
  assert.equal(view.find({ text: 'インストールしない' }), null)
  await view.press({ label: 'sample/writing-tools のbot通知設定' })
  assert.equal(calls.length, 0)
  await view.press(button)
  assert.equal(calls.length, 1)
  const sent = calls[0]
  assert.equal(sent.action, 'requestBot')
  assert.equal(sent.bot, 'a')
  assert.equal(sent.source, selection.rows[0].source)
  assert.deepEqual(
    sent.additional?.map((item) => item.source),
    [selection.rows[2].source],
  )
  assert.deepEqual(
    sent.deferred?.map((item) => item.source),
    [selection.rows[1].source],
  )
  assert.equal(sent.additional?.[0].from, null)
  assert.equal(sent.additional?.[0].state, 'install')
  await finish()
})
test('新規と更新の依頼・見送りのどちらにも、絞り込み外・未表示は含めない', async () => {
  const { view, calls, finish } = await show(selection)
  const mix = {
    ...selection,
    rows: [
      selection.rows[0],
      { ...selection.rows[1], state: 'update' as const, from: 'old' },
      selection.rows[2],
    ],
  }
  await view.post('packages.changed', mix)
  const button = { text: 'インストールをbotに依頼' }
  assert.equal(view.findAll({ type: 'Button', text: /依頼/ }).length, 1)
  assert.equal(view.findAll({ type: 'Toolbar', label: / の操作（/ }).length, 3)
  checkChoices(view, choice(0), 'インストールする')
  checkChoices(view, choice(1), '更新する')
  checkChoices(view, choice(2), 'インストールする')
  assert.equal(view.find({ text: /件選択/ }), null)
  await view.press(button)
  assert.equal(calls.length, 1)
  assert.deepEqual(
    calls[0].additional?.map((x) => [x.source, x.state, x.from]),
    [
      [selection.rows[1].source, 'update', 'old'],
      [selection.rows[2].source, 'install', null],
    ],
  )
  await view.post('packages.changed', mix)
  await view.press(option(choice(0), 'defer'))
  await view.press(option(choice(2), 'defer'))
  assert.equal(view.find(button), null)
  await view.press({ text: '更新をbotに依頼' })
  assert.equal(calls[1].state, 'update')
  assert.equal(calls[1].source, selection.rows[1].source)
  assert.equal(calls[1].additional, undefined)
  assert.deepEqual(
    calls[1].deferred?.map((item) => item.source),
    [mix.rows[0].source, mix.rows[2].source],
  )
  await view.post('packages.changed', mix)
  await view.press(option(choice(0), 'defer'))
  await view.select({ label: '通知を配布元で絞り込む' }, selection.rows[2].source)
  assert.equal(view.find(button)?.props.disabled, false)
  await view.press({ text: 'インストールをbotに依頼' })
  assert.equal(calls[2].source, selection.rows[2].source)
  assert.equal(calls[2].additional, undefined)
  assert.equal(calls[2].deferred, undefined)
  const names = Array.from({ length: 13 }, (_, i) => 'sample/pack-' + i)
  const lots = {
    ...selection,
    epoch: 2,
    sources: names.map((name) => ({ ...selection.sources[0], name })),
    rows: names.map((source) => ({ ...selection.rows[0], source })),
  }
  await view.post('packages.changed', lots)
  assert.equal(view.findAll({ type: 'Toolbar', label: / の操作（/ }).length, 12)
  assert.ok(names.slice(0, 12).every((name) => selected(view, name) === 'request'))
  await view.press({ text: 'インストールをbotに依頼' })
  assert.deepEqual(
    calls[3].additional?.map((x) => x.source),
    names.slice(1, 12),
  )
  await finish()
})
test('配布元を追加し、2つの連携だけを切り替え、確認を経て削除する', async () => {
  const { view, calls, routes, finish } = await showSettings()
  assert.equal(view.find({ label: '記事編集' }), null)
  assert.equal(view.find({ text: '企画メモ' }), null)
  await view.press({ text: 'リポジトリを追加' })
  await view.type({ label: '配布元のリポジトリ' }, 'other/skills')
  await view.press({ text: '追加する' })
  assert.equal(calls[0].source, 'other/skills')
  await view.toggle({ label: 'botへの導入を提案する' })
  const github = { type: 'Switch', testId: 'github:' + demo.sources[0].name }
  assert.equal(view.find(github)?.label, 'プロジェクトへの導入を提案する')
  await view.toggle(github)
  assert.deepEqual(
    calls.slice(1).map((c) => [c.action, c.value]),
    [
      ['default', false],
      ['github', false],
    ],
  )
  await view.press({ label: 'demo-org/agentic-stack の登録を外す' })
  await view.press({ text: '戻る' })
  await view.press({ label: 'demo-org/agentic-stack の登録を外す' })
  assert.equal(calls.length, 3)
  await view.press({ text: '登録を外す' })
  assert.equal(calls[3].action, 'remove')
  await view.press({ label: '通知に戻る' })
  assert.deepEqual(routes, [{ panel: 'panel' }])
  await finish()
})
test('回答には追加の操作を置かず、botとプロジェクトを1件ずつ未回答に戻せる', async () => {
  const { view, calls, finish } = await showSettings({
    ...demo,
    sources: [{ ...demo.sources[0], excludedBots: ['b'], targets: [website] }],
  })
  await view.toggle(conversations())
  assert.ok(view.find({ text: 'リポジトリを追加' }))
  assert.equal(
    view.findAll({ type: 'IconButton' }).some((b) => b.props.icon === 'add'),
    false,
  )
  assert.equal(view.findAll({ type: 'Select' }).length, 0)
  await view.press({ label: '記事編集 の回答を消してもう一度確認' })
  await view.post('packages.changed', {
    ...demo,
    sources: [{ ...demo.sources[0], targets: [website] }],
  })
  await view.press({ label: 'サイト の回答を消してもう一度確認' })
  assert.deepEqual(
    calls.map((c) => [c.source, c.action, c.bot || c.projectId, c.value]),
    [
      ['demo-org/agentic-stack', 'clearBot', 'b', undefined],
      ['demo-org/agentic-stack', 'selectProject', 'orca-web', false],
    ],
  )
  await finish()
})
test('通知を配布元で絞り、リポジトリを切り替えて正しい設定だけを変更する', async () => {
  const { view, calls, routes, finish } = await show()
  const second = { ...demo.sources[0], name: 'other/stack', github: false }
  await view.post('packages.changed', { ...demo, sources: [...demo.sources, second] })
  await view.select({ label: '通知を配布元で絞り込む' }, second.name)
  assert.equal(view.find({ text: 'インストールをbotに依頼' }), null)
  assert.equal(view.find({ text: 'インストールをagentに依頼' }), null)
  await view.press({ label: '設定を開く' })
  assert.deepEqual(routes, [{ panel: 'settings' }])
  assert.equal(calls.length, 0)
  await view.post('packages.showNotifications', {})
  assert.ok(view.find({ text: 'インストールをbotに依頼' }))
  await finish()
})
test('複数の配布元はすべて開き、個別に折りたためる。更新時にも開閉と変更先を保つ', async () => {
  const second = { ...demo.sources[0], name: 'other/stack', github: false }
  const initial = { ...demo, sources: [...demo.sources, second] }
  const { view, calls, finish } = await showSettings(initial)
  assert.equal(view.findAll({ label: 'botへの導入を提案する' }).length, 2)
  assert.equal(view.findAll({ type: 'Collapsible' }).length, 2)
  await view.press({ label: demo.sources[0].name + ' の設定を閉じる' })
  await view.post('packages.changed', initial)
  assert.equal(view.findAll({ label: 'botへの導入を提案する' }).length, 1)
  await view.toggle(conversations(second.name))
  assert.ok(view.find({ text: 'ゲーム試作' }))
  assert.equal(view.find({ text: '対象にしない' }), null)
  assert.equal(calls.length, 0)
  await view.toggle({ type: 'Switch', testId: 'github:' + second.name })
  assert.equal(calls[0].source, second.name)
  assert.equal(calls[0].value, true)
  await finish()
})
test('ペアリング先のプロジェクトを解除するとき、同じ配布先のローカルの回答は変えない', async () => {
  const { view, calls, finish } = await showSettings({
    ...demo,
    sources: [{ ...demo.sources[0], targets: [website, portable] }],
  })
  await view.toggle(conversations())
  assert.ok(view.find({ text: 'サイト' }))
  await view.press({ label: 'サイト（MacBook） の詳細を表示' })
  assert.ok(view.find({ text: website.target }))
  assert.equal(calls.length, 0)
  await view.press({ label: 'サイト（MacBook） の回答を消してもう一度確認' })
  assert.deepEqual(
    calls.map((c) => [c.action, c.projectId, c.target, c.value]),
    [['selectProject', portable.id, portable.target, false]],
  )
  await finish()
})
test('通知で対象から外してもPRは作成しない', async () => {
  const { view, calls, finish } = await show()
  await view.post('packages.changed', { ...demo, rows: [], scope: { kind: 'project', id: 'orca-game' } })
  await view.press({ label: 'demo-org/agentic-stack のプロジェクト通知設定' })
  assert.equal(view.find({ text: '対象にしない' }), null)
  await view.press(option(choice(0), 'defer'))
  assert.equal(calls.length, 0)
  await view.press(saveDeferrals)
  assert.deepEqual(
    calls.map((c) => [c.target, c.action, c.value]),
    [['sample/game-demo', 'deferProject', undefined]],
  )
  await finish()
})
test('旧版で設定を開いたままでも通知パネルは通知を表示し、設定は別パネルで開く', async () => {
  const { view, calls, routes, finish } = await show()
  assert.ok(view.find({ text: 'インストールをbotに依頼' }))
  await view.press({ label: '設定を開く' })
  assert.deepEqual(routes, [{ panel: 'settings' }])
  assert.equal(view.find({ text: 'パッケージ(リポジトリ)' }), null)
  assert.equal(calls.length, 0)
  await finish()
  const opened = await showSettings()
  await opened.view.toggle(conversations())
  await opened.view.post('packages.showNotifications', {})
  assert.ok(opened.view.find({ text: 'ゲーム試作' }))
  await opened.view.press({ label: '通知に戻る' })
  assert.deepEqual(opened.routes, [{ panel: 'panel' }])
  assert.equal(opened.calls.length, 0)
  await opened.finish()
})
test('別のパネルで見送ったとき、通知を消し、設定から再開できる', async () => {
  const { view, calls, routes, finish } = await show()
  await view.post('packages.changed', { ...demo, rows: [], skipped: [{ ...demo.rows[1], state: 'skipped' }] })
  assert.equal(view.find({ text: 'インストールをbotに依頼' }), null)
  await view.press({ label: '設定を開く' })
  assert.deepEqual(routes, [{ panel: 'settings' }])
  assert.equal(calls.length, 0)
  await finish()
  const opened = await showSettings()
  await opened.view.post('packages.changed', {
    ...demo,
    rows: [],
    skipped: [{ ...demo.rows[1], state: 'skipped' }],
  })
  assert.equal(opened.view.find({ text: 'スキップを取り消す' }), null)
  await opened.view.toggle(conversations())
  await opened.view.press({ text: 'スキップを取り消す' })
  assert.equal(opened.calls[0].action, 'resume')
  await opened.finish()
})

test('短い再試行中は取得失敗や手動操作を出さず、更新を確認したら依頼を選べる', async () => {
  const { view, calls, finish } = await show()
  const row = { ...demo.rows[0], bot: 'paired:mac:bot' }
  const state = { ...demo, scope: { kind: 'bot' as const, id: row.bot }, projects: [] }
  await view.post('packages.changed', {
    ...state,
    rows: [{ ...row, state: 'remote', checkingPeer: true }],
  })
  assert.ok(view.find({ type: 'Spinner' }))
  assert.equal(view.find({ text: '未確認' }), null)
  assert.equal(view.find({ text: /取得できません/ }), null)
  assert.equal(view.find({ text: '状態を再確認' }), null)
  assert.equal(view.find({ type: 'Button', text: /依頼/ }), null)
  await view.post('packages.changed', { ...state, rows: [{ ...row, state: 'update' }] })
  assert.ok(view.find({ text: '更新あり' }))
  assert.ok(view.find({ text: '更新をbotに依頼' }))
  assert.equal(calls.length, 0)
  await finish()
})

test('未確認なら状態だけを再取得し、判定後は該当する依頼だけを表示する', async () => {
  for (const state of ['install', 'update', 'current'] as const) {
    const row = { ...demo.rows[0], state: 'remote' as const, bot: 'paired:mac:bot' }
    const checks: boolean[] = []
    const host = mockHost({
      requests: {
        'packages.read': ({ refresh }) => {
          checks.push(refresh)
          return {
            ...demo,
            scope: { kind: 'bot' as const, id: row.bot },
            bots: [{ id: row.bot, name: 'テスト（別端末）' }],
            rows: [refresh ? { ...row, state } : row],
            projects: [],
          }
        },
        'packages.act': () => assert.fail('再確認で依頼や設定の変更が発生しました'),
      },
    })
    const view = await mount(panel, { host, locale: 'ja' })
    assert.ok(view.find({ text: '未確認' }))
    assert.equal(view.find({ type: 'Button', text: /依頼/ }), null)
    assert.equal(view.find({ text: 'インストールしない' }), null)
    assert.equal(view.find({ text: '次の版で通知' }), null)
    await view.press({ text: '状態を再確認' })
    assert.deepEqual(checks, [false, true])
    assert.equal(view.find({ text: '状態を再確認' }), null)
    assert.equal(!!view.find({ text: 'インストールをbotに依頼' }), state === 'install')
    assert.equal(!!view.find({ text: '更新をbotに依頼' }), state === 'update')
    assert.equal(!!view.find({ text: '更新あり' }), state === 'update')
    assert.equal(!!view.find({ text: /は最新です/ }), state === 'current')
    assert.deepEqual(view.errors, [])
    await view.unmount()
  }
})
test('依頼済みの別端末が未確認なら状態確認のみ表示し、受付を消さない', async () => {
  const { view, calls, finish } = await show()
  const row = { ...demo.rows[0], state: 'remote' as const, bot: 'paired:mac:bot' }
  await view.post('packages.changed', {
    ...demo,
    rows: [{ ...row, request: { label: '受付済み', version: row.version, at: 1000, uncertain: false } }],
    projects: [],
  })
  assert.equal(view.find({ type: 'Button', text: /依頼/ }), null)
  assert.equal(view.find({ text: '再依頼する' }), null)
  await view.press({ text: '状態を再確認' })
  assert.equal(calls.length, 0)
  await finish()
})
test('同じGitHub接続先でも選んだ端末のプロジェクトにだけ新規agentを依頼する', async () => {
  const { view, calls, finish } = await show()
  await view.post('packages.changed', {
    ...demo,
    rows: [],
    projects: [
      { ...demo.projects[0], target: website.target, state: 'update', projects: [website, portable] },
    ],
  })
  await view.select({ label: 'agentを起動するプロジェクト' }, portable.id)
  assert.equal(calls.length, 0)
  await view.press({ text: 'インストールをagentに依頼' })
  assert.deepEqual(
    calls.map((c) => [c.action, c.projectId, c.target, c.version]),
    [['requestUpdate', portable.id, website.target, demo.sources[0].version]],
  )
  await finish()
})

test('bot切替直後は送信できず、新しい端末の確認だけを表示し、旧画面の応答を捨てる', async () => {
  const { view, calls, finish } = await show()
  await view.post('packages.changed', {
    ...demo,
    epoch: 2,
    scope: { kind: 'loading' },
    rows: [],
    projects: [],
  })
  assert.equal(view.find({ text: 'インストールをbotに依頼' }), null)
  const row = { ...demo.rows[0], state: 'update' as const, bot: 'b', checkedAt: 123, proof: 'proof' }
  await view.post('packages.changed', {
    ...demo,
    epoch: 2,
    scope: { kind: 'bot', id: 'b' },
    rows: [row],
    projects: [],
  })
  await view.post('packages.changed', demo)
  assert.ok(view.find({ text: '更新あり' }))
  assert.equal(view.find({ text: '未インストール' }), null)
  assert.equal(view.find({ text: 'インストールをagentに依頼' }), null)
  assert.equal(calls.length, 0)
  await view.press({ text: '更新をbotに依頼' })
  assert.equal(calls[0].bot, 'b')
  await finish()
})
test('プロジェクトの回答と取り消しではagentを起動しない', async () => {
  const { view, calls, finish } = await show()
  const opened = { ...demo, rows: [], projects: [], scope: { kind: 'project' as const, id: website.id } }
  const ask = {
    ...opened,
    sources: [{ ...demo.sources[0], targets: [], candidate: website }],
    projects: [
      { ...demo.projects[0], target: website.target, projects: [website], state: 'update' as const },
    ],
  }
  await view.post('packages.changed', ask)
  assert.ok(view.find({ text: '更新する' }))
  assert.equal(view.find({ text: '対象にする' }), null)
  await view.press({ label: demo.sources[0].name + ' のプロジェクト通知設定' })
  await view.press({ text: '対象にしない' })
  await view.post('packages.changed', {
    ...opened,
    sources: [{ ...demo.sources[0], excludedProjects: [website] }],
  })
  await view.press({ label: '設定を開く' })
  await finish()
  const edit = await showSettings({
    ...opened,
    sources: [{ ...demo.sources[0], excludedProjects: [website] }],
  })
  await edit.view.toggle(conversations())
  await edit.view.press({ label: 'サイト の回答を消してもう一度確認' })
  await edit.view.press({ label: '通知に戻る' })
  await edit.finish()
  const next = await show()
  await next.view.post('packages.changed', ask)
  await next.view.press({ label: demo.sources[0].name + ' のプロジェクト通知設定' })
  await next.view.press({ text: '対象に追加するだけ' })
  await next.finish()
  assert.deepEqual(
    [...calls, ...edit.calls, ...next.calls].map((c) => [c.action, c.projectId, c.value]),
    [
      ['ignoreProject', website.id, undefined],
      ['selectProject', website.id, false],
      ['selectProject', website.id, true],
    ],
  )
})
test('回答を消した依頼済みのbotは対象だけ再確認し、依頼の再送や解除はできない', async () => {
  const { view, calls, finish } = await show()
  const row = {
    ...demo.rows[0],
    reconfirm: true,
    request: { label: '依頼済み', at: 1, version: 'next', uncertain: false },
  }
  await view.post('packages.changed', { ...demo, rows: [row], projects: [] })
  assert.equal(view.find({ text: 'インストールをbotに依頼' }), null)
  assert.equal(view.find({ text: '再依頼する' }), null)
  await view.press({ text: '対象にする' })
  assert.deepEqual(
    calls.map((c) => [c.action, c.value]),
    [['toggle', true]],
  )
  await finish()
})

test('未導入は依頼が主操作。通知設定の開閉や対象への追加で依頼は送らない', async () => {
  const { view, calls, finish } = await show()
  const current = { ...demo, rows: [demo.rows[0]], projects: [] }
  await view.post('packages.changed', current)
  assert.deepEqual(
    view.findAll({ type: 'Button' }).map((button) => button.text),
    ['インストールする', 'しない', 'インストールをbotに依頼'],
  )
  assert.equal(view.find({ text: 'インストールをbotに依頼' })?.props.icon, 'bot')
  assert.ok(view.find({ text: '企画メモ' }))
  assert.equal(selected(view, choice(0)), 'request')
  assert.ok(view.find({ text: '未インストール' }))
  const more = { label: 'demo-org/agentic-stack のbot通知設定' }
  await view.press(more)
  assert.ok(view.find({ text: '対象に追加するだけ' }))
  await view.press(more)
  assert.equal(view.find({ text: '対象にしない' }), null)
  await view.press(more)
  await view.post('packages.changed', { ...current, epoch: 2 })
  assert.equal(view.find({ text: '対象に追加するだけ' }), null)
  await view.press(more)
  await view.press({ text: '対象に追加するだけ' })
  assert.deepEqual(
    calls.map((c) => [c.action, c.bot, c.value]),
    [['toggle', 'a', true]],
  )
  await finish()
})

test('導入済みは確認時刻を出さず、見送り中や対象外と区別する', async () => {
  const { view, calls, finish } = await show()
  const src = demo.sources[0]
  const local = { ...demo, projects: [] }
  await view.post('packages.changed', { ...local, rows: [{ ...demo.rows[0], state: 'current' }] })
  assert.ok(view.find({ text: 'agentic-stack は最新です' }))
  assert.equal(view.find({ type: 'RelativeTime' }), null)
  assert.equal(view.find({ text: /に確認/ }), null)
  assert.equal(view.find({ type: 'Button' }), null)
  await view.post('packages.changed', { ...local, rows: [{ ...demo.rows[0], state: 'skipped' }] })
  assert.ok(view.find({ text: '新しい通知はありません' }))
  assert.equal(view.find({ text: /agentic-stack/ }), null)
  assert.equal(view.find({ type: 'RelativeTime' }), null)
  await view.post('packages.changed', {
    ...local,
    rows: [{ ...demo.rows[0], state: 'off' }],
    sources: [{ ...src, excludedBots: ['a'] }],
  })
  assert.ok(view.find({ text: '新しい通知はありません' }))
  assert.equal(view.find({ text: /最新です/ }), null)
  await view.press({ label: '設定を開く' })
  assert.equal(calls.length, 0)
  await finish()
  const edit = await showSettings({ ...local, sources: [{ ...src, excludedBots: ['a'] }] })
  await edit.view.toggle(conversations())
  assert.ok(edit.view.find({ label: '企画メモ の回答を消してもう一度確認' }))
  assert.equal(edit.calls.length, 0)
  await edit.finish()
})

test('別端末の確認時刻が変わっても最新表示と通知の詳細に経過時間を出さない', async () => {
  const { view, calls, finish } = await show()
  const peer = { ...demo, projects: [], bots: [{ id: 'a', name: '企画メモ（Mac mini）' }] }
  const row = demo.rows[0]
  for (const checkedAt of [Date.now() - 31000, Date.now()]) {
    await view.post('packages.changed', { ...peer, rows: [{ ...row, state: 'current', checkedAt }] })
    assert.ok(view.find({ text: 'agentic-stack は最新です' }))
    assert.equal(view.find({ type: 'RelativeTime' }), null)
  }
  await view.post('packages.changed', { ...peer, rows: [{ ...row, checkedAt: Date.now() }] })
  await view.press({ label: 'demo-org/agentic-stack のbot通知設定' })
  assert.equal(view.find({ type: 'RelativeTime' }), null)
  assert.equal(view.find({ text: /に別端末で確認/ }), null)
  assert.equal(calls.length, 0)
  await finish()
})

test('プロジェクトの連携オフと最新版を区別。設定を開くだけでは何も変更しない', async () => {
  const { view, calls, routes, finish } = await show()
  const project = {
    ...demo,
    rows: [],
    projects: [],
    scope: { kind: 'project' as const, id: website.id, name: website.name },
  }
  await view.post('packages.changed', {
    ...project,
    sources: [{ ...demo.sources[0], github: false, targets: [] }],
  })
  assert.ok(view.find({ text: website.name }))
  assert.ok(view.find({ text: 'プロジェクト連携はオフです' }))
  await view.press({ text: '連携を設定' })
  assert.deepEqual(routes, [{ panel: 'settings', target: { source: demo.sources[0].name } }])
  await view.post('packages.changed', {
    ...project,
    sources: [{ ...demo.sources[0], targets: [website] }],
    projects: [{ ...demo.projects[0], projects: [website], target: website.target, state: 'ready' }],
  })
  assert.ok(view.find({ text: 'agentic-stack は最新です' }))
  assert.equal(view.find({ text: /Actions/ }), null)
  assert.equal(view.find({ type: 'RelativeTime' }), null)
  assert.equal(view.find({ text: /に確認|agentic-stack ·/ }), null)
  await view.post('packages.changed', {
    ...projectSelection,
    projects: projectSelection.projects.map((p) => ({ ...p, state: 'ready' })),
  })
  assert.ok(view.find({ text: '3 件とも最新です' }))
  assert.equal(view.find({ type: 'RelativeTime' }), null)
  assert.equal(view.find({ type: 'Button' }), null)
  assert.equal(calls.length, 0)
  await finish()
})

test('確認中・オフライン・競合を「最新」と表示しない。配布元エラーは一度だけ表示', async () => {
  const { view, calls, finish } = await show()
  const source = demo.sources[0]
  const local = { ...demo, projects: [], rows: [] }
  const error = '接続できません'
  for (const state of [
    { ...local, scope: { kind: 'loading' as const } },
    { ...local, scope: { kind: 'unavailable' as const } },
    { ...local, checking: 1, scope: { kind: 'project' as const, id: website.id } },
    { ...local, rows: [{ ...demo.rows[0], state: 'conflict' as const, error }] },
    {
      ...local,
      problems: [source.name],
      sources: [{ ...source, error }],
      rows: [{ ...demo.rows[0], state: 'unknown' as const }],
    },
  ]) {
    await view.post('packages.changed', state)
    assert.equal(view.find({ text: /最新です|設定済み|通知はありません/ }), null)
    assert.equal(view.find({ type: 'RelativeTime' }), null)
    assert.equal(view.find({ type: 'Button', text: /依頼/ }), null)
  }
  assert.equal(view.findAll({ type: 'Text', text: error }).length, 1)
  assert.equal(calls.length, 0)
  await finish()
})

test('配布元がないときは未登録の案内から追加フォームを開く', async () => {
  const { view, calls, routes, finish } = await show()
  await view.post('packages.changed', { ...demo, rows: [], projects: [], sources: [] })
  await view.press({ text: 'リポジトリを追加' })
  assert.deepEqual(routes, [{ panel: 'settings', target: { add: true } }])
  assert.equal(calls.length, 0)
  await finish()
  const edit = await showSettings({ ...demo, sources: [], settingsTarget: { add: true } })
  assert.ok(edit.view.find({ label: '配布元のリポジトリ' }))
  assert.equal(edit.calls.length, 0)
  await edit.finish()
})

test('通常はスキップを隠し、通知を絞っても一覧からすべての配布元の状態と取り消しを確認できる', async () => {
  const source = 'other/writing-tools'
  const skipped = { ...demo.rows[0], source, state: 'skipped' as const }
  const next = {
    ...demo,
    projects: [],
    skipped: [skipped],
    sources: [demo.sources[0], { ...demo.sources[0], name: source }],
    rows: [{ ...demo.rows[0], state: 'current' as const }, skipped],
  }
  const { view, calls, finish } = await show({
    ...next,
    skipped: [],
    rows: [next.rows[0], { ...skipped, state: 'update' }],
  })
  await view.post('packages.changed', next)
  assert.equal(view.find({ text: /最新です|スキップ中/ }), null)
  await view.select({ label: '通知を配布元で絞り込む' }, demo.sources[0].name)
  assert.equal(view.find({ text: 'writing-tools' }), null)
  await view.toggle({ type: 'Collapsible' })
  assert.ok(view.find({ text: 'インストール済み・最新' }))
  assert.ok(view.find({ text: 'writing-tools' }))
  assert.ok(view.find({ text: 'スキップ中' }))
  await view.press({ text: 'スキップを取り消す' })
  assert.deepEqual(
    calls.map((c) => [c.action, c.source, c.bot, c.version]),
    [['resume', source, 'a', 'next']],
  )
  assert.equal(view.find({ label: '通知を配布元で絞り込む' })?.props.value, 'any')
  assert.ok(view.find({ text: '更新をbotに依頼' }))
  await view.toggle({ type: 'Collapsible' })
  await view.post('packages.changed', { ...next, epoch: 2 })
  assert.equal(view.find({ text: 'スキップ中' }), null)
  await finish()
})
test('インストールしないと通知の再開は依頼を送らない。未インストールで版のスキップは出ない', async () => {
  const { view, calls, finish } = await show()
  const first = { ...demo, projects: [], rows: [demo.rows[0]] }
  await view.post('packages.changed', first)
  assert.ok(view.find({ text: '未インストール' }))
  assert.equal(view.find({ text: '次の版で通知' }), null)
  await view.press(option(choice(0), 'defer'))
  assert.equal(calls.length, 0)
  await view.press(saveDeferrals)
  await view.post('packages.changed', {
    ...first,
    rows: [{ ...demo.rows[0], state: 'off', observed: 'install' }],
    sources: [{ ...demo.sources[0], excludedBots: ['a'] }],
  })
  assert.equal(view.find({ text: 'インストールをbotに依頼' }), null)
  assert.equal(view.find({ text: '通知を再開' }), null)
  await view.toggle({ type: 'Collapsible' })
  assert.ok(view.find({ text: 'インストールしない' }))
  await view.press({ text: '通知を再開' })
  assert.deepEqual(
    calls.map((c) => [c.action, c.bot, c.value]),
    [
      ['deferBot', 'a', undefined],
      ['toggle', 'a', true],
    ],
  )
  await finish()
})
test('プロジェクトのインストールを断る、再開、今回の更新だけをスキップ、取り消す。依頼は送らない', async () => {
  const { view, calls, finish } = await show()
  const project = demo.projects[0],
    target = project.projects[0]
  const base = { ...demo, rows: [], scope: { kind: 'project' as const, id: target.id } }
  await view.post('packages.changed', base)
  await view.press(option(choice(0), 'defer'))
  assert.equal(calls.length, 0)
  await view.press(saveDeferrals)
  await view.post('packages.changed', {
    ...base,
    projects: [],
    sources: [{ ...demo.sources[0], targets: [], excludedProjects: [target] }],
  })
  await view.toggle({ type: 'Collapsible' })
  await view.press({ text: '通知を再開' })
  await view.post('packages.changed', { ...base, projects: [{ ...project, state: 'update' }] })
  assert.equal(view.find({ text: 'インストールしない' }), null)
  await view.press(option(choice(0), 'defer'))
  assert.equal(calls.length, 2)
  await view.press(saveDeferrals)
  await view.post('packages.changed', {
    ...base,
    epoch: 2,
    projects: [{ ...project, state: 'update', skipped: true }],
  })
  assert.equal(view.find({ text: 'インストールをagentに依頼' }), null)
  assert.equal(view.find({ text: 'スキップを取り消す' }), null)
  await view.toggle({ type: 'Collapsible' })
  await view.press({ text: 'スキップを取り消す' })
  assert.deepEqual(
    calls.map((c) => [c.action, c.projectId]),
    [
      ['deferProject', target.id],
      ['restoreProject', target.id],
      ['deferProject', target.id],
      ['resumeProject', target.id],
    ],
  )
  await finish()
})
test('別端末で確認できた差分はリポジトリ単位で更新する', async () => {
  const { view, calls, finish } = await show()
  const state = async (changes: Partial<(typeof demo.rows)[number]>) =>
    view.post('packages.changed', { ...demo, projects: [], rows: [{ ...demo.rows[0], ...changes }] })
  await state({ state: 'remote' })
  assert.ok(view.find({ text: '未確認' }))
  assert.ok(view.find({ text: '状態を再確認' }))
  assert.equal(view.find({ text: /インストールされていません/ }), null)
  assert.equal(view.find({ text: '次の版で通知' }), null)
  await state({ state: 'update' })
  assert.ok(view.find({ text: '更新あり' }))
  assert.equal(view.find({ text: /一部未インストール|修復|ファイル不足/ }), null)
  checkChoices(view, choice(0), '更新する')
  await state({ state: 'current' })
  assert.ok(view.find({ text: /は最新です/ }))
  assert.equal(view.find({ text: /管理開始|修復をbotに依頼|インストールをbotに依頼/ }), null)
  assert.equal(calls.length, 0)
  await finish()
})

test('設定済みの会話はリポジトリごとにひとつ。対象と対象外は件数を出さずに一緒に開閉する', async () => {
  const s = demo.sources[0]
  const source = { ...s, includedBots: ['a'], excludedBots: ['b'], excludedProjects: [website] }
  const initial = { ...demo, sources: [source, { ...s, name: 'sample/another' }] }
  const { view, calls, finish } = await showSettings(initial)
  assert.ok(view.find({ text: 'パッケージ(リポジトリ)' }))
  assert.equal(view.findAll({ type: 'Collapsible' }).length, 2)
  for (const c of view.findAll({ type: 'Collapsible' })) {
    assert.equal(c.props.title, '設定済みの会話')
    assert.equal(c.props.open, false)
  }
  assert.equal(view.find({ text: /対象に|記事編集|企画メモ|ゲーム試作|サイト/ }), null)
  await view.toggle(conversations())
  for (const title of ['対象にする', '対象にしない', '企画メモ', '記事編集', 'ゲーム試作', 'サイト']) {
    assert.equal(view.findAll({ type: 'Text', text: title }).length, 1)
  }
  assert.equal(view.find({ text: /（[0-9]+）|対象のbot|対象のプロジェクト|連携先/ }), null)
  assert.equal(view.findAll({ type: 'Select' }).length, 0)
  assert.equal(view.findAll({ type: 'Collapsible' }).length, 2)
  assert.equal(view.find(conversations('sample/another'))?.props.open, false)
  await view.toggle(conversations())
  assert.equal(view.find({ text: /対象に|記事編集|企画メモ|ゲーム試作|サイト/ }), null)
  assert.equal(calls.length, 0)
  await finish()
})
test('配布元が1つでも開閉でき、会話の再確認時でも名前がないbotのIDは詳細だけで表示する', async () => {
  const id = '00000000-0000-0000-0000-123456789abc'
  const src = { ...demo.sources[0], includedBots: [id], targets: [] }
  const init = { ...demo, sources: [src], bots: [{ id, name: id }] }
  const { view, calls, finish } = await showSettings(init)
  await view.press({ label: src.name + ' の設定を閉じる' })
  assert.equal(view.find({ type: 'Switch' }), null)
  assert.equal(view.find({ type: 'Collapsible' }), null)
  await view.press({ label: src.name + ' の設定を開く' })
  await view.toggle(conversations())
  await view.press({ label: '再確認' })
  assert.equal(view.find({ text: id }), null)
  assert.equal(view.find({ text: /名前不明|名前を取得できない|789abc/ }), null)
  await view.toggle({ type: 'Collapsible', testId: 'earlier:' + src.name })
  await view.press({ label: '789abc の詳細を表示' })
  assert.ok(view.find({ text: id }))
  await view.press({ label: '789abc の回答を消してもう一度確認' })
  assert.deepEqual(
    calls.map((c) => [c.action, c.source, c.bot]),
    [['clearBot', src.name, id]],
  )
  await finish()
})
test('対象を編集からはその配布元の会話を開く。既存の回答を開くだけでは保存しない', async () => {
  const source = { ...demo.sources[0], name: 'other/skills', github: false, excludedBots: ['a'] }
  const { view, calls, finish } = await showSettings({
    ...demo,
    sources: [...demo.sources, source],
    settingsTarget: { source: source.name },
  })
  assert.equal(view.findAll({ type: 'Switch' })[1].props.checked, false)
  assert.equal(view.find(conversations(source.name))?.props.open, true)
  assert.equal(view.find(conversations())?.props.open, false)
  assert.ok(view.find({ text: '企画メモ' }))
  assert.deepEqual(calls, [])
  await finish()
})
test('パネルを開けなかったときだけ代替の開き方を表示し、設定や依頼は送らない', async () => {
  for (const entry of [panel, settings]) {
    const { view, calls, finish } = await show(demo, undefined, entry, demo, false)
    await view.press({ label: entry === panel ? '設定を開く' : '通知に戻る' })
    assert.ok(view.find({ text: /右サイドバー/ }))
    assert.deepEqual(calls, [])
    await finish()
  }
})

test('表示名のない以前の回答をまとめ、同じID末尾でも端末を区別して解除できる', async () => {
  const ids = ['paired:one:aaaaaa', 'paired:two:aaaaaa']
  const source = { ...demo.sources[0], includedBots: [ids[0]], excludedBots: [ids[1]], targets: [] }
  const { view, calls, finish } = await showSettings({
    ...demo,
    sources: [source],
    bots: [{ id: ids[0], name: ids[0] }],
    botLabels: [{ id: ids[1], name: '' }],
  })
  const older = { type: 'Collapsible', testId: 'earlier:' + source.name }
  await view.toggle(conversations())
  assert.equal(view.find({ text: /名前不明|対象に|aaaaaa/ }), null)
  await view.toggle(older)
  assert.ok(view.find({ text: '対象にする' }))
  assert.ok(view.find({ text: '対象にしない' }))
  await view.press({ label: 'aaaaaa · 2 の詳細を表示' })
  assert.ok(view.find({ text: ids[1] }))
  assert.equal(view.find({ text: ids[0] }), null)
  await view.toggle(conversations())
  await view.toggle(conversations())
  assert.equal(view.find(older)?.props.open, false)
  assert.equal(calls.length, 0)
  await view.toggle(older)
  await view.press({ label: 'aaaaaa · 2 の回答を消してもう一度確認' })
  assert.deepEqual(
    calls.map((c) => [c.action, c.bot]),
    [['clearBot', ids[1]]],
  )
  await finish()
})
test('名前が取れないbotが複数いても短い表示で区別し、選択した1件だけを解除できる', async () => {
  const a = '00000000-1234-5678-1234-000000123abc',
    b = '00000000-1234-5678-1234-000000456def'
  const source = { ...demo.sources[0], includedBots: [a, b] }
  const { view, calls, finish } = await showSettings({
    ...demo,
    sources: [source],
    bots: [
      { id: a, name: a },
      { id: b, name: b },
    ],
  })
  await view.toggle(conversations())
  for (const id of [a, b]) assert.equal(view.find({ text: id }), null)
  assert.equal(view.find({ text: /名前不明|123abc|456def/ }), null)
  await view.toggle({ type: 'Collapsible', testId: 'earlier:' + source.name })
  assert.ok(view.find({ text: '123abc' }))
  await view.press({ label: '456def の詳細を表示' })
  assert.ok(view.find({ text: b }))
  assert.equal(view.find({ text: a }), null)
  await view.press({ label: '456def の回答を消してもう一度確認' })
  assert.deepEqual(
    calls.map((c) => [c.action, c.bot]),
    [['clearBot', b]],
  )
  await finish()
})
test('削除済みのbotは両方の回答・以前の回答・スキップに出さず、稼働中のbotやプロジェクトは残す', async () => {
  const source = { ...demo.sources[0], includedBots: ['a', 'deleted-id'], excludedBots: ['b', 'old-id'] }
  const initial = {
    ...demo,
    sources: [source],
    bots: [
      { id: 'a', name: 'test' },
      { id: 'b', name: 'test2' },
    ],
    skipped: [{ ...demo.rows[1], state: 'skipped' as const }],
  }
  const { view, calls, finish } = await showSettings(initial)
  await view.toggle(conversations())
  assert.ok(view.find({ text: 'test' }))
  assert.ok(view.find({ text: 'test2' }))
  assert.ok(view.find({ text: 'スキップを取り消す' }))
  const after = { ...initial, bots: [{ id: 'a', name: 'test' }] }
  await view.post('packages.changed', after)
  assert.ok(view.find({ text: 'test' }))
  assert.ok(view.find({ text: 'ゲーム試作' }))
  assert.equal(view.find({ text: /test2|対象にしない|スキップ/ }), null)
  assert.equal(view.find({ testId: 'earlier:' + source.name }), null)
  assert.equal(view.find({ testId: 'clear:bot:' + source.name + ':b' }), null)
  await view.post('packages.changed', {
    ...after,
    bots: [],
    sources: [{ ...source, targets: [] }],
  })
  assert.equal(view.find({ text: /対象に|以前のbot|test/ }), null)
  assert.ok(view.find({ text: 'まだ回答はありません。' }))
  assert.equal(view.findAll({ type: 'Collapsible' }).length, 1)
  assert.deepEqual(calls, [])
  await finish()
})
test('対象外のプロジェクトの回答を消す。同じ名前のbotは変更しない', async () => {
  const { view, calls, finish } = await showSettings({
    ...demo,
    sources: [{ ...demo.sources[0], excludedProjects: [website], excludedBots: ['a'], targets: [] }],
    bots: [{ id: 'a', name: website.name }],
  })
  await view.toggle(conversations())
  assert.equal(view.findAll({ text: 'サイト' }).length, 2)
  await view.press({ type: 'IconButton', testId: 'clear:project:' + demo.sources[0].name + ':' + website.id })
  assert.deepEqual(
    calls.map((c) => [c.action, c.projectId, c.target, c.value]),
    [['selectProject', website.id, website.target, false]],
  )
  await finish()
})

test('保存した名前は表示専用。再接続と名前変更が設定の一覧に反映される', async () => {
  const id = 'paired:laptop:bot-a'
  const source = { ...demo.sources[0], includedBots: [id], targets: [] }
  const snapshot = {
    ...demo,
    sources: [source],
    botLabels: [{ id, name: '企画メモ（ノート）' }],
    bots: [{ id: 'paired:other:bot-a', name: '別端末のメモ' }],
  }
  const { view, calls, finish } = await showSettings(snapshot)
  await view.toggle(conversations())
  assert.ok(view.find({ text: '企画メモ（ノート）' }))
  assert.ok(view.find({ text: '前回確認した名前' }))
  assert.equal(view.find({ text: '別端末のメモ' }), null)
  await view.post('packages.changed', { ...snapshot, bots: [{ id, name: '新しい企画（ノート）' }] })
  assert.ok(view.find({ text: '新しい企画（ノート）' }))
  assert.equal(view.find({ text: /前回確認した名前|企画メモ/ }), null)
  assert.deepEqual(calls, [])
  await finish()
})

test('空のパッケージは対象や対象外の空欄を並べず、会話だけ再確認できる', async () => {
  const { view, calls, finish } = await showSettings({
    ...demo,
    sources: [{ ...demo.sources[0], targets: [] }],
  })
  assert.equal(view.find({ text: 'まだ回答はありません。' }), null)
  await view.toggle(conversations())
  assert.ok(view.find({ text: 'まだ回答はありません。' }))
  assert.equal(view.find({ text: /対象にする|対象にしない/ }), null)
  assert.deepEqual(calls, [])
  await finish()
})

test('追加フォルダはリポジトリの設定で選択し、スキルとは分けて表示する', async () => {
  const source = demo.sources[0].name
  const snapshot = (folders: string[]) => ({
    ...demo,
    sources: [{ ...demo.sources[0], directory: 'skills', available: ['instructions', 'scripts'], folders }],
  })
  const initial = snapshot([])
  const selected = snapshot(['instructions'])
  const add = await showSettings(initial, selected)
  const picker = { label: source + ' からフォルダを追加' }
  assert.ok(add.view.find({ text: 'skills/' }))
  assert.ok(add.view.find({ text: 'スキルとして導入' }))
  await add.view.select(picker, 'instructions')
  assert.equal(add.calls.length, 1)
  assert.deepEqual(add.calls[0], {
    action: 'folder',
    folder: 'instructions',
    source,
    value: true,
    revision: initial.revision,
    epoch: initial.epoch,
  })
  assert.ok(add.view.find({ text: 'instructions/' }))
  assert.ok(add.view.find({ text: 'そのままコピー' }))
  assert.deepEqual(add.view.find(picker)?.props.options, [{ value: 'scripts', label: 'scripts/' }])
  await add.finish()
  const remove = await showSettings(selected, initial)
  await remove.view.press({ label: source + ' の instructions/ を対象から外す' })
  assert.equal(remove.calls.length, 1)
  assert.equal(remove.calls[0].action, 'folder')
  assert.equal(remove.calls[0].value, false)
  assert.equal(remove.view.find({ text: 'そのままコピー' }), null)
  await remove.finish()
})

test('Codex 用フックの登録依頼は該当するフォルダだけに表示する', async () => {
  const snapshot = (codexHook: boolean) => ({
    ...demo,
    sources: [{ ...demo.sources[0], folders: ['hooks', 'instructions'], codexHook }],
  })
  const enabled = await showSettings(snapshot(true))
  assert.ok(enabled.view.find({ text: 'コピーと Codex への登録を依頼' }))
  assert.ok(enabled.view.find({ text: 'そのままコピー' }))
  assert.deepEqual(enabled.calls, [])
  await enabled.finish()
  const other = await showSettings(snapshot(false))
  assert.equal(other.view.find({ text: 'コピーと Codex への登録を依頼' }), null)
  await other.finish()
})
