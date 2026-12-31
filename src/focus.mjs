// The public context has a workspace ID, not an individual chat ID.
// Resolve local paths only against the local roster. Never match a display name.
export async function locateWorkspace(orca, remote, workspaceId, bots, sources, signal) {
  if (!workspaceId) return { kind: 'none' }
  const unavailable = { kind: 'unavailable' }
  try {
    const { workspaces, truncated } = await orca.host.call('workspace.list', {}, { signal })
    const matches = workspaces.filter((w) => w.id === workspaceId)
    if (matches.length > 1 || truncated) return unavailable
    const [w] = matches
    if (w && (!w.hostId || w.hostId === 'local')) {
      const local = bots.filter((b) => !b.paired && b.dir && b.dir === w.path)
      if (local.length === 1) return { kind: 'bot', id: local[0].id }
      if (local.length || w.kind === 'folder' || !w.projectId) return { kind: 'none' }
      return { kind: 'project', id: w.projectId, ...(w.project ? { name: w.project } : {}) }
    }
    if (w && !w.hostId.startsWith('runtime:')) return { kind: 'none' }
    if (!remote?.locate) return unavailable
    const folder = workspaceId.startsWith('folder:')
    if (!sources.some((s) => (folder ? s.all : s.github))) return { kind: 'none' }
    const host = w ? w.hostId.slice('runtime:'.length) : ''
    if (w && !host) return unavailable
    return (await remote.locate(workspaceId, host, bots, signal)) || unavailable
  } catch {
    return unavailable
  }
}

// Project once for both surfaces. Settings retain all saved choices, including
// skipped versions. The panel never receives an unrelated actionable row.
export function visibleSnapshot(data, epoch) {
  const { scope } = data
  const rows = scope.kind === 'bot' ? data.rows.filter((r) => r.bot === scope.id) : []
  const projects =
    scope.kind === 'project'
      ? data.projects.flatMap((p) => {
          const projects = p.projects.filter((v) => v.id === scope.id)
          return projects.length ? [{ ...p, projects }] : []
        })
      : []
  const skipped = data.rows.filter((r) => r.state === 'skipped')
  const relevant = data.sources.filter((s) =>
    scope.kind === 'bot'
      ? rows.some((r) => r.source === s.name && r.state !== 'off')
      : scope.kind === 'project' && s.github && (s.candidate || s.targets.some((p) => p.id === scope.id)),
  )
  const problems = relevant.filter((s) => s.error).map((s) => s.name)
  const unavailable =
    scope.kind === 'project' &&
    relevant.some((s) => s.targets.some((p) => p.id === scope.id && p.unavailable))
  return { ...data, scope, epoch, rows, projects, skipped, problems, unavailable }
}

const badges = {
  warning: '⚠️ Packages · Check needed',
  update: '🔴 Packages · Update available',
  install: '🔴 Packages · Not installed',
  partial: '🔴 Packages · Incomplete',
  remote: '🟠 Packages · Not checked',
  target: '🟠 Packages · Preferences',
}
export function statusItem(data) {
  const kinds = data.problems.map(() => 'warning')
  if (data.unavailable) kinds.push('warning')
  for (const r of data.rows) {
    if (r.error || r.request?.uncertain || r.state === 'conflict') kinds.push('warning')
    else if (r.reconfirm) kinds.push('target')
    else if (!r.request) {
      if (r.state === 'remote') kinds.push('remote')
      if (r.state === 'repair') kinds.push('warning')
      if (['install', 'update'].includes(r.state)) kinds.push(r.partial ? 'partial' : r.state)
    }
  }
  for (const p of data.projects) {
    if (p.skipped && !p.error && !p.request) continue
    if (p.error || p.warning || p.request?.uncertain) kinds.push('warning')
    else if (!p.request && p.state === 'setup') kinds.push(p.partial ? 'partial' : 'install')
    else if (!p.request && p.state === 'update') kinds.push('update')
  }
  const top = Object.keys(badges).find((k) => kinds.includes(k))
  return {
    id: 'notice',
    visible: !!top,
    text: (badges[top] || 'Packages') + (kinds.length > 1 ? ' +' + (kinds.length - 1) : ''),
    tone: top === 'warning' ? 'warning' : 'accent',
    tooltip: top ? 'Open package notifications for this workspace (' + kinds.length + ')' : 'Packages',
  }
}
