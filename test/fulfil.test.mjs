import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, realpath, rm, mkdir, symlink } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { repository, src, dest } from './fixture.mjs'
import { sourceInfo } from '../src/github.mjs'
import { fulfil, fulfilSelection } from '../src/fulfil.mjs'
import { observation, fromScan, scanLine } from '../src/observations.mjs'

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'recipient-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'example')
  await mkdir(cwd)
  const r = repository()
  const job = async (fields) => {
    const { head, version } = await sourceInfo(r.api, src)
    return { source: src, head, version, ...fields }
  }
  const options = { api: r.api, cwd, root }
  const batch = async (names, action = 'install') => ({
    action,
    ...(action === 'install' ? { bot: 'bot-a' } : { target: dest }),
    packages: await Promise.all(
      names.map(async (source) => {
        const { head, version } = await sourceInfo(r.api, source)
        return { source, head, version, ...(action === 'install' ? { from: null } : {}) }
      }),
    ),
  })
  return {
    cwd,
    r,
    job,
    batch,
    run: (job) => fulfil(job, options),
    runBatch: (input) => fulfilSelection(input, options),
  }
}
test('受け取ったbotだけが指定版を適用し、再実行や版違い、独自変更を保護する', async (t) => {
  const { cwd, r, job, run } = await setup(t)
  await writeFile(join(cwd, 'bot.json'), JSON.stringify({ name: '受信者', id: 'bot-a' }))
  const req = await job({ bot: 'bot-a', action: 'install', from: null })
  await assert.rejects(run({ ...req, bot: 'bot-b' }), /作業場所/)
  assert.equal((await run(req)).state, 'current')
  assert.equal((await run(req)).state, 'current')
  r.change(2)
  await assert.rejects(run(req), /配布元/)
  const updated = await job({ bot: 'bot-a', action: 'check' })
  assert.equal((await run(updated)).state, 'current')
  const file = join(cwd, 'skills/example/SKILL.md')
  assert.equal(await readFile(file, 'utf8'), 'version 2')
  await writeFile(file, 'local')
  await assert.rejects(run(updated), /独自の変更/)
  assert.equal(await readFile(file, 'utf8'), 'local')
  assert.deepEqual(r.writes, [])
})
test('リモートのインストールと更新は受信側で状態と更新前の版を照合する', async (t) => {
  const { cwd, r, job, run } = await setup(t)
  const bot = 'bot-a'
  await writeFile(join(cwd, 'bot.json'), JSON.stringify({ name: '受信者', id: bot }))
  const first = await sourceInfo(r.api, src)
  const before = observation(bot, first, { state: 'install' })
  const install = await job({ bot, action: 'install', proof: before })
  await assert.rejects(run({ ...install, proof: 'stale' }), /状態/)
  assert.equal((await run(install)).state, 'current')
  r.change(2)
  const pkg = await sourceInfo(r.api, src)
  const proof = observation(bot, pkg, { state: 'update', from: first.head })
  const line = scanLine([proof])
  for (const value of [src, bot, first.head, pkg.version]) assert(!line.includes(value))
  const entry = { ts: 500000, level: 'info', line }
  const lookup = (rows = [entry], now = 500000) => fromScan(rows, now)
  assert.equal(lookup()(bot, first), undefined)
  assert.equal(lookup()('other', pkg), undefined)
  assert.equal(lookup([entry, { ...entry, line: scanLine([]) }])(bot, pkg), undefined)
  assert.equal(lookup([{ ...entry, line: scanLine([proof, before, proof]) }])(bot, pkg), undefined)
  assert.equal(lookup([entry], 610000)(bot, pkg), undefined)
  assert.equal(lookup([entry], 400000)(bot, pkg), undefined)
  const current = lookup()(bot, pkg)
  assert.equal(current.state, 'update')
  const update = await job({ bot, action: current.state, proof: current.proof })
  await assert.rejects(
    run({ ...update, proof: observation(bot, pkg, { state: 'update', from: pkg.head }) }),
    /状態/,
  )
  assert.equal((await run(update)).state, 'current')
  assert.equal(await readFile(join(cwd, 'skills/example/SKILL.md'), 'utf8'), 'version 2')
})
test('プロジェクトではoriginを照合してから1件のPRを作り、マージしない', async (t) => {
  const { cwd, r, job, run } = await setup(t)
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args])
  git('init', '-q')
  git('remote', 'add', 'origin', 'https://github.com/' + dest)
  const req = await job({ action: 'setup', target: dest })
  await assert.rejects(run({ ...req, target: 'other/repo' }), /接続先/)
  assert.deepEqual(r.writes, [])
  assert.equal((await run(req)).state, 'pending')
  assert.equal((await run(req)).state, 'pending')
  assert.equal(r.writes.filter((w) => w.tail === 'pulls').length, 1)
  assert.equal(r.writes.at(-1).tail, 'pulls')
  assert.equal(r.target.length, 0)
})

const other = 'other/writing'
test('選択した2件を一度に受け取り、各版を照合してからbotに順に適用する', async (t) => {
  const { cwd, r, batch, runBatch } = await setup(t)
  const bot = 'bot-a'
  await writeFile(join(cwd, 'bot.json'), JSON.stringify({ name: '受信者', id: bot }))
  r.addSource(other, { 'skills/write/SKILL.md': 'editor' })
  const input = await batch([src, other])
  for (const change of [
    { head: '0'.repeat(40) },
    { version: '0'.repeat(64) },
    { bot: 'bot-b' },
    { action: 'setup' },
    { source: src },
    { proof: 'invalid' },
  ]) {
    const copy = structuredClone(input)
    Object.assign(copy.packages[1], change)
    await assert.rejects(runBatch(copy))
  }
  await assert.rejects(runBatch({ ...input, packages: [] }), /選択/)
  await assert.rejects(runBatch({ ...input, action: 'check' }), /依頼内容/)
  await assert.rejects(runBatch({ ...input, target: dest }), /依頼内容/)
  r.addSource('org/shared', { 'skills/EXAMPLE/SKILL.md': 'collision' })
  await assert.rejects(runBatch(await batch([src, 'org/shared'])), /同名/)
  const file = join(cwd, 'skills/example/SKILL.md')
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  const remote = {
    ...input,
    packages: input.packages.map(({ source, head, version }) => ({
      source,
      head,
      version,
      proof: observation(bot, { name: source, version }, { state: 'install' }),
    })),
  }
  const results = await runBatch(remote)
  assert.deepEqual(
    results,
    input.packages.map(({ source, head }) => ({ source, head, state: 'current' })),
  )
  assert.equal(await readFile(file, 'utf8'), 'version 1')
  assert.equal(await readFile(join(cwd, 'skills/write/SKILL.md'), 'utf8'), 'editor')
  assert.deepEqual(await runBatch(remote), results)
  assert.deepEqual(r.writes, [])
})
test('受信後の個別の競合では上書きせず、他のパッケージの結果も返す', async (t) => {
  const { cwd, r, batch, runBatch } = await setup(t)
  await writeFile(join(cwd, 'bot.json'), JSON.stringify({ name: '受信者', id: 'bot-a' }))
  r.addSource(other, { 'skills/write/SKILL.md': 'editor' })
  const input = await batch([src, other])
  await mkdir(join(cwd, 'skills/example'), { recursive: true })
  const file = join(cwd, 'skills/example/SKILL.md')
  await writeFile(file, 'local')
  const results = await runBatch(input)
  assert.equal(results[0].state, 'error')
  assert.match(results[0].error, /独自の変更/)
  assert.equal(await readFile(file, 'utf8'), 'local')
  assert.equal(results[1].state, 'current')
  assert.equal(await readFile(join(cwd, 'skills/write/SKILL.md'), 'utf8'), 'editor')
})
test('一つのプロジェクトで配布元別にPRを作り、再依頼で重複させない', async (t) => {
  const { cwd, r, batch, runBatch } = await setup(t)
  execFileSync('git', ['-C', cwd, 'init', '-q'])
  execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', 'https://github.com/' + dest])
  r.addSource(other, { 'skills/write/SKILL.md': 'editor' })
  const input = await batch([src, other], 'setup')
  const result = await runBatch(input)
  assert.deepEqual(
    result.map((r) => r.state),
    ['pending', 'pending'],
  )
  assert.deepEqual(await runBatch(input), result)
  const prs = r.writes.filter((w) => w.tail === 'pulls')
  assert.equal(prs.length, 2)
  assert.notEqual(prs[0].body.head, prs[1].body.head)
  assert.equal(r.target.length, 0)
})
test('同じインストール依頼の中で別端末の既存分だけ更新し、未導入の分を新規に入れる', async (t) => {
  const { cwd, r, batch, runBatch } = await setup(t)
  const bot = 'bot-a'
  await writeFile(join(cwd, 'bot.json'), JSON.stringify({ name: '受信者', id: bot }))
  const initial = await batch([src])
  const from = initial.packages[0].head
  await runBatch(initial)
  r.change(2)
  r.addSource(other, { 'skills/write/SKILL.md': 'editor' })
  const input = await batch([other, src])
  input.packages = input.packages.map(({ source, head, version }) => ({
    source,
    head,
    version,
    ...(source === src ? { update: true } : {}),
    proof: observation(
      bot,
      { name: source, version },
      source === src ? { state: 'update', from } : { state: 'install' },
    ),
  }))
  for (const invalid of [false, 'update', 1, null]) {
    const copy = structuredClone(input)
    copy.packages[1].update = invalid
    await assert.rejects(runBatch(copy), /版と対象/)
  }
  for (const action of ['adopt', 'repair', 'update'])
    await assert.rejects(runBatch({ ...input, action }), /版と対象/)
  await assert.rejects(readFile(join(cwd, 'skills/write/SKILL.md')), { code: 'ENOENT' })
  const results = await runBatch(input)
  assert.deepEqual(
    results.map((r) => r.state),
    ['current', 'current'],
  )
  assert.equal(await readFile(join(cwd, 'skills/example/SKILL.md'), 'utf8'), 'version 2')
  assert.equal(await readFile(join(cwd, 'skills/write/SKILL.md'), 'utf8'), 'editor')
  assert.deepEqual(await runBatch(input), results)
})
test('旧形式のプロジェクト依頼も新規・更新ともにワークフローを作らない', async (t) => {
  const { cwd, r, batch, runBatch } = await setup(t)
  execFileSync('git', ['-C', cwd, 'init', '-q'])
  execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', 'https://github.com/' + dest])
  await runBatch(await batch([src], 'setup'))
  r.merge()
  r.change(2)
  r.addSource(other, { 'skills/write/SKILL.md': 'editor' })
  const input = await batch([src, other], 'setup')
  input.packages[0].update = true
  r.writes.length = 0
  const results = await runBatch(input)
  assert.deepEqual(
    results.map((r) => r.state),
    ['pending', 'pending'],
  )
  const trees = r.writes.filter((w) => w.tail === 'git/trees').map((w) => w.body.tree)
  assert.equal(trees.length, 2)
  assert.ok(trees[0].every((f) => !f.path.startsWith('.github/workflows/')))
  assert.ok(trees[1].every((f) => !f.path.startsWith('.github/workflows/')))
  assert.deepEqual(await runBatch(input), results)
  assert.equal(r.writes.filter((w) => w.tail === 'pulls').length, 2)
})
test('一時ディレクトリへのリンク経由でもツールが実行され、空の選択を拒否する', async (t) => {
  const { cwd } = await setup(t)
  const path = join(cwd, 'helper')
  await symlink(fileURLToPath(new URL('../src/', import.meta.url)), path)
  const result = spawnSync(process.execPath, [join(path, 'fulfil.mjs'), '--stdin'], {
    input: JSON.stringify({ bot: 'a', action: 'install', packages: [] }),
    encoding: 'utf8',
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /パッケージを選択/)
})
