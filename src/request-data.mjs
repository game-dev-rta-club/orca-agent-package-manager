import { repoName } from './github.mjs'

// One destination per message. In an installation list only, an existing
// package can require an update. Never accept arbitrary per-row actions.
export function requestJobs({ action, bot, target, packages }) {
  const project = action === 'setup' || action === 'updateProject'
  if (project) {
    if (bot !== undefined || target !== repoName(target)) throw Error('プロジェクトを確認してください。')
  } else if (
    !['install', 'update', 'repair', 'adopt'].includes(action) ||
    target !== undefined ||
    typeof bot !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(bot)
  )
    throw Error('botと依頼内容を確認してください。')
  if (!Array.isArray(packages) || !packages.length) throw Error('パッケージを選択してください。')
  const seen = new Set()
  return packages.map((item) => {
    const { source, head, version, proof, from, update } = item
    if (source !== repoName(source) || source === target || seen.has(source))
      throw Error('選んだ配布元が重複しているか、導入先と同じです。')
    seen.add(source)
    if (
      typeof head !== 'string' ||
      typeof version !== 'string' ||
      !/^[a-f0-9]{40}$/.test(head) ||
      !/^[a-f0-9]{64}$/.test(version) ||
      (update !== undefined && (update !== true || !['install', 'setup'].includes(action))) ||
      Object.keys(item).some((key) => !['source', 'head', 'version', 'proof', 'from', 'update'].includes(key))
    )
      throw Error('依頼の版と対象を確認してください。')
    const operation = update ? (project ? 'updateProject' : 'update') : action
    const common = { action: operation, source, head, version }
    if (project) {
      if (
        proof !== undefined ||
        (from !== undefined &&
          (operation !== 'updateProject' || typeof from !== 'string' || !/^[a-f0-9]{40}$/.test(from)))
      )
        throw Error('プロジェクトの依頼内容を確認してください。')
      return { ...common, target, ...(from ? { from } : {}) }
    }
    if (proof !== undefined) {
      if (from !== undefined || typeof proof !== 'string' || !/^[a-f0-9]{24}(\.[a-f0-9]{24})?$/.test(proof))
        throw Error('別端末の照合結果を確認してください。')
      return { ...common, bot, proof }
    }
    if (from !== null && (typeof from !== 'string' || !/^[a-f0-9]{40}$/.test(from)))
      throw Error('botの変更前の版を確認してください。')
    return { ...common, bot, from }
  })
}

// Detect conflicting selections before creating a PR or changing the first file.
export function checkOverlap(packages) {
  const owners = new Map()
  const paths = new Set()
  const parents = new Set()
  for (const pkg of packages) {
    for (const { path } of pkg.copies ?? []) {
      const key = path.normalize('NFC').toLowerCase()
      const parts = key.split('/')
      if (paths.has(key) || parents.has(key)) throw Error('コピー先が別のパッケージと重複しています。')
      paths.add(key)
      while (parts.length > 1) {
        parts.pop()
        const dir = parts.join('/')
        if (paths.has(dir)) throw Error('コピー先が別のパッケージと重複しています。')
        parents.add(dir)
      }
    }
    for (const file of pkg.files) {
      const name = file.path.split('/')[0]
      const key = name.toLowerCase()
      const owner = owners.get(key)
      if (owner && owner !== pkg.name)
        throw Error(
          owner + ' と ' + pkg.name + ' に同名のスキル「' + name + '」があります。片方を選んでください。',
        )
      owners.set(key, pkg.name)
    }
  }
}
