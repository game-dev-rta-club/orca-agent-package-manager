import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'

export function repoName(value) {
  const name = String(value ?? '')
    .trim()
    .replace(/^https:\/\/github\.com\//i, '')
    .replace(/\/$/, '')
    .replace(/\.git$/i, '')
  if (!/^[\w][\w-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/.test(name) || /\/\.{1,2}$/.test(name))
    throw Error('owner/repo 形式で指定してください。')
  return name.toLowerCase()
}

export function cli(bin, args, { input, token, signal } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' }
    delete env.BOT_PACKAGES_READ_TOKEN
    if (token) env.GH_TOKEN = token
    const child = execFile(
      bin,
      args,
      { env, signal, timeout: 30000, maxBuffer: 48 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout)
        const status = stderr.match(/HTTP (\d{3})/)?.[1]
        const why =
          error.code === 'ENOENT'
            ? 'CLI が見つかりません。'
            : error.killed
              ? '通信がタイムアウトしました。'
              : /rate limit/i.test(stderr)
                ? 'GitHub の利用上限に達しました。'
                : /can not create or approve|not permitted to create|not allowed to create/i.test(stderr)
                  ? 'PR作成の権限をご確認ください。'
                  : status === '404'
                    ? '取得できません。名前と読み取り権限をご確認ください。'
                    : status === '401' || status === '403' || /auth login|not logged in/i.test(stderr)
                      ? 'gh の認証とアクセス権をご確認ください。'
                      : '通信に失敗しました。認証とネットワークをご確認ください。'
        const failure = Error(why + (status ? ` (HTTP ${status})` : ''))
        failure.status = status
        reject(failure)
      },
    )
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

export function gitHub({ token, signal, run = cli } = {}) {
  const gh = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'].find((f) => existsSync(f)) || 'gh'
  const api = async (endpoint, data) => {
    const args = ['api', '--hostname', 'github.com', endpoint]
    if (data) args.push('--method', 'POST', '--input', '-')
    const json = await run(gh, args, { token, signal, input: data && JSON.stringify(data) })
    return JSON.parse(json)
  }
  api.sourceHead = async (path, etag) => {
    const args = ['api', '--hostname', 'github.com', path + '/commits/HEAD', '--include']
    if (etag) args.push('-H', 'If-None-Match: ' + etag)
    let response
    try {
      response = await run(gh, args, { token, signal })
    } catch (error) {
      // gh can report a conditional 304 as a non-zero exit.
      if (etag && error.status === '304') return null
      throw error
    }
    if (etag && /^HTTP\/\S+ 304\b/.test(response)) return null
    const split = /\r?\n\r?\n/.exec(response)
    if (!split || !/^HTTP\/\S+ 200\b/.test(response)) throw Error('GitHub の応答を確認できません。')
    const headers = response.slice(0, split.index)
    const tag = headers.match(/^etag:[ \t]*((?:W\/)?"[^"\r\n]*")\s*$/im)?.[1]
    return { commit: JSON.parse(response.slice(split.index + split[0].length)), etag: tag }
  }
  return api
}

const digest = (algorithm, value) => createHash(algorithm).update(value).digest('hex')
export const keyFor = (name) => digest('sha256', repoName(name)).slice(0, 16)
export const blobId = (bytes) => digest('sha1', Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))

export async function tree(api, name, ref = 'HEAD') {
  const path = 'repos/' + repoName(name)
  const commit = await api(path + '/commits/' + encodeURIComponent(ref))
  return commitTree(api, path, commit)
}

async function commitTree(api, path, commit) {
  const data = await api(path + '/git/trees/' + commit.commit.tree.sha + '?recursive=1')
  if (data.truncated) throw Error('ファイル一覧が長すぎるため変更を中止しました。')
  return {
    head: commit.sha,
    date: commit.commit.committer.date,
    treeId: commit.commit.tree.sha,
    entries: data.tree,
  }
}

export function safePath(file) {
  if (
    typeof file !== 'string' ||
    file.length > 460 ||
    file
      .split('/')
      .some(
        (s) => !s || s.length > 200 || /[\0-\x1f\\:*?"<>|]/.test(s) || /[ .]$/.test(s) || /^\.git$/i.test(s),
      )
  )
    throw Error('配置できないファイル名があります。')
  return file
}

const skillName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/
// These directory names also appear in Markdown links and installation requests.
// Only expose actual, non-hidden top-level folders outside the skill layout.
export const copyFolder = (name) =>
  typeof name === 'string' &&
  /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_. -]{0,199}$/u.test(name) &&
  !/[ .]$/.test(name) &&
  name.toLowerCase() !== 'skills'

export function checkFiles(files, copies = false) {
  if (!Array.isArray(files) || !files.length || files.length > 500)
    throw Error('パッケージのファイル数が範囲外です。')
  const seen = new Set()
  for (const f of files) {
    const name = safePath(f.path).normalize('NFC').toLowerCase()
    if (
      !f.path.includes('/') ||
      !(copies ? copyFolder(f.path.split('/')[0]) : skillName.test(f.path.split('/')[0])) ||
      seen.has(name) ||
      !/^[0-9a-f]{40}$/.test(f.sha) ||
      !['100644', '100755'].includes(f.mode)
    )
      throw Error('重複した名前、リンク、または未対応のファイルがあります。')
    seen.add(name)
  }
  for (const f of files) {
    const parts = f.path.split('/')
    if (!copies && !files.some((d) => d.path === parts[0] + '/SKILL.md'))
      throw Error('SKILL.md が見つかりません。')
    while (parts.length > 1) {
      parts.pop()
      if (seen.has(parts.join('/').normalize('NFC').toLowerCase()))
        throw Error('ファイル名とフォルダ名が競合しています。')
    }
  }
  return files
}

export async function sourceInfo(api, name, previous, selected = []) {
  name = repoName(name)
  if (!Array.isArray(selected) || !selected.every(copyFolder) || new Set(selected).size !== selected.length)
    throw Error('コピーするフォルダを確認してください。')
  const folders = [...selected].sort()
  // The same commit/ETag can represent a different package after editing Settings.
  if (previous?.name !== name || JSON.stringify(previous.folders ?? []) !== JSON.stringify(folders))
    previous = undefined
  const path = 'repos/' + name
  const result = api.sourceHead
    ? await api.sourceHead(path, previous?.etag)
    : { commit: await api(path + '/commits/HEAD') }
  if (result === null && previous?.etag) return previous
  const { commit, etag } = result
  const { head, date, entries } = await commitTree(api, path, commit)
  const prefixes = ['skills/', '.agents/skills/', '.claude/skills/', '']
  let roots = []
  // Empty means top-level skill folders. Null means the repo itself is a skill.
  let directory = null
  for (const prefix of prefixes) {
    const matches = entries.filter(
      (e) => e.path.startsWith(prefix) && /^[^/]+\/SKILL\.md$/.test(e.path.slice(prefix.length)),
    )
    roots = matches.map((e) => ({ from: e.path.slice(0, -8), to: e.path.split('/').at(-2) }))
    if (roots.length) {
      directory = prefix.slice(0, -1)
      break
    }
  }
  if (!roots.length && entries.some((e) => e.path === 'SKILL.md'))
    roots = [{ from: '', to: name.split('/')[1] }]
  if (!roots.length) throw Error('skills/<名前>/SKILL.md が見つかりません。')
  const files = []
  const copies = []
  const available = new Set()
  const selectedFolders = new Set(folders)
  let size = 0
  for (const e of entries) {
    if (e.type === 'tree') continue
    const root = roots.find((r) => e.path.startsWith(r.from))
    if (!root) {
      if (!e.path.includes('/')) continue
      const folder = e.path.split('/')[0]
      if (!copyFolder(folder)) continue
      available.add(folder)
      if (!selectedFolders.has(folder)) continue
    }
    if (
      e.type !== 'blob' ||
      !Number.isInteger(e.size) ||
      e.size > 2 * 1024 * 1024 ||
      (size += e.size) > 10 * 1024 * 1024
    )
      throw Error('サイズ上限を超えるファイル、またはサブモジュールがあります。')
    if (root) files.push({ path: root.to + '/' + e.path.slice(root.from.length), sha: e.sha, mode: e.mode })
    else copies.push({ path: e.path, sha: e.sha, mode: e.mode })
  }
  if (folders.some((f) => !available.has(f))) throw Error('コピーするフォルダを確認してください。')
  if (files.length + copies.length > 500) throw Error('パッケージのファイル数が範囲外です。')
  checkFiles(files)
  if (copies.length) checkFiles(copies, true)
  const byPath = (a, b) => (a.path < b.path ? -1 : 1)
  files.sort(byPath)
  copies.sort(byPath)
  // Preserve existing skips, receipts and peer reports when nothing extra was chosen.
  const skillVersion = digest('sha256', JSON.stringify(files))
  const version = copies.length ? digest('sha256', JSON.stringify({ files, copies })) : skillVersion
  return {
    name,
    head,
    date,
    directory,
    files,
    version,
    etag,
    available: [...available].sort(),
    ...(copies.length && { folders, copies, skillVersion }),
  }
}

export async function download(api, pkg, file) {
  const result = await api(`repos/${pkg.name}/git/blobs/${file.sha}`)
  const bytes = Buffer.from(result.content, 'base64')
  if (result.encoding !== 'base64' || bytes.length > 2 * 1024 * 1024 || blobId(bytes) !== file.sha)
    throw Error('取得したファイルが確認時の版と一致しません。')
  return bytes
}

export function lockFor({ name, head, files, version }) {
  return { format: 1, name, head, version, files }
}
export function readLock(text, name) {
  const lock = JSON.parse(text)
  if (
    lock.format !== 1 ||
    lock.name !== name ||
    !/^[a-f0-9]{40}$/.test(lock.head) ||
    digest('sha256', JSON.stringify(checkFiles(lock.files))) !== lock.version
  )
    throw Error('導入記録が壊れています。変更を中止しました。')
  return lock
}
