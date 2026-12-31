import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { savedSettings, repository, src, dest, raw, projectRecipient } from './fixture.mjs'
import { sourceInfo } from '../src/github.mjs'
import { projectState, createProjectPR, locations } from '../src/projects.mjs'

const setup = async (r) =>
  createProjectPR({
    api: r.api,
    target: dest,
    source: src,
    install: true,
    expected: (await sourceInfo(r.api, src)).version,
  })
const sync = async (r) =>
  createProjectPR({ api: r.api, target: dest, source: src, expected: (await sourceInfo(r.api, src)).version })
const paths = locations(src)

test('旧形式の手動依頼はスキルと記録だけを配布。二重起票防止、マージ後の差分のみの更新', async () => {
  const r = repository()
  assert.equal((await projectState(r.api, dest, src)).state, 'setup')
  assert.equal(r.writes.length, 0)
  assert.equal((await setup(r)).state, 'pending')
  const changes = r.patch.map((f) => f.path)
  assert.ok(changes.includes('.agents/skills/example/SKILL.md'))
  assert.ok(changes.includes('.claude/skills/example/ref/data.txt'))
  assert.ok(changes.includes(paths.lock))
  assert.ok(!changes.some((p) => p.startsWith('.github/workflows/')))
  assert.doesNotMatch(r.writes.at(-1).body.body, /Actions|自動更新|PACKAGE_SOURCE_TOKEN/)
  assert.ok(r.writes.every((c) => c.name === dest))
  const count = r.writes.length
  await setup(r)
  assert.equal(r.writes.length, count)
  r.merge()
  assert.equal((await setup(r)).state, 'ready')
  assert.equal((await sync(r)).state, 'current')
  assert.equal(r.writes.length, count)
  r.change(2)
  assert.equal((await sync(r)).state, 'pending')
  assert.deepEqual(
    r.patch.map((f) => f.path),
    ['.agents/skills/example/SKILL.md', '.claude/skills/example/SKILL.md', paths.lock],
  )
  assert.equal(r.writes.filter((w) => w.tail === 'pulls').length, 2)
  r.merge()
  assert.equal((await sync(r)).state, 'current')
})

test('非公開ソースの公開先への配布を拒否し、設定済みファイルとリンクを保護', async () => {
  const r = repository()
  r.metadata[dest].private = false
  await assert.rejects(setup(r), /非公開/)
  r.metadata[dest].private = true
  r.target.push(...raw({ '.agents/skills/example/SKILL.md': 'user content' }))
  await assert.rejects(setup(r), /既存/)
  r.target.splice(0, 1, { path: '.agents/skills', type: 'blob', mode: '120000' })
  await assert.rejects(setup(r), /リンク/)
  r.target.splice(0, 1, { path: paths.lock, type: 'blob', mode: '120000' })
  await assert.rejects(setup(r), /導入記録/)
  assert.equal(r.writes.length, 0)
})

test('プロジェクト側に独自編集があればPR作成前に止まる', async () => {
  const r = repository()
  await setup(r)
  r.merge()
  r.change(3)
  const count = r.writes.length
  r.target.find((f) => f.path.startsWith('.claude/')).sha = 'a'.repeat(40)
  await assert.rejects(sync(r), /独自/)
  assert.equal(r.writes.length, count)
})

test('明示的に版を指定しない限り、導入前も導入後もPRを作成しない', async () => {
  const r = repository()
  const reader = (path, body) => {
    assert.ok(path.startsWith('repos/' + src))
    assert.equal(body, undefined)
    return r.api(path)
  }
  const api = (path, body) => {
    assert.ok(path.startsWith('repos/' + dest))
    return r.api(path, body)
  }
  const opts = { api, reader, target: dest, source: src }
  await assert.rejects(createProjectPR(opts), /版を選んで/)
  assert.equal(r.writes.length, 0)
  await setup(r)
  r.merge()
  r.change(2)
  const writes = r.writes.length
  await assert.rejects(createProjectPR(opts), /版を選んで/)
  assert.equal(r.writes.length, writes)
  assert.equal(
    (await createProjectPR({ ...opts, expected: (await sourceInfo(reader, src)).version })).state,
    'pending',
  )
})

function store() {
  const data = new Map()
  return {
    get: async (key) => data.get(key),
    set: async (key, value) => data.set(key, structuredClone(value)),
  }
}

function manualInstall(r) {
  r.target.length = 0
  for (const prefix of ['.agents/', '.claude/']) {
    for (const entry of r.source)
      if (entry.path.startsWith('skills/')) r.target.push({ ...entry, path: prefix + entry.path })
  }
}

test('導入記録なしでもスキルと付属ファイルを照合。更新PRを待つ間に配布元が進んでもマージ後の版を検出', async () => {
  const r = repository()
  const storage = store()
  const inspect = () => projectState(r.api, dest, src, { storage })
  assert.equal((await inspect()).state, 'setup')
  const head = (await sourceInfo(r.api, src)).head
  manualInstall(r)
  r.change(2)
  const update = await inspect()
  assert.equal(update.state, 'update')
  assert.equal(update.head, head)
  manualInstall(r)
  assert.equal((await inspect()).state, 'ready')
  assert.equal((await projectState(r.api, dest, src)).state, 'ready')
  r.change(3)
  const unknown = await projectState(r.api, dest, src)
  assert.equal(unknown.state, 'update')
  assert.match(unknown.warning, /現在の版/)
  assert.equal((await inspect()).state, 'update')
  manualInstall(r)
  r.target.push(
    ...raw({ '.github/workflows/other.yml': 'workflow', '.claude/skills/unrelated/SKILL.md': 'own' }),
  )
  assert.equal((await inspect()).state, 'ready')
  r.target.find((e) => e.path.startsWith('.agents/') && e.path.endsWith('data.txt')).mode = '100755'
  await assert.rejects(inspect(), /独自/)
  assert.deepEqual(r.writes, [])
})

test('片方だけ導入済みでもリポジトリ単位で更新し、両方が一致したら最新になる', async () => {
  const r = repository()
  const storage = store()
  const inspect = () => projectState(r.api, dest, src, { storage })
  manualInstall(r)
  r.target.splice(0, r.source.length)
  const offer = await inspect()
  assert.equal(offer.state, 'update')
  assert.equal(offer.head, undefined)
  assert.ok(!('partial' in offer))
  assert.equal((await inspect()).state, 'update')
  manualInstall(r)
  assert.equal((await inspect()).state, 'ready')
  r.change(2, { 'skills/renamed/SKILL.md': 'new' })
  assert.equal((await inspect()).state, 'update')
  r.target.push(
    ...raw({ '.agents/skills/renamed/SKILL.md': 'new', '.claude/skills/renamed/SKILL.md': 'new' }),
  )
  await assert.rejects(inspect(), /独自/)
  manualInstall(r)
  assert.equal((await inspect()).state, 'ready')
  assert.equal(r.writes.length, 0)
})

test('旧版のワークフローと記録が残っていても、デフォルトブランチの実物を優先する', async () => {
  const r = repository()
  await setup(r)
  r.merge()
  const old = r.target.find((f) => f.path === paths.lock)
  const workflow = raw({
    ['.github/workflows/agent-packages-' + paths.branch.split('/')[1] + '.yml']: 'existing',
  })[0]
  const count = r.writes.length
  r.target.push(workflow)
  r.change(2)
  assert.equal((await projectState(r.api, dest, src)).state, 'update')
  manualInstall(r)
  r.target.push(workflow, old)
  assert.equal((await projectState(r.api, dest, src)).state, 'ready')
  r.target.splice(0, r.source.length * 2)
  assert.equal((await projectState(r.api, dest, src)).state, 'setup')
  assert.equal(r.writes.length, count)
})

test('通常の作業ブランチのPRを配布元リンクで識別。別リポジトリ、別のマージ先やフォークは除外', async () => {
  const r = repository()
  const link = 'https://github.com/' + src + '/tree/' + (await sourceInfo(r.api, src)).head + '/skills'
  const pr = {
    head: { repo: { full_name: dest }, ref: 'feature/update-skills' },
    base: { ref: 'main' },
    body: '配布元 [' + src + '](' + link + ')',
    html_url: 'https://github.com/' + dest + '/pull/3',
  }
  const open = [
    { ...pr, body: link.replace(src, 'other/repo') },
    { ...pr, base: { ref: 'wip' } },
    { ...pr, head: { ...pr.head, repo: { full_name: 'fork/target' } } },
  ]
  const api = (p) => (p.includes('/pulls?') ? open : r.api(p))
  assert.equal((await projectState(api, dest, src)).state, 'setup')
  open.push(pr)
  assert.equal((await projectState(api, dest, src)).url, pr.html_url)
  assert.equal(r.writes.length, 0)
})

test('プロジェクトは確認だけでは動かない。Orcaでの依頼ごとに初回・更新のPRを作成する', async () => {
  const { manager } = await import('../src/manager.mjs')
  const { mkdtemp, realpath, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'project-bots-')))
  try {
    const state = savedSettings(),
      r = repository()
    const storage = { get: async (k) => state.get(k), set: async (k, v) => state.set(k, v) }
    const reads = []
    const api = async (path, data) => {
      reads.push(path)
      return r.api(path, data)
    }
    execFileSync('git', ['init', '-q', root])
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/' + dest])
    const projectId = 'orca-project'
    const listProjects = async () => ({
      projects: [{ id: projectId, name: 'Game', path: root, hostId: 'local', kind: 'git' }],
    })
    const app = manager(storage, { api, root, listProjects, sender: projectRecipient(api) })
    await app.act({ revision: 0, source: src, action: 'github', value: true })
    await app.act({ revision: 1, source: src, action: 'selectProject', projectId, target: dest, value: true })
    const change = async (action) => {
      const { revision, sources } = await app.snapshot(true)
      return app.act({ revision, action, source: src, target: dest, projectId, version: sources[0].version })
    }
    const added = (await app.snapshot()).projects[0]
    assert.equal(added.state, 'setup')
    assert.equal(added.warning, undefined)
    assert.equal(r.writes.length, 0)
    await change('requestSetup')
    assert.equal((await app.snapshot()).projects[0].state, 'pending')
    r.merge()
    assert.equal((await app.snapshot(true)).projects[0].state, 'ready')
    r.change(6)
    assert.equal((await app.snapshot(true)).projects[0].state, 'update')
    await change('requestUpdate')
    assert.equal(r.writes.filter((w) => w.tail === 'pulls').length, 2)
    assert.ok(!r.patch.some((f) => f.path.startsWith('.github/workflows/')))
    assert.ok(!reads.some((p) => p.includes('/actions/')))
    await app.act({
      revision: (await app.snapshot()).revision,
      source: src,
      action: 'selectProject',
      projectId,
      target: dest,
      value: false,
    })
    assert.equal((await app.snapshot()).projects.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
