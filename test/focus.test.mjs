import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { start, openPanel } from '../src/worker.mjs'
import { statusItem, visibleSnapshot, locateWorkspace } from '../src/focus.mjs'
import { savedSettings, repository, src, dest } from './fixture.mjs'

const remoteId = 'paired:host:laptop'
const ctx = { signal: new AbortController().signal, panel: { surface: 'panel', contributionId: 'panel' } }
async function rig(t, overrides = {}, open) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'focused-packages-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspaces = []
  for (const id of ['a', 'b']) {
    const path = join(root, id)
    await mkdir(path)
    await writeFile(join(path, 'bot.json'), JSON.stringify({ id, name: '同名' }))
    workspaces.push({ path, id: 'folder:' + id, hostId: 'local', kind: 'folder' })
  }
  const current = { workspaceId: 'folder:a' }
  let onPublish
  const posts = [],
    bars = [],
    sent = [],
    slots = savedSettings(),
    events = {},
    handlers = {},
    commands = {},
    navigation = [],
    logs = []
  const host = {
    storage: { get: async (k) => slots.get(k), set: async (k, v) => slots.set(k, structuredClone(v)) },
    host: {
      call: async (name, args) => {
        if (name === 'workspace.readContext') return current.workspaceId ? { ...current } : null
        if (name === 'workspace.list') return { workspaces }
        if (name === 'statusBar.update') {
          bars.push(args)
          return {}
        }
        throw Error(name)
      },
    },
    panels: {
      handle: (name, fn) => {
        handlers[name] = fn
      },
      post: (name, data) => {
        if (name === 'packages.showNotifications') {
          navigation.push(name)
          return
        }
        assert.equal(name, 'packages.changed')
        assert.deepEqual(data, JSON.parse(JSON.stringify(data)))
        posts.push(data)
        onPublish?.(data)
      },
    },
    events: {
      on: (name, fn) => {
        events[name] = fn
      },
    },
    commands: {
      register(name, fn) {
        commands[name] = fn
      },
    },
    log: (e) => logs.push(e),
  }
  const repo = repository()
  const remote = {
    roster: async () => ({ localIds: ['a', 'b'], paired: [{ id: remoteId, name: '同名', paired: true }] }),
    locate: async (id) => (id === 'folder:r' ? { kind: 'bot', id: remoteId } : null),
    ...overrides,
  }
  const boot = () =>
    start(host, {
      openPanel: open,
      root,
      api: repo.api,
      remote,
      sender: {
        bot: async (bot, pkg, state) => async () => {
          sent.push({ id: bot.id, state, folder: bot.folder })
          return '依頼済み'
        },
      },
    })
  let instance = boot()
  t.after(() => {
    instance.stop()
    assert.deepEqual(logs, [])
    assert.deepEqual(repo.writes, [])
  })
  await instance.ready
  const switchTo = (id, terminals = []) => {
    current.workspaceId = id
    events['workspace.changed']({ context: id ? { workspaceId: id, terminals } : null })
  }
  const read = async () => handlers['packages.read']({ refresh: true }, ctx)
  const view = () => posts.at(-1)
  const request = (action, extra = {}) =>
    handlers['packages.act'](
      { ...view().rows[0], source: src, revision: view().revision, epoch: view().epoch, action, ...extra },
      ctx,
    )
  return {
    posts,
    bars,
    commands,
    handlers,
    navigation,
    view,
    nextView: () =>
      new Promise((resolve) => {
        onPublish = resolve
      }),
    switchTo,
    read,
    request,
    repo,
    sent,
    current,
    restart: async () => {
      instance.stop()
      instance = boot()
      await instance.ready
    },
  }
}

test('作業場所の切替、新しい端末、通知パネルの表示で直前の変更を検知する', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = await rig(t)
  const afterDebounce = () => {
    const updated = f.nextView()
    t.mock.timers.tick(120)
    return updated
  }
  const initial = f.view().sources[0].head
  f.repo.change(2)
  f.switchTo('folder:b')
  const switched = await afterDebounce()
  assert.equal(switched.rows[0].bot, 'b')
  assert.notEqual(switched.sources[0].head, initial)
  f.repo.change(3)
  f.switchTo('folder:b', [{ id: 'new' }])
  const opened = await afterDebounce()
  assert.equal(opened.epoch, switched.epoch)
  assert.notEqual(opened.sources[0].head, switched.sources[0].head)
  f.repo.change(4)
  f.switchTo('folder:b', [{ id: 'new', title: 'renamed' }])
  t.mock.timers.tick(120)
  const settings = { ...ctx, panel: { ...ctx.panel, contributionId: 'settings' } }
  const saved = await f.handlers['packages.read']({ refresh: false }, settings)
  assert.equal(saved.sources[0].head, opened.sources[0].head)
  const panel = await f.handlers['packages.read']({ refresh: false }, ctx)
  assert.notEqual(panel.sources[0].head, opened.sources[0].head)
  assert.deepEqual(f.sent, [])
})

test('同名のbotも作業場所で特定する。切替直後の旧ボタン、選択なし、曖昧な対象では依頼しない', async (t) => {
  const f = await rig(t)
  const first = f.view()
  assert.deepEqual(
    first.rows.map((r) => r.bot),
    ['a'],
  )
  assert.equal(f.bars.at(-1).text, '🔴 Packages · Not installed')
  f.switchTo('folder:b')
  assert.deepEqual(f.view().rows, [])
  assert.equal(f.view().scope.kind, 'loading')
  const stale = await f.request('requestBot', { ...first.rows[0], epoch: first.epoch })
  assert.match(stale.error, /作業場所/)
  const oldChoice = await f.request('deferBot', { ...first.rows[0], epoch: first.epoch })
  assert.match(oldChoice.error, /作業場所/)
  assert.equal(f.view().revision, first.revision)
  assert.deepEqual(f.view().sources[0].excludedBots, [])
  assert.equal(f.view().rows[0].bot, 'b')
  f.switchTo(null)
  assert.equal(f.view().scope.kind, 'none')
  assert.equal((await f.read()).rows.length, 0)
  assert.equal(f.bars.at(-1).visible, false)
  f.switchTo('folder:unknown')
  assert.equal((await f.read()).scope.kind, 'unavailable')
  assert.equal(f.bars.at(-1).visible, false)
  assert.deepEqual(f.sent, [])
})

test('応答が遅れたリモートの結果で、切替後の通知や依頼先を上書きしない', async (t) => {
  const pending = Promise.withResolvers(),
    began = Promise.withResolvers()
  const f = await rig(t, {
    locate: async () => {
      began.resolve()
      await pending.promise
      return { kind: 'bot', id: remoteId }
    },
  })
  f.switchTo('folder:r')
  const loading = f.read()
  await began.promise
  f.switchTo('folder:b')
  pending.resolve()
  await loading
  await delay(260)
  assert.equal(f.view().rows[0].bot, 'b')
  assert(!f.posts.some((p) => p.rows.some((r) => r.bot === remoteId)))
  assert.deepEqual(f.sent, [])
})

test('別端末の記録がなければ配布元だけが変わっても更新と断定しない。依頼を保ち回答だけを消す', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let verified = false
  const f = await rig(t, {
    observations: async () => (verified ? () => ({ state: 'update', proof: 'verified' }) : undefined),
  })
  const unavailable = async () => {
    for (const wait of [1000, 4000]) {
      const retry = f.nextView()
      t.mock.timers.tick(wait)
      await retry
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal(f.view().rows[0].state, 'remote')
    assert.equal(f.bars.at(-1).text, '🟠 Packages · Not checked')
  }
  f.current.workspaceId = 'folder:r'
  await f.read()
  await unavailable()
  assert.equal(f.view().sources[0].includedBots.length, 0)
  const v = f.view().rows[0].version
  f.repo.change(1)
  await f.restart()
  assert.equal(f.view().rows[0].version, v)
  await unavailable()
  assert.match((await f.request('skip')).error, /スキップ/)
  assert.equal(f.bars.at(-1).visible, true)
  f.repo.change(2)
  await f.read()
  await unavailable()
  assert.deepEqual(f.sent, [])
  assert.match((await f.request('requestBot')).error, /再確認/)
  assert.deepEqual(f.sent, [])
  verified = true
  await f.read()
  assert.equal(f.bars.at(-1).text, '🔴 Packages · Update available')
  await f.request('requestBot')
  assert.deepEqual(f.sent, [{ id: remoteId, state: 'update', folder: 'folder:r' }])
  verified = false
  assert.equal(f.bars.at(-1).visible, false)
  assert.deepEqual(f.view().sources[0].includedBots, [remoteId])
  await f.request('clearBot')
  await f.restart()
  assert.deepEqual(f.view().sources[0].includedBots, [])
  assert(f.view().rows[0].request)
  assert.equal(f.bars.at(-1).text, '🟠 Packages · Preferences')
  await f.request('toggle', { value: true })
  assert(f.view().rows[0].request)
  assert.equal(f.bars.at(-1).visible, false)
  f.repo.change(3)
  await f.read()
  await unavailable()
  await f.request('toggle', { value: false })
  assert.equal(f.bars.at(-1).visible, false)
  await f.request('clearBot')
  await unavailable()
  assert.equal(f.sent.length, 1)
})

test('一時的な通信エラーは自動で再確認し、復帰後は通常の5分間隔に戻る', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let checks = 0
  const f = await rig(t, {
    observations: async () => {
      if (++checks === 1) throw Error('offline')
      return () => ({ state: 'install', proof: 'verified' })
    },
  })
  f.current.workspaceId = 'folder:r'
  assert.equal((await f.read()).rows[0].checkingPeer, true)
  assert.equal(f.bars.at(-1).visible, false)
  const recovered = f.nextView()
  t.mock.timers.tick(1000)
  assert.equal((await recovered).rows[0].state, 'install')
  assert.equal(checks, 2)
  const normal = f.nextView()
  t.mock.timers.tick(5 * 60000 - 1000)
  assert.equal((await normal).rows[0].state, 'install')
  assert.equal(checks, 3)
  assert.deepEqual(f.sent, [])
})

test('別端末の一覧取得が一時的に失敗しても、再照合で今のbotだけを表示する', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let failed = false
  const f = await rig(t, {
    roster: async () => ({
      localIds: ['a', 'b'],
      paired: failed ? [] : [{ id: remoteId, name: 'Laptop', paired: true }],
    }),
    locate: async (id, host, bots) =>
      bots.some((bot) => bot.id === remoteId) ? { kind: 'bot', id: remoteId } : null,
    observations: async () => () => ({ state: 'update', proof: 'verified' }),
  })
  f.current.workspaceId = 'folder:r'
  failed = true
  assert.equal((await f.read()).scope.kind, 'unavailable')
  assert.deepEqual(f.view().rows, [])
  failed = false
  const recovered = f.nextView()
  t.mock.timers.tick(1000)
  assert.equal((await recovered).rows[0].bot, remoteId)
  assert.equal(f.view().rows[0].state, 'update')
  assert.deepEqual(f.sent, [])
})

test('接続が戻らないときは再試行を間引き、作業場所の切替後は旧botを再確認しない', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let checks = 0
  const f = await rig(t, {
    observations: async () => {
      checks++
      return () => undefined
    },
  })
  f.current.workspaceId = 'folder:r'
  const next = async (ms) => {
    const updated = f.nextView()
    t.mock.timers.tick(ms)
    return updated
  }
  await f.read()
  for (const step of [1000, 4000, 12000, 30000]) {
    const data = await next(step)
    assert.equal(data.rows[0].state, 'remote')
    assert.equal(!!data.rows[0].checkingPeer, step === 1000)
  }
  assert.equal(checks, 5)
  await next(13000)
  assert.equal(checks, 6)
  await f.read()
  f.switchTo('folder:b')
  assert.equal((await next(120)).rows[0].bot, 'b')
  t.mock.timers.tick(60000)
  assert.equal(checks, 7)
  assert.equal(f.view().rows[0].bot, 'b')
  assert.deepEqual(f.sent, [])
})

test('同じGitHubリポジトリでもアクティブなプロジェクトだけを表示する', () => {
  const local = { id: 'a', name: 'game', target: dest }
  const other = { ...local, id: 'paired:mac:a', hostName: 'MacBook' }
  const data = {
    sources: [
      { name: src, github: true, targets: [local, other] },
      { name: 'other/package', github: false, error: 'not active' },
    ],
    scope: { kind: 'project', id: other.id },
    rows: [{ bot: 'x', source: src, state: 'install' }],
    projects: [{ source: src, projects: [local, other], target: dest, state: 'update' }],
  }
  const panel = visibleSnapshot(data, 1)
  assert.deepEqual(panel.projects[0].projects, [other])
  assert.deepEqual(panel.rows, [])
  assert.equal(statusItem(panel).text, '🔴 Packages · Update available')
  assert.equal(statusItem({ ...panel, projects: [{ ...panel.projects[0], skipped: true }] }).visible, false)
  assert.equal(statusItem({ ...panel, projects: [] }).visible, false)
  assert.equal(
    statusItem({ ...panel, projects: [{ ...panel.projects[0], warning: '権限' }] }).text,
    '⚠️ Packages · Check needed',
  )
})

test('端末が異なる同じパスや、重複した作業場所でローカルのbotを選ばない', async () => {
  const w = { hostId: 'runtime:host', id: 'folder:x', path: '/a' }
  const rows = [w]
  const orca = { host: { call: async () => ({ workspaces: rows }) } }
  const locate = () =>
    locateWorkspace(
      orca,
      {
        locate: async (id, host) => {
          assert.equal(host, 'host')
          return { kind: 'bot', id: remoteId }
        },
      },
      w.id,
      [{ id: 'a', dir: w.path }],
      [{ all: true }],
      new AbortController().signal,
    )
  assert.equal((await locate()).id, remoteId)
  rows.push({ ...w, hostId: 'local' })
  assert.equal((await locate()).kind, 'unavailable')
  rows.shift()
  assert.equal((await locate()).id, 'a')
})

test('ローカルのプロジェクト名は表示に使い、名前がない場合もパスや未定義値を渡さない', async () => {
  const project = {
    id: 'tree:work',
    kind: 'worktree',
    hostId: 'local',
    projectId: 'game',
    path: '/work',
    project: 'ゲーム試作',
  }
  const host = { call: async () => ({ workspaces: [project] }) }
  const locate = () => locateWorkspace({ host }, null, project.id, [], [], new AbortController().signal)
  assert.deepEqual(await locate(), { kind: 'project', id: 'game', name: 'ゲーム試作' })
  delete project.project
  assert.deepEqual(await locate(), { kind: 'project', id: 'game' })
})

const settingsCtx = { ...ctx, panel: { ...ctx.panel, contributionId: 'settings' } }
test('削除直後に設定を開くとbot一覧だけを取り直し、同名のbotに回答を引き継がない', async (t) => {
  let localIds = ['a', 'b']
  const f = await rig(t, { roster: async () => ({ localIds, paired: [] }) })
  const initial = (await f.request('toggle', { value: false })).data
  assert.deepEqual(initial.botLabels, [{ id: 'a', name: '同名' }])
  const before = initial.sources[0]
  localIds = ['b']
  f.repo.change(45)
  const current = await f.handlers['packages.read']({ refresh: false }, settingsCtx)
  assert.deepEqual(current.bots, [{ id: 'b', name: '同名' }])
  assert.deepEqual(current.botLabels, [])
  assert.equal(current.sources[0].version, before.version)
  assert.equal(current.revision, initial.revision)
  assert.deepEqual(f.sent, [])
})
test('設定の後でもツールバーは通知パネルを直接開く。設定へのショートカットだけが最初の読み込みに届く', async (t) => {
  const panels = []
  const f = await rig(t, {}, async (id) => {
    panels.push(id)
  })
  const navigate = f.handlers['packages.navigate']
  const readSettings = () => f.handlers['packages.read']({ refresh: false }, settingsCtx)
  const target = { source: src }
  assert.deepEqual(await navigate({ panel: 'settings', target }, ctx), { opened: true })
  assert.equal((await f.read()).settingsTarget, undefined)
  assert.deepEqual((await readSettings()).settingsTarget, target)
  assert.equal((await readSettings()).settingsTarget, undefined)
  await f.commands['packages.open']()
  await navigate({ panel: 'settings', target: { add: true } }, ctx)
  assert.deepEqual((await readSettings()).settingsTarget, { add: true })
  await navigate({ panel: 'panel' }, settingsCtx)
  await navigate({ panel: 'settings', target: { add: true } }, ctx)
  await f.commands['packages.open']()
  assert.equal((await readSettings()).settingsTarget, undefined)
  assert.deepEqual(panels, ['settings', 'panel', 'settings', 'panel', 'settings', 'panel'])
  assert.deepEqual(f.navigation, Array(3).fill('packages.showNotifications'))
  assert.deepEqual(f.sent, [])
})
test('設定では回答を解除できるが、会話の追加や依頼は通知からだけ行う', async (t) => {
  const f = await rig(t, {}, async () => {
    throw Error()
  })
  const input = { source: src, bot: 'a', value: false, epoch: f.view().epoch, revision: f.view().revision }
  const act = f.handlers['packages.act']
  assert.throws(() => act({ ...input, action: 'requestBot' }, settingsCtx))
  assert.throws(() => act({ ...input, action: 'requestSetup' }, settingsCtx))
  assert.throws(() => act({ ...input, action: 'deferBot' }, settingsCtx))
  assert.throws(() => f.handlers['packages.navigate']({ panel: 'other' }, ctx))
  assert.equal(f.handlers['packages.candidates'], undefined)
  assert.throws(() => act({ ...input, action: 'toggle' }, settingsCtx))
  assert.throws(() => act({ ...input, action: 'selectProject', value: true }, settingsCtx))
  assert.throws(() => act({ ...input, action: 'ignoreProject' }, settingsCtx))
  const updated = await act({ ...input, action: 'toggle' }, ctx)
  assert.equal(updated.error, undefined)
  assert.deepEqual(updated.data.sources[0].excludedBots, ['a'])
  const cleared = await act({ ...input, action: 'clearBot', revision: updated.data.revision }, settingsCtx)
  assert.equal(cleared.error, undefined)
  assert.deepEqual(cleared.data.sources[0].excludedBots, [])
  assert.deepEqual(await f.handlers['packages.navigate']({ panel: 'settings', target: { add: true } }, ctx), {
    opened: false,
  })
  assert.equal((await f.handlers['packages.read']({ refresh: false }, settingsCtx)).settingsTarget, undefined)
  assert.match(await f.commands['packages.open'](), /right sidebar/)
  assert.deepEqual(f.sent, [])
  assert.deepEqual(f.navigation, [])
})
test('ローカル版とGitHub版のどちらでも、そのMacで動くパッケージ管理のパネルIDを指定する', async () => {
  const { name } = JSON.parse(await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  assert.doesNotMatch(name, /^orca\b/i)
  for (const pluginKey of ['local.agent-package-manager', 'game-dev-rta-club.agent-package-manager']) {
    for (const panelId of ['panel', 'settings']) {
      const calls = []
      await openPanel(panelId, async (_, args) => {
        calls.push(args)
        return JSON.stringify({
          ok: true,
          result:
            args[1] === 'list'
              ? { plugins: [{ name, pluginKey, status: 'running' }] }
              : { panelId, pluginKey },
        })
      })
      assert.deepEqual(calls, [
        ['plugin', 'list', '--environment', 'local', '--json'],
        ['plugin', 'open', pluginKey, '--panel', panelId, '--environment', 'local', '--json'],
      ])
    }
  }
  const entry = { name, status: 'running', pluginKey: 'local.agent-package-manager' }
  await assert.rejects(openPanel('other', async () => assert.fail('不明なパネルはCLI呼び出し前に拒否')))
  for (const plugins of [[], [entry, entry], [entry]]) {
    const calls = []
    await assert.rejects(
      openPanel('settings', async (_, args) => {
        calls.push(args[1])
        return JSON.stringify({ ok: true, result: { plugins, panelId: 'panel' } })
      }),
    )
    assert.deepEqual(calls, plugins.length === 1 ? ['list', 'open'] : ['list'])
  }
})

test('追加フォルダは設定から変更し、再起動しても依頼は行わない', async (t) => {
  const f = await rig(t)
  f.repo.change(2, { 'skills/example/SKILL.md': 'v2', 'instructions/sample/AGENTS.md': 'copy' })
  const settingsCtx = { ...ctx, panel: { surface: 'panel', contributionId: 'settings' } }
  const before = await f.read()
  assert.deepEqual(before.sources[0].available, ['instructions'])
  const result = await f.handlers['packages.act'](
    { source: src, action: 'folder', folder: 'instructions', value: true, revision: before.revision },
    settingsCtx,
  )
  assert.equal(result.error, undefined)
  assert.deepEqual(result.data.sources[0].folders, ['instructions'])
  assert.notEqual(result.data.sources[0].version, before.sources[0].version)
  await f.restart()
  assert.deepEqual((await f.read()).sources[0].folders, ['instructions'])
  assert.deepEqual(f.sent, [])
})
