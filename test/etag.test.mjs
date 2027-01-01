import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gitHub, sourceInfo } from '../src/github.mjs'
import { manager } from '../src/manager.mjs'
import { repository, savedSettings, src } from './fixture.mjs'

function fixture() {
  const repo = repository()
  const calls = []
  const api = gitHub({
    run: async (bin, args) => {
      const path = args[3]
      const condition = args.find((v) => v.startsWith('If-None-Match: '))
      calls.push({ path, condition })
      if (!path.endsWith('/commits/HEAD')) {
        assert.equal(condition, undefined)
        assert.ok(!args.includes('--include'))
        return JSON.stringify(await repo.api(path))
      }
      assert.ok(args.includes('--include'))
      const data = await repo.api(path)
      const tag = 'W/"opaque-' + data.sha.slice(-1) + '"'
      if (condition === 'If-None-Match: ' + tag) throw Object.assign(Error('gh: HTTP 304'), { status: '304' })
      return 'HTTP/2.0 200 OK\nEtag: ' + tag + '\r\nVary: Accept\r\n\r\n' + JSON.stringify(data)
    },
  })
  return { api, repo, calls }
}

test('配布元ごとにETagを送り、304ならツリーを再取得せず、変更時だけ一覧を入れ替える', async () => {
  const { api, repo, calls } = fixture()
  const first = await sourceInfo(api, src)
  assert.equal(first.etag, 'W/"opaque-2"')
  assert.equal(await sourceInfo(api, src, first), first)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].condition, 'If-None-Match: W/"opaque-2"')
  repo.change(2)
  const next = await sourceInfo(api, src, first)
  assert.notEqual(next.version, first.version)
  assert.equal(next.etag, 'W/"opaque-3"')
  assert.equal(await sourceInfo(api, src, next), next)
  assert.equal(calls.length, 6)
  assert.equal(calls[5].condition, 'If-None-Match: W/"opaque-3"')
  repo.addSource('other/tools', { 'skills/foo/SKILL.md': 'foo' })
  await sourceInfo(api, 'other/tools', next)
  assert.equal(calls[6].condition, undefined)
})

test('304の正常終了にも対応し、認証エラーや予期しない応答は変更なしとみなさない', async () => {
  const first = await sourceInfo(fixture().api, src)
  const check = (run, previous) => sourceInfo(gitHub({ run }), src, previous)
  const notModified = async () => 'HTTP/2.0 304 Not Modified\n\n'
  assert.equal(await check(notModified, first), first)
  await assert.rejects(check(notModified))
  await assert.rejects(check(async () => 'HTTP/2.0 200 OK\n\ninvalid', first))
  for (const status of ['401', '403', '404', '429', '500', undefined]) {
    const error = Object.assign(Error('failed'), { status })
    await assert.rejects(
      check(() => Promise.reject(error), first),
      error,
    )
  }
})

test('ETagのない応答でも次回問い合わせて変更を検出する', async () => {
  const repo = repository()
  const api = gitHub({
    run: async (bin, args) => {
      assert.ok(!args.includes('-H'))
      const data = await repo.api(args[3])
      return (args.includes('--include') ? 'HTTP/1.1 200 OK\nX-Test: value\n\n' : '') + JSON.stringify(data)
    },
  })
  const first = await sourceInfo(api, src)
  assert.equal(first.etag, undefined)
  repo.change(2)
  assert.notEqual((await sourceInfo(api, src, first)).version, first.version)
})

test('ツリーの取得に失敗した版を最新とせず、再試行で復帰する', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'etag-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { api, repo, calls } = fixture()
  const settings = savedSettings()
  const storage = { get: async (k) => settings.get(k), set: async (k, v) => settings.set(k, v) }
  const app = manager(storage, { root, api, clock: () => 1000 })
  const read = async (force) => (await app.snapshot(force)).sources[0]
  const initial = await read()
  assert.equal((await read()).version, initial.version)
  assert.equal(calls.length, 3)
  repo.change(2)
  const original = repo.api
  repo.api = async (path) => {
    if (path.includes('/git/trees/')) throw Error('offline')
    return original(path)
  }
  const failure = await read()
  assert.ok(failure.error)
  assert.equal(failure.head, '')
  repo.api = original
  assert.ok((await read()).error)
  assert.equal(calls.length, 5)
  const retry = await read(true)
  assert.ok(retry.version && retry.version !== initial.version)
  assert.equal(calls[5].condition, undefined)
  assert.equal(calls.length, 7)
})
