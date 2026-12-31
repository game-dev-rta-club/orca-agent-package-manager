import { createProjectPR } from '../src/projects.mjs'
import { blobId } from '../src/github.mjs'

export const src = 'game-dev-rta-club/agentic-stack'
export const dest = 'sample/target'

// A returning user with a repository already linked. New installations start empty.
export const configured = () => ({
  revision: 0,
  sources: [
    {
      name: src,
      all: true,
      github: false,
      excludedBots: [],
      includedBots: [],
      excludedProjects: [],
      targets: [],
      skipped: {},
    },
  ],
})
export const savedSettings = () => new Map([['packages.config.v1', configured()]])
export const raw = (files) =>
  Object.entries(files).map(([path, content]) => {
    const bytes = Buffer.from(content)
    return { path, type: 'blob', mode: '100644', size: bytes.length, sha: blobId(bytes), bytes }
  })
export function repository() {
  let rev = 1,
    source = [],
    target = [],
    files = new Map(),
    writes = [],
    open = [],
    branches = {}
  const metadata = {
    [src]: { full_name: src, private: true, owner: { login: 'game-dev-rta-club' } },
    [dest]: { full_name: dest, private: true, owner: { login: 'sample' }, default_branch: 'main' },
  }
  const extras = new Map()
  function addSource(name, contents) {
    metadata[name] = { full_name: name, private: true, owner: { login: name.split('/')[0] } }
    const entries = raw(contents)
    extras.set(name, entries)
    for (const f of entries) files.set(f.sha, f.bytes)
  }
  function change(version, custom) {
    rev++
    source = raw(
      custom || { 'skills/example/SKILL.md': 'version ' + version, 'skills/example/ref/data.txt': 'data' },
    )
    for (const f of source) files.set(f.sha, f.bytes)
  }
  change(1)
  let posted
  async function api(path, body) {
    const [, owner, repo, ...parts] = path.split('/')
    const name = owner + '/' + repo
    if (!metadata[name]) throw Error('unexpected repository ' + name)
    const tail = parts.join('/')
    if (body) writes.push({ name, tail, body })
    if (!tail) return metadata[name]
    if (tail.startsWith('commits/'))
      return {
        sha: String(rev).padStart(40, 'a'),
        commit: { tree: { sha: 'base' }, committer: { date: '2026-12-30T00:00:00Z' } },
      }
    if (tail === 'git/trees/base?recursive=1')
      return { truncated: false, tree: name === src ? source : extras.get(name) || target }
    if (tail.startsWith('git/blobs/')) {
      const file = files.get(parts[2])
      if (!file) throw Error('missing blob')
      return { encoding: 'base64', content: file.toString('base64') }
    }
    if (tail === 'git/blobs') {
      const bytes = Buffer.from(body.content, 'base64'),
        sha = blobId(bytes)
      files.set(sha, bytes)
      return { sha }
    }
    if (tail === 'git/trees') {
      posted = body.tree
      return { sha: 'change' }
    }
    if (tail === 'git/commits') return { sha: 'commit' }
    if (tail === 'git/refs') {
      branches[body.ref] = body
      return {}
    }
    if (tail.startsWith('git/ref/heads/')) {
      if (branches[tail.replace('git/ref/', 'refs/')]) return { object: { sha: 'commit' } }
      throw Object.assign(Error('HTTP 404'), { status: '404' })
    }
    if (tail === 'git/commits/commit')
      return { tree: { sha: 'change' }, parents: [{ sha: String(rev).padStart(40, 'a') }] }
    if (tail.startsWith('pulls?')) return open
    if (tail === 'pulls') {
      const pr = {
        head: { repo: metadata[dest], ref: body.head },
        base: { ref: body.base || 'main' },
        body: body.body,
        html_url: 'https://github.com/sample/target/pull/1',
      }
      open.push(pr)
      return pr
    }
    throw Error('Unexpected request ' + tail)
  }
  function merge() {
    for (const f of posted) {
      target = target.filter((v) => v.path !== f.path)
      if (f.sha === null) continue
      if (f.content != null) {
        const [item] = raw({ [f.path]: f.content })
        files.set(item.sha, item.bytes)
        target.push(item)
      } else target.push(f)
    }
    open = []
    rev++
  }
  return {
    api,
    metadata,
    writes,
    change,
    addSource,
    merge,
    get source() {
      return source
    },
    get target() {
      return target
    },
    get patch() {
      return posted
    },
  }
}

// Simulate a recipient that finishes a PR immediately; no Orca process is started.
export function projectRecipient(api) {
  return {
    project: async (project, packages, setup) => async () => {
      for (const pkg of packages)
        await createProjectPR({
          api,
          source: pkg.source,
          target: project.target,
          expected: pkg.version,
          install: setup && !pkg.update,
        })
      return 'テスト用agentに依頼済み'
    },
  }
}
