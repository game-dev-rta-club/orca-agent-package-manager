import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { manager } from '../src/manager.mjs'
import { sourceInfo } from '../src/github.mjs'
import { brief } from '../src/requests.mjs'
import { repository, src, dest, savedSettings } from './fixture.mjs'

const setup = 'hooks/agentic-stack/setup.rb'
const hook = 'hooks/agentic-stack/codex-session-start.rb'
const files = {
  'skills/example/SKILL.md': 'example',
  [setup]: 'private setup content',
  [hook]: 'private hook content',
  'instructions/example/AGENTS.md': 'private instructions',
}
async function source(name = src, selected = ['hooks'], content = files) {
  const repo = repository()
  if (name === src) repo.change(1, content)
  else repo.addSource(name, content)
  return sourceInfo(repo.api, name, undefined, selected)
}
function render(action, sources) {
  const project = ['setup', 'updateProject'].includes(action)
  const packages = sources.map(({ name, head, version }, i) => ({
    source: name,
    head,
    version,
    ...(!project && { from: null }),
    ...(i > 0 && { update: true }),
  }))
  return brief({ action, ...(project ? { target: dest } : { bot: 'demo' }), packages }, sources)
}

test('the agentic-stack request includes registration even if Claude handles an update or repair', async () => {
  const pkg = await source()
  for (const action of ['install', 'update', 'repair', 'setup', 'updateProject']) {
    const text = render(action, [pkg])
    assert.match(
      text,
      /\*\*1\. [^\n]+skills\*\*[\s\S]*\*\*2\. [^\n]+folders\*\*[\s\S]*\*\*3\. Register the Codex hook\*\*[\s\S]*\*\*Report\*\*/,
    )
    assert.match(text, /even (if|when) (you are using )?Claude Code/i)
    assert.match(text, /already match/)
    assert.match(text, /Review .*codex-session-start\.rb.*setup\.rb.*linked commit/)
    assert.equal(text.split('`ruby ' + setup + '`').length, 2)
    assert.match(text, /SessionStart.*exactly once.*\.codex\/hooks\.json/)
    assert.match(text, /Preserve other hooks/)
    assert.match(text, /Do not change Claude Code settings or approve/)
    assert.match(text, /registration.*approval.*separately/)
    assert.match(text, /project trust.*\/hooks/)
    assert.doesNotMatch(text, /private (setup|hook|instructions)/)
    if (['setup', 'updateProject'].includes(action)) {
      assert.match(text, /Include .*\.codex\/hooks\.json.*pull request/)
      assert.match(text, /Do not merge/)
      assert.doesNotMatch(text, /link target/)
    } else assert.match(text, /link target/)
  }
})
test('unselected hooks and other packages stay copy-only, including lookalikes', async () => {
  for (const pkg of [
    await source(src, []),
    await source(src, ['instructions']),
    await source('other/agentic-stack'),
  ]) {
    assert.doesNotMatch(render('install', [pkg]), /ruby|SessionStart|\.codex|Claude Code|registration/)
  }
  for (const missing of [setup, hook]) {
    const partial = await source(
      src,
      ['hooks'],
      Object.fromEntries(Object.entries(files).filter(([path]) => path !== missing)),
    )
    assert.doesNotMatch(render('update', [partial]), /ruby|SessionStart|\.codex/)
  }
})
test('mixed requests bind hook setup to a single reviewed package and its own files', async () => {
  const second = await source('other/skills', ['hooks'], {
    'skills/example2/SKILL.md': 'second',
    'hooks/other/setup.rb': 'do not run',
  })
  const stack = await source()
  for (const action of ['install', 'setup']) {
    const text = render(action, [second, stack])
    assert.match(text, /- New \[other\/skills\]/)
    assert.match(text, /- Update \[game-dev-rta-club\/agentic-stack\]/)
    assert.equal(text.split('ruby hooks/agentic-stack/setup.rb').length, 2)
    assert.doesNotMatch(text, /hooks\/other|do not run/)
    if (action === 'setup') assert.match(text, /separate pull request for each package/)
    assert.doesNotMatch(
      render(action, [await source(src, []), await source('other/agentic-stack')]),
      /ruby|SessionStart/,
    )
  }
})

test('the settings label and the generated request use the same selected files', async (t) => {
  const repo = repository()
  repo.change(1, files)
  const db = savedSettings()
  const storage = { get: async (key) => db.get(key), set: async (key, value) => db.set(key, value) }
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-hook-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bot = join(root, 'demo')
  await mkdir(bot)
  await writeFile(join(bot, 'bot.json'), JSON.stringify({ name: 'demo', id: 'demo' }))
  const messages = []
  const sender = {
    bot: async (item, packages, action, signal, sources) => async () => {
      messages.push(brief({ bot: item.id, action, packages }, sources))
      return 'sent'
    },
  }
  const app = manager(storage, { root, api: repo.api, sender })
  const first = await app.snapshot()
  assert.ok(!first.sources[0].codexHook)
  await app.act({ action: 'folder', source: src, folder: 'hooks', value: true, revision: first.revision })
  const next = await app.snapshot()
  assert.ok(next.sources[0].codexHook)
  assert.deepEqual(messages, [])
  await app.act({ ...next.rows[0], action: 'requestBot', revision: next.revision })
  assert.equal(messages.length, 1)
  assert.match(messages[0], /ruby hooks\/agentic-stack\/setup\.rb/)
})
