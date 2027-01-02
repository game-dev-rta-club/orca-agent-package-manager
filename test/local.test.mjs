import { fulfil } from '../src/fulfil.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
  rename,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { savedSettings, repository, src } from './fixture.mjs'
import { manager } from '../src/manager.mjs'
import { start } from '../src/worker.mjs'
import { keyFor, repoName, sourceInfo } from '../src/github.mjs'
import { fromScan, observation, scanLine, scanTokens } from '../src/observations.mjs'
import { inspectInstalled } from '../src/local.mjs'
import { brief } from '../src/requests.mjs'
import { statusItem } from '../src/focus.mjs'

async function create(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'package-bots-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  async function add(id) {
    const path = join(root, id)
    await mkdir(path)
    await writeFile(join(path, 'bot.json'), JSON.stringify({ id, name: id }))
  }
  await add('bot-a')
  await add('bot-b')
  const db = savedSettings(),
    storage = { get: async (k) => db.get(k), set: async (k, v) => db.set(k, v) }
  const remote = repository()
  const app = manager(storage, { root, api: remote.api })
  const view = async (bot = 'bot-a') => {
    const s = await app.snapshot(true)
    return { ...s.rows.find((x) => x.bot === bot), revision: s.revision }
  }
  const file = join(root, 'bot-a/skills/example/SKILL.md')
  const apply = async (api = remote.api) => {
    const r = await view()
    return fulfil(
      { action: r.state, source: r.source, head: r.to, version: r.version, bot: r.bot, from: r.from },
      { api, root, cwd: join(root, r.bot) },
    )
  }
  return { app, root, remote, storage, view, file, apply, add }
}

test('新規bot、除外、再開。設定は再起動後も残り、他のbotには波及しない', async (t) => {
  const a = await create(t),
    entry = await a.view()
  assert.equal(entry.state, 'install')
  await a.app.act({ ...entry, action: 'toggle', value: false })
  assert.equal((await a.view()).state, 'off')
  assert.equal((await a.view('bot-b')).state, 'install')
  await a.add('bot-c')
  const app = manager(a.storage, { root: a.root, api: a.remote.api })
  assert.deepEqual(
    (await app.snapshot()).rows.map((r) => r.state),
    ['off', 'install', 'install'],
  )
  await assert.rejects(app.act({ ...entry, action: 'requestBot' }), /設定が変わりました/)
  await app.act({ ...(await a.view()), action: 'toggle', value: true })
  assert.equal((await a.view()).state, 'install')
})

test('IDだけの回答を実名で補い、再起動と切断をまたいで保持する。保存名は依頼先に使わない', async (t) => {
  const a = await create(t)
  const local = { id: 'bot-a', name: 'ローカルの企画' }
  const paired = { id: 'paired:mac:bot-a', name: 'デザイン（ノート）', paired: true }
  const inactive = { id: 'paired:other:bot-a', name: '以前のデザイン（別端末）' }
  await writeFile(join(a.root, 'bot-a/bot.json'), JSON.stringify(local))
  await writeFile(join(a.root, 'bot-b/bot.json'), JSON.stringify({ id: 'bot-b', name: '未回答' }))
  const config = await a.storage.get('packages.config.v1')
  config.sources[0].includedBots = [local.id, paired.id, 'removed']
  config.sources[0].excludedBots = [inactive.id]
  const original = structuredClone(config)
  let online = true
  const roster = async () => {
    if (!online) throw Error('offline')
    return { localIds: ['bot-b'], paired: [paired], labels: [inactive, local] }
  }
  let writes = 0
  const storage = {
    get: async (key) => (await a.storage.get(key)) ?? null,
    set: async (key, value) => {
      if (key === 'packages.botLabels.v1') writes++
      await a.storage.set(key, value)
    },
  }
  const boot = () => manager(storage, { root: a.root, api: a.remote.api, remote: { roster } })
  const first = await boot().snapshot()
  assert.deepEqual(first.botLabels, [local, inactive, { id: paired.id, name: paired.name }])
  assert.equal(
    first.bots.some((b) => b.id === local.id || b.id === inactive.id),
    false,
  )
  assert.deepEqual(await a.storage.get('packages.config.v1'), original)
  online = false
  await rm(join(a.root, 'bot-a/bot.json'))
  const app = boot()
  const later = await app.snapshot()
  assert.deepEqual(later.botLabels, first.botLabels)
  assert.deepEqual(later.bots, [])
  assert.deepEqual(later.rows, [])
  assert.equal(writes, 1)
  assert.deepEqual(await a.storage.get('packages.config.v1'), original)
  await assert.rejects(
    app.act({
      action: 'requestBot',
      revision: 0,
      source: src,
      bot: paired.id,
      version: first.sources[0].version,
    }),
    /対象のbotが見つかりません/,
  )
  online = true
  paired.name = '新しい名前（ノート）'
  const next = await app.snapshot(true)
  assert.equal(next.botLabels.find((b) => b.id === paired.id).name, paired.name)
  assert.equal(writes, 2)
  await app.act({ action: 'clearBot', revision: 0, source: src, bot: inactive.id })
  const cleared = await app.snapshot()
  assert.equal(
    cleared.botLabels.some((b) => b.id === inactive.id),
    false,
  )
  assert.deepEqual(cleared.sources[0].includedBots, original.sources[0].includedBots)
  await app.act({ action: 'remove', revision: cleared.revision, source: src })
  assert.deepEqual((await app.snapshot()).botLabels, [])
  assert.deepEqual(await storage.get('packages.botLabels.v1'), [])
})

test('削除済みのbotは保存名やフォルダが残っても表示せず、回答・スキップ・依頼履歴は変更しない', async (t) => {
  const a = await create(t)
  const local = { id: 'bot-a', name: 'test' }
  const gone = { id: 'paired:desktop:bot-a', name: 'test2' }
  const offline = { id: 'paired:laptop:bot-a', name: 'スケッチ' }
  const paused = { id: 'paused', name: '一時停止中' }
  await writeFile(join(a.root, 'bot-a/bot.json'), JSON.stringify(local))
  await writeFile(join(a.root, 'bot-b/bot.json'), JSON.stringify({ id: 'bot-b', name: local.name }))
  const config = await a.storage.get('packages.config.v1')
  Object.assign(config.sources[0], {
    includedBots: [local.id, paused.id, 'only-an-old-id'],
    excludedBots: [gone.id, offline.id],
    skipped: { [local.id]: 'v1' },
    requests: { ['bot:' + local.id]: { at: 123, state: 'install' } },
  })
  const original = structuredClone(config)
  await a.storage.set('packages.botLabels.v1', [local, gone, offline])
  let roster = { localIds: ['bot-b'], paired: [], labels: [paused], unreachableHosts: ['laptop'] }
  const boot = () =>
    manager(a.storage, {
      root: a.root,
      api: a.remote.api,
      remote: {
        roster: async () => {
          if (!roster) throw Error('offline')
          return roster
        },
      },
    })
  const current = await boot().snapshot()
  assert.deepEqual(current.botLabels, [offline, paused])
  assert.deepEqual(current.bots, [{ id: 'bot-b', name: local.name }])
  assert.equal(current.rows[0].state, 'install')
  assert.deepEqual(await a.storage.get('packages.botLabels.v1'), [offline, paused])
  roster = null
  const failed = await boot().snapshot()
  assert.deepEqual(failed.botLabels, current.botLabels)
  assert.deepEqual(failed.rows, [])
  // The laptop now answers with an empty roster. The restored local ID regains its own choice.
  roster = { localIds: [local.id], paired: [], labels: [paused], unreachableHosts: [] }
  const recovered = await boot().snapshot()
  assert.deepEqual(recovered.botLabels, [paused, local])
  assert.deepEqual(recovered.sources[0].includedBots, original.sources[0].includedBots)
  assert.deepEqual(await a.storage.get('packages.config.v1'), original)
  assert.deepEqual(a.remote.writes, [])
})

test('名前がIDのままの一時停止中のbotも、登録がある間だけ回答を表示する', async (t) => {
  const a = await create(t)
  const id = 'paired:other:unnamed'
  const config = await a.storage.get('packages.config.v1')
  config.sources[0].excludedBots = [id]
  const listed = { localIds: [], paired: [], labels: [{ id, name: id }] }
  const app = manager(a.storage, {
    root: a.root,
    api: a.remote.api,
    remote: { roster: async () => listed },
  })
  assert.deepEqual((await app.snapshot()).botLabels, [{ id, name: '' }])
  assert.equal(await a.storage.get('packages.botLabels.v1'), undefined)
  listed.labels = []
  assert.deepEqual((await app.snapshot(true)).botLabels, [])
  assert.deepEqual((await a.storage.get('packages.config.v1')).sources[0].excludedBots, [id])
})

test('Orcaだけが持つ名前を表示に使い、複数のパッケージの最後の回答を消した時点で忘れる', async (t) => {
  const a = await create(t)
  const config = await a.storage.get('packages.config.v1')
  const label = { id: 'paused', name: '制作メモ' }
  config.sources[0].includedBots = [label.id]
  config.sources.push({
    ...config.sources[0],
    name: 'other/skills',
    all: false,
    includedBots: [],
    excludedBots: [label.id],
  })
  const app = manager(a.storage, {
    root: a.root,
    api: a.remote.api,
    remote: { roster: async () => ({ localIds: [], paired: [], labels: [label] }) },
  })
  const first = await app.snapshot()
  assert.deepEqual(first.botLabels, [label])
  assert.deepEqual(first.bots, [])
  await app.act({ action: 'clearBot', revision: first.revision, source: src, bot: label.id })
  const second = await app.snapshot()
  assert.deepEqual(second.botLabels, [label])
  await app.act({ action: 'clearBot', revision: second.revision, source: 'other/skills', bot: label.id })
  assert.deepEqual((await app.snapshot()).botLabels, [])
})

test('名前を記録できなくても確認できた表示名と回答を返す', async (t) => {
  const a = await create(t)
  const local = { id: 'bot-a', name: '制作メモ' }
  await writeFile(join(a.root, 'bot-a/bot.json'), JSON.stringify(local))
  const config = await a.storage.get('packages.config.v1')
  config.sources[0].excludedBots = [local.id]
  let attempts = 0
  const app = manager(
    {
      get: a.storage.get,
      set: async (key) => {
        assert.equal(key, 'packages.botLabels.v1')
        attempts++
        throw Error('quota')
      },
    },
    { root: a.root, api: a.remote.api },
  )
  const data = await app.snapshot()
  assert.equal(attempts, 1)
  assert.deepEqual(data.botLabels, [local])
  assert.deepEqual(data.sources[0].excludedBots, [local.id])
})

test('名前の記録が読めないときも設定はそのまま。通知と回答の解除を妨げない', async (t) => {
  const a = await create(t)
  await a.app.act({ action: 'toggle', source: src, revision: 0, bot: 'bot-a', value: false })
  const app = manager(
    {
      get: async (key) => {
        if (key === 'packages.botLabels.v1') throw Error('read failure')
        return a.storage.get(key)
      },
      set: async (key, value) => {
        assert.notEqual(key, 'packages.botLabels.v1')
        await a.storage.set(key, value)
      },
    },
    { root: a.root, api: a.remote.api },
  )
  const snapshot = await app.snapshot()
  assert.deepEqual(snapshot.sources[0].excludedBots, ['bot-a'])
  assert.equal(snapshot.rows.find((r) => r.bot === 'bot-b').state, 'install')
  await app.act({ action: 'clearBot', source: src, revision: snapshot.revision, bot: 'bot-a' })
  assert.deepEqual((await app.snapshot()).sources[0].excludedBots, [])
})

test('別端末での直接配置と更新を確認し、除外・最新版・スキップ・再開・未確認を区別する', async (t) => {
  const a = await create(t)
  const paired = { id: 'paired:mac:bot-a', name: 'Mac', paired: true }
  const reports = []
  const host = manager(a.storage, {
    root: a.root,
    api: a.remote.api,
    report: (line) => reports.push({ line, level: 'info', ts: Date.now() }),
    remote: {
      roster: async () => ({ localIds: ['bot-a', 'bot-b'], paired: [{ ...paired, id: 'paired:other:b' }] }),
    },
  })
  const slots = savedSettings()
  const storage = { get: async (key) => slots.get(key), set: async (k, v) => slots.set(k, v) }
  let online = true
  const remote = {
    roster: async () => ({ localIds: [], paired: [paired] }),
    observations: async (h) => {
      assert.equal(h, 'mac')
      if (!online) throw Error('offline')
      return fromScan(reports)
    },
  }
  const sent = []
  const client = manager(storage, {
    root: a.root,
    api: a.remote.api,
    remote,
    sender: {
      bot:
        async (bot, [pkg], state) =>
        async () => {
          sent.push({ proof: pkg.proof, state })
          return '送信済み'
        },
    },
  })
  const view = async (force = true) => {
    const data = await client.snapshot(force, async () => ({ kind: 'bot', id: paired.id }))
    return { ...data.rows[0], revision: data.revision }
  }
  const report = () => host.snapshot(true, async () => ({ kind: 'none' }))
  assert.equal((await view()).state, 'remote')
  await report()
  const install = await view()
  assert.equal(install.state, 'install')
  await client.act({ ...install, action: 'toggle', value: false })
  a.remote.change(2)
  await report()
  const off = await view()
  assert.equal(off.state, 'off')
  assert.equal(off.observed, 'install')
  await client.act({ ...off, action: 'toggle', value: true })
  const stale = await view()
  await copySkills(a)
  await host.refreshLocal()
  assert.equal((await view()).state, 'current')
  await assert.rejects(client.act({ ...stale, action: 'requestBot' }), /状態/)
  a.remote.change(3)
  const early = await view(false)
  assert.equal(early.state, 'update')
  await host.refreshLocal()
  const update = await view(false)
  assert.equal(update.state, 'update')
  assert.equal(early.proof, update.proof)
  await client.act({ ...early, action: 'skip' })
  assert.equal((await view()).state, 'skipped')
  online = false
  assert.equal((await view()).state, 'skipped')
  await client.act({ ...(await view()), action: 'resume' })
  assert.equal((await view()).state, 'remote')
  assert.deepEqual(sent, [])
  online = true
  const next = await view()
  await client.act({ ...next, action: 'requestBot' })
  assert.deepEqual(sent, [{ state: 'update', proof: next.proof }])
  online = false
  assert.ok((await view()).request)
  online = true
  await copySkills(a)
  await host.refreshLocal()
  await assert.rejects(readFile(join(a.root, 'bot-a/.orca-agent-package-manager')), { code: 'ENOENT' })
  assert.equal((await view()).request, undefined)
  assert.equal((await view()).state, 'current')
  // The recipient still reports the prior source. A freshly checked target
  // and an unchanged inventory suffice even for the final pre-send check.
  a.remote.change(4)
  const beforeCatchUp = await view(false)
  assert.equal(beforeCatchUp.state, 'update')
  await client.act({ ...beforeCatchUp, action: 'requestBot' })
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[1], { state: 'update', proof: beforeCatchUp.proof })
  await host.refreshLocal()
  assert.ok((await view()).request)
  assert.deepEqual(a.remote.writes, [])
})
test('配布元が先に更新された端末は実ファイルを基準に判定し、名前の競合は保留する', async (t) => {
  const a = await create(t)
  const bot = { id: 'bot-a', dir: join(a.root, 'bot-a') }
  const ts = 1000000
  const before = await sourceInfo(a.remote.api, src)
  const host = async () => {
    const record = await inspectInstalled(bot, before, a.storage)
    const tokens = scanTokens(bot.id, before, record)
    const line = scanLine(tokens)
    assert.doesNotMatch(line, /bot-a|example|replacement|private-note|agentic-stack|\//)
    return fromScan([{ line, ts, level: 'info' }], ts + 48000)
  }
  a.remote.change(2, { 'skills/replacement/SKILL.md': 'renamed' })
  const next = await sourceInfo(a.remote.api, src)
  const read = async () => (await host())(bot.id, next, ts + 48000)
  assert.equal((await read()).state, 'install')
  await copySkills({ ...a, remote: repository() })
  const dir = join(bot.dir, 'skills')
  await mkdir(join(dir, 'private-note'))
  const early = await read()
  assert.equal(early.state, 'update')
  const verified = await inspectInstalled(bot, next, a.storage, false)
  assert.equal(early.proof, scanTokens(bot.id, next, verified)[0])
  await mkdir(join(dir, 'Replacement'))
  assert.equal(await read(), undefined)
  await rm(join(dir, 'Replacement'), { recursive: true })
  const slot = 'packages.skills.v1.' + bot.id
  const claims = await a.storage.get(slot)
  await a.storage.set(slot, {
    ...claims,
    'another/source': { installed: { skills: [['replacement', 'x']] } },
  })
  assert.equal(await read(), undefined)
  await a.storage.set(slot, claims)
  await writeFile(a.file, 'edited on the host')
  await assert.rejects(host(), /独自の変更/)
  assert.deepEqual(a.remote.writes, [])
})

test('別版との照合には新しい配布元と完全な直近の記録の両方が必要', async (t) => {
  const a = await create(t)
  const bot = { id: 'bot-a', dir: join(a.root, 'bot-a') }
  const first = await sourceInfo(a.remote.api, src)
  await copySkills(a)
  const [proof, files] = scanTokens(bot.id, first, await inspectInstalled(bot, first, a.storage))
  a.remote.change(2)
  const next = await sourceInfo(a.remote.api, src)
  const ts = 900000
  const entry = (...tokens) => ({ line: scanLine(tokens), ts, level: 'info' })
  const valid = entry(proof, files)
  const lookup = fromScan([valid], ts)
  assert.equal(lookup(bot.id, first)?.state, 'current')
  assert.equal(lookup(bot.id, next, ts)?.state, 'update')
  assert.equal(lookup(bot.id, next), undefined)
  assert.equal(lookup(bot.id, next, ts - 6000), undefined)
  assert.equal(lookup(bot.id, next, ts + 100001), undefined)
  assert.equal(lookup('bot-b', next, ts), undefined)
  assert.equal(lookup(bot.id, { ...next, name: 'another/source' }, ts), undefined)
  assert.equal(fromScan([valid], ts + 100001)(bot.id, next, ts), undefined)
  assert.equal(fromScan([valid], ts - 5001)(bot.id, next, ts), undefined)
  for (const latest of [
    entry(),
    entry(proof),
    entry(files, files),
    entry(files.slice(0, -4)),
    entry(files + 'x'),
  ]) {
    assert.equal(fromScan([valid, latest], ts)(bot.id, next, ts), undefined)
  }
  // Older hosts can still confirm a target they know directly.
  assert.equal(fromScan([entry(proof)], ts)(bot.id, first)?.state, 'current')
  const oversized = entry('~' + 'a'.repeat(70000), proof, files)
  assert.equal(oversized.line, valid.line)
})

test('bot一覧の一時エラーから画面を開かずに復帰し、停止したbotの報告を消す', async (t) => {
  const a = await create(t)
  let now = 200000
  const reports = []
  let localIds
  let hasPeers = false
  const app = manager(a.storage, {
    root: a.root,
    clock: () => now,
    api: a.remote.api,
    remote: {
      roster: async () => {
        if (!localIds) throw Error('offline')
        return { localIds, paired: [], hasPeers }
      },
    },
    report: (line) => reports.push({ line, ts: now, level: 'info' }),
  })
  const pkg = await sourceInfo(a.remote.api, src)
  await app.snapshot(true)
  assert.equal(reports.length, 0)
  localIds = ['bot-a']
  now += 60000
  await app.refreshLocal()
  assert.equal(reports.length, 0)
  hasPeers = true
  now += 60000
  await app.refreshLocal()
  assert.equal(fromScan(reports, now)('bot-a', pkg)?.state, 'install')
  localIds = []
  now += 60000
  await app.refreshLocal()
  assert.equal(fromScan(reports, now)('bot-a', pkg, now), undefined)
})

test('removing the last source clears the paired result and stops polling until another source is added', async (t) => {
  const a = await create(t)
  const reports = []
  let rosterReads = 0
  const app = manager(a.storage, {
    root: a.root,
    api: a.remote.api,
    report: (line) => reports.push({ line, ts: Date.now(), level: 'info' }),
    remote: {
      roster: async () => {
        rosterReads++
        return { localIds: ['bot-a'], paired: [{ id: 'paired:other:b', name: 'other', paired: true }] }
      },
    },
  })
  const pkg = await sourceInfo(a.remote.api, src)
  const first = await app.snapshot(true)
  assert.equal(fromScan(reports)('bot-a', pkg)?.state, 'install')
  await app.act({ action: 'remove', source: src, revision: first.revision })
  const empty = await app.snapshot()
  assert.equal(fromScan(reports)('bot-a', pkg), undefined)
  const count = reports.length
  await app.refreshLocal()
  await app.snapshot(true)
  assert.equal(reports.length, count)
  assert.equal(rosterReads, 1)
  await app.act({ action: 'add', source: src, revision: empty.revision })
  await app.snapshot()
  assert.equal(rosterReads, 2)
  assert.equal(fromScan(reports)('bot-a', pkg)?.state, 'install')
})

test('別端末への報告は毎分配布元を確認し、画面も更新する回は同じ確認結果を使う', async (t) => {
  const a = await create(t)
  const reports = []
  const minute = 60000
  let now = 1000000
  let reads = 0
  let offline = false
  const app = manager(a.storage, {
    root: a.root,
    clock: () => now,
    api: async (path) => {
      if (path.endsWith('/commits/HEAD')) reads++
      if (offline) throw Error('offline')
      return a.remote.api(path)
    },
    report: (line) => reports.push({ line, ts: now, level: 'info' }),
    remote: {
      roster: async () => ({
        localIds: ['bot-a'],
        paired: [{ id: 'paired:other:b', name: 'other', paired: true }],
      }),
    },
  })
  const view = () => app.snapshot(false, async () => ({ kind: 'none' }))
  const pkg = await sourceInfo(a.remote.api, src)
  await view()
  for (let i = 1; i <= 20; i++) {
    now += minute
    if (i % 5 === 0) await view()
    else await app.refreshLocal()
    assert.equal(reports.at(-1).ts, now)
    const lookup = fromScan(reports, now)
    assert.equal(lookup('bot-a', pkg)?.state, 'install', 'minute ' + i)
    assert.equal(lookup('bot-b', pkg), undefined)
  }
  assert.equal(reads, 21)
  await a.apply()
  now += minute
  a.remote.change(2)
  await app.refreshLocal()
  const next = await sourceInfo(a.remote.api, src)
  assert.equal(fromScan(reports, now)('bot-a', pkg), undefined)
  assert.equal(fromScan(reports, now)('bot-a', next)?.state, 'update')
  now += minute
  offline = true
  await app.refreshLocal()
  assert.equal(fromScan(reports, now)('bot-a', next), undefined)
  assert.equal(fromScan(reports, now)('bot-a', next, now)?.state, 'update')
  const original = await readFile(a.file)
  await writeFile(a.file, 'local edit while offline')
  now += minute
  await app.refreshLocal()
  assert.equal(fromScan(reports, now)('bot-a', next, now), undefined)
  await writeFile(a.file, original)
  offline = false
  now += minute
  await app.refreshLocal()
  assert.equal(fromScan(reports, now)('bot-a', next)?.state, 'update')
  assert.deepEqual(a.remote.writes, [])
})

test('初回導入、版を見送る、READMEだけでは再通知しない、新版を反映、欠損を修復', async (t) => {
  const a = await create(t)
  await a.apply()
  assert.equal((await a.view()).state, 'current')
  a.remote.change(2)
  const up = await a.view()
  assert.equal(up.state, 'update')
  await a.app.act({ ...up, action: 'skip' })
  a.remote.change(2)
  assert.equal((await a.view()).state, 'skipped')
  a.remote.change(3, { 'skills/example/SKILL.md': 'version 3', 'skills/other/SKILL.md': 'other' })
  assert.equal((await a.view()).state, 'update')
  await a.apply()
  assert.equal(await readFile(a.file, 'utf8'), 'version 3')
  await assert.rejects(readFile(join(a.root, 'bot-a/skills/example/ref/data.txt')), { code: 'ENOENT' })
  await rm(join(a.root, 'bot-a/skills/other'), { recursive: true })
  const missing = await a.view()
  assert.equal(missing.state, 'update')
  // A repair already queued by a legacy version still uses its original operation.
  await fulfil(
    {
      action: 'repair',
      source: src,
      bot: missing.bot,
      version: missing.version,
      head: missing.to,
      from: missing.to,
    },
    { api: a.remote.api, root: a.root, cwd: join(a.root, missing.bot) },
  )
  assert.equal((await a.view()).state, 'current')
  assert.equal(a.remote.writes.length, 0)
})

test('導入前後の独自変更、古い通知、botの差し替えは上書きしない', async (t) => {
  const a = await create(t),
    entry = await a.view()
  a.remote.change(4)
  await assert.rejects(a.app.act({ ...entry, action: 'requestBot' }), /新しい版/)
  await a.apply()
  await writeFile(a.file, 'manual')
  a.remote.change(5)
  assert.equal((await a.view()).state, 'conflict')
  await assert.rejects(a.apply(), /独自の変更/)
  assert.equal(await readFile(a.file, 'utf8'), 'manual')
  await rename(join(a.root, 'bot-a'), join(a.root, 'bot-a-backup'))
  await a.add('bot-a')
  assert.equal((await a.app.snapshot()).warnings.length, 2)
})

test('取得エラーが未導入扱いにならず、途中のダウンロード失敗で旧版が残る', async (t) => {
  const a = await create(t)
  await a.apply()
  a.remote.change(2)
  const entry = await a.view()
  const api = async (p) => {
    if (p.includes('git/blobs/')) throw Error('download failed')
    return a.remote.api(p)
  }
  await assert.rejects(a.apply(api), /download failed/)
  assert.equal(await readFile(a.file, 'utf8'), 'version 1')
  assert.equal((await a.view()).state, 'update')
  const off = manager(a.storage, {
    root: a.root,
    api: () => {
      throw Error('offline')
    },
  })
  assert.equal((await off.snapshot()).rows[0].state, 'unknown')
})

test('同じ版でもリンクは更新対象とし、従来の直接書き込みは共有先を変更しない', async (t) => {
  const a = await create(t)
  await a.apply()
  await mkdir(join(a.root, 'bot-b/skills'))
  await symlink(join(a.root, 'bot-a/skills/example'), join(a.root, 'bot-b/skills/example'))
  assert.equal((await a.view('bot-b')).state, 'update')
  a.remote.change(2)
  const row = await a.view('bot-b')
  assert.equal(row.state, 'update')
  assert.ok(!('links' in row))
  await assert.rejects(
    fulfil(
      { action: 'update', source: src, head: row.to, version: row.version, bot: row.bot, from: row.from },
      { api: a.remote.api, root: a.root, cwd: join(a.root, row.bot) },
    ),
    /リンク先/,
  )
  assert.equal(await readFile(a.file, 'utf8'), 'version 1')
})

test('同じリンクと新しいスキルが混在しても、手元とペアリング先で同じ選択・依頼・再照合ができる', async (t) => {
  const a = await create(t)
  const bot = 'bot-b',
    id = 'paired:host:' + bot
  const dir = join(a.root, bot, 'skills')
  await copySkills(a)
  await mkdir(dir)
  await symlink(dirname(a.file), join(dir, 'example'))
  const files = {
    'skills/example/SKILL.md': 'version 1',
    'skills/example/ref/data.txt': 'data',
    'skills/first/SKILL.md': '1',
    'skills/second/SKILL.md': '2',
  }
  a.remote.change(2, files)
  const reports = [],
    sent = []
  const sender = {
    bot: async (dest, packages, action, signal, sources) => {
      const text = brief({ bot, packages, action }, sources)
      return async () => {
        sent.push({ id: dest.id, text })
        return 'sent'
      }
    },
  }
  const host = manager(a.storage, {
    root: a.root,
    api: a.remote.api,
    sender,
    report: (line) => reports.push({ line, ts: Date.now(), level: 'info' }),
    remote: { roster: async () => ({ localIds: [bot], paired: [], hasPeers: true }) },
  })
  const db = savedSettings()
  const client = manager(
    { get: async (k) => db.get(k), set: async (k, v) => db.set(k, v) },
    {
      root: a.root,
      api: a.remote.api,
      sender,
      remote: {
        roster: async () => ({ localIds: [], paired: [{ id, name: 'other', paired: true }] }),
        observations: async () => fromScan(reports),
      },
    },
  )
  async function compare(state) {
    const rows = []
    for (const [app, target] of [
      [host, bot],
      [client, id],
    ]) {
      const snap = await app.snapshot(true, async () => ({ kind: 'bot', id: target }))
      const [r] = snap.rows
      assert.equal(r.state, state)
      assert.ok(!('links' in r))
      rows.push({ ...r, revision: snap.revision })
    }
    if (state === 'update') assert.equal(rows[0].proof, rows[1].proof)
    for (const r of rows) assert.ok(!('partial' in r))
    return rows
  }
  const [local, peer] = await compare('update')
  assert.equal(
    statusItem({ rows: [peer], projects: [], problems: [] }).text,
    '🔴 Packages · Update available',
  )
  assert.doesNotMatch(reports.at(-1).line, /bot-b|example|first|second|agentic-stack|\//)
  await host.act({ ...local, action: 'requestBot' })
  await client.act({ ...peer, action: 'requestBot' })
  assert.deepEqual(
    sent.map((x) => x.id),
    [bot, id],
  )
  assert.equal(sent[0].text, sent[1].text)
  assert.match(sent[1].text, /please update all skills/)
  assert.match(sent[1].text, /skill symlinks themselves .*even if versions match/)
  assert.match(sent[1].text, /independent copy/)
  assert.ok(!sent[1].text.includes(peer.proof))
  const [, waiting] = await compare('update')
  assert.ok(waiting.request)
  await assert.rejects(client.act({ ...waiting, action: 'requestBot' }), /依頼済み/)
  for (const name of ['first', 'second']) {
    await mkdir(join(dir, name))
    await writeFile(join(dir, name, 'SKILL.md'), files['skills/' + name + '/SKILL.md'])
  }
  // Completing every file without converting the link must not clear the update.
  const [, pending] = await compare('update')
  assert.ok(pending.request)
  const ahead = async () => {
    const snap = await client.snapshot(true, async () => ({ kind: 'bot', id }))
    const [row] = snap.rows
    assert.equal(row.state, 'update')
    return { ...row, revision: snap.revision }
  }
  a.remote.change(3, { ...files, 'skills/first/SKILL.md': 'new' })
  const matching = await ahead()
  assert.ok(!('links' in matching))
  const [, update] = await compare('update')
  assert.equal(matching.proof, update.proof)
  await client.act({ ...update, action: 'deferBot' })
  assert.equal(sent.length, 2)
  await client.act({
    ...(await client.snapshot(true, async () => ({ kind: 'bot', id }))).rows[0],
    revision: db.get('packages.config.v1').revision,
    action: 'resume',
  })
  a.remote.change(4, { ...files, 'skills/example/SKILL.md': 'new version' })
  const copy = await ahead()
  assert.ok(!('links' in copy))
  const [, stale] = await compare('update')
  assert.equal(copy.proof, stale.proof)
  await writeFile(a.file, 'changed after selection')
  await host.refreshLocal()
  await assert.rejects(client.act({ ...stale, action: 'requestBot' }), /状態が変わりました/)
  const [onHost, changed] = await compare('update')
  await host.act({ ...onHost, action: 'requestBot' })
  await client.act({ ...changed, action: 'requestBot' })
  assert.equal(sent.length, 4)
  assert.match(sent[2].text, /previous version.*https:\/\/github.com/)
  assert.equal(sent[2].text.split('**Request**')[1], sent[3].text.split('**Request**')[1])
  assert.match(sent[2].text, /skill symlinks themselves/)
  assert.equal(await readFile(a.file, 'utf8'), 'changed after selection')
  assert.equal(await realpath(join(dir, 'example')), dirname(a.file))
  await rm(join(dir, 'example'))
  await copySkills(a, bot)
  await compare('current')
  assert.equal(await readFile(a.file, 'utf8'), 'changed after selection')
})

test('改名したスキルの旧リンクだけを退避すると、手元と別端末の両方で最新になる', async (t) => {
  const a = await create(t)
  const bot = { id: 'bot-b', dir: join(a.root, 'bot-b') }
  const skills = join(bot.dir, 'skills')
  const old = join(skills, 'task-preparation')
  const shared = join(a.root, 'bot-a/skills/task-preparation')
  const unrelated = join(skills, 'make-issue')
  const other = join(a.root, 'bot-a/skills/make-issue')
  a.remote.change(1, { 'skills/task-preparation/SKILL.md': 'old' })
  await copySkills(a)
  await mkdir(other)
  await writeFile(join(other, 'SKILL.md'), 'independent')
  await mkdir(skills)
  await symlink(shared, old)
  await symlink(other, unrelated)
  async function verify(state) {
    const pkg = await sourceInfo(a.remote.api, src)
    const local = await inspectInstalled(bot, pkg, a.storage)
    const line = scanLine(scanTokens(bot.id, pkg, local))
    const peer = fromScan([{ line, level: 'info', ts: Date.now() }])(bot.id, pkg)
    assert.equal(local.state, state)
    assert.equal(peer.state, state)
    assert.doesNotMatch(line, /task-preparation|make-issue|action-planning|bot-b/)
    return { pkg, peer }
  }
  await verify('update')
  await writeFile(join(shared, 'SKILL.md'), 'shared work')
  a.remote.change(2, { 'skills/action-planning/SKILL.md': 'new' })
  const { pkg, peer } = await verify('update')
  const item = { source: src, head: pkg.head, version: pkg.version, proof: peer.proof }
  const text = brief({ bot: bot.id, packages: [item], action: 'update' }, [pkg])
  assert.match(text, /renamed or removed.*target repository and tracked skill path/)
  assert.match(text, /backup outside `skills\/`.*obsolete lock entries.*Never write through links/)
  assert.doesNotMatch(text, /task-preparation|make-issue|Keep matching/)
  await copySkills(a, bot.id)
  await verify('update')
  // The plugin requests the migration. Simulate the bot moving only the link.
  const backup = join(bot.dir, 'backup')
  await rename(old, backup)
  await verify('current')
  assert.ok((await lstat(backup)).isSymbolicLink())
  assert.equal(await realpath(backup), shared)
  assert.equal(await readFile(join(shared, 'SKILL.md'), 'utf8'), 'shared work')
  assert.equal(await realpath(unrelated), other)
  assert.equal(await readFile(join(other, 'SKILL.md'), 'utf8'), 'independent')
  assert.ok((await lstat(join(skills, 'action-planning'))).isDirectory())
})

test('旧版の端末が最新と報告したリンク混在も、実ファイルの照合記録があれば更新する', async (t) => {
  const a = await create(t)
  const bot = { id: 'bot-b', dir: join(a.root, 'bot-b') }
  a.remote.change(1, { 'skills/example/SKILL.md': 'one', 'skills/second/SKILL.md': 'two' })
  await copySkills(a)
  await copySkills(a, bot.id)
  const dir = join(bot.dir, 'skills/example')
  await rename(dir, join(bot.dir, 'saved-copy'))
  await symlink(dirname(a.file), dir)
  const pkg = await sourceInfo(a.remote.api, src)
  const local = await inspectInstalled(bot, pkg, a.storage)
  const [update, inventory] = scanTokens(bot.id, pkg, local)
  const old = observation(bot.id, pkg, { state: 'current' })
  const line = scanLine([old, inventory])
  const read = fromScan([{ line, level: 'info', ts: Date.now() }])
  const peer = read(bot.id, pkg)
  assert.equal(peer.state, 'update')
  assert.equal(peer.proof, update)
  assert.ok(!('links' in peer))
})

test('リンクとコピーの混在時、更新途中で既に新版と一致するファイルと独自の編集を区別する', async (t) => {
  const a = await create(t)
  const dir = join(a.root, 'bot-b/skills')
  await copySkills(a)
  await mkdir(dir)
  await symlink(dirname(a.file), join(dir, 'example'))
  assert.equal((await a.view('bot-b')).state, 'update')
  a.remote.change(2, {
    'skills/example/SKILL.md': 'version 1',
    'skills/example/ref/data.txt': 'data',
    'skills/first/SKILL.md': '1',
    'skills/second/SKILL.md': '2',
  })
  await mkdir(join(dir, 'first'))
  const file = join(dir, 'first/SKILL.md')
  await writeFile(file, '1')
  const row = await a.view('bot-b')
  assert.equal(row.state, 'update')
  assert.ok(!('links' in row))
  await writeFile(file, 'local edit')
  assert.equal((await a.view('bot-b')).state, 'conflict')
})

test('リンク切れ・別名・スキル本体がないリンクを差分として依頼しない', async (t) => {
  const a = await create(t)
  const link = join(a.root, 'bot-b/skills/example')
  await mkdir(dirname(link))
  await symlink(dirname(a.file), link)
  assert.equal((await a.view('bot-b')).state, 'conflict')
  await mkdir(dirname(a.file), { recursive: true })
  assert.equal((await a.view('bot-b')).state, 'conflict')
  await rm(link)
  await symlink(join(a.root, 'bot-b'), link)
  assert.equal((await a.view('bot-b')).state, 'conflict')
})

test('不正なパス、リンク、巨大ファイルを受け取らない', async () => {
  const r = repository()
  assert.equal(repoName('https://github.com/A/Test.git'), 'a/test')
  for (const name of ['../bad', 'a/..', 'o/r; rm', 'a/b/c', '-o/r']) assert.throws(() => repoName(name))
  r.change(1, { 'skills/abc/SKILL.md': 'a', 'skills/abc/../bad': 'b' })
  await assert.rejects(sourceInfo(r.api, src))
  r.change(1)
  r.source[0].mode = '120000'
  await assert.rejects(sourceInfo(r.api, src))
  r.change(1)
  r.source[0].size = 10000000
  await assert.rejects(sourceInfo(r.api, src))
})

test('パネルとワーカーの連携、件数、別画面からの書き込み拒否', async (t) => {
  const a = await create(t),
    handlers = {},
    calls = []
  const host = {
    storage: a.storage,
    panels: {
      handle: (k, fn) => {
        handlers[k] = fn
      },
      post: () => {},
    },
    commands: { register: () => {} },
    host: {
      call: async (name, data) => {
        if (name === 'statusBar.update') calls.push(data)
        if (name === 'workspace.readContext') return { workspaceId: 'folder:a' }
        if (name === 'workspace.list')
          return { workspaces: [{ id: 'folder:a', hostId: 'local', path: join(a.root, 'bot-a') }] }
      },
    },
    events: { on: () => {} },
    log: () => {},
  }
  const sent = []
  const worker = start(host, {
    api: a.remote.api,
    root: a.root,
    sender: {
      bot: async (bot) => async () => {
        sent.push(bot.id)
        return '依頼済み'
      },
    },
  })
  t.after(worker.stop)
  await worker.ready
  assert.equal(calls.at(-1).text, '🔴 Packages · Not installed')
  const ctx = { signal: new AbortController().signal, panel: { surface: 'panel', contributionId: 'panel' } }
  const s = await handlers['packages.read']({}, ctx)
  assert.deepEqual(
    s.rows.map((r) => r.bot),
    ['bot-a'],
  )
  const req = { ...s.rows[0], action: 'requestBot', revision: s.revision, epoch: s.epoch }
  assert.throws(() => handlers['packages.act'](req, { ...ctx, panel: { surface: 'editor' } }))
  const res = await handlers['packages.act'](req, ctx)
  assert.equal(res.data.rows[0].state, 'install')
  assert.equal(res.data.rows[0].request.label, '依頼済み')
  assert.deepEqual(sent, ['bot-a'])
  await assert.rejects(readFile(a.file), { code: 'ENOENT' })
  await handlers['packages.act']({ ...req, revision: res.data.revision }, ctx)
  assert.deepEqual(sent, ['bot-a'])
  assert.equal(calls.at(-1).visible, false)
})

test('ローカルの未登録フォルダは除く。別端末への依頼後に応答や照合結果が途切れても再起動後に再送しない', async (t) => {
  const a = await create(t)
  const paired = { id: 'paired:mac:laptop', name: '別端末', paired: true }
  let count = 0
  let verified = false
  const app = () =>
    manager(a.storage, {
      root: a.root,
      api: a.remote.api,
      remote: {
        roster: async () => ({ localIds: ['bot-a'], paired: [paired] }),
        observations: async () => (verified ? () => ({ state: 'install', proof: 'new' }) : undefined),
      },
      sender: {
        bot: async (bot, pkg, state) => {
          assert.equal(bot.id, paired.id)
          assert.equal(state, 'install')
          return async () => {
            count++
            throw Error('timeout')
          }
        },
      },
    })
  const view = async () => {
    const data = await app().snapshot(false, async () => ({ kind: 'bot', id: paired.id }))
    assert.deepEqual(data, JSON.parse(JSON.stringify(data)))
    assert.deepEqual(data.bots.map((b) => b.id).sort(), ['bot-a', paired.id])
    return { ...data.rows.find((r) => r.bot === paired.id), revision: data.revision }
  }
  const before = await view()
  assert.equal(before.state, 'remote')
  await assert.rejects(app().act({ ...before, action: 'requestBot' }), /再確認/)
  assert.equal(count, 0)
  verified = true
  await assert.rejects(app().act({ ...(await view()), action: 'requestBot' }), /届いた可能性/)
  verified = false
  const unknown = await view()
  assert.equal(unknown.request.uncertain, true)
  await assert.rejects(app().act({ ...unknown, action: 'requestBot' }), /再確認/)
  verified = true
  await assert.rejects(app().act({ ...(await view()), action: 'requestBot' }), /依頼済み/)
  verified = false
  await assert.rejects(app().act({ ...unknown, action: 'requestBot', retryAt: unknown.request.at }), /再確認/)
  assert.equal((await view()).request.uncertain, true)
  assert.equal(count, 1)
  await assert.rejects(app().act({ ...(await view()), action: 'skip' }), /スキップできる更新がありません/)
  a.remote.change(2)
  assert.equal((await view()).state, 'remote')
  assert.equal(count, 1)
  assert.equal(a.remote.writes.length, 0)
})

async function copySkills(a, bot = 'bot-a') {
  for (const file of a.remote.source) {
    const target = join(a.root, bot, file.path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, file.bytes)
    await chmod(target, file.mode === '100755' ? 0o755 : 0o644)
  }
}

test('botが直接入れたスキルを再起動後も識別し、以降の更新も実ファイルで確認する', async (t) => {
  const a = await create(t)
  await copySkills(a)
  const initial = await a.view()
  assert.equal(initial.state, 'current')
  assert.equal((await a.view('bot-b')).state, 'install')
  assert.deepEqual(await readdir(join(a.root, 'bot-a')), ['bot.json', 'skills'])
  const afterRestart = manager(a.storage, { root: a.root, api: a.remote.api })
  a.remote.change(2)
  const next = (await afterRestart.snapshot(true)).rows[0]
  assert.equal(next.state, 'update')
  assert.equal(next.from, initial.to)
  await copySkills(a)
  assert.equal((await a.view()).state, 'current')
  a.remote.change(3)
  assert.equal((await a.view()).from, next.to)
  await copySkills(a)
  assert.equal((await a.view()).state, 'current')
  assert.deepEqual(await readdir(join(a.root, 'bot-a')), ['bot.json', 'skills'])
  assert.deepEqual(a.remote.writes, [])
})

test('専用ツールで導入したbotの更新を認識し、旧記録はそのまま残す', async (t) => {
  const a = await create(t)
  await a.apply()
  const path = join(a.root, 'bot-a/.orca-agent-package-manager', keyFor(src) + '.json')
  const original = await readFile(path)
  a.remote.change(2)
  const second = await a.view()
  assert.equal(second.state, 'update')
  await copySkills(a)
  assert.equal((await a.view()).state, 'current')
  a.remote.change(3)
  assert.equal((await a.view()).from, second.to)
  await copySkills(a)
  assert.equal((await a.view()).state, 'current')
  assert.deepEqual(await readFile(path), original)
  await mkdir(join(dirname(path), 'pending'))
  const pending = await a.view()
  assert.equal(pending.state, 'conflict')
  assert.match(pending.error, /中断/)
})

test('直接コピー後も部分的な差分、余分なファイル、モード、リンクを最新と誤認しない', async (t) => {
  const a = await create(t)
  a.remote.change(2, { 'skills/example/SKILL.md': 'a', 'skills/other/SKILL.md': 'b' })
  await mkdir(dirname(a.file), { recursive: true })
  await writeFile(a.file, 'a')
  const half = await a.view()
  assert.equal(half.state, 'update')
  assert.ok(!('partial' in half))
  await a.app.act({ ...half, action: 'deferBot' })
  assert.equal((await a.view()).state, 'skipped')
  await copySkills(a)
  assert.equal((await a.view()).state, 'current')
  const extra = join(dirname(a.file), 'my-note')
  await writeFile(extra, 'do not remove')
  assert.equal((await a.view()).state, 'conflict')
  assert.equal(await readFile(extra, 'utf8'), 'do not remove')
  await rm(extra)
  await chmod(a.file, 0o755)
  assert.equal((await a.view()).state, 'conflict')
  await chmod(a.file, 0o644)
  await symlink(a.file, extra)
  assert.equal((await a.view()).state, 'conflict')
  await rm(extra)
  a.remote.change(3, { 'skills/example/SKILL.md': 'a3', 'skills/other/SKILL.md': 'b3' })
  await writeFile(a.file, 'a3')
  assert.equal((await a.view()).state, 'conflict')
  await copySkills(a)
  assert.equal((await a.view()).state, 'current')
  await rm(join(a.root, 'bot-a/skills/other'), { recursive: true })
  assert.equal((await a.view()).state, 'update')
  await copySkills(a)
  assert.equal((await a.view()).state, 'current')
})

test('配布対象が変わったときは旧フォルダの混在や同名の別パッケージを見落とさない', async (t) => {
  const a = await create(t)
  await copySkills(a)
  assert.equal((await a.view()).state, 'current')
  const other = 'sample/duplicate'
  a.remote.addSource(other, { 'skills/example/SKILL.md': 'version 1', 'skills/example/ref/data.txt': 'data' })
  await a.app.act({ revision: 0, action: 'add', source: other })
  const row = (await a.app.snapshot(true)).rows.find((r) => r.source === other && r.bot === 'bot-a')
  assert.equal(row.state, 'conflict')
  assert.match(row.error, /同じ名前/)
  a.remote.change(2, { 'skills/new/SKILL.md': 'new' })
  assert.equal((await a.view()).state, 'update')
  await copySkills(a)
  // All new files are present, but the verified old skill still needs archiving.
  assert.equal((await a.view()).state, 'update')
  assert.equal(await readFile(a.file, 'utf8'), 'version 1')
  await writeFile(a.file, 'local edit')
  assert.equal((await a.view()).state, 'conflict')
  assert.equal(await readFile(a.file, 'utf8'), 'local edit')
  await writeFile(a.file, 'version 1')
  await rename(dirname(a.file), join(a.root, 'archived'))
  assert.equal((await a.view()).state, 'current')
  assert.equal(await readFile(join(a.root, 'archived/SKILL.md'), 'utf8'), 'version 1')
})

test('botの順番待ち中に新版を確認しても、あとから届いた指定版を旧版として判定する', async (t) => {
  const a = await create(t)
  const original = await a.view()
  const queued = a.remote.source
  a.remote.change(2)
  assert.equal((await a.view()).state, 'install')
  assert.equal((await a.view()).state, 'install')
  await copySkills({ ...a, remote: { source: queued } })
  const detected = await a.view()
  assert.equal(detected.state, 'update')
  assert.equal(detected.from, original.to)
  await copySkills(a)
  assert.equal((await a.view()).state, 'current')
})

test('照合記録が壊れているときはファイルの変更や依頼を行わない', async (t) => {
  const a = await create(t)
  await a.storage.set('packages.skills.v1.bot-a', {
    [src]: {
      installed: { head: 'a'.repeat(40), version: 'b'.repeat(64), skills: [['../bot-b', '0'.repeat(64)]] },
    },
  })
  const view = await a.view()
  assert.equal(view.state, 'conflict')
  assert.match(view.error, /照合記録/)
  await assert.rejects(a.app.act({ ...view, action: 'requestBot' }), /照合記録/)
  assert.deepEqual(await readdir(join(a.root, 'bot-a')), ['bot.json'])
  assert.deepEqual(a.remote.writes, [])
})
