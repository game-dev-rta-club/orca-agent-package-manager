import { access } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { cli, repoName } from './github.mjs'

export function githubOrigin(remote) {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)([\w.-]+\/[\w.-]+\/?)$/i.exec(
      remote.trim(),
    )
  if (!match) return null
  try {
    return repoName(match[1])
  } catch {
    return null
  }
}

export async function mapLimited(items, limit, fn) {
  const output = []
  let next = 0
  async function run() {
    while (next < items.length) {
      const i = next++
      output[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, run))
  return output
}

async function origin(path) {
  try {
    // Avoid picking up an enclosing repository if this project has been moved.
    await access(join(path, '.git'))
    return githubOrigin(await cli('git', ['-C', path, 'remote', 'get-url', 'origin']))
  } catch {
    // Removed projects, git repos with no origin and inaccessible folders are not targets.
    return null
  }
}

export async function discoverProjects(listProjects) {
  const { projects, truncated } = await listProjects()
  // A checkout is selectable by Orca project ID. Neither a name nor an origin is an identity.
  const local = projects.filter(
    (p) => p.kind === 'git' && p.hostId === 'local' && !p.hidden && p.id && isAbsolute(p.path),
  )
  const found = await mapLimited(local, 4, async ({ id, name, path }) => {
    const target = await origin(path)
    return target ? { id, name: name || target, target } : null
  })
  const unique = new Map(found.filter(Boolean).map((p) => [p.id, p]))
  return {
    projects: [...unique.values()].sort(
      (a, b) => a.name.localeCompare(b.name, 'ja') || a.target.localeCompare(b.target),
    ),
    truncated,
  }
}
