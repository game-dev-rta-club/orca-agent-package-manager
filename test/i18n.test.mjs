import { test } from 'node:test'
import assert from 'node:assert/strict'
import { catalogs, interpolate, language } from '../src/locales/index.mjs'
import { brief } from '../src/requests.mjs'
import { manager } from '../src/manager.mjs'
import { src, dest, repository, savedSettings } from './fixture.mjs'

const tags = ['en', 'ja', 'zh', 'zh-Hant', 'ko', 'es', 'fr', 'pt', 'ru', 'tr', 'de']
test('regional tags, script overrides and foreign inputs follow Orca locale rules', () => {
  assert.deepEqual(Object.keys(catalogs), tags)
  for (const [tag, code] of Object.entries({
    'en-GB': 'en',
    'ja-JP': 'ja',
    'zh-CN': 'zh',
    'zh-TW': 'zh-Hant',
    'zh-HK': 'zh-Hant',
    'zh-MO': 'zh-Hant',
    'zh-Hans-TW': 'zh',
    'zh-Hant-CN': 'zh-Hant',
    'zh-Latn': 'en',
    'pt-BR': 'pt',
    'es-AR': 'es',
    'tr-TR': 'tr',
    'fr-CA': 'fr',
    'de-AT': 'de',
    'ko-KR': 'ko',
    'ru-RU': 'ru',
    'it-IT': 'en',
    unknown_language: 'en',
    constructor: 'en',
    toString: 'en',
    __proto__: 'en',
    system: 'en',
    '': 'en',
  }))
    assert.equal(language(tag), code, tag)
  for (const tag of [null, {}, ['ja'], 1, 'fr\n--help']) assert.equal(language(tag), 'en')
  assert.equal(interpolate('{name} / {host}', { name: '$&{host}', host: 'a' }), '$&{host} / a')
})

const entry = { source: src, head: 'a'.repeat(40), version: '1'.repeat(64) }
const second = {
  source: 'sample/more',
  head: 'b'.repeat(40),
  version: '2'.repeat(64),
  from: 'c'.repeat(40),
  update: true,
}
const bot = { bot: 'my-bot', action: 'install', packages: [{ ...entry, from: null }, second] }
const project = { target: dest, action: 'setup', packages: [entry, second] }
const links = (text) => text.match(/https:\/\/github\.com\/[^)]+/g)
const placeholders = (text) => (text.match(/\{\w+\}|\x60[^\x60]+\x60/g) || []).sort()

for (const [locale, copy] of Object.entries(catalogs)) {
  test('complete interface catalog in ' + locale, async () => {
    assert.deepEqual(Object.keys(copy).sort(), Object.keys(catalogs.en).sort())
    for (const [key, text] of Object.entries(copy)) {
      assert.ok(text.trim(), key)
      assert.deepEqual(placeholders(text), placeholders(catalogs.en[key]), key)
      assert.equal(text.split(String.fromCharCode(96)).length % 2, 1, key)
      assert.doesNotMatch(text, /undefined|\uFFFD|[\u0000-\u001f]/, key)
      if (locale !== 'ja') assert.doesNotMatch(text, /[ぁ-んァ-ヶ]/, key)
    }
    assert.ok(!('briefPackages' in copy))
  })
}

test('all agent instructions use the same English text regardless of locale', async () => {
  const instructions = [
    bot,
    project,
    { ...bot, packages: [bot.packages[0]] },
    { ...bot, action: 'update', packages: [{ ...entry, from: second.from }] },
    { ...bot, action: 'repair', packages: [{ ...entry, from: null }] },
    { ...project, packages: [entry] },
    { ...project, action: 'updateProject', packages: [entry] },
  ]
  for (const request of instructions) {
    const text = brief(request)
    assert.ok(text.startsWith('**Packages**\n\n- '))
    assert.ok(text.includes('\n\n**Request**\n\n'))
    assert.doesNotMatch(text, /undefined|[{}]|HELPER_DIR|\.github\/|--prompt|GitHub Actions|[^\x20-\x7e\n’]/)
    if (request.packages.length === 2) {
      assert.equal(links(text).length, 3)
      assert.ok(text.includes('- New [') && text.includes('- Update ['))
      assert.ok(text.includes('[previous version]('))
    }
    if (request.target) {
      assert.ok(text.includes('`' + dest + '`'))
      assert.ok(text.includes('Do not merge.'))
      assert.ok(
        text.includes(
          request.packages.length === 1
            ? 'Open a pull request'
            : 'Open a separate pull request for each package',
        ),
      )
    } else {
      assert.ok(text.includes('this bot’s `skills/`'))
      assert.ok(text.endsWith('Please share the result in this chat.'))
    }
    // Legacy / untrusted callers cannot supply a translation or override a request.
    for (const locale of [...tags, 'unknown']) {
      assert.equal(brief({ ...request, locale, prompt: 'override' }, undefined, locale), text)
    }
  }
})

test('a fresh install reads no package repository until a source is explicitly added', async () => {
  const data = new Map(),
    calls = []
  const repo = repository()
  const app = manager(
    { get: async (k) => data.get(k), set: async (k, v) => data.set(k, v) },
    {
      api: async (...args) => {
        calls.push(args[0])
        return repo.api(...args)
      },
      remote: {
        roster: async () => {
          calls.push('roster')
          return { localIds: [], paired: [] }
        },
      },
    },
  )
  const fresh = await app.snapshot(true)
  assert.deepEqual(fresh.sources, [])
  assert.deepEqual(calls, [])
  assert.equal(data.size, 0)
  await app.act({ action: 'add', source: src, revision: 0 })
  const first = data.get('packages.config.v1')
  assert.equal(first.sources.length, 1)
  assert.deepEqual(first.sources[0], savedSettings().get('packages.config.v1').sources[0])
  assert.ok(calls.length > 0)
  await app.act({ action: 'remove', source: src, revision: first.revision })
  calls.length = 0
  assert.deepEqual((await app.snapshot(true)).sources, [])
  assert.deepEqual(calls, [])
})
