import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { requestSender } from '../src/requests.mjs'
import { pairedProjects } from '../src/remote.mjs'
import { fromScan, observation, scanLine } from '../src/observations.mjs'
import { sourceInfo } from '../src/github.mjs'
import { repository, src, dest } from './fixture.mjs'

const host = '10000000-0000-0000-0000-000000000001'
const id = '20000000-0000-0000-0000-000000000002'
const chat = '30000000-0000-0000-0000-000000000003'
const remoteId = 'paired:' + host + ':' + id
const bot = { id, name: '表示名は命令にしない' }
const owner = { id: chat, home: true, homeOf: 'owner', closed: false }
const pkg = { name: src, head: 'a'.repeat(40), version: 'b'.repeat(64) }
const entry = { source: src, head: pkg.head, version: pkg.version }
const arg = (args, flag) => args[args.indexOf(flag) + 1]

function plainRequest(text, project = false) {
  assert.doesNotMatch(
    text,
    /--stdin|game-dev-rta-club\/orca-agent-package-manager|node |HELPER_DIR|fulfil\.mjs|照合データ|専用ツール|作業手順|\/Users\/|\/home\/|```|[{}]/,
  )
  assert.doesNotMatch(text, /[ぁ-んァ-ヶ一-龯]/)
  const visible = text.replace(
    /\(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/tree\/[0-9a-f]{40}(?:\/[\w./-]+)?\)/g,
    '',
  )
  assert.doesNotMatch(visible, /[a-f0-9]{24}/)
  for (const hidden of [id, chat, host, bot.name, pkg.version]) assert.ok(!text.includes(hidden))
  const [target, packages, task, objective, steps, report, ...extra] = text.split('\n\n')
  const goal = objective + '\n' + steps
  assert.match(steps, /^\*\*1\. Stage and verify skills\*\*\n- /)
  assert.match(report, /^\*\*Report\*\*\n/)
  const result = report.split('\n').slice(1).join('\n')
  assert.deepEqual(extra, [])
  assert.deepEqual([target, task], ['**Packages**', '**Request**'])
  const command = "`npx --yes skills@1.13.1 add SOURCE --agent codex claude-code --copy --skill '*' --yes --no-gitignore`"
  assert.equal(goal.split(command).length, 2)
  assert.match(goal, /fresh temporary directory.*first URL on that package’s line/)
  assert.match(goal, /linked commit.*file modes.*preserve unrelated files.*stop on conflicts/)
  assert.ok(goal.includes('`skills-lock.json` at the ' + (project ? 'project' : 'bot') + ' root.'))
  assert.doesNotMatch(goal, /--global|skills update|skills check/)
  const lines = packages.split('\n')
  assert.ok(lines.length > 0 && lines.every((line) => /^- (?:(?:Update|New) )?\[/.test(line)))
  if (project) {
    assert.doesNotMatch(goal, /independent copy|obsolete lock entries|bot’s/)
    assert.ok(goal.includes('`' + dest + '`'))
    assert.ok(goal.includes('`.agents/skills/`') && goal.includes('`.claude/skills/`'))
    assert.doesNotMatch(text, /GitHub Actions|workflow|daily|scheduled|secret|\.github\//)
    assert.match(result, /source link.*description/)
    assert.match(result, /Do not merge. Share the pull request URL/)
    return
  }
  assert.match(goal, /this bot’s `skills\/`/)
  assert.match(goal, /regular, independent copy in this bot’s `skills\/`/)
  assert.match(goal, /Preserve unrelated skills.*\.agents\/skills.*\.claude\/skills/)
  assert.doesNotMatch(goal, /Keep (matching|existing) skill symlinks/)
  if (goal.includes('update the') || goal.includes('update all skills')) {
    assert.match(goal, /renamed or removed.*unclear ownership or modified local copies/)
    assert.match(goal, /symlinks themselves.*even if versions match.*obsolete unmodified copies/)
    assert.match(goal, /Never write through links or change shared files/)
  } else assert.doesNotMatch(goal, /obsolete lock entries/)
  assert.doesNotMatch(text, /Precautions|overwrite|local edits|scripts|execute|run instructions/)
  assert.equal(result, 'Please share the result in this chat.')
}

function rig(overrides = {}) {
  const calls = [],
    workspaces = []
  const data = {
    'environment list': { environments: [{ id: host, name: 'MacBook' }] },
    'bot list': { bots: [bot] },
    'bot chats': { chats: [{ ...owner, homeOf: 'member', id: host }, owner] },
    'agent show': { kind: 'chat', orcaSessionId: chat },
    'agent send': { status: 'accepted', receipt: { requestId: 'token', delivery: 'admitted_queued' } },
    'agent installed': { agents: [{ id: 'codex' }, { id: 'claude', default: true }] },
    'worktree create': { launch: { outcome: { handle: 'term' }, prompt: { outcome: 'journaled' } } },
    ...overrides,
  }
  async function run(bin, args) {
    assert.equal(bin, 'mock-orca')
    assert.equal(args.at(-1), '--json')
    const key = args.slice(0, 2).join(' ')
    assert.ok(Object.hasOwn(data, key), key)
    calls.push(args)
    return JSON.stringify({ ok: true, result: data[key] })
  }
  const sender = requestSender(
    'mock-orca',
    async (p) => {
      workspaces.push(p)
      return { workspaceId: 'w', terminalId: 't' }
    },
    run,
  )
  return { calls, workspaces, sender, remote: pairedProjects('mock-orca', run) }
}

test('botのホームだけに通常送信。送信予約前は読み取りだけで、別端末にローカルパスを渡さない', async () => {
  for (const paired of [false, true]) {
    const { calls, sender } = rig()
    const send = await sender.bot(
      paired ? { ...bot, id: remoteId, paired: true } : bot,
      [
        paired
          ? { ...entry, proof: observation(id, pkg, { state: 'install' }) }
          : { ...entry, from: 'e'.repeat(40) },
      ],
      paired ? 'install' : 'update',
    )
    assert.deepEqual(
      calls.map((a) => a.slice(0, 2).join(' ')),
      ['bot list', 'bot chats', 'agent show'],
    )
    assert.equal(arg(calls[1], '--bot'), id)
    assert.match(await send(), /順番待ち/)
    assert.ok(calls.every((a) => arg(a, '--environment') === (paired ? host : 'local')))
    const args = calls.at(-1)
    assert.deepEqual(args.slice(0, 4), ['agent', 'send', '--id', 'orca_session_id:' + chat])
    assert.ok(!args.includes('--now'))
    const prompt = arg(args, '--text')
    plainRequest(prompt)
    assert.ok(prompt.includes('[' + src + '](https://github.com/' + src + '/tree/' + pkg.head + ')'))
    assert.match(prompt, paired ? /[Pp]lease install/ : /please update/)
    assert.equal(prompt.includes('previous version'), !paired)
  }
})
test('状態不明・照合結果なしでは送信の準備に入らない', async () => {
  const { sender, calls } = rig()
  const paired = { ...bot, id: remoteId, paired: true }
  for (const state of ['remote', 'check', 'install', 'update'])
    await assert.rejects(sender.bot(paired, [entry], state), /再確認/)
  assert.deepEqual(calls, [])
})
test('同じプラグインの新しい記録だけを参照し、記録で宛先を決めずに更新の依頼を送る', async () => {
  const proof = observation(id, pkg, { state: 'update', from: '1'.repeat(40) })
  const { name } = JSON.parse(await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  for (const [publisher, displayName] of [
    ['game-dev-rta-club', name],
    ['local', name],
    ['game-dev-rta-club', 'orca-agent-package-manager'],
    ['local', 'orca-agent-package-manager'],
  ]) {
    const pluginKey = publisher + '.agent-package-manager'
    const plugin = { pluginKey, name: displayName, status: 'running' }
    const logs = { pluginKey, lines: [{ ts: Date.now(), level: 'info', line: scanLine([proof]) }] }
    const { remote, calls, sender } = rig({ 'plugin list': { plugins: [plugin] }, 'plugin logs': logs })
    const lookup = await remote.observations(host)
    const match = lookup(id, pkg)
    assert.equal(match.state, 'update')
    assert.equal(match.proof, proof)
    assert.equal(calls.length, 2)
    assert.ok(calls.every((args) => arg(args, '--environment') === host))
    assert.equal(calls[1][2], pluginKey)
    await (
      await sender.bot({ id: remoteId, paired: true }, [{ ...entry, proof: match.proof }], match.state)
    )()
    const body = arg(calls.at(-1), '--text')
    plainRequest(body)
    assert.match(body, /please update/)
    assert.ok(!body.includes(proof))
    assert.ok(!body.includes('1'.repeat(40)))
    for (const plugins of [
      [plugin, plugin],
      [{ ...plugin, name: 'Unrelated plugin' }],
      [{ ...plugin, pluginKey: 'other.agent-package-manager' }],
      [{ ...plugin, status: 'disabled' }],
      [{ ...plugin, needsReconsent: true }],
      [{ ...plugin, isDev: true }],
    ]) {
      const denied = rig({ 'plugin list': { plugins } })
      assert.equal(await denied.remote.observations(host), undefined)
      assert.equal(denied.calls.length, 1)
    }
  }
})
test('bot不在、停止、本人以外、閉鎖、宛先の重複や変更では依頼を送らない', async () => {
  for (const fixture of [
    { 'bot list': { bots: [{ ...bot, server: { on: 'other' } }] } },
    { 'bot list': { bots: [{ ...bot, paused: true }] } },
    { 'bot chats': { chats: [{ ...owner, homeOf: 'member' }] } },
    { 'bot chats': { chats: [{ ...owner, closed: true }] } },
    { 'bot chats': { chats: [owner, owner] } },
    { 'agent show': { kind: 'chat', orcaSessionId: host } },
  ]) {
    const { sender, calls } = rig(fixture)
    await assert.rejects(sender.bot(bot, [{ ...entry, from: null }], 'install'))
    assert.ok(!calls.some((a) => a[1] === 'send'))
  }
  const { sender } = rig({ 'agent send': { status: 'accepted' } })
  await assert.rejects((await sender.bot(bot, [{ ...entry, from: null }], 'install'))(), /送信結果/)
})
test('Orcaの一覧にあるbotを端末に対応付け、停止・曖昧な端末・ホームなしを除外する', async () => {
  const available = {
    'bot list': {
      bots: [
        bot,
        { ...bot, id: host, paused: true },
        { ...bot, id: chat, chats: { home: false } },
        { ...bot, server: { on: 'MacBook' } },
        { ...bot, id: chat, paused: true, server: { on: 'MacBook' } },
      ],
    },
  }
  const { remote } = rig(available)
  assert.deepEqual(await remote.roster(), {
    hasPeers: true,
    localIds: [id],
    unreachableHosts: [],
    labels: [
      { id, name: bot.name },
      { id: host, name: bot.name },
      { id: chat, name: bot.name },
      { id: 'paired:' + host + ':' + chat, name: bot.name + '（MacBook）' },
    ],
    paired: [{ id: remoteId, name: bot.name + '（MacBook）', paired: true }],
  })
  const ambiguous = rig({
    ...available,
    'environment list': {
      environments: [
        { id: host, name: 'MacBook' },
        { id: chat, name: 'MacBook' },
      ],
    },
  })
  assert.deepEqual((await ambiguous.remote.roster()).paired, [])
  const unnamed = rig({ 'bot list': { bots: [{ ...bot, name: id, server: { on: 'MacBook' } }] } })
  assert.deepEqual((await unnamed.remote.roster()).paired, [{ id: remoteId, name: remoteId, paired: true }])
  assert.deepEqual((await rig({ 'environment list': { environments: [] } }).remote.roster()).localIds, [id])
})
test('一覧が空の端末と応答がなかった端末を区別し、不完全な一覧は採用しない', async () => {
  const { remote } = rig({
    'environment list': {
      environments: [
        { id: host, name: 'MacBook' },
        { id: chat, name: 'Desktop' },
      ],
    },
    'bot list': { bots: [], unreachable: [{ name: 'Desktop' }] },
  })
  assert.deepEqual((await remote.roster()).unreachableHosts, [chat])
  const partial = rig({ 'bot list': { bots: [], truncated: true } })
  await assert.rejects(partial.remote.roster(), /一覧/)
})
test('ローカルは選択したプロジェクトの独立した作業場所に既定のagentを起動', async () => {
  const { sender, calls, workspaces } = rig()
  const send = await sender.project({ id, target: dest }, [entry], true)
  assert.equal(workspaces.length, 0)
  assert.match(await send(), /claude/)
  assert.equal(calls.length, 1)
  const [params] = workspaces
  assert.equal(params.projectId, id)
  assert.equal(params.hostId, 'local')
  assert.equal(params.agent, 'claude')
  assert.equal(params.setup, 'skip')
  assert.equal(params.open, false)
  plainRequest(params.prompt, true)
  assert.match(params.prompt, /[Pp]lease install/)
  await (
    await sender.project({ id, target: dest }, [entry], false)
  )()
  assert.notEqual(workspaces[1].name, params.name)
})
test('ペアリング先ではその端末にだけ作業場所を作る。起動と依頼の受付を両方確認する', async () => {
  const { sender, calls, workspaces } = rig()
  const send = await sender.project({ id: remoteId, target: dest }, [entry], false)
  assert.equal(calls.length, 1)
  await send()
  assert.equal(workspaces.length, 0)
  assert.ok(calls.every((a) => arg(a, '--environment') === host))
  const cmd = calls[1]
  assert.deepEqual(cmd.slice(0, 2), ['worktree', 'create'])
  assert.equal(arg(cmd, '--repo'), 'id:' + id)
  assert.ok(cmd.includes('--no-parent'))
  assert.equal(arg(cmd, '--agent'), 'claude')
  assert.equal(arg(cmd, '--setup'), 'skip')
  plainRequest(arg(cmd, '--prompt'), true)
  assert.match(arg(cmd, '--prompt'), /update the packages to the linked versions/)
  const failed = rig({
    'worktree create': { launch: { outcome: { handle: 't' }, prompt: { outcome: 'failed' } } },
  })
  await assert.rejects(
    (await failed.sender.project({ id: remoteId, target: dest }, [entry], false))(),
    /起動/,
  )
  const missing = rig({ 'agent installed': { agents: [] } })
  await assert.rejects(missing.sender.project({ id, target: dest }, [entry], true), /既定/)
  assert.equal(missing.workspaces.length, 0)
})

test('別端末の所有者チャットの作業場所が一意の時だけ結び付け、送信前も再照合する', async () => {
  const details = {
    kind: 'chat',
    orcaSessionId: chat,
    places: [{ hostId: 'local', worktreeId: 'folder:home' }],
  }
  const { remote, sender, calls } = rig({ 'agent show': details })
  const record = { ...bot, id: remoteId, paired: true }
  const lookup = (bots = [record], hostId = '') =>
    remote.locate('folder:home', hostId, bots, new AbortController().signal)
  assert.deepEqual(await lookup(), { kind: 'bot', id: remoteId })
  assert.equal(await lookup([record], id), null)
  assert.equal(await lookup([record, { ...record, id: 'paired:' + host + ':' + chat }]), null)
  const proof = observation(id, pkg, { state: 'install' })
  await assert.rejects(
    sender.bot({ ...record, folder: 'folder:different' }, [{ ...entry, proof }], 'install'),
    /作業場所/,
  )
  details.places.push(details.places[0])
  assert.equal(await lookup(), null)
  assert(calls.every((args) => args[1] !== 'send'))
})

test('ペアリング先のプロジェクトは作業場所IDかidentityで対応付ける。別ホストと重複を除外する', async () => {
  const tree = { id: 'raw', identity: { key: 'key' }, hostId: 'local', repoId: id }
  const worktrees = [tree]
  const { remote } = rig({ 'worktree list': { worktrees } })
  const lookup = (key) => remote.locate(key, '', [], new AbortController().signal)
  assert.deepEqual(await lookup('raw'), { kind: 'project', id: remoteId })
  assert.deepEqual(await lookup('identity:key'), { kind: 'project', id: remoteId })
  worktrees.push({ ...tree, repoId: chat })
  assert.equal(await lookup('raw'), null)
  worktrees.pop()
  tree.hostId = 'ssh:other'
  assert.equal(await lookup('raw'), null)
})

test('2件を1通にまとめ、botとプロジェクトはどちらも文章とリンクだけで依頼する', async () => {
  for (const paired of [false, true]) {
    const { sender, calls, workspaces } = rig()
    const second = { source: 'example/writing', head: 'c'.repeat(40), version: 'd'.repeat(64) }
    const packages = [entry, second]
    const items = packages.map((p) => ({
      ...p,
      ...(paired
        ? { proof: observation(id, { ...p, name: p.source }, { state: 'install' }) }
        : { from: null }),
    }))
    await (
      await sender.bot({ id: paired ? remoteId : id }, items, 'install')
    )()
    assert.equal(calls.filter((c) => c[1] === 'send').length, 1)
    const body = arg(calls.at(-1), '--text')
    plainRequest(body)
    assert.match(body, /install all skills and accompanying files/)
    assert.equal(body.split('\n\n')[1].split('\n').length, 2)
    for (const p of packages)
      assert.ok(body.includes('[' + p.source + '](https://github.com/' + p.source + '/tree/' + p.head + ')'))
    await (
      await sender.project({ id: paired ? remoteId : id, target: dest }, packages, true)
    )()
    assert.equal(workspaces.length + calls.filter((c) => c[1] === 'create').length, 1)
    const prompt = paired ? arg(calls.at(-1), '--prompt') : workspaces[0].prompt
    plainRequest(prompt, true)
    assert.match(prompt, /separate pull request for each package/)
    assert.equal(prompt.split('\n\n')[1], body.split('\n\n')[1])
  }
})
test('別端末の新規と更新も一度に依頼し、冒頭で各行の作業を区別する', async () => {
  const { sender, calls } = rig()
  const other = { source: 'example/writing', head: 'c'.repeat(40), version: 'd'.repeat(64) }
  const items = [
    { ...entry, update: true, proof: observation(id, pkg, { state: 'update', from: 'e'.repeat(40) }) },
    { ...other, proof: observation(id, { ...other, name: other.source }, { state: 'install' }) },
  ]
  await (
    await sender.bot({ id: remoteId, paired: true }, items, 'install')
  )()
  const text = arg(calls.at(-1), '--text')
  plainRequest(text)
  assert.ok(text.includes('Update [' + src + ']'))
  assert.ok(text.includes('New [' + other.source + ']'))
  assert.ok(items.every((p) => !text.includes(p.proof)))
  const projectItems = [{ ...entry, update: true }, other]
  await (
    await sender.project({ id: remoteId, target: dest }, projectItems, true)
  )()
  const prompt = arg(calls.at(-1), '--prompt')
  plainRequest(prompt, true)
  assert.equal(prompt.split('\n\n')[1], text.split('\n\n')[1])
  assert.match(prompt, /install the new packages and update the others to the linked versions/)
  assert.equal(calls.filter((c) => c[1] === 'send').length, 1)
  assert.equal(calls.filter((c) => c[1] === 'create').length, 1)
})
test('更新前の版も確認できるときだけ変更前後を表示する', async () => {
  const { sender, calls } = rig()
  const data = { ...entry, from: 'e'.repeat(40) }
  await (
    await sender.bot(bot, [data], 'update')
  )()
  const text = arg(calls.at(-1), '--text')
  plainRequest(text)
  assert.match(
    text,
    /update all skills and accompanying files from the listed packages to the linked versions/,
  )
  assert.ok(text.includes('[previous version](https://github.com/' + src + '/tree/' + data.from + ')'))
  assert.ok(text.includes('/tree/' + data.head + ')'))
  assert.doesNotMatch(text, /verify the installation/)
})

test('ローカルと別端末で同じ依頼文。選んだ版のスキルの場所に直接リンクし、配布物の文章は写さない', async () => {
  const repo = repository()
  for (const [prefix, directory] of [
    ['skills/hidden-skill/', '/skills'],
    ['.agents/skills/hidden-skill/', '/.agents/skills'],
    ['.claude/skills/hidden-skill/', '/.claude/skills'],
    ['hidden-skill/', ''],
    ['', ''],
  ]) {
    repo.change(1, {
      [prefix + 'SKILL.md']: 'secret prompt from the repository',
      [prefix + 'ref/notes.md']: 'private',
    })
    const selected = await sourceInfo(repo.api, src)
    const { head, version } = selected
    const prompts = []
    for (const paired of [false, true]) {
      const { sender, calls } = rig()
      const data = paired ? { proof: observation(id, selected, { state: 'install' }) } : { from: null }
      const start = await sender.bot(
        { id: paired ? remoteId : id },
        [{ source: src, head, version, ...data }],
        'install',
        undefined,
        [selected],
      )
      await start()
      const body = arg(calls.at(-1), '--text')
      plainRequest(body)
      assert.ok(body.includes('[' + src + '](https://github.com/' + src + '/tree/' + head + directory + ')'))
      assert.match(body, /all skills and accompanying files/)
      assert.doesNotMatch(body, /hidden-skill|secret prompt|private|notes.md/)
      assert.equal(body.includes('entire repository'), !prefix)
      prompts.push(body)
    }
    assert.equal(prompts[0], prompts[1])
  }
})

test('スキルが1件、5件、6件でも設定したリポジトリだけを同じ形式で表示する', async () => {
  const repo = repository()
  const prompts = []
  for (const count of [1, 5, 6]) {
    const folders = Array.from({ length: count }, (_, i) => (i ? 'example-' + i : 'task-preparation'))
    repo.change(count, Object.fromEntries(folders.map((n) => ['skills/' + n + '/SKILL.md', n])))
    const selected = await sourceInfo(repo.api, src)
    assert.equal(selected.files.length, count)
    const item = { source: src, head: selected.head, version: selected.version, from: null }
    const { sender, calls } = rig()
    await (
      await sender.bot(bot, [item], 'install', undefined, [selected])
    )()
    const body = arg(calls.at(-1), '--text')
    plainRequest(body)
    assert.equal(
      body.split('\n\n')[1],
      '- [' + src + '](https://github.com/' + src + '/tree/' + selected.head + '/skills)',
    )
    assert.match(body, /install all skills and accompanying files/)
    assert.ok(folders.every((name) => !body.includes(name)))
    prompts.push(body.replace(selected.head, 'REVISION'))
  }
  assert.equal(new Set(prompts).size, 1)
})

test('旧版の端末から届いたリンクや不足分は維持方法を選ばず更新にまとめる', () => {
  // Construct v0.18 tokens independently of the new sender.
  for (const state of ['partial', 'repair', 'linked', 'links-partial', 'links-update', 'links-repair', 'copy-update']) {
    const key = createHash('sha256').update(JSON.stringify([id, pkg.name, pkg.version, state])).digest('hex').slice(0, 24)
    const proof = ['partial', 'linked'].includes(state) ? key : key + '.' + 'a'.repeat(24)
    const row = fromScan([{ level: 'info', ts: Date.now(), line: scanLine([proof]) }])(id, pkg)
    assert.equal(row.state, 'update')
    assert.equal(row.proof, proof)
    assert.ok(!('links' in row))
    assert.ok(!('partial' in row))
  }
})

test('修復も文章で依頼し、古い端末の管理外表示は最新と扱い再依頼しない', async () => {
  const { sender, calls } = rig()
  const item = { ...entry, from: pkg.head }
  await (
    await sender.bot(bot, [item], 'repair')
  )()
  const text = arg(calls.at(-1), '--text')
  plainRequest(text)
  assert.match(text, /restore only the skills and accompanying files missing/)
  assert.doesNotMatch(text, /[Pp]lease install|please update/)
  const line = scanLine([observation(id, pkg, { state: 'adopt' })])
  const peer = fromScan([{ line, ts: 5000, level: 'info' }], 5000)
  assert.equal(peer(id, pkg).state, 'current')
  await assert.rejects(sender.bot(bot, [item], 'adopt'), /再確認/)
  assert.equal(calls.filter((c) => c[1] === 'send').length, 1)
})

test('版や配布元の異なるリンク、未検証のフォルダ名は送信準備前に拒否する', async () => {
  const { sender, calls } = rig()
  const selected = await sourceInfo(repository().api, src)
  const item = { source: src, head: selected.head, version: selected.version, from: null }
  for (const change of [
    { name: 'other/repo' },
    { version: '7'.repeat(64) },
    { head: '8'.repeat(40) },
    { directory: 'skills)\nhttps://example.org' },
    { files: [{ ...selected.files[0], path: 'foo`/SKILL.md' }] },
  ]) {
    await assert.rejects(sender.bot(bot, [item], 'install', undefined, [{ ...selected, ...change }]))
  }
  assert.deepEqual(calls, [])
})
