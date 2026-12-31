import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { manager } from '../src/manager.mjs'
import { requestSender } from '../src/requests.mjs'
import { configured, raw, repository, src, dest } from './fixture.mjs'

const id = '10000000-0000-0000-0000-000000000001'
const chat = '20000000-0000-0000-0000-000000000002'
const other = 'studio/writing'
const project = { id: 'game', name: 'Game', target: dest }

// Read the same package links and visible choices that the bot receives.
function readSelection(text) {
  assert.doesNotMatch(text, /fulfil|--stdin|HELPER_DIR|照合データ|専用ツール|[{}]/)
  const links = [
    ...text.matchAll(
      /(?:(Update|New) )?\[([^\]]+)\]\(https:\/\/github\.com\/\2\/tree\/([a-f0-9]{40})\/skills\)/gm,
    ),
  ]
  assert.ok(links.length > 0)
  return {
    text,
    action: text.includes('install ') ? 'install' : 'update',
    packages: links.map(([, action, source, head]) => ({
      source,
      head,
      ...(action === 'Update' ? { update: true } : {}),
    })),
  }
}

async function example(t, asProject = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'selection-test-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'selected')
  await mkdir(cwd)
  const repo = repository()
  repo.addSource(other, { 'skills/writing/SKILL.md': 'writing' })
  const scope = asProject ? { kind: 'project', id: project.id } : { kind: 'bot', id }
  if (asProject) {
    execFileSync('git', ['-C', cwd, 'init', '-q'])
    execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', 'https://github.com/' + dest])
  } else await writeFile(join(cwd, 'bot.json'), JSON.stringify({ id, name: 'demo' }))
  const listProjects = async () => ({ projects: [{ ...project, hostId: 'local', path: cwd, kind: 'git' }] })
  let data = configured(),
    now = 2000
  const messages = [],
    saves = []
  const mode = { lost: false, paused: false }
  const observations = new Map()
  const storage = {
    get: async (key) => structuredClone(key === 'packages.config.v1' ? data : observations.get(key)),
    set: async (key, value) => {
      if (key !== 'packages.config.v1') return observations.set(key, structuredClone(value))
      data = structuredClone(value)
      saves.push(data)
    },
  }
  function take(text) {
    const item = readSelection(text)
    if (asProject) {
      assert.ok(text.includes('`' + dest + '`'))
      assert.doesNotMatch(text, /Actions|\.github|ワークフロー/)
      item.action = item.action === 'install' ? 'setup' : 'updateProject'
    }
    for (const p of item.packages) {
      const config = data.sources.find((s) => s.name === p.source)
      const slot = asProject ? 'project:' + dest : 'bot:' + id
      assert.equal(config.requests[slot].uncertain, true)
      const state = p.update || item.action === 'updateProject' ? 'update' : item.action
      assert.equal(config.requests[slot].state, state)
    }
    messages.push(item)
    if (mode.lost) throw Error('receipt lost')
  }
  const sender = requestSender(
    'mock-orca',
    async (params) => {
      assert.equal(params.projectId, project.id)
      take(params.prompt)
      return { workspaceId: 'workspace', terminalId: 'agent' }
    },
    async (_, args) => {
      const action = args.slice(0, 2).join(' ')
      if (action === 'agent send') take(args[args.indexOf('--text') + 1])
      const response = {
        'agent installed': { agents: [{ id: 'codex', default: true }] },
        'bot list': { bots: [{ id, paused: mode.paused }] },
        'bot chats': { chats: [{ id: chat, home: true, homeOf: 'owner', closed: false }] },
        'agent show': { kind: 'chat', orcaSessionId: chat },
        'agent send': { status: 'accepted', receipt: { requestId: 'r', delivery: 'admitted_submitted' } },
      }
      assert.ok(response[action])
      return JSON.stringify({ ok: true, result: response[action] })
    },
  )
  const options = { api: repo.api, root, clock: () => ++now, listProjects, sender }
  const app = manager(storage, options)
  const snapshot = () => app.snapshot(true, async () => scope)
  const act = (action, source, fields) =>
    app.act({ action, source, revision: data?.revision || 0, ...fields })
  await act('add', other)
  if (asProject)
    for (const source of [src, other]) {
      await act('github', source, { value: true })
      await act('selectProject', source, { value: true, projectId: project.id, target: dest })
    }
  function request(s, indices = [0, 1]) {
    const picks = indices.map((i) => {
      const { name: source, version, head: to } = s.sources[i]
      if (asProject) {
        const p = s.projects.find((x) => x.source === source)
        return {
          source,
          version,
          to,
          private: p.private,
          projectState: p.state,
          from: p.from,
        }
      }
      const { from, state } = s.rows.find((x) => x.source === source)
      return { source, version, to, state, from }
    })
    const [first, ...additional] = picks
    const destInfo = asProject
      ? {
          action: first.projectState === 'update' ? 'requestUpdate' : 'requestSetup',
          target: dest,
          projectId: project.id,
        }
      : { action: 'requestBot', bot: id }
    return { ...destInfo, revision: s.revision, ...first, additional }
  }
  saves.length = 0
  return {
    cwd,
    repo,
    app,
    snapshot,
    request,
    messages,
    saves,
    mode,
    act,
    restart: () => manager(storage, options),
    apply: async (m) => {
      if (asProject) {
        // Simulate an ordinary agent in an Orca worktree, without a helper or lock.
        const results = []
        for (const { source, head, update } of m.packages) {
          assert.equal(head, (await repo.api('repos/' + source + '/commits/HEAD')).sha)
          const link = 'https://github.com/' + source + '/tree/' + head + '/skills'
          assert.ok(m.text.includes(link))
          const files = source === src ? repo.source : raw({ 'skills/writing/SKILL.md': 'writing' })
          const tree = ['.agents/', '.claude/'].flatMap((root) =>
            files.map((file) => ({ ...file, path: root + file.path })),
          )
          await repo.api('repos/' + dest + '/git/trees', { tree })
          await repo.api('repos/' + dest + '/pulls', {
            head: 'worktree/' + source,
            title: source + (update || m.action === 'updateProject' ? ' を更新' : ' を導入'),
            body: '配布元 [' + source + '](' + link + ')',
          })
          results.push({ state: 'pending' })
        }
        return results
      }
      // Simulate a bot copying the linked folders. No installer, lock file,
      // acknowledgement, or plugin callback is involved.
      for (const { source, head } of m.packages) {
        assert.equal(head, (await repo.api('repos/' + source + '/commits/HEAD')).sha)
        const files = source === src ? repo.source : raw({ 'skills/writing/SKILL.md': 'writing' })
        for (const file of files) {
          const out = join(cwd, file.path)
          await mkdir(dirname(out), { recursive: true })
          await writeFile(out, file.bytes)
        }
      }
      await assert.rejects(readFile(join(cwd, '.orca-agent-package-manager')), { code: 'ENOENT' })
    },
  }
}

async function withUpdate(t, asProject) {
  const f = await example(t, asProject)
  await f.app.act(f.request(await f.snapshot(), [0]))
  await f.apply(f.messages[0])
  if (asProject) f.repo.merge()
  f.repo.change(2)
  f.messages.length = 0
  f.saves.length = 0
  return f
}
function deferSecond({ additional, ...first }) {
  return { ...first, deferred: additional }
}

for (const asProject of [false, true]) {
  const kind = asProject ? 'プロジェクト' : 'bot'
  const defer = asProject ? 'deferProject' : 'deferBot'
  const optedOut = (snapshot) =>
    asProject
      ? snapshot.sources[1].excludedProjects.some((p) => p.id === project.id && p.declined)
      : snapshot.sources[1].excludedBots.includes(id)
  const skipped = (snapshot) =>
    asProject
      ? !!snapshot.projects.find((p) => p.source === src)?.skipped
      : snapshot.rows[0].state === 'skipped'

  test(kind + 'でスキルが増えてもリポジトリ単位で見送り、次の版はまとめて更新する', async (t) => {
    const f = await example(t, asProject)
    if (asProject) {
      f.repo.target.push(...raw({ '.agents/skills/first/SKILL.md': 'one' }))
    } else {
      const first = join(f.cwd, 'skills/first')
      await mkdir(first, { recursive: true })
      await writeFile(join(first, 'SKILL.md'), 'one')
    }
    const release = { 'skills/first/SKILL.md': 'one', 'skills/second/SKILL.md': 'two' }
    f.repo.change(2, release)
    const before = f.request(await f.snapshot(), [0])
    assert.equal(asProject ? before.projectState : before.state, 'update')
    await f.app.act({ ...before, action: defer })
    assert.ok(skipped(await f.snapshot()))
    assert.equal(f.messages.length, 0)
    f.repo.change(3, { ...release, 'skills/third/SKILL.md': 'three' })
    const next = await f.snapshot()
    assert.equal(skipped(next), false)
    await f.app.act(f.request(next, [0]))
    assert.equal(f.messages[0].action, asProject ? 'updateProject' : 'update')
    assert.deepEqual(
      f.messages[0].packages.map((p) => p.source),
      [src],
    )
  })

  test(kind + 'で更新だけを依頼し、新規の通知は初回の保存から停止する', async (t) => {
    const f = await withUpdate(t, asProject)
    const before = await f.snapshot()
    const input = deferSecond(f.request(before))
    await f.app.act(input)
    assert.equal(f.messages.length, 1)
    assert.equal(f.messages[0].action, asProject ? 'updateProject' : 'update')
    assert.deepEqual(
      f.messages[0].packages.map((p) => p.source),
      [src],
    )
    assert.equal(f.saves.length, 2)
    assert.ok(f.saves.every(optedOut))
    assert.ok(f.saves.every((c) => !c.sources[1].requests))
    const after = await f.snapshot()
    assert.equal(after.revision, before.revision + 1)
    assert.ok(optedOut(after))
    await assert.rejects(f.app.act(input), /設定が変わり/)
    assert.equal(f.messages.length, 1)
    f.repo.addSource(other, { 'skills/writing/SKILL.md': 'next' })
    const newer = await f.snapshot()
    assert.ok(optedOut(newer))
    if (asProject) await f.act('restoreProject', other, { target: dest, projectId: project.id })
    else await f.act('toggle', other, { bot: id, value: true })
    assert.equal(optedOut(await f.snapshot()), false)
    assert.equal(f.messages.length, 1)
  })

  test(kind + 'で新規だけ依頼し、更新はその版だけを見送る', async (t) => {
    const f = await withUpdate(t, asProject)
    const input = deferSecond(f.request(await f.snapshot(), [1, 0]))
    await f.app.act(input)
    assert.deepEqual(
      f.messages.map((m) => m.packages.map((p) => p.source)),
      [[other]],
    )
    assert.equal(f.messages[0].action, asProject ? 'setup' : 'install')
    assert.ok(skipped(await f.snapshot()))
    f.repo.change(3)
    assert.equal(skipped(await f.snapshot()), false)
    assert.equal(f.messages.length, 1)
  })

  test(kind + 'で全件を見送ると1回の保存だけで確定し、通知を個別に戻せる', async (t) => {
    const f = await withUpdate(t, asProject)
    const before = await f.snapshot()
    const input = { ...f.request(before, [1, 0]), action: defer }
    const writes = f.repo.writes.length
    f.mode.paused = true
    assert.match(await f.app.act(input), /見送り/)
    assert.equal(f.saves.length, 1)
    const after = await f.snapshot()
    assert.ok(skipped(after))
    assert.ok(optedOut(after))
    assert.equal(after.revision, before.revision + 1)
    assert.ok(!after.sources[1].includedBots.length)
    const version = before.sources[0].version
    if (asProject) await f.act('resumeProject', src, { target: dest, projectId: project.id, version })
    else await f.act('resume', src, { bot: id, version })
    const restored = await f.snapshot()
    assert.equal(skipped(restored), false)
    assert.ok(optedOut(restored))
    assert.deepEqual(f.messages, [])
    assert.equal(f.repo.writes.length, writes)
  })

  test(kind + 'の見送り候補が古い、重複、別の宛先の場合は保存も送信もしない', async (t) => {
    const f = await withUpdate(t, asProject)
    const input = deferSecond(f.request(await f.snapshot(), [1, 0]))
    for (const change of [
      { version: 'old' },
      { source: other },
      { bot: 'different' },
      { projectId: 'elsewhere' },
      { action: 'requestBot' },
      { deferred: [] },
      { retryAt: 0 },
      asProject ? { projectState: 'setup' } : { state: 'install' },
    ]) {
      await assert.rejects(f.app.act({ ...input, deferred: [{ ...input.deferred[0], ...change }] }))
    }
    await assert.rejects(f.app.act({ ...input, retryAt: 1 }), /選択/)
    await assert.rejects(f.app.act({ ...input, action: defer }), /選択/)
    f.repo.change(3)
    await assert.rejects(f.app.act(input), /新しい版/)
    assert.deepEqual(f.messages, [])
    assert.deepEqual(f.saves, [])
  })
}

test('保存中の作業場所切り替えでは見送りと受付を一緒に元に戻す', async (t) => {
  for (const all of [true, false]) {
    const f = await example(t)
    const input = f.request(await f.snapshot())
    const change = all ? { ...input, action: 'deferBot' } : deferSecond(input)
    let calls = 0
    await assert.rejects(
      f.app.act(change, undefined, () => {
        if (++calls === 2) throw Error('moved')
      }),
      /moved/,
    )
    const after = await f.snapshot()
    assert.ok(after.rows.every((row) => !row.request && row.state === 'install'))
    assert.ok(after.sources.every((s) => !s.excludedBots.length && !s.includedBots.length))
    assert.deepEqual(f.messages, [])
  }
})

test('準備失敗なら見送りも保存せず、送信後の応答消失なら明示した見送りと受付を保持する', async (t) => {
  const f = await example(t)
  const input = deferSecond(f.request(await f.snapshot()))
  f.mode.paused = true
  await assert.rejects(f.app.act(input), /一時停止/)
  assert.deepEqual(f.saves, [])
  f.mode.paused = false
  f.mode.lost = true
  await assert.rejects(f.app.act(input), /届いた可能性/)
  const after = await f.snapshot()
  assert.equal(after.rows[0].request.uncertain, true)
  assert.equal(after.rows[1].state, 'off')
  assert.equal(after.rows[1].request, undefined)
  await assert.rejects(f.app.act(input), /設定が変わり/)
  assert.equal(f.messages.length, 1)
})

test('botは2件でも1通。送る前に両方の受付を保存し、受信後に初めて反映する', async (t) => {
  const f = await example(t)
  const before = await f.snapshot()
  const req = f.request(before)
  await f.app.act(req)
  assert.equal(f.messages.length, 1)
  assert.deepEqual(
    f.messages[0].packages.map((p) => p.source),
    [src, other],
  )
  assert.equal(f.saves.length, 2)
  assert.doesNotMatch(f.messages[0].text, /`example`|`writing`/)
  assert.match(f.messages[0].text, /install all skills and accompanying files/)
  const sent = await f.snapshot()
  assert.ok(sent.rows.every((r) => r.state === 'install' && r.request && !r.request.uncertain))
  assert.ok(sent.sources.every((s) => s.includedBots.includes(id)))
  const file = join(f.cwd, 'skills/writing/SKILL.md')
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  await assert.rejects(f.app.act(req), /設定が変わり/)
  await assert.rejects(f.restart().act(f.request(sent)), /依頼済み/)
  assert.equal(f.messages.length, 1)
  await f.apply(f.messages[0])
  assert.equal(await readFile(file, 'utf8'), 'writing')
  assert.ok((await f.snapshot()).rows.every((r) => r.state === 'current' && !r.request))
  await assert.rejects(f.app.act({ ...f.request(sent, [0]), retryAt: sent.rows[0].request.at }), /状態/)
  assert.equal(f.messages.length, 1)
})

test('新規と更新を選ぶ順序によらず1通でbotに反映し、再依頼では元の1件だけを送る', async (t) => {
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    const f = await example(t)
    await f.app.act(f.request(await f.snapshot(), [0]))
    await f.apply(f.messages[0])
    f.repo.change(2)
    const before = await f.snapshot()
    const input = f.request(before, order)
    assert.deepEqual(
      before.rows.map((r) => r.state),
      ['update', 'install'],
    )
    await f.app.act(input)
    assert.equal(f.messages.length, 2)
    const message = f.messages[1]
    assert.equal(message.action, 'install')
    assert.deepEqual(
      message.packages.map((p) => p.source),
      order.map((i) => [src, other][i]),
    )
    assert.equal(message.packages.find((p) => p.source === src).update, true)
    assert.equal(message.packages.find((p) => p.source === other).update, undefined)
    const sent = await f.snapshot()
    assert.deepEqual(
      sent.rows.map((r) => r.request.state),
      ['update', 'install'],
    )
    await f.app.act({ ...f.request(sent, [0]), retryAt: sent.rows[0].request.at })
    assert.equal(f.messages[2].action, 'update')
    assert.deepEqual(
      f.messages[2].packages.map((p) => p.source),
      [src],
    )
    await f.apply(message)
    assert.equal(await readFile(join(f.cwd, 'skills/example/SKILL.md'), 'utf8'), 'version 2')
    assert.equal(await readFile(join(f.cwd, 'skills/writing/SKILL.md'), 'utf8'), 'writing')
    assert.ok((await f.snapshot()).rows.every((r) => r.state === 'current' && !r.request))
  }
})

test('プロジェクトは新規と更新のどちらが先頭でもagentは1体、操作は配布元ごとに照合する', async (t) => {
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    const f = await example(t, true)
    await f.app.act(f.request(await f.snapshot(), [0]))
    await f.apply(f.messages[0])
    f.repo.merge()
    f.repo.change(2)
    const before = await f.snapshot()
    const req = f.request(before, order)
    const stale = structuredClone(req)
    const update = [stale, ...stale.additional].find((item) => item.projectState === 'update')
    assert.equal(update.from, f.messages[0].packages[0].head)
    update.from = 'e'.repeat(40)
    await assert.rejects(f.app.act(stale), /状態/)
    const opposite = req.action === 'requestUpdate' ? 'requestSetup' : 'requestUpdate'
    await assert.rejects(f.app.act({ ...req, action: opposite }), /状態/)
    await assert.rejects(
      f.app.act({ ...req, additional: [{ ...req.additional[0], projectState: req.projectState }] }),
      /状態/,
    )
    assert.equal(f.messages.length, 1)
    await f.app.act(req)
    assert.equal(f.messages.length, 2)
    const message = f.messages[1]
    assert.equal(message.action, 'setup')
    assert.equal(message.packages.find((p) => p.source === src).update, true)
    assert.equal(message.packages.find((p) => p.source === other).update, undefined)
    const sent = await f.snapshot()
    assert.ok(sent.projects.every((p) => p.request.state === p.state))
    assert.deepEqual(
      (await f.apply(message)).map((r) => r.state),
      ['pending', 'pending'],
    )
    assert.ok((await f.snapshot()).projects.every((p) => p.state === 'pending' && !p.request))
    const prs = f.repo.writes.filter((w) => w.tail === 'pulls').slice(1)
    assert.equal(prs.length, 2)
    assert.ok(prs.some((p) => p.body.title.startsWith(src + ' を更新')))
    assert.ok(prs.some((p) => p.body.title.startsWith(other + ' を導入')))
  }
})

test('スキップした更新が新規と一緒に古い画面から送られても送信しない', async (t) => {
  for (const project of [false, true]) {
    const f = await example(t, project)
    await f.app.act(f.request(await f.snapshot(), [0]))
    await f.apply(f.messages[0])
    if (project) f.repo.merge()
    f.repo.change(2)
    const before = await f.snapshot()
    const req = f.request(before, [1, 0])
    const skip = f.request(before, [0])
    await f.app.act({ ...skip, action: project ? 'skipProject' : 'skip' })
    const current = await f.snapshot()
    await assert.rejects(f.app.act({ ...req, revision: current.revision }), /スキップ|再確認/)
    assert.equal(f.messages.length, 1)
    await f.app.act(f.request(current, [1]))
    assert.deepEqual(
      f.messages[1].packages.map((p) => p.source),
      [other],
    )
  }
})
test('直前の変更、スキル名の競合、別の宛先、重複、作業場所の切替は全件送信前に止める', async (t) => {
  const f = await example(t)
  const req = f.request(await f.snapshot())
  for (const change of [
    { source: src },
    { version: 'stale' },
    { to: 'stale' },
    { bot: 'other' },
    { action: 'update' },
    { state: 'update' },
    { retryAt: 1 },
    { source: 'other/missing' },
  ]) {
    await assert.rejects(f.app.act({ ...req, additional: [{ ...req.additional[0], ...change }] }))
  }
  await assert.rejects(
    f.app.act(req, undefined, () => {
      throw Error('changed')
    }),
    /changed/,
  )
  f.repo.addSource(other, { 'skills/EXAMPLE/SKILL.md': 'collision' })
  await assert.rejects(f.app.act(f.request(await f.snapshot())), /同名/)
  assert.deepEqual(f.saves, [])
  assert.deepEqual(f.messages, [])
  assert.deepEqual(f.repo.writes, [])
})

test('送信結果が不明でも自動再送しない。明示した1件だけ再依頼し、失敗や古いボタンは記録を保持', async (t) => {
  const f = await example(t)
  f.mode.lost = true
  await assert.rejects(f.app.act(f.request(await f.snapshot())), /届いた可能性/)
  const uncertain = await f.snapshot()
  assert.ok(uncertain.rows.every((r) => r.request.uncertain))
  const prior = uncertain.rows[1].request
  const retry = { ...f.request(uncertain, [1]), retryAt: prior.at }
  f.mode.lost = false
  f.mode.paused = true
  await assert.rejects(f.restart().act(retry), /一時停止/)
  assert.deepEqual((await f.snapshot()).rows[1].request, prior)
  f.mode.paused = false
  await assert.rejects(f.app.act({ ...retry, retryAt: prior.at - 1 }), /状態が変わり/)
  await assert.rejects(f.app.act({ ...f.request(uncertain), retryAt: prior.at }), /選択/)
  assert.equal(f.messages.length, 1)
  assert.equal(await f.app.act(retry), '再依頼しました。')
  assert.equal(f.messages.length, 2)
  assert.deepEqual(
    f.messages[1].packages.map((p) => p.source),
    [other],
  )
  const result = await f.snapshot()
  assert.equal(result.rows[0].request.uncertain, true)
  assert.equal(result.rows[1].request.uncertain, false)
  await assert.rejects(f.app.act(retry), /設定が変わり/)
  await assert.rejects(f.app.act({ ...retry, revision: result.revision }), /状態が変わり/)
  assert.equal(f.messages.length, 2)
})

test('プロジェクトは2件でagentを1体だけ起動。再依頼は指定の1件、PR作成後の古い操作は拒否', async (t) => {
  const f = await example(t, true)
  const req = f.request(await f.snapshot())
  await assert.rejects(f.app.act({ ...req, additional: [{ ...req.additional[0], installed: true }] }), /状態/)
  await assert.rejects(f.app.act({ ...req, additional: [{ ...req.additional[0], private: false }] }), /状態/)
  assert.equal(f.messages.length, 0)
  await f.app.act(req)
  assert.equal(f.messages.length, 1)
  const sent = await f.snapshot()
  assert.equal(sent.projects.length, 2)
  assert.ok(sent.projects.every((p) => p.request.projectId === project.id))
  const first = sent.projects.find((p) => p.source === src)
  const retry = { ...f.request(sent, [0]), retryAt: first.request.at }
  await f.app.act(retry)
  assert.equal(f.messages.length, 2)
  assert.deepEqual(
    f.messages[1].packages.map((p) => p.source),
    [src],
  )
  const latest = await f.snapshot()
  const now = latest.projects.find((p) => p.source === src)
  await f.apply(f.messages[0])
  await assert.rejects(f.app.act({ ...f.request(latest, [0]), retryAt: now.request.at }), /状態/)
  assert.equal(f.messages.length, 2)
  assert.equal(f.repo.writes.filter((w) => w.tail === 'pulls').length, 2)
  assert.ok((await f.snapshot()).projects.every((p) => p.state === 'pending' && !p.request))
})

test('受付記録の保存中に作業場所が変わったら再依頼を送らず以前の記録を維持する', async (t) => {
  const f = await example(t)
  await f.app.act(f.request(await f.snapshot()))
  const sent = await f.snapshot()
  const req = { ...f.request(sent, [0]), retryAt: sent.rows[0].request.at }
  let checks = 0
  await assert.rejects(
    f.app.act(req, undefined, async () => {
      if (++checks === 2) throw Error('workspace changed')
    }),
    /workspace changed/,
  )
  assert.equal(f.messages.length, 1)
  const after = await f.snapshot()
  assert.deepEqual(
    after.rows.map((r) => r.request),
    sent.rows.map((r) => r.request),
  )
  assert.deepEqual(
    after.sources.map((s) => s.includedBots),
    sent.sources.map((s) => s.includedBots),
  )
})
test('別端末で導入が進み更新扱いになっても同じ版は二重に依頼しない', async (t) => {
  const f = await example(t)
  const host = '30000000-0000-0000-0000-000000000003'
  const paired = 'paired:' + host + ':' + id
  let state = 'install'
  const data = new Map([['packages.config.v1', configured()]])
  const app = manager(
    {
      get: async (key) => data.get(key),
      set: async (key, value) => data.set(key, value),
    },
    {
      api: f.repo.api,
      root: f.cwd,
      remote: {
        roster: async () => ({ localIds: [], paired: [{ id: paired, name: 'test', paired: true }] }),
        observations: async () => () => (state === 'remote' ? undefined : { state, proof: 'a'.repeat(24) }),
      },
      sender: { bot: async () => async () => 'sent' },
    },
  )
  const view = () => app.snapshot(true, async () => ({ kind: 'bot', id: paired }))
  const first = await view()
  await app.act({ ...first.rows[0], revision: first.revision, action: 'requestBot' })
  state = 'remote'
  const prior = (await view()).rows[0].request
  assert.equal(prior.state, 'install')
  state = 'update'
  const waiting = await view()
  assert.equal(waiting.rows[0].state, 'update')
  assert.equal(waiting.rows[0].request.at, prior.at)
  await assert.rejects(
    app.act({ ...waiting.rows[0], revision: waiting.revision, action: 'requestBot' }),
    /依頼済み/,
  )
  state = 'current'
  assert.equal((await view()).rows[0].request, undefined)
})
