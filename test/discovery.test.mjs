import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { savedSettings, repository, src, dest, projectRecipient } from './fixture.mjs'
import { discoverProjects, githubOrigin } from '../src/discovery.mjs'
import { manager } from '../src/manager.mjs'

const second = 'sample/helpers'
const storageKey = 'packages.config.v1'
async function fixture(t, paired) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'packages-test-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const projects = [],
    requests = []
  const state = savedSettings()
  const storage = { get: async (k) => state.get(k), set: async (k, v) => state.set(k, v) }
  const remote = repository()
  const api = async (path, data) => {
    requests.push(path)
    if (path === 'repos/' + second) return { full_name: second, private: true }
    return remote.api(path.replace('repos/' + second + '/', 'repos/' + src + '/'), data)
  }
  const listProjects = async () => ({ projects, truncated: false })
  const app = manager(storage, { root, api, listProjects, remote: paired, sender: projectRecipient(api) })
  const act = async (action, body = {}) => {
    const revision = state.get(storageKey)?.revision || 0
    return app.act({ revision, source: src, action, ...body })
  }
  const addProject = (origin, overrides = {}) => {
    const path = join(root, 'project-' + projects.length)
    execFileSync('git', ['init', '-q', path])
    if (origin) execFileSync('git', ['-C', path, 'remote', 'add', 'origin', origin])
    const project = {
      id: 'orca-' + projects.length,
      name: 'プロジェクト' + projects.length,
      kind: 'git',
      hostId: 'local',
      path,
      ...overrides,
    }
    projects.push(project)
    return project
  }
  const addBot = async (id) => {
    const path = join(root, id)
    await mkdir(path)
    await writeFile(join(path, 'bot.json'), JSON.stringify({ id, name: id }))
  }
  const select = (project, value = true, source = src, target = dest) =>
    act('selectProject', { projectId: project.id, value, source, target })
  return {
    root,
    projects,
    listProjects,
    requests,
    storage,
    remote,
    api,
    act,
    app,
    addProject,
    addBot,
    select,
  }
}

test('GitHubのoriginを持つローカルのOrcaプロジェクトだけをID単位で表示する', async (t) => {
  const f = await fixture(t)
  for (const protocol of [
    'git@github.com:',
    'https://github.com/',
    'ssh://git@github.com/',
    'ssh://git@github.com:22/',
  ])
    assert.equal(githubOrigin(protocol + 'Sample/TARGET.git'), dest)
  for (const remote of [
    'https://user@github.com/x/y',
    'https://github.com.evil.test/x/y',
    'https://github.com/o/r/z',
    'file:///o/r',
    'git@github.com:../x',
    'group/repo',
  ])
    assert.equal(githubOrigin(remote), null)
  f.addProject('https://github.com/' + dest)
  f.addProject('git@github.com:Sample/Target.git')
  f.addProject('git@github.com:sample/hidden.git', { hidden: true })
  f.addProject('git@github.com:sample/remote.git', { hostId: 'ssh:other' })
  f.addProject('git@github.com:sample/folder.git', { kind: 'folder' })
  f.addProject('https://example.org/org/repo')
  f.addProject(null)
  f.projects.push(f.projects[0])
  const found = (await discoverProjects(f.listProjects)).projects
  assert.deepEqual(
    found.map((p) => [p.id, p.name, p.target]),
    [
      ['orca-0', 'プロジェクト0', dest],
      ['orca-1', 'プロジェクト1', dest],
    ],
  )
  assert.deepEqual((await f.app.candidates(src)).projects, found)
  assert.deepEqual(f.requests, [])
})

test('配布元ごとのbot除外とプロジェクト選択、停止と復帰、削除時にほかの設定を残す', async (t) => {
  const f = await fixture(t)
  await f.addBot('a')
  await f.act('add', { source: second })
  await f.act('toggle', { bot: 'a', value: false })
  await f.act('default', { value: false })
  await f.act('default', { value: true })
  await f.addBot('b')
  await f.act('github', { value: true })
  await f.act('github', { value: false })
  const local = f.addProject('git@github.com:' + dest + '.git')
  await f.select(local, true, second)
  const refreshed = manager(f.storage, { api: f.api, root: f.root, listProjects: f.listProjects })
  const before = await refreshed.snapshot()
  assert.equal(before.sources[0].github, false)
  assert.deepEqual(before.sources[0].targets, [])
  assert.equal(before.sources[1].targets[0].id, local.id)
  assert.deepEqual(
    before.rows.map((r) => r.state),
    ['off', 'install', 'install', 'install'],
  )
  await f.act('github', { value: true })
  assert.equal((await refreshed.snapshot()).projects.length, 0)
  assert.ok(!f.requests.some((p) => p.startsWith('repos/' + dest)))
  await f.act('github', { source: second, value: true })
  const result = await refreshed.snapshot()
  assert.deepEqual(
    result.projects.map((p) => p.source),
    [second],
  )
  assert.equal(result.projects[0].state, 'setup')
  await f.select(local)
  await f.act('toggle', { bot: 'a', value: true })
  const restored = await refreshed.snapshot()
  assert.equal(restored.rows[0].state, 'install')
  assert.equal(restored.projects.length, 2)
  await f.act('remove')
  const final = await refreshed.snapshot()
  assert.deepEqual(final.sources, [restored.sources[1]])
  assert.deepEqual(
    final.projects.map((p) => p.source),
    [second],
  )
  assert.equal(f.remote.writes.length, 0)
})

test('新しいプロジェクトは初期状態で対象外。未選択、削除、停止、配布元自身からは起票できない', async (t) => {
  const f = await fixture(t)
  const self = f.addProject('git@github.com:' + src + '.git')
  const version = (await f.app.snapshot()).sources[0].version
  const pr = (p, target = dest) => f.act('requestSetup', { version, target, projectId: p.id })
  await f.act('github', { value: true })
  await assert.rejects(f.select(self, true, src, src), /接続先/)
  await assert.rejects(pr(self, src), /対象外/)
  const local = f.addProject('git@github.com:' + dest + '.git')
  assert.deepEqual((await f.app.snapshot()).projects, [])
  assert.ok(!f.requests.some((p) => p.startsWith('repos/' + dest)))
  await assert.rejects(pr(local), /対象外/)
  await assert.rejects(f.select({ id: 'unknown' }), /接続先/)
  await assert.rejects(f.select(local, true, src, 'other/repo'), /接続先/)
  await f.select(local)
  const ready = await f.app.snapshot()
  assert.equal(ready.projects[0].state, 'setup')
  assert.deepEqual(
    ready.projects[0].projects.map((p) => p.id),
    [local.id],
  )
  assert.deepEqual((await f.app.candidates(src)).projects, [])
  await f.select(local, false)
  await assert.rejects(pr(local), /対象外/)
  await f.select(local)
  await f.act('github', { value: false })
  assert.deepEqual((await f.app.snapshot()).projects, [])
  await assert.rejects(pr(local), /対象外/)
  await f.act('github', { value: true })
  f.projects.pop()
  await assert.rejects(pr(local), /対象外/)
  f.projects.push(local)
  assert.equal(f.remote.writes.length, 0)
  await pr(local)
  assert.equal((await f.app.snapshot()).projects[0].state, 'pending')
  assert.equal(f.remote.writes.filter((w) => w.tail === 'pulls').length, 1)
})

test('同じ接続先のOrcaプロジェクトは別々に選択し、PRはまとめる。名前変更は追従し、接続先変更は停止する', async (t) => {
  const f = await fixture(t)
  const one = f.addProject('https://github.com/' + dest)
  const two = f.addProject('https://github.com/' + dest, { name: one.name })
  await f.select(one)
  await f.act('github', { value: true })
  const s = await f.app.snapshot()
  assert.deepEqual(
    s.projects[0].projects.map((p) => p.id),
    [one.id],
  )
  assert.deepEqual(
    (await f.app.candidates(src)).projects.map((p) => p.id),
    [two.id],
  )
  await f.select(two)
  assert.equal((await f.app.snapshot()).projects.length, 1)
  await f.select(one, false)
  two.name = '新しい名前'
  const renamed = await f.app.snapshot()
  assert.equal(renamed.projects[0].projects[0].name, two.name)
  execFileSync('git', ['-C', two.path, 'remote', 'set-url', 'origin', 'git@github.com:sample/elsewhere.git'])
  const after = await f.app.snapshot()
  assert.equal(after.sources[0].targets[0].unavailable, true)
  assert.deepEqual(after.projects, [])
  for (const target of [dest, 'sample/elsewhere'])
    await assert.rejects(
      f.act('requestSetup', { projectId: two.id, target, version: s.sources[0].version }),
      /対象外/,
    )
  assert.ok(!f.requests.some((p) => p.startsWith('repos/sample/elsewhere')))
  assert.equal(f.remote.writes.length, 0)
})

test('v0.1の除外、個別許可、見送りを保持。手動登録先はOrcaで選択するまで停止', async (t) => {
  const f = await fixture(t)
  for (const id of ['a', 'b', 'c']) await f.addBot(id)
  await f.storage.set(storageKey, {
    revision: 4,
    sources: [
      {
        name: src,
        all: false,
        choices: { a: true, b: false },
        skipped: { a: 'held' },
      },
    ],
    projects: [{ target: dest, source: src }],
  })
  f.addProject('https://github.com/new/project')
  const local = f.addProject('https://github.com/' + dest)
  const prev = await f.app.snapshot()
  assert.deepEqual(
    prev.rows.map((r) => r.state),
    ['install', 'off', 'off'],
  )
  assert.deepEqual(prev.projects, [])
  assert.equal(prev.sources[0].targets[0].unavailable, true)
  assert.equal(prev.revision, 4)
  await f.act('expandBots')
  await f.select(local)
  const now = await f.app.snapshot()
  assert.deepEqual(
    now.rows.map((r) => r.state),
    ['install', 'off', 'install'],
  )
  assert.deepEqual(
    now.projects.map((p) => p.target),
    [dest],
  )
  assert.deepEqual(
    now.sources[0].targets.map((p) => p.id),
    [local.id],
  )
  assert.deepEqual((await f.storage.get(storageKey)).sources[0].skipped, { a: 'held' })
  await f.act('default', { value: false })
  assert.ok((await f.app.snapshot()).rows.every((r) => r.state === 'off'))
  assert.equal(f.remote.writes.length, 0)
})
test('確認の完了を待たずに除外しても、古い結果がパネルに戻らない', { timeout: 4000 }, async (t) => {
  const { start } = await import('../src/worker.mjs')
  const f = await fixture(t)
  const local = f.addProject('git@github.com:' + dest + '.git')
  await f.select(local)
  const handlers = {},
    screens = []
  const requested = Promise.withResolvers()
  const release = Promise.withResolvers()
  const complete = Promise.withResolvers()
  const host = {
    storage: f.storage,
    panels: {
      handle: (name, fn) => {
        handlers[name] = fn
      },
      post: (_, data) => {
        screens.push(data)
        if (data.projects.length) complete.resolve(data)
      },
    },
    commands: { register() {} },
    events: { on() {} },
    host: {
      call: async (name) => {
        if (name === 'workspace.readContext') return { workspaceId: 'w' }
        if (name === 'workspace.list')
          return { workspaces: [{ id: 'w', path: local.path, projectId: local.id, hostId: 'local' }] }
        if (name === 'project.list') return f.listProjects()
        assert.equal(name, 'statusBar.update')
      },
    },
    log: () => {},
  }
  const api = async (path, body) => {
    if (path === 'repos/' + dest) {
      requested.resolve()
      await release.promise
    }
    return f.api(path, body)
  }
  const instance = start(host, { root: f.root, api })
  t.after(() => {
    release.resolve()
    instance.stop()
  })
  await instance.ready
  const ctx = { signal: new AbortController().signal, panel: { surface: 'panel', contributionId: 'panel' } }
  const act = async (action, value) =>
    handlers['packages.act'](
      { revision: screens.at(-1).revision, source: src, target: dest, projectId: local.id, action, value },
      ctx,
    )
  const first = await act('github', true)
  assert.equal(first.data.checking, 1)
  await requested.promise
  const disabled = await act('selectProject', false)
  assert.deepEqual(disabled.data.projects, [])
  release.resolve()
  const restored = await act('selectProject', true)
  assert.equal((await complete.promise).revision, restored.data.revision)
  assert.ok(screens.every((s) => s.revision === restored.data.revision || !s.projects.length))
  assert.equal(f.remote.writes.length, 0)
})

test('ペアリング先の選択は端末別、スキル更新の通知とPRはローカルと共通。通信断や接続先変更時は作成しない', async (t) => {
  const host = { id: 'other', name: 'MacBook' }
  const paired = { id: 'paired:other:orca-0', name: 'ウェブ', hostName: host.name, target: dest }
  const reads = []
  let live = paired
  const f = await fixture(t, {
    hosts: async () => [host],
    projects: async (id) => {
      reads.push(id)
      if (!live) throw Error('offline')
      return [live]
    },
  })
  const local = f.addProject('https://github.com/' + dest)
  assert.deepEqual((await f.app.candidates(src)).hosts, [host])
  assert.deepEqual(reads, [])
  assert.deepEqual((await f.app.candidates(src, host.id)).projects, [paired])
  await f.select(paired)
  const saved = await f.app.snapshot()
  assert.deepEqual(reads, [host.id, host.id])
  assert.deepEqual(saved.projects, [])
  assert.deepEqual(saved.sources[0].targets, [paired])
  const pr = () =>
    f.act('requestSetup', { projectId: paired.id, target: dest, version: saved.sources[0].version })
  await f.act('github', { value: true })
  await f.select(local)
  const both = await f.app.snapshot()
  assert.equal(both.projects.length, 1)
  assert.deepEqual(
    both.projects[0].projects.map((p) => p.id),
    [paired.id, local.id],
  )
  live = null
  await assert.rejects(pr(), /対象外/)
  const offline = await f.app.snapshot()
  assert.equal(offline.sources[0].targets[0].unavailable, true)
  assert.ok(offline.warnings[0].includes(host.name))
  assert.deepEqual(
    offline.projects[0].projects.map((p) => p.id),
    [local.id],
  )
  await f.select(local, false)
  live = { ...paired, target: 'evil/repo' }
  assert.deepEqual((await f.app.snapshot()).projects, [])
  await assert.rejects(pr(), /対象外/)
  assert.equal(f.remote.writes.length, 0)
  live = { ...paired, hostName: 'ノート' }
  assert.equal((await f.app.snapshot()).projects[0].projects[0].hostName, 'ノート')
  await pr()
  assert.equal(f.remote.writes.filter((w) => w.tail === 'pulls').length, 1)
  live = null
  await f.select(paired, false)
  assert.deepEqual((await f.app.snapshot()).sources[0].targets, [])
})
test(
  'リモートの応答を待たずにbotの通知と設定を表示し、対象を外した後は古い通知を作成しない',
  { timeout: 3000 },
  async (t) => {
    const item = { id: 'paired:other:repo', name: 'ゲーム', hostName: 'MacBook', target: dest }
    const release = Promise.withResolvers()
    let connected = true
    const f = await fixture(t, { projects: async () => (connected ? [item] : release.promise) })
    await f.addBot('a')
    await f.select(item)
    await f.act('github', { value: true })
    connected = false
    let complete
    const first = await f.app.snapshot(false, '', (fn) => {
      complete = fn
    })
    assert.equal(first.rows[0].state, 'install')
    assert.equal(first.checking, 1)
    assert.equal(first.projects.length, 0)
    let current = true
    const pending = complete(() => current)
    await f.select(item, false)
    current = false
    release.resolve([item])
    assert.equal((await pending).projects.length, 0)
    assert.equal((await f.app.snapshot()).checking, undefined)
    assert.ok(!f.requests.some((p) => p.startsWith('repos/' + dest)))
  },
)

test('開いているプロジェクトは未回答でもインストール状況を確認し、対象外は回答を消すまで再表示しない', async (t) => {
  const f = await fixture(t)
  const project = f.addProject('https://github.com/' + dest)
  const other = f.addProject('https://github.com/' + dest)
  const scope = async () => ({ kind: 'project', id: project.id })
  const question = async () => (await f.app.snapshot(false, scope)).sources[0].candidate
  assert.equal(await question(), undefined)
  await f.act('github', { value: true })
  await f.select(other)
  assert.equal((await question()).id, project.id)
  const automatic = await f.app.snapshot(false, scope)
  assert.equal(automatic.projects[0].state, 'setup')
  assert.deepEqual(
    automatic.projects[0].projects.map((p) => p.id),
    [project.id],
  )
  assert.deepEqual(
    automatic.sources[0].targets.map((p) => p.id),
    [other.id],
  )
  await f.act('ignoreProject', { projectId: project.id, target: dest })
  assert.equal(await question(), undefined)
  assert.equal((await f.app.snapshot(false, scope)).sources[0].excludedProjects[0].id, project.id)
  await f.select(project, false)
  assert.equal((await question()).id, project.id)
  await f.select(project)
  assert.equal(await question(), undefined)
  const confirmed = await f.app.snapshot(false, scope)
  assert.deepEqual(
    confirmed.projects[0].projects.map((p) => p.id),
    [project.id],
  )
  assert.equal(confirmed.sources[0].targets.length, 2)
  assert.deepEqual(f.remote.writes, [])
})

test('プロジェクトのインストールを断って再開し、同じ配布内容だけスキップ。別のプロジェクトに影響しない', async (t) => {
  const f = await fixture(t)
  const a = f.addProject('https://github.com/' + dest)
  const b = f.addProject('https://github.com/' + dest)
  const read = (id = a.id) => f.app.snapshot(true, async () => ({ kind: 'project', id }))
  await f.act('github', { value: true })
  await f.select(a)
  await f.select(b)
  const target = { target: dest, projectId: a.id }
  await f.act('ignoreProject', target)
  f.remote.change(2)
  assert.equal((await read()).projects.length, 0)
  await f.act('restoreProject', target)
  const first = await read()
  const initial = { ...target, version: first.sources[0].version }
  assert.equal(first.projects[0].state, 'setup')
  await assert.rejects(f.act('skipProject', initial), /状態/)
  assert.deepEqual(f.remote.writes, [])
  await f.act('requestSetup', initial)
  f.remote.merge()
  f.remote.change(3)
  const update = await read()
  assert.equal(update.projects[0].state, 'update')
  const version = update.sources[0].version
  const writes = f.remote.writes.length
  await f.act('skipProject', { ...target, version })
  f.remote.change(3)
  assert.equal((await read()).projects[0].skipped, true)
  assert.equal((await read(b.id)).projects[0].skipped, undefined)
  await assert.rejects(f.act('requestUpdate', { ...target, version }), /スキップ/)
  await assert.rejects(f.act('resumeProject', { ...target, version: 'stale' }), /変わりました/)
  await f.act('resumeProject', { ...target, version })
  assert.equal((await read()).projects[0].skipped, undefined)
  await f.act('skipProject', { ...target, version })
  f.remote.change(4)
  const newer = await read()
  assert.equal(newer.projects[0].state, 'update')
  assert.equal(newer.projects[0].skipped, undefined)
  assert.equal(f.remote.writes.length, writes)
})
test('選択済みのプロジェクトを対象にしないと答えた場合は回答を保持し、別のプロジェクトに影響しない', async (t) => {
  const f = await fixture(t)
  const project = f.addProject('https://github.com/' + dest)
  const other = f.addProject('https://github.com/' + dest)
  const scope = async () => ({ kind: 'project', id: project.id })
  await f.act('github', { value: true })
  await f.select(other)
  await f.select(project)
  await f.act('ignoreProject', { target: dest, projectId: project.id })
  const next = await f.app.snapshot(false, scope)
  assert.equal(next.sources[0].candidate, undefined)
  assert.deepEqual(next.projects, [])
  assert.equal(next.sources[0].excludedProjects[0].id, project.id)
  assert.equal(next.sources[0].targets[0].id, other.id)
  assert.deepEqual(f.remote.writes, [])
})

for (const paired of [false, true]) {
  test(
    (paired ? '別端末' : 'ローカル') +
      'の未回答のプロジェクトで、確認・見送り・依頼・次の版の通知まで一度ずつ進む',
    async (t) => {
      const peer = { id: 'paired:other:game', name: 'ゲーム', target: dest, hostName: 'MacBook' }
      const f = await fixture(t, paired ? { projects: async () => [peer] } : undefined)
      const id = paired ? peer.id : f.addProject('https://github.com/' + dest).id
      const scope = async () => ({ kind: 'project', id })
      const read = () => f.app.snapshot(true, scope)
      const selection = (s) => ({
        target: dest,
        projectId: id,
        projectState: s.projects[0].state,
        version: s.sources[0].version,
        to: s.sources[0].head,
        private: s.projects[0].private,
        from: s.projects[0].from,
      })
      assert.deepEqual((await read()).projects, [])
      await f.act('github', { value: true })
      const before = await read()
      assert.equal(before.projects[0].state, 'setup')
      assert.equal(before.sources[0].targets.length, 0)
      await f.act('deferProject', selection(before))
      const stopped = await read()
      assert.deepEqual(stopped.projects, [])
      assert.equal(stopped.sources[0].excludedProjects[0].id, id)
      assert.equal(stopped.sources[0].excludedProjects[0].declined, true)
      await assert.rejects(f.act('requestSetup', selection(before)), /対象外/)
      await f.act('selectProject', { projectId: id, target: dest, value: false })
      const again = await read()
      assert.equal(again.sources[0].candidate.id, id)
      assert.deepEqual(f.remote.writes, [])
      await f.act('requestSetup', selection(again))
      const pending = await read()
      assert.equal(pending.sources[0].targets[0].id, id)
      assert.equal(pending.projects[0].state, 'pending')
      f.remote.merge()
      assert.equal((await read()).projects[0].state, 'ready')
      f.remote.change(2)
      await f.act('selectProject', { projectId: id, target: dest, value: false })
      const firstUpdate = await read()
      assert.equal(firstUpdate.sources[0].targets.length, 0)
      assert.equal(firstUpdate.projects[0].state, 'update')
      await f.act('deferProject', selection(firstUpdate))
      const skipped = await read()
      assert.equal(skipped.projects[0].skipped, true)
      assert.equal(skipped.sources[0].targets[0].id, id)
      assert.deepEqual(skipped.sources[0].excludedProjects, [])
      f.remote.change(3)
      const latest = await read()
      assert.equal(latest.projects[0].skipped, undefined)
      assert.equal(latest.projects[0].state, 'update')
      assert.equal(f.remote.writes.filter((w) => w.tail === 'pulls').length, 1)
      assert.ok(!f.requests.some((path) => path.includes('/actions/')))
      await f.act('requestUpdate', selection(latest))
      assert.equal(f.remote.writes.filter((w) => w.tail === 'pulls').length, 2)
      f.remote.merge()
      assert.equal((await read()).projects[0].state, 'ready')
    },
  )
}

test('プロジェクトの確認結果は配布元の内容が変わると失効する。更新を自動では依頼しない', async (t) => {
  const f = await fixture(t)
  const p = f.addProject('https://github.com/' + dest)
  const scope = async () => ({ kind: 'project', id: p.id })
  await f.act('github', { value: true })
  for (const prefix of ['.agents/', '.claude/'])
    for (const e of f.remote.source) f.remote.target.push({ ...e, path: prefix + e.path })
  assert.equal((await f.app.snapshot(false, scope)).projects[0].state, 'ready')
  f.remote.change(2)
  // A forced refresh in a bot has already picked up the new source.
  await f.app.snapshot(true, async () => ({ kind: 'bot', id: 'other' }))
  let complete
  const loading = await f.app.snapshot(false, scope, (fn) => {
    complete = fn
  })
  assert.equal(loading.checking, 1)
  assert.equal((await complete(() => true)).projects[0].state, 'update')
  assert.deepEqual(f.remote.writes, [])
})
