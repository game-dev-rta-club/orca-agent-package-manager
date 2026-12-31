import { cli } from './github.mjs'
import { githubOrigin, mapLimited } from './discovery.mjs'
import { fromScan } from './observations.mjs'

// Only read diagnostics from the published plugin or an explicit local install.
// Paired computers can still be running the pre-catalog display name.
export const isPackageManager = (plugin) =>
  ['local.agent-package-manager', 'game-dev-rta-club.agent-package-manager'].includes(plugin.pluginKey) &&
  ['Agent Package Manager for Orca', 'orca-agent-package-manager'].includes(plugin.name) &&
  plugin.status === 'running' &&
  !plugin.needsReconsent

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const local = (p) =>
  (!p.executionHostId || p.executionHostId === 'local') && !p.hidden && !p.hiddenAt && !p.sshConnectionId

// Keep routing and the final pre-send check on the same definition of an owner's home.
export async function ownerChat(query, botId) {
  const { chats } = await query(['bot', 'chats', '--bot', botId])
  const homes = chats.filter((c) => c.home === true && c.homeOf === 'owner' && c.closed === false)
  if (homes.length !== 1 || !uuid.test(homes[0].id)) throw Error('botのホームチャットを確認してください。')
  const chat = homes[0].id
  const dest = 'orca_session_id:' + chat
  const details = await query(['agent', 'show', dest])
  if (details.kind !== 'chat' || ![chat, dest].includes(details.orcaSessionId))
    throw Error('botのホームチャットが変わりました。')
  const places = details.places || []
  const folder = places.length === 1 && places[0].hostId === 'local' ? places[0].worktreeId : null
  return { dest, folder }
}

// Resolve projects only through saved pairings. Never transport credentials, paths or
// remote URLs to the panel, and never interpret a paired path on this machine.
export function pairedProjects(exe, run = cli) {
  async function read(args, signal) {
    const response = JSON.parse(await run(exe, [...args, '--json'], { signal }))
    if (!response.ok || !response.result) throw Error('Orcaの接続を確認してください。')
    return response.result
  }
  async function hosts(signal = AbortSignal.timeout(3000)) {
    const { environments } = await read(['environment', 'list'], signal)
    return environments
      .filter((e) => uuid.test(e.id) && typeof e.name === 'string' && e.name.trim())
      .map(({ id, name }) => ({ id, name }))
  }
  async function projects(hostId) {
    const signal = AbortSignal.timeout(5500)
    const host = (await hosts(signal)).find((h) => h.id === hostId)
    if (!host) throw Error('ペアリングを確認してください。')
    const query = (cmd, action) => read([cmd, action, '--environment', host.id], signal)
    const [{ setups }, { repos }] = await Promise.all([query('project', 'setups'), query('repo', 'list')])
    const ready = new Map(
      setups
        .filter((s) => s.kind === 'git' && s.hostId === 'local' && local(s) && s.setupState === 'ready')
        .map((s) => [s.repoId, s]),
    )
    const found = []
    for (const r of repos) {
      const setup = ready.get(r.id)
      const origin = r.gitRemoteIdentity
      if (!setup || !uuid.test(r.id) || !local(r) || r.kind !== 'git' || origin?.remoteName !== 'origin')
        continue
      // A fork can have an Orca project ID for its upstream. Require agreement.
      const target = typeof origin.remoteUrl === 'string' && githubOrigin(origin.remoteUrl)
      if (
        !target ||
        origin.canonicalKey?.toLowerCase() !== 'github.com/' + target ||
        setup.projectId?.toLowerCase() !== 'github:' + target
      )
        continue
      found.push({
        id: 'paired:' + host.id + ':' + r.id,
        hostName: host.name,
        name: r.displayName || setup.displayName || target,
        target,
      })
    }
    return found.sort((a, b) => a.name.localeCompare(b.name, 'ja') || a.target.localeCompare(b.target))
  }
  // Only list bots whose address maps unambiguously to a pairing on this Mac.
  async function roster() {
    const signal = AbortSignal.timeout(5000)
    const [paired, { bots, unreachable = [], truncated }] = await Promise.all([
      hosts(signal),
      read(['bot', 'list', '--environment', 'local'], signal),
    ])
    if (truncated) throw Error('Orcaでbotの一覧を取得できません。再確認してください。')
    // Orca reports unreachable servers by name, even if --on requires an ID.
    // A missing bot on one of these hosts is not evidence of deletion.
    const unreachableHosts = paired
      .filter((host) => unreachable.some((server) => server.name === host.name))
      .map((host) => host.id)
    const localIds = []
    const out = []
    const labels = []
    for (const bot of bots) {
      if (!uuid.test(bot.id) || typeof bot.name !== 'string' || !bot.name.trim() || bot.client) continue
      const offline = bot.paused || bot.chats?.home === false
      if (!bot.server) {
        // Orca may still know the name while local metadata is unavailable.
        labels.push({ id: bot.id, name: bot.name })
        if (!offline) localIds.push(bot.id)
        continue
      }
      const matches = paired.filter((h) => h.id === bot.server.on || h.name === bot.server.on)
      if (matches.length !== 1) continue
      const [host] = matches
      const id = 'paired:' + host.id + ':' + bot.id
      // An ID fallback must not replace a previously confirmed display name.
      const name = bot.name === bot.id ? id : bot.name + '（' + host.name + '）'
      if (!offline) out.push({ id, name, paired: true })
      else labels.push({ id, name })
    }
    return { localIds, paired: out, labels, unreachableHosts, hasPeers: paired.length > 0 }
  }
  // A paired workspace may be absent from workspace.list. Resolve it on the
  // paired machine. Paths and chat data stay out of storage and panel events.
  async function locate(workspaceId, hostId, bots, signal) {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(7000)])
    const query = (host, args) => read([...args, '--environment', host], bounded)
    let matches
    if (workspaceId.startsWith('folder:')) {
      const candidates = bots.filter(({ id }) => {
        const [prefix, host, bot, ...rest] = id.split(':')
        return (
          prefix === 'paired' &&
          !rest.length &&
          uuid.test(host) &&
          uuid.test(bot) &&
          (!hostId || hostId === host)
        )
      })
      matches = await mapLimited(candidates, 3, async ({ id }) => {
        const [, host, bot] = id.split(':')
        const home = await ownerChat((args) => query(host, args), bot)
        return home.folder === workspaceId ? { kind: 'bot', id } : null
      })
    } else {
      const paired = (await hosts(bounded)).filter((h) => !hostId || h.id === hostId)
      matches = (
        await mapLimited(paired, 3, async (h) => {
          const { worktrees, truncated } = await query(h.id, ['worktree', 'list'])
          if (truncated) throw Error('作業場所の一覧が省略されています。')
          return worktrees
            .filter(
              (w) =>
                w.hostId === 'local' &&
                uuid.test(w.repoId) &&
                (workspaceId === w.id || (w.identity?.key && workspaceId === 'identity:' + w.identity.key)),
            )
            .map((w) => ({ kind: 'project', id: 'paired:' + h.id + ':' + w.repoId }))
        })
      ).flat()
    }
    const found = matches.filter(Boolean)
    return found.length === 1 ? found[0] : null
  }
  // Read only this plugin's in-memory diagnostics, once per focused host.
  // Folder installs and GitHub installs have different publisher keys.
  async function observations(host) {
    if (!uuid.test(host)) return
    const signal = AbortSignal.timeout(3500)
    const query = (...args) => read(['plugin', ...args, '--environment', host], signal)
    const { plugins } = await query('list')
    const matches = plugins.filter((p) => isPackageManager(p) && !p.isDev)
    if (matches.length !== 1) return
    const key = matches[0].pluginKey
    const result = await query('logs', key)
    if (result.pluginKey === key && Array.isArray(result.lines)) return fromScan(result.lines)
  }
  return { hosts, projects, roster, locate, observations }
}
