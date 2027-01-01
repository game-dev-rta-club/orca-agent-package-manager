import { repoName, keyFor, tree, sourceInfo, download, lockFor, readLock } from './github.mjs'
import { fingerprint, reference, readReference, managed } from './references.mjs'

// Older PRs recorded the source and version in the repository. A new
// installation needs only the two copies of the skills on the default branch.
export function locations(source) {
  const key = keyFor(source)
  return {
    lock: '.github/agent-package-manager/' + key + '.json',
    branch: 'agent-packages/' + key,
  }
}

const destinations = ['.agents/skills/', '.claude/skills/']

// Extra folders have exactly one copy at the project root, even though
// skills go to two destinations. Check parents without scanning siblings.
function projectFiles(entries, wanted, refs) {
  const actual = new Map()
  if (!wanted.copies) return actual
  const paths = new Map()
  for (const entry of entries) {
    const key = entry.path.normalize('NFC').toLowerCase()
    paths.set(key, paths.has(key) ? null : entry)
  }
  const known = refs.map((ref) => new Map(ref.copies))
  for (const [path] of wanted.copies) {
    let prefix = ''
    for (const part of path.split('/')) {
      prefix = prefix ? prefix + '/' + part : part
      const entry = paths.get(prefix.normalize('NFC').toLowerCase())
      if (entry === undefined) continue
      if (
        entry?.path !== prefix ||
        (prefix !== path
          ? entry.type !== 'tree'
          : entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode))
      )
        throw Error('同名のファイルや外部リンクがあります。' + prefix)
      if (prefix === path) {
        const hash = fingerprint([entry])
        if (!known.some((ref) => ref.get(path) === hash))
          throw Error(path + ' に独自の変更があります。上書きしません。')
        actual.set(path, hash)
      }
    }
  }
  return actual
}

function inspectCopies(entries, wanted, installed, recent) {
  const refs = [wanted, installed, ...recent].filter(Boolean)
  const extra = projectFiles(entries, wanted, refs)
  const names = new Set(refs.flatMap((ref) => ref.skills.map(([name]) => name)))
  const folders = new Map([...names].map((n) => [n.toLowerCase(), n]))
  const copies = destinations.map((prefix) => {
    const files = new Map()
    for (const entry of entries) {
      if (entry.type === 'tree') continue
      if (prefix.startsWith(entry.path + '/')) throw Error('フォルダがリンクかファイルです。' + entry.path)
      if (!entry.path.startsWith(prefix)) continue
      const path = entry.path.slice(prefix.length)
      const name = path.split('/')[0]
      const expected = folders.get(name.toLowerCase())
      if (!expected) continue
      if (
        name !== expected ||
        !path.includes('/') ||
        entry.type !== 'blob' ||
        !['100644', '100755'].includes(entry.mode)
      )
        throw Error('同名のファイルや外部リンクがあります。' + entry.path)
      const group = files.get(name) || []
      group.push({ ...entry, path })
      files.set(name, group)
    }
    const actual = new Map(extra)
    for (const [name, group] of files) actual.set(name, fingerprint(group))
    return actual
  })
  const matches = (ref) => {
    if (!ref) return false
    const expected = managed(ref)
    return copies.every(
      (copy) => copy.size === expected.length && expected.every(([name, hash]) => copy.get(name) === hash),
    )
  }
  if (matches(wanted)) return { state: 'ready', installed: wanted }
  if (copies.every((copy) => copy.size === 0)) return { state: 'setup', installed: null }
  const previous = [installed, ...recent].find(matches)
  if (previous) return { state: 'update', installed: previous }

  // A repository with files in either destination needs an update. Verify
  // the existing content before offering to change it.
  const compatible = refs.find((ref) => {
    const expected = new Map(ref.skills)
    return copies.every((copy) =>
      [...copy].every(([name, hash]) => extra.has(name) || expected.get(name) === hash),
    )
  })
  if (compatible) return { state: 'update', installed: compatible === wanted ? null : compatible }
  // An older installation seen for the first time on another device has
  // no local record. Only offer a reviewable update when both copies agree.
  const [a, b] = copies
  if (!installed && a.size && a.size === b.size && [...a].every(([k, v]) => b.get(k) === v))
    return {
      state: 'update',
      installed: null,
      warning: '現在の版を特定できません。PRで差分を確認してください。',
    }
  throw Error('既存のスキルに独自の変更があります。プロジェクトの内容を確認してください。')
}

export async function projectState(api, target, source, { pkg, storage, save = true, reader = api } = {}) {
  source = repoName(source)
  target = repoName(target)
  if (source === target) throw Error('配布元と導入先を別々に指定してください。')
  const root = 'repos/' + target
  const paths = locations(source)
  const [meta, src] = await Promise.all([api(root), reader('repos/' + source)])
  if (meta.full_name.toLowerCase() !== target || src.full_name.toLowerCase() !== source)
    throw Error('リポジトリの移転先を登録し直してください。')
  if (src.private && !meta.private) throw Error('非公開の配布元を公開先にコピーする操作はできません。')
  const link = 'https://github.com/' + source + '/tree/'
  for (let page = 1; ; page++) {
    const open = await api(root + '/pulls?state=open&per_page=100&page=' + page)
    const pending = open.find(
      (p) =>
        p.head?.repo?.full_name?.toLowerCase() === target &&
        (!p.base?.ref || p.base.ref === meta.default_branch) &&
        (p.head.ref?.startsWith(paths.branch + '-') ||
          p.body
            ?.toLowerCase()
            .split(link)
            .slice(1)
            .some((part) => /^[a-f0-9]{40}(?:[\/\s)#?]|$)/.test(part))),
    )
    if (pending) return { state: 'pending', url: pending.html_url, private: src.private }
    if (open.length < 100) break
  }
  const base = await tree(api, target, meta.default_branch)
  const lockFile = base.entries.find((e) => e.path === paths.lock)
  if (lockFile && lockFile.mode !== '100644') throw Error('導入記録の種類が変わっています。')
  const old = lockFile ? readLock(await download(api, { name: target }, lockFile), source) : null
  const wanted = reference(pkg || (await sourceInfo(reader, source)))
  const key = 'packages.project.v1.' + keyFor(target) + '.' + keyFor(source)
  const history = await storage?.get(key)
  const known = readReference(history?.installed)
  const recent = (history?.recent ?? []).map(readReference)
  if (old) recent.push(reference(old))
  const { installed, ...status } = inspectCopies(base.entries, wanted, known, recent)
  if (storage && save) {
    // A PR may still be under review when another version arrives.
    const prior = recent.find((ref) => ref.version !== wanted.version && ref.version !== installed?.version)
    const next = { installed, recent: prior ? [wanted, prior] : [wanted] }
    if (JSON.stringify(next) !== JSON.stringify(history)) await storage.set(key, next)
  }
  return {
    ...status,
    head: installed?.head,
    old,
    paths,
    base,
    branch: meta.default_branch,
    private: src.private,
  }
}

function changedFiles(entries, old, pkg) {
  const changes = []
  const current = new Map(entries.map((e) => [e.path, e]))
  for (const prefix of destinations) {
    const before = new Map((old?.files || []).map((f) => [prefix + f.path, f]))
    const after = new Map(pkg.files.map((f) => [prefix + f.path, f]))
    const folders = new Set(
      [...before.keys(), ...after.keys()].map((k) => k.split('/').slice(0, 3).join('/')),
    )
    for (const e of entries) {
      const folder = e.path.split('/').slice(0, 3).join('/')
      if (!folders.has(folder) || e.type === 'tree') continue
      if (!before.has(e.path) && !after.has(e.path)) throw Error('独自のファイルがあります。' + e.path)
    }
    for (const path of new Set([...before.keys(), ...after.keys()])) {
      const dirs = path.split('/')
      while (dirs.length > 1) {
        dirs.pop()
        const parent = current.get(dirs.join('/'))
        if (parent && parent.type !== 'tree') throw Error('フォルダがリンクかファイルです。' + parent.path)
      }
      const was = before.get(path),
        now = current.get(path),
        next = after.get(path)
      if (!was && now) throw Error('既存のファイルがあります。' + path)
      if (was && (now?.sha !== was.sha || now?.mode !== was.mode))
        throw Error('独自の変更があります。' + path)
      if (!next) changes.push({ path, mode: was.mode, type: 'blob', sha: null })
      else if (!was || was.sha !== next.sha || was.mode !== next.mode)
        changes.push({ path, mode: next.mode, type: 'blob', sha: next.sha })
    }
  }
  return changes
}

// Compatibility for local requests that were already queued in older versions.
// No scheduled entry point: accept only the exact version explicitly requested.
export async function createProjectPR({ api, reader = api, target, source, expected, install = false }) {
  if (!expected) throw Error('Orcaで依頼する版を選んでください。')
  const pkg = await sourceInfo(reader, source)
  if (pkg.version !== expected) throw Error('配布元が更新されました。再確認してください。')
  const state = await projectState(api, target, source, { pkg, reader })
  if (state.state === 'pending') return state
  if (state.state === 'ready') return { state: install ? 'ready' : 'current' }
  if (install !== (state.state === 'setup'))
    throw Error('プロジェクトの状態が変わりました。再確認してください。')
  const { base, old, paths } = state
  const files = changedFiles(base.entries, old, pkg)
  if (!files.length) return { state: 'current' }
  const root = 'repos/' + repoName(target)
  const uploaded = new Set()
  for (const f of files) {
    if (!f.sha || uploaded.has(f.sha)) continue
    const bytes = await download(reader, pkg, f)
    const blob = await api(root + '/git/blobs', { content: bytes.toString('base64'), encoding: 'base64' })
    if (blob.sha !== f.sha) throw Error('GitHubのファイル照合に失敗しました。')
    uploaded.add(f.sha)
  }
  const put = (path, content) => files.push({ path, mode: '100644', type: 'blob', content })
  put(paths.lock, JSON.stringify(lockFor(pkg), null, 2) + '\n')
  const patch = await api(root + '/git/trees', { base_tree: base.treeId, tree: files })
  const title = `${source} を${install ? '導入' : '更新'}（${pkg.head.slice(0, 8)}）`
  paths.branch += '-' + base.head.slice(0, 10)
  const head = 'refs/heads/' + paths.branch
  let ref
  try {
    ref = await api(root + '/git/ref/heads/' + paths.branch)
  } catch (e) {
    if (e.status !== '404') throw e
  }
  // A previous run may have succeeded in creating the branch but failed before opening the PR.
  if (ref) {
    const existing = await api(root + '/git/commits/' + ref.object.sha)
    if (existing.tree.sha !== patch.sha || existing.parents[0]?.sha !== base.head)
      throw Error('同名のブランチが残っています。内容を確認してから再実行してください。')
  } else {
    const commit = await api(root + '/git/commits', { message: title, tree: patch.sha, parents: [base.head] })
    await api(root + '/git/refs', { ref: head, sha: commit.sha })
  }
  const body = [
    `配布元 [${source}@${pkg.head.slice(0, 8)}](https://github.com/${source}/tree/${pkg.head})`,
    'Codex と Claude Code 用のスキルを更新します。変更内容を確認してマージしてください。',
  ].join('\n\n')
  const pr = await api(root + '/pulls', { title, body, base: state.branch, head: paths.branch })
  return { state: 'pending', url: pr.html_url }
}
