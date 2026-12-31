import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pairedProjects } from '../src/remote.mjs'

const host = { id: '10000000-0000-0000-0000-000000000001', name: 'MacBook' }
const repoId = '20000000-0000-0000-0000-000000000002'
const setup = { kind: 'git', hostId: 'local', setupState: 'ready', projectId: 'github:Sample/Target', repoId }
const origin = {
  remoteName: 'origin',
  remoteUrl: 'git@github.com:Sample/TARGET.git',
  canonicalKey: 'github.com/sample/target',
}
const repo = { id: repoId, kind: 'git', displayName: '試作', path: '/other-host', gitRemoteIdentity: origin }

function fixture({ setups = [setup], repos = [repo] } = {}) {
  const calls = []
  const remote = pairedProjects('/bin/orca', async (bin, args, options) => {
    assert.equal(bin, '/bin/orca')
    assert.ok(options.signal)
    calls.push(args)
    const command = args.slice(0, 2).join(' ')
    const result = {
      'environment list': {
        environments: [
          { ...host, endpoints: ['path'], pairingRevision: 42 },
          { id: '--illegal', name: 'invalid' },
        ],
      },
      'project setups': { setups },
      'repo list': { repos },
    }[command]
    assert.ok(result)
    return JSON.stringify({ ok: true, result })
  })
  return { remote, calls }
}
test('ローカルの一覧は保存済みの端末名とIDだけ。指定した端末から登録済みの接続先だけを取得する', async () => {
  const { remote, calls } = fixture()
  assert.deepEqual(await remote.hosts(), [host])
  assert.deepEqual(calls, [['environment', 'list', '--json']])
  assert.deepEqual(await remote.projects(host.id), [
    {
      id: 'paired:' + host.id + ':' + repoId,
      name: '試作',
      hostName: 'MacBook',
      target: 'sample/target',
    },
  ])
  assert.deepEqual(calls.slice(2), [
    ['project', 'setups', '--environment', host.id, '--json'],
    ['repo', 'list', '--environment', host.id, '--json'],
  ])
})
test('ペアリング解除後や端末名・未登録IDの入力時には接続せず、ローカルも代用しない', async () => {
  const { remote, calls } = fixture()
  for (const id of ['local', host.name, '--illegal', repoId, undefined])
    await assert.rejects(remote.projects(id), /ペアリング/)
  assert.ok(calls.every((args) => args[0] === 'environment'))
})
test('OrcaのプロジェクトとGitHubのoriginが一致した場合だけ候補に含む', async () => {
  for (const change of [
    { projectId: 'github:parent/target' },
    { repoId: host.id },
    { hostId: 'ssh:id' },
    { executionHostId: 'ssh:id' },
    { kind: 'folder' },
    { setupState: 'failed' },
    { hidden: true },
  ]) {
    const { remote } = fixture({ setups: [{ ...setup, ...change }] })
    assert.deepEqual(await remote.projects(host.id), [])
  }
  for (const change of [
    { hidden: true },
    { sshConnectionId: 's' },
    { executionHostId: 'other' },
    { kind: 'folder' },
    { gitRemoteIdentity: null },
    ...[
      { remoteName: 'upstream' },
      { canonicalKey: 'github.com/other/target' },
      { remoteUrl: 'https://github.invalid/sample/target' },
      { remoteUrl: 'https://test@github.com/sample/target' },
    ].map((fields) => ({ gitRemoteIdentity: { ...origin, ...fields } })),
  ]) {
    const { remote } = fixture({ repos: [{ ...repo, ...change }] })
    assert.deepEqual(await remote.projects(host.id), [])
  }
})
