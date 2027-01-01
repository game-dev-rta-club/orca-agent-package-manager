import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { manager } from '../src/manager.mjs'
import { sourceInfo } from '../src/github.mjs'
import { inspectInstalled } from '../src/local.mjs'
import { projectState } from '../src/projects.mjs'
import { fromScan, scanTokens } from '../src/observations.mjs'
import { checkOverlap } from '../src/request-data.mjs'
import { brief } from '../src/requests.mjs'
import { savedSettings, repository, raw, src, dest } from './fixture.mjs'

const skill = 'skills/example/SKILL.md'
const file = 'instructions/agentic-stack/AGENTS.md'
const neighbor = 'instructions/other/AGENTS.md'
const release = {
  [skill]: 'skill',
  [file]: 'instructions',
  'README.md': 'readme',
  'scripts/build.sh': 'build',
  '.github/workflows/check.yml': 'check',
}
const select = { action: 'folder', source: src, folder: 'instructions', value: true }
const memory = () => {
  const db = savedSettings()
  return { get: async (k) => db.get(k), set: async (k, v) => db.set(k, v) }
}
async function example(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'package-folders-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bot = { id: 'fixture', dir: join(root, 'bot') }
  async function put(name, contents) {
    const path = join(bot.dir, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, contents)
    return path
  }
  await put('bot.json', JSON.stringify({ id: bot.id, name: 'Test' }))
  const repo = repository()
  repo.change(1, release)
  const storage = memory()
  const pkg = () => sourceInfo(repo.api, src, undefined, ['instructions'])
  return { repo, root, bot, put, storage, pkg }
}

test('folder selection changes even a cached package, but README and unselected folders do not', async () => {
  const repo = repository()
  repo.change(1, release)
  const tags = []
  repo.api.sourceHead = async (path, tag) => {
    tags.push(tag)
    if (tag) return null
    return { commit: await repo.api(path + '/commits/HEAD'), etag: '"same"' }
  }
  const base = await sourceInfo(repo.api, src)
  assert.deepEqual(base.available, ['instructions', 'scripts'])
  assert.deepEqual(
    base.files.map((f) => f.path),
    ['example/SKILL.md'],
  )
  const withCopy = await sourceInfo(repo.api, src, base, ['instructions'])
  assert.deepEqual(
    withCopy.copies.map((f) => f.path),
    [file],
  )
  assert.notEqual(base.version, withCopy.version)
  assert.equal(base.version, withCopy.skillVersion)
  assert.equal(await sourceInfo(repo.api, src, withCopy, ['instructions']), withCopy)
  assert.equal((await sourceInfo(repo.api, src, withCopy)).version, base.version)
  assert.deepEqual(tags, [undefined, undefined, '"same"', undefined])
  repo.change(2, { ...release, 'README.md': 'different', 'scripts/build.sh': 'new script' })
  const selected = (folders) => sourceInfo(repo.api, src, undefined, folders)
  assert.equal((await selected(['instructions'])).version, withCopy.version)
  const both = await selected(['scripts', 'instructions'])
  assert.deepEqual(both.folders, ['instructions', 'scripts'])
  assert.equal((await selected(['instructions', 'scripts'])).version, both.version)
  repo.change(3, { ...release, [file]: 'updated' })
  assert.notEqual((await selected(['instructions'])).version, withCopy.version)
  assert.equal((await selected([])).version, base.version)
})

test('folder setting and bot request cover only the chosen paths, never send on selection or removal', async (t) => {
  const { repo, root, bot, put, storage } = await example(t)
  const sent = []
  const sender = {
    bot: async (b, packages, action, signal, sources) => async () => {
      sent.push(brief({ bot: b.id, packages, action }, sources))
      return 'sent'
    },
  }
  const app = () => manager(storage, { api: repo.api, root, sender })
  const current = app()
  await put(skill, 'skill')
  await put(neighbor, 'local')
  await put('AGENTS.md', 'own')
  assert.equal((await current.snapshot()).rows[0].state, 'current')
  await current.act({ ...select, revision: 0 })
  assert.equal(sent.length, 0)
  const fresh = app()
  const before = await fresh.snapshot()
  assert.deepEqual(before.sources[0].folders, ['instructions'])
  assert.equal(before.rows[0].state, 'update')
  assert.equal(before.rows.length, 1)
  assert.equal(sent.length, 0)
  await fresh.act({ ...before.rows[0], action: 'requestBot', revision: before.revision })
  assert.equal(sent.length, 1)
  assert.ok(sent[0].includes('/tree/' + before.rows[0].to + '/instructions)'))
  assert.match(sent[0], /bot root.*relative paths/)
  assert.doesNotMatch(sent[0], /README|scripts|\.github|SOUL|CLAUDE|AGENTS\.md/)
  const output = await put(file, 'instructions')
  const installed = await fresh.snapshot()
  assert.equal(installed.rows[0].state, 'current')
  repo.change(2, { ...release, [file]: 'new instructions' })
  const update = await fresh.snapshot()
  assert.equal(update.rows[0].state, 'update')
  assert.equal(update.rows[0].request, undefined)
  await put(file, 'new instructions')
  assert.equal((await fresh.snapshot()).rows[0].state, 'current')
  await put(file, 'my edit')
  assert.equal((await fresh.snapshot()).rows[0].state, 'conflict')
  await fresh.act({ ...select, value: false, revision: update.revision })
  assert.equal((await app().snapshot()).rows[0].state, 'current')
  assert.equal(await readFile(output, 'utf8'), 'my edit')
  assert.equal(await readFile(join(bot.dir, neighbor), 'utf8'), 'local')
  assert.equal(await readFile(join(bot.dir, 'AGENTS.md'), 'utf8'), 'own')
  assert.equal(sent.length, 1)
})

test('reject bad paths, disappearing folders, stale choices and unsupported files without saving or sending', async (t) => {
  const { repo, root, storage } = await example(t)
  const app = manager(storage, { root, api: repo.api })
  const add = (folder) => app.act({ ...select, revision: 0, folder })
  for (const name of [
    'skills',
    'SKILLS',
    '.github',
    '.git',
    '/tmp',
    '../bot',
    'a/b',
    'a\\b',
    'test\ntest',
    'x) [bad]',
    'README.md',
    'absent',
  ])
    await assert.rejects(add(name), /フォルダ/)
  assert.equal((await app.snapshot()).revision, 0)
  repo.source.find((f) => f.path === file).mode = '120000'
  await assert.rejects(add('instructions'), /リンク/)
  repo.change(2, { ...release, 'instructions/../other': 'not a file' })
  await assert.rejects(add('instructions'), /ファイル名/)
  repo.change(3, release)
  await add('instructions')
  await assert.rejects(add('scripts'), /設定が変わり/)
  repo.change(4, { [skill]: 'skill' })
  const missing = await app.snapshot()
  assert.match(missing.sources[0].error, /フォルダ/)
  assert.deepEqual(missing.sources[0].folders, ['instructions'])
  assert.equal(missing.rows[0].state, 'unknown')
  await app.act({ ...select, value: false, revision: 1 })
  assert.equal((await app.snapshot()).rows[0].state, 'install')
  assert.deepEqual(repo.writes, [])
})

test('projects check extra files once, at the repository root, alongside both skill copies', async (t) => {
  const { repo, storage, pkg } = await example(t)
  const state = async () => projectState(repo.api, dest, src, { storage, pkg: await pkg() })
  assert.equal((await state()).state, 'setup')
  repo.target.push(
    ...raw({
      ['.agents/' + skill]: 'skill',
      ['.claude/' + skill]: 'skill',
      [neighbor]: 'project',
      'README.md': 'docs',
    }),
  )
  assert.equal((await state()).state, 'update')
  repo.target.push(...raw({ [file]: 'instructions' }))
  assert.equal((await state()).state, 'ready')
  const source = await pkg()
  const { head, version } = source
  const text = brief({ action: 'setup', target: dest, packages: [{ source: src, head, version }] }, [source])
  assert.ok(text.includes('/tree/' + head + '/instructions)'))
  assert.match(text, /project root.*relative paths/)
  assert.ok(text.includes('.agents/skills/') && text.includes('.claude/skills/'))
  assert.match(text, /Do not merge/)
  assert.doesNotMatch(text, /README\.md|scripts|\.github|agentic-stack\/AGENTS/)
  repo.change(2, { ...release, [file]: 'version 2' })
  assert.equal((await state()).state, 'update')
  repo.target.splice(-1, 1, ...raw({ [file]: 'version 2' }))
  assert.equal((await state()).state, 'ready')
  repo.target.splice(-1, 1, ...raw({ [file]: 'local edit' }))
  await assert.rejects(state, /独自の変更/)
  repo.target.splice(-1, 1, ...raw({ 'instructions/agentic-stack': 'link' }))
  await assert.rejects(state, /リンク/)
  assert.deepEqual(repo.writes, [])
})

test('only copy regular files at safe paths, not links, oversized packages or conflicting destinations', async (t) => {
  const { repo, storage, bot, root, put, pkg } = await example(t)
  const a = await pkg()
  const x = join(bot.dir, 'instructions')
  for (const path of ['instructions/../AGENTS.md', 'skills/a/SKILL.md', '.agents/file', 'SOUL.md']) {
    await assert.rejects(inspectInstalled(bot, { ...a, copies: raw({ [path]: 'bad' }) }, storage))
  }
  await symlink(root, x, 'dir')
  await assert.rejects(inspectInstalled(bot, a, storage), /リンク/)
  await rm(x)
  await put('instructions/a', 'user file')
  await symlink(root, join(x, 'agentic-stack'), 'dir')
  await assert.rejects(inspectInstalled(bot, a, storage), /リンク/)
  await rm(join(x, 'agentic-stack'))
  await mkdir(join(x, 'agentic-stack'))
  await symlink(join(x, 'a'), join(bot.dir, file))
  await assert.rejects(inspectInstalled(bot, a, storage), /リンク/)
  await rm(join(bot.dir, file))
  await put(skill, 'skill')
  await put(file, 'instructions')
  assert.equal((await inspectInstalled(bot, a, storage)).state, 'current')
  await chmod(join(bot.dir, file), 0o755)
  await assert.rejects(inspectInstalled(bot, a, storage), /独自の変更/)
  const b = {
    ...a,
    name: 'test/other',
    files: raw({ 'another/SKILL.md': 'different' }),
    copies: raw({ [neighbor]: 'ok' }),
  }
  assert.doesNotThrow(() => checkOverlap([a, b]))
  for (const path of [file, file.toUpperCase(), 'instructions/agentic-stack', file + '/other']) {
    assert.throws(() => checkOverlap([a, { ...b, copies: raw({ [path]: 'duplicate' }) }]), /重複/)
  }
  await assert.rejects(inspectInstalled(bot, { ...b, copies: a.copies }, storage), /重複/)
  repo.source.find((e) => e.path === file).size = 2 * 1024 * 1024 + 1
  await assert.rejects(pkg, /サイズ/)
  repo.change(3, {
    ...release,
    ...Object.fromEntries(Array.from({ length: 499 }, (_, i) => ['instructions/file' + i, 'data'])),
  })
  await assert.rejects(pkg, /ファイル数/)
  assert.equal((await sourceInfo(repo.api, src)).files.length, 1)
})

test('paired reports cover exactly the chosen files and keep a skill-only view available', async (t) => {
  const { repo, storage, bot, root, put, pkg } = await example(t)
  await put(skill, 'skill')
  const reports = []
  const remote = { roster: async () => ({ localIds: [bot.id], paired: [], hasPeers: true }) }
  const app = manager(storage, {
    api: repo.api,
    root,
    remote,
    report: (line) => reports.push({ level: 'info', ts: Date.now(), line }),
  })
  const base = await sourceInfo(repo.api, src)
  const full = await pkg()
  const status = (target) => fromScan(reports)(bot.id, target, Date.now())
  await app.snapshot(true)
  assert.equal(status(base).state, 'current')
  assert.equal(status(full), undefined)
  await app.act({ ...select, revision: 0 })
  await app.snapshot(true)
  assert.equal(status(full).state, 'update')
  assert.equal(status(base).state, 'current')
  await put(file, 'instructions')
  await app.snapshot(true)
  assert.equal(status(full).state, 'current')
  assert.equal(status(base).state, 'current')
  assert.ok(reports.every((r) => !r.line.includes('instructions') && !r.line.includes('fixture')))
  repo.change(2, { ...release, [file]: 'version 2' })
  const newer = await pkg()
  const early = status(newer)
  assert.equal(early.state, 'update')
  const local = await inspectInstalled(bot, newer, storage, false)
  assert.equal(early.proof, scanTokens(bot.id, newer, local)[0])
  repo.change(3, { ...release, 'instructions/second.md': 'second' })
  assert.equal(status(await pkg()), undefined)
  const snapshot = await app.snapshot(true)
  assert.equal(snapshot.rows[0].state, 'update')
  assert.equal(status(await pkg()).state, 'update')
})

test('repository selection and private folders cannot bleed into other requests', async (t) => {
  const { repo, storage, root, bot, put, pkg } = await example(t)
  const other = 'org/other'
  repo.addSource(other, { 'skills/other/SKILL.md': 'skill', 'instructions/other/AGENTS.md': 'own' })
  const app = manager(storage, { root, api: repo.api })
  await app.act({ revision: 0, action: 'add', source: other })
  await app.act({ ...select, revision: 1 })
  const before = await app.snapshot()
  assert.deepEqual(
    before.sources.map((v) => v.folders),
    [['instructions'], []],
  )
  const pair = [await pkg(), await sourceInfo(repo.api, other)]
  const jobs = pair.map((p) => ({ source: p.name, version: p.version, head: p.head, from: null }))
  const text = brief({ action: 'install', bot: bot.id, packages: jobs }, pair)
  assert.equal(text.match(/\/instructions\)/g).length, 1)
  assert.ok(!text.includes('other/AGENTS.md'))
  const earlier = before.rows[0]
  await app.act({ ...select, value: false, revision: 2 })
  await assert.rejects(app.act({ ...earlier, action: 'requestBot', revision: 3 }), /新しい版/)
  await put(skill, 'skill')
  assert.equal((await app.snapshot()).rows[0].state, 'current')
})
