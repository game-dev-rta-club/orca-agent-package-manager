import { hasCodexHook } from './codex-hook.mjs'
import { copyFolder, gitHub, repoName, sourceInfo } from './github.mjs'
import { inspectInstalled, inspectRecorded, listBots } from './local.mjs'
import { projectState } from './projects.mjs'
import { discoverProjects, mapLimited } from './discovery.mjs'
import { checkOverlap } from './request-data.mjs'
import { inventoryToken, observation, scanLine, scanTokens } from './observations.mjs'

const newSource = (name) => ({
  name,
  all: true,
  github: false,
  excludedBots: [],
  includedBots: [],
  excludedProjects: [],
  targets: [],
  skipped: {},
})
const defaults = () => ({
  revision: 0,
  sources: [],
})
const key = 'packages.config.v1'
const botLabelKey = 'packages.botLabels.v1'

// Saved choices outlive their bots. Retain names only while registered or
// temporarily unreachable. A failed read (null) cannot confirm any deletions.
async function savedBotLabels(storage, sources, known, unreachableHosts = []) {
  const ids = new Set(sources.flatMap((s) => [...s.includedBots, ...s.excludedBots]))
  const registered = new Set(known.map((bot) => bot.id))
  const saved = await storage.get(botLabelKey).then(
    (value) => value ?? [],
    () => null,
  )
  const names = new Map()
  for (const entry of [...(Array.isArray(saved) ? saved : []), ...known]) {
    const { id, name } = entry || {}
    if (!ids.has(id) || typeof name !== 'string' || !name.trim() || name === id) continue
    if (registered.has(id) || unreachableHosts === null || unreachableHosts.includes(pairedHost(id)))
      names.set(id, name)
  }
  const labels = [...names].map(([id, name]) => ({ id, name }))
  // Losing a display cache must never prevent checking or clearing an answer.
  if (saved !== null && JSON.stringify(labels) !== JSON.stringify(saved))
    await storage.set(botLabelKey, labels).catch(() => {})
  // A registered bot with no name (even a paused one) can still be identified
  // by ID. Project these entries to Settings without persisting placeholders.
  const unnamed = [...registered].filter((id) => ids.has(id) && !names.has(id))
  return labels.concat(unnamed.map((id) => ({ id, name: '' })))
}

// Older versions stored repo names, not Orca project IDs. Keep explicit registrations
// visible but inactive until the owner chooses the corresponding project.
function migrate(config) {
  return {
    revision: config.revision,
    sources: config.sources.map((old) => {
      if (old.targets)
        return {
          ...old,
          includedBots:
            old.includedBots ?? (old.onlyBots || []).filter((id) => !old.excludedBots.includes(id)),
          excludedProjects: old.excludedProjects ?? [],
        }
      const s = { ...newSource(old.name), all: old.all, skipped: old.skipped || {} }
      const choices = Object.entries(old.choices || {})
      s.excludedBots = old.excludedBots || choices.filter(([, on]) => !on).map(([id]) => id)
      if (old.onlyBots) s.onlyBots = old.onlyBots
      const selected = choices.filter(([, on]) => on).map(([id]) => id)
      if (!s.all && selected.length) {
        s.all = true
        s.onlyBots = selected
        s.includedBots = selected
      }
      const saved =
        old.savedRepos || (config.projects || []).filter((p) => p.source === old.name).map((p) => p.target)
      s.github = old.github ?? saved.length > 0
      s.targets = saved
        .filter((t) => !old.excludedRepos?.includes(t))
        .map((target) => ({
          id: 'previous:' + target,
          name: '旧設定',
          target,
          unavailable: true,
        }))
      return s
    }),
  }
}
const enabled = (s, id) => s.all && (!s.onlyBots || s.onlyBots.includes(id)) && !s.excludedBots.includes(id)
const resolveProject = (projects, id, target) => projects.find((p) => p.id === id && p.target === target)
const skippedProject = (s, id, target, version) =>
  s.skippedProjects?.[id]?.target === target && s.skippedProjects[id].version === version
const pairedHost = (id) => (typeof id === 'string' && id.startsWith('paired:') ? id.split(':')[1] : '')
function setMembership(list, id, include) {
  if (typeof include !== 'boolean') throw Error('対象の設定をご確認ください。')
  return include ? [...new Set([...list, id])] : list.filter((x) => x !== id)
}
function setBotTarget(s, id, include) {
  s.excludedBots = setMembership(s.excludedBots, id, !include)
  s.includedBots = setMembership(s.includedBots, id, include)
  s.reconfirmBots = setMembership(s.reconfirmBots || [], id, false)
}
function includeProject(s, project) {
  if (resolveProject(s.targets, project.id, project.target)) return
  s.targets = s.targets.filter((p) => p.id !== 'previous:' + project.target)
  s.targets.push(project)
}
function excludeProject(s, selected, declined) {
  s.targets = s.targets.filter((p) => p !== selected)
  s.excludedProjects.push(declined ? { ...selected, declined: true } : selected)
}
// Derive the lifetime from the verified operation, not from a flag supplied by the panel.
function deferPackage({ s, state, pkg }, { bot, projectId, target }) {
  if (bot) {
    if (state === 'install') setBotTarget(s, bot, false)
    else {
      s.reconfirmBots = setMembership(s.reconfirmBots || [], bot, false)
      s.skipped[bot] = pkg.version
    }
  } else if (state === 'setup') {
    excludeProject(s, resolveProject(s.targets, projectId, target), true)
  } else {
    s.skippedProjects ??= {}
    s.skippedProjects[projectId] = { target, version: pkg.version }
  }
}

export function errorText(e) {
  if (e.code === 'EACCES' || e.code === 'EPERM') return 'フォルダへのアクセス権を確認してください。'
  if (e.code === 'EEXIST') return '既存のデータと競合しています。'
  if (e instanceof SyntaxError) return 'データを読み取れません。形式をご確認ください。'
  return String(e.message || '確認に失敗しました。').slice(0, 220)
}

export function manager(
  storage,
  {
    root,
    api = gitHub(),
    clock = Date.now,
    listProjects = async () => ({ projects: [] }),
    remote,
    sender,
    report,
  } = {},
) {
  const cache = new Map()
  let roster
  async function allBots(force = false) {
    const local = await listBots(root)
    local.labels = local.bots.map(({ id, name }) => ({ id, name }))
    if (!remote?.roster) return local
    try {
      if (force || !roster || clock() - roster.at >= 60000) {
        roster = { at: clock(), ...(await remote.roster()) }
      }
      // A deleted bot can leave its folder behind. Use the CLI for membership,
      // including paused bots, and local files only to fill in a registered name.
      const labels = roster.labels || []
      const registered = new Set([...roster.localIds, ...labels.map((b) => b.id)])
      const files = local.labels.filter((b) => registered.has(b.id))
      local.labels = [...files, ...labels, ...roster.paired]
      local.unreachableHosts = roster.unreachableHosts
      local.bots = local.bots.filter((b) => roster.localIds.includes(b.id))
      local.bots.push(...roster.paired)
    } catch {
      roster = undefined
      local.bots = []
      local.labels = []
      local.unreachableHosts = null
      local.warnings.push('Orcaでbotの一覧を取得できません。再確認してください。')
    }
    return local
  }
  function receipt(s, slot, version, state) {
    const saved = s.requests?.[slot]
    if (!saved || saved.version !== version) return
    // Losing the peer's scan, or gaining it after an older "check" request,
    // must not invite a second request for the same package version.
    const paired = slot.startsWith('bot:paired:') && !['current', 'linked', 'conflict'].includes(state)
    if (paired && (state === 'remote' || saved.state === 'remote')) return saved
    // A single repository request can still be in progress as files appear.
    // Retain its receipt across upgrades from the old install/repair states.
    if (state === 'update' && ['install', 'repair', 'setup'].includes(saved.state) && !saved.installed)
      return { ...saved, state }
    if (saved.state !== state) return
    if (state === 'setup' && saved.installed) return // Obsolete configuration-only request.
    return saved
  }
  // Reserve all the packages together before the single handoff. A lost
  // reply must not invite an automatic second send, even after a restart.
  async function commitSelection(c, { plans, postponed, slot, input, send, signal, guard, dest }) {
    await guard?.()
    if (signal?.aborted) throw Error('操作を中止しました。')
    const before = structuredClone(c)
    // Save the visible choices and reserve the outgoing message in one write.
    if (input.projectId) {
      for (const { s } of [...plans, ...postponed]) includeProject(s, dest)
    }
    for (const plan of postponed) deferPackage(plan, input)
    const at = clock()
    const entries = plans.map(({ s, pkg, state }) => {
      if (input.action === 'requestBot') {
        setBotTarget(s, input.bot, true)
        delete s.skipped[input.bot]
      } else {
        cache.delete(input.target + ':' + s.name)
        if (s.skippedProjects) delete s.skippedProjects[input.projectId]
      }
      s.requests ??= {}
      const entry = {
        version: pkg.version,
        state,
        at,
        uncertain: true,
        label: '送信結果を確認できません',
        ...(input.projectId ? { projectId: input.projectId } : {}),
      }
      s.requests[slot] = entry
      return entry
    })
    c.revision++
    await storage.set(key, structuredClone(c))
    // Storage is asynchronous. If the workspace changed while saving, no
    // send has started, so we can safely restore the previous receipts.
    try {
      await guard?.()
      if (signal?.aborted) throw Error('操作を中止しました。')
    } catch (error) {
      await storage.set(key, { ...before, revision: c.revision })
      throw error
    }
    if (!plans.length) return '見送りを保存しました。'
    try {
      const label = await send()
      for (const entry of entries) {
        entry.label = label
        entry.uncertain = false
      }
    } catch {
      const saved = postponed.length ? '見送りは保存済みです。' : ''
      throw Error(saved + '依頼が届いた可能性があります。再依頼の前にチャットや作業場所を確認してください。')
    }
    await storage.set(key, c)
    return input.retryAt !== undefined ? '再依頼しました。' : '依頼を送信しました。'
  }
  const fresh = (record, version) =>
    record &&
    !record.loading &&
    record.version === version &&
    clock() - record.time < (record.error ? 60000 : 900000)
  async function cached(id, fn, force, version) {
    let record = cache.get(id)
    if (force || !fresh(record, version)) {
      // Invalidating a key during an in-flight check must also discard its eventual result.
      const previous = record?.value
      record = { loading: true, version }
      cache.set(id, record)
      try {
        record.value = await fn(previous)
      } catch (error) {
        record.error = error
      }
      record.time = clock()
      record.loading = false
    }
    if (record.error) throw record.error
    return record.value
  }
  async function config() {
    const value = await storage.get(key)
    return value == null ? defaults() : migrate(structuredClone(value))
  }
  async function discover(warnings, hostId = '') {
    if (hostId) {
      try {
        return await remote.projects(hostId)
      } catch {
        warnings.push('リモートに接続できません。端末のOrcaとペアリングをご確認ください。')
        return []
      }
    }
    try {
      const { projects, truncated } = await discoverProjects(listProjects)
      if (truncated) warnings.push('Orcaのプロジェクト一覧が一部省略されています。')
      return projects
    } catch {
      warnings.push('Orcaのプロジェクトを取得できません。再確認してください。')
      return []
    }
  }
  async function liveProject(id, target) {
    return resolveProject(await discover([], pairedHost(id)), id, target)
  }
  // A successful source check supplies the validator for the next check.
  // Keep the short error backoff unless the user explicitly retries.
  const source = ({ name, folders = [] }, { force = false, check = true } = {}) =>
    cached(
      name,
      (previous) => sourceInfo(api, name, previous, folders),
      force || (check && !cache.get(name)?.error),
      JSON.stringify(folders),
    )
  let lastReport = 0,
    lastRevision = -1
  // A paired Mac can open these bots even if it has no bots of its own.
  const hasPeers = () => roster?.hasPeers ?? !!roster?.paired.length
  // A panel scan already checked the sources. Standalone reports must also
  // notice a new version while another Mac is viewing one of our bots.
  async function reportLocal(c, bots, force = false, packages) {
    if (!report || !hasPeers()) return
    if (!force && lastRevision === c.revision && clock() - lastReport < 30000) return
    const tokens = []
    for (const s of c.sources) {
      if (!s.all) continue
      const pkg = packages ? packages.get(s.name) : await source(s).catch(() => null)
      for (const bot of bots) {
        if (bot.paired || !enabled(s, bot.id) || !roster.localIds.includes(bot.id)) continue
        if (!pkg) {
          const verified = await inspectRecorded(bot, s.name, storage).catch(() => null)
          if (verified?.inventory) tokens.push(inventoryToken(bot.id, s, verified))
          continue
        }
        const status = await inspectInstalled(bot, pkg, storage).catch(() => ({ state: 'conflict' }))
        tokens.push(...scanTokens(bot.id, pkg, status))
        // Other installations may still be tracking only skills. Keep that
        // report separate and never replace the host's full installation record.
        if (pkg.copies) {
          const skills = { ...pkg, version: pkg.skillVersion, copies: undefined }
          const base = await inspectInstalled(bot, skills, storage, false).catch(() => ({
            state: 'conflict',
          }))
          tokens.push(...scanTokens(bot.id, skills, base))
        }
      }
    }
    report(scanLine(tokens))
    lastReport = clock()
    lastRevision = c.revision
  }
  async function refreshLocal() {
    if (!report || !remote?.roster) return
    const c = await config()
    if (c.sources.some((s) => s.all)) await reportLocal(c, (await allBots()).bots, true)
  }
  const readPeer = async (id) => {
    const host = pairedHost(id)
    if (!host || !remote?.observations) return
    try {
      return await remote.observations(host)
    } catch {
      return undefined
    }
  }
  async function inspectBot(bot, pkg, peer, save = true) {
    if (bot.paired) return peer?.(bot.id.split(':')[2], pkg, cache.get(pkg.name)?.time) || { state: 'remote' }
    const local = await inspectInstalled(bot, pkg, storage, save)
    return {
      state: local.state,
      // A shared link can change independently of the last verified version.
      from: local.changedLink || (local.state === 'update' && local.from === pkg.head) ? null : local.from,
      ...(local.links
        ? { links: local.changedLink ? 'copy' : 'keep', proof: observation(bot.id, pkg, local) }
        : {}),
    }
  }
  const project = (target, pkg, force, save = true) => {
    const id = target + ':' + pkg.name
    return cached(
      id,
      async () => {
        const {
          state,
          private: privateSource,
          url,
          warning,
          head,
        } = await projectState(api, target, pkg.name, { pkg, storage, save })
        return { state, private: privateSource, url, warning, head }
      },
      force,
      pkg.version,
    )
  }
  async function snapshot(
    force = false,
    resolveScope = null,
    defer,
    { refreshRoster = force, checkSources = true } = {},
  ) {
    const c = await config()
    // Invalidate the last paired scan once, then stop polling an empty source list.
    if (!c.sources.length && roster) {
      if (hasPeers()) report?.(scanLine([]))
      roster = undefined
    }
    const { bots, warnings, labels, unreachableHosts } = c.sources.length
      ? await allBots(refreshRoster)
      : { bots: [], warnings: [], labels: [] }
    const botLabels = await savedBotLabels(storage, c.sources, labels, unreachableHosts)
    const packages = new Map()
    let reportChanged = false
    const rows = [],
      sources = []
    const scope = typeof resolveScope === 'function' ? await resolveScope(bots, c.sources) : null
    const focused = scope?.kind === 'bot' ? scope.id : null
    const inView = (p) => !scope || (scope.kind === 'project' && p.id === scope.id)
    const active = c.sources.filter((s) => s.github).flatMap((s) => s.targets.filter(inView))
    // Resolve an unanswered project only when open and GitHub integration is on.
    const currentProject = scope?.kind === 'project' && c.sources.some((s) => s.github) ? scope.id : ''
    const locations = currentProject ? [...active, { id: currentProject, hostName: '接続先' }] : active
    const hosts = [
      ...new Map(
        locations.filter((p) => pairedHost(p.id)).map((p) => [pairedHost(p.id), p.hostName]),
      ).entries(),
    ]
    const projects = locations.some((p) => !pairedHost(p.id)) ? await discover(warnings) : []
    function candidate(s, projects) {
      if (!currentProject || !s.github || [...s.targets, ...s.excludedProjects].some(inView)) return {}
      const item = projects.find((p) => inView(p) && p.target !== s.name)
      return item ? { candidate: item } : {}
    }
    const peer = c.sources.some((s) => s.all) ? await readPeer(focused) : undefined
    bots.sort((a, b) => a.name.localeCompare(b.name, 'ja'))
    for (const s of c.sources) {
      const selected = s.targets.map((p) =>
        !s.github || !inView(p) || pairedHost(p.id)
          ? p
          : resolveProject(projects, p.id, p.target) || { ...p, unavailable: true },
      )
      const row = {
        name: s.name,
        folders: s.folders ?? [],
        all: s.all,
        github: s.github,
        head: '',
        time: 0,
        excludedBots: s.excludedBots,
        includedBots: s.includedBots,
        excludedProjects: s.excludedProjects,
        ...candidate(s, projects),
        targets: selected,
        onlyBots: s.onlyBots || null,
      }
      sources.push(row)
      let pkg
      if (s.all || s.github)
        try {
          const prior = cache.get(s.name)?.value
          pkg = await source(s, { force, check: checkSources })
          row.available = pkg.available
          if (hasCodexHook(pkg)) row.codexHook = true
          row.directory = pkg.directory
          if (s.all && prior?.version !== pkg.version) reportChanged = true
          packages.set(s.name, pkg)
          row.version = pkg.version
          row.head = pkg.head
          row.time = cache.get(s.name).time
        } catch (e) {
          if (s.all) reportChanged = true
          row.error = errorText(e)
        }
      for (const bot of bots) {
        if (scope && bot.id !== focused && !s.skipped[bot.id]) continue
        const item = {
          bot: bot.id,
          source: s.name,
          version: pkg?.version || '',
          to: pkg?.head || '',
          state: 'off',
        }
        rows.push(item)
        const activeBot = enabled(s, bot.id)
        // A declined package stays out of notifications. When its workspace is
        // open the inventory can still show the actual local installation.
        if (!activeBot && !(bot.id === focused && s.all && s.excludedBots.includes(bot.id))) continue
        if (!pkg) {
          if (activeBot) item.state = 'unknown'
          continue
        }
        try {
          const actual = await inspectBot(bot, pkg, bot.id === focused ? peer : null)
          if (!activeBot) {
            item.observed = actual.state
            continue
          }
          Object.assign(item, actual)
          if (actual.state === 'conflict')
            item.error = '別端末でスキルを照合できません。botのある端末で詳細を確認してください。'
          if (['remote', 'update'].includes(actual.state) && s.skipped[bot.id] === pkg.version) {
            item.state = 'skipped'
            item.observed = actual.state
          }
          const request = receipt(s, 'bot:' + bot.id, pkg.version, item.state)
          if (request) item.request = request
          if (
            s.reconfirmBots?.includes(bot.id) &&
            (request || ['current', 'linked', 'skipped'].includes(item.state))
          )
            item.reconfirm = true
        } catch (e) {
          if (!activeBot) {
            item.observed = 'conflict'
            continue
          }
          item.state = 'conflict'
          item.error = errorText(e)
        }
      }
    }
    await reportLocal(c, bots, force || reportChanged, packages)
    function checksFor(sources) {
      const checks = []
      for (const s of sources) {
        if (!s.version || !s.github) continue
        // Several Orca installations can point at a single GitHub repository.
        // Opening a project is read-only. Save the answer only on confirmation.
        const visible = s.candidate ? [...s.targets, s.candidate] : s.targets
        const available = visible.filter((p) => inView(p) && !p.unavailable && p.target !== s.name)
        for (const target of new Set(available.map((p) => p.target))) {
          checks.push({
            target,
            source: s.name,
            current: s.version,
            projects: available.filter((p) => p.target === target),
          })
        }
      }
      return checks
    }
    async function inspect({ target, source: s, current, projects }) {
      const item = { target, source: s, projects, state: 'error' }
      try {
        const state = await project(target, packages.get(s), force)
        item.state = state.state
        const src = c.sources.find((v) => v.name === s)
        const request = receipt(src, 'project:' + target, current, item.state)
        if (request) item.request = request
        if (item.state === 'update') item.from = state.head
        if (
          item.state === 'update' &&
          !request &&
          projects.every((p) => skippedProject(src, p.id, target, current))
        )
          item.skipped = true
        if (state.warning) item.warning = state.warning
        item.private = state.private
        if (state.url) item.url = state.url
      } catch (e) {
        item.error = errorText(e)
      }
      return item
    }
    const data = {
      revision: c.revision,
      focused,
      ...(scope ? { scope } : {}),
      bots: bots.map(({ id, name }) => ({ id, name })),
      botLabels,
      rows,
      sources,
      projects: [],
      warnings,
    }
    // Keep the panel usable even while a paired machine is asleep. Don't expose a PR
    // action for a remembered project until its identity has been checked again.
    if (hosts.length) {
      async function withPaired(current) {
        const messages = [...warnings]
        const found = await mapLimited(hosts, 3, async ([id, name]) => {
          if (!current()) return []
          const errors = []
          const items = await discover(errors, id)
          for (const e of errors) messages.push(name + '　' + e)
          return items
        })
        const remoteProjects = found.flat()
        const resolved = sources.map((s) =>
          !s.github
            ? s
            : {
                ...s,
                ...candidate(s, remoteProjects),
                targets: s.targets.map((p) =>
                  !inView(p) || !pairedHost(p.id)
                    ? p
                    : resolveProject(remoteProjects, p.id, p.target) || { ...p, unavailable: true },
                ),
              },
        )
        const results = await mapLimited(checksFor(resolved), 3, (task) => (current() ? inspect(task) : null))
        return { ...data, sources: resolved, projects: results.filter(Boolean), warnings: messages }
      }
      if (!defer) return withPaired(() => true)
      defer(withPaired)
      return { ...data, checking: Math.max(1, active.length) }
    }
    const todo = []
    for (const task of checksFor(sources)) {
      if (force || !fresh(cache.get(task.target + ':' + task.source), task.current)) todo.push(task)
      else data.projects.push(await inspect(task))
    }
    if (!todo.length) return data
    async function complete(current) {
      const more = await mapLimited(todo, 3, (task) => (current() ? inspect(task) : null))
      const projects = [...data.projects, ...more.filter(Boolean)].sort(
        (a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target),
      )
      return { ...data, projects }
    }
    if (!defer) return complete(() => true)
    defer(complete)
    return { ...data, checking: todo.length }
  }

  // One active workspace per selection. Resolve the destination once and
  // recheck install vs. update for every row, including the first one.
  async function submit(c, input, signal, guard, folder) {
    const { action, retryAt, additional = [], deferred = [] } = input
    const forBot = action === 'requestBot' || action === 'deferBot' || action === 'skip'
    const skip = action === 'skip' || action === 'skipProject'
    const deferOnly = action === 'deferBot' || action === 'deferProject'
    const deferAll = skip || deferOnly
    const primary = action === 'requestSetup' ? 'setup' : 'update'
    if (
      !Array.isArray(additional) ||
      !Array.isArray(deferred) ||
      (forBot
        ? !input.bot || input.projectId !== undefined || input.target !== undefined
        : !input.projectId || input.bot !== undefined) ||
      (deferred.length && (deferAll || retryAt !== undefined)) ||
      (additional.length && (skip || retryAt !== undefined)) ||
      (deferAll && retryAt !== undefined) ||
      [...additional, ...deferred].some(
        (x) =>
          !x ||
          typeof x !== 'object' ||
          ['action', 'bot', 'target', 'projectId', 'retryAt', 'additional', 'deferred'].some((k) => k in x),
      )
    )
      throw Error('選択したパッケージを確認してください。')
    const selected = [input, ...additional, ...deferred]
    const requestCount = deferAll ? 0 : 1 + additional.length
    const hasDeferrals = deferOnly || deferred.length > 0
    const target = forBot ? null : repoName(input.target)
    const slot = forBot ? 'bot:' + input.bot : 'project:' + target
    const seen = new Set()
    const sources = selected.map((row) => {
      const name = repoName(row.source)
      if (seen.has(name)) throw Error('同じパッケージが選ばれています。')
      seen.add(name)
      const s = c.sources.find((x) => x.name === name)
      if (!s) throw Error('配布元が登録されていません。')
      if (forBot) {
        if (!enabled(s, input.bot)) throw Error('このbotは対象外です。')
      } else {
        const selected = resolveProject(s.targets, input.projectId, target)
        const unanswered = ![...s.targets, ...s.excludedProjects].some((p) => p.id === input.projectId)
        if (
          !s.github ||
          target === name ||
          (!selected && !(unanswered && row.projectState && row.to && !skip))
        )
          throw Error('このプロジェクトは対象外です。Orcaの接続先を確認してください。')
      }
      return { s, item: row }
    })
    const dest = forBot
      ? (await allBots(true)).bots.find((b) => b.id === input.bot)
      : await liveProject(input.projectId, target)
    if (!dest)
      throw Error(
        forBot
          ? '対象のbotが見つかりません。'
          : 'このプロジェクトは対象外です。Orcaの接続先を確認してください。',
      )
    const peer = forBot && (await readPeer(dest.id))
    // Nothing is saved or sent until the entire visible selection passes.
    const verified = await mapLimited(sources, 3, async ({ s, item }) => {
      const pkg = await source(s, { force: !skip, check: !skip || !!dest.paired })
      if (pkg.version !== item.version || (item.to && item.to !== pkg.head))
        throw Error(s.name + ' に新しい版が届きました。内容を再確認してください。')
      const data = { source: s.name, head: pkg.head, version: pkg.version }
      let state, links
      if (forBot) {
        // This parallel recheck is read-only. Only serialized scans save observations.
        const local = await inspectBot(dest, pkg, peer, false)
        state = local.state
        if (state !== item.state || local.from !== item.from || local.proof !== item.proof)
          throw Error('botの状態が変わりました。再確認してください。')
        if (skip && state !== 'update') throw Error('スキップできる更新がありません。')
        if (
          !['install', 'update'].includes(state) ||
          (state === 'update' && s.skipped[dest.id] === pkg.version) ||
          (dest.paired && !local.proof)
        )
          throw Error('このbotの状態を再確認してください。')
        if (dest.paired) data.proof = local.proof
        else data.from = local.from
        links = local.links
      } else {
        const status = await project(target, pkg, !skip, false)
        state = status.state
        const expected = item.projectState === undefined ? primary : item.projectState
        if (state === 'update' && status.head) data.from = status.head
        if (
          !['setup', 'update'].includes(expected) ||
          (item === input && action !== 'deferProject' && expected !== primary) ||
          (hasDeferrals && !item.projectState) ||
          state !== expected ||
          (item.from !== undefined && item.from !== status.head) ||
          item.installed === true ||
          (item.private !== undefined && item.private !== status.private)
        )
          throw Error('プロジェクトの状態が変わりました。再確認してください。')
        if (state === 'update' && skippedProject(s, dest.id, target, pkg.version))
          throw Error('このバージョンはスキップ中です。')
      }
      const prior = receipt(s, slot, pkg.version, state)
      if (retryAt !== undefined) {
        if (
          !prior ||
          prior.at !== retryAt ||
          (prior.projectId && prior.projectId !== dest.id) ||
          (forBot && s.reconfirmBots?.includes(dest.id))
        )
          throw Error('依頼の状態が変わりました。再確認してください。')
      } else if (prior) throw Error('この版は依頼済みです。')
      return { s, pkg: links ? { ...pkg, links } : pkg, state, data }
    })
    // Only the left column may contribute skills, conflict checks or a prompt.
    const plans = verified.slice(0, requestCount)
    const postponed = verified.slice(requestCount)
    const commit = (send) =>
      commitSelection(c, { plans, postponed, slot, input: { ...input, target }, send, signal, guard, dest })
    if (!plans.length) return commit()
    if (!sender) throw Error('Orcaの依頼先を確認してください。')
    const [first] = plans
    checkOverlap(plans.map((p) => p.pkg))
    // Homogeneous requests retain their previous format. For a mixed list,
    // only verified updates carry the flag, regardless of selection order.
    const mixed = plans.some((p) => p.state !== first.state)
    const packages = plans.map(({ state, data }) =>
      mixed && state === 'update' ? { ...data, update: true } : data,
    )
    const send = forBot
      ? await sender.bot(
          dest.paired ? { ...dest, folder } : dest,
          packages,
          mixed ? 'install' : first.state,
          signal,
          plans.map((p) => p.pkg),
        )
      : await sender.project(
          dest,
          packages,
          mixed || first.state === 'setup',
          signal,
          plans.map((p) => p.pkg),
        )
    return commit(send)
  }

  async function act(input, signal, guard, folder) {
    const c = await config()
    if (input.revision !== c.revision) throw Error('設定が変わりました。再確認してください。')
    if (
      [
        'requestBot',
        'requestSetup',
        'requestUpdate',
        'deferBot',
        'deferProject',
        'skip',
        'skipProject',
      ].includes(input.action)
    )
      return submit(c, input, signal, guard, folder)
    const name = repoName(input.source)
    const s = c.sources.find((x) => x.name === name)
    const action = input.action
    if (!s && action !== 'add') throw Error('配布元が登録されていません。')
    let note = '保存しました。'
    if (action === 'add') {
      if (s) throw Error('登録済みです。')
      await source({ name }, { force: true })
      c.sources.push(newSource(name))
      note = name + ' を登録しました。'
    } else if (action === 'remove') {
      c.sources = c.sources.filter((v) => v !== s)
      for (const id of cache.keys()) if (id === name || id.endsWith(':' + name)) cache.delete(id)
      note = '登録を外しました。インストール済みのファイルは残ります。'
    } else if (action === 'folder') {
      const folders = s.folders ?? []
      if (
        !copyFolder(input.folder) ||
        typeof input.value !== 'boolean' ||
        folders.includes(input.folder) === input.value
      )
        throw Error('コピーするフォルダを確認してください。')
      const next = setMembership(folders, input.folder, input.value).sort()
      // Validate additions against the live tree. Removing a vanished folder
      // must still be possible, and never deletes files on the user's machine.
      if (input.value) await source({ name, folders: next }, { force: true })
      else cache.delete(name)
      s.folders = next
    } else if (action === 'default' || action === 'github') {
      if (typeof input.value !== 'boolean') throw Error('連携の設定をご確認ください。')
      if (action === 'default') s.all = input.value
      else s.github = input.value
    } else if (action === 'expandBots') {
      delete s.onlyBots
    } else if (action === 'selectProject' || action === 'ignoreProject' || action === 'restoreProject') {
      const target = repoName(input.target)
      const selected = resolveProject(s.targets, input.projectId, target)
      const excluded = resolveProject(s.excludedProjects, input.projectId, target)
      if (action === 'restoreProject' && excluded && !selected) {
        const project = await liveProject(input.projectId, target)
        if (!project || target === name) throw Error('プロジェクトの接続先を確認してください。')
        s.excludedProjects = s.excludedProjects.filter((p) => p !== excluded)
        s.targets.push(project)
        note = 'プロジェクトの通知を再開しました。'
      } else if (action === 'ignoreProject' && selected) {
        excludeProject(s, selected, input.declined === true)
        note = 'このプロジェクトを対象から外しました。インストール済みのファイルは残ります。'
      } else if (action === 'selectProject' && input.value === false && (selected || excluded)) {
        s.targets = s.targets.filter((p) => p !== selected)
        s.excludedProjects = s.excludedProjects.filter((p) => p !== excluded)
        note = '回答を消しました。依頼履歴とスキップは残ります。'
      } else if (
        (action === 'ignoreProject' || input.value === true) &&
        ![...s.targets, ...s.excludedProjects].some((p) => p.id === input.projectId)
      ) {
        const project = await liveProject(input.projectId, target)
        if (!project || target === name) throw Error('OrcaのプロジェクトとGitHubの接続先を確認してください。')
        s.targets = s.targets.filter((p) => p.id !== 'previous:' + target)
        if (action === 'ignoreProject') s.excludedProjects.push(project)
        else s.targets.push(project)
      } else throw Error('対象のプロジェクトを確認してください。')
    } else if (action === 'resumeProject') {
      const target = repoName(input.target)
      if (
        !resolveProject(s.targets, input.projectId, target) ||
        !skippedProject(s, input.projectId, target, input.version)
      )
        throw Error('スキップしたバージョンが変わりました。再確認してください。')
      delete s.skippedProjects[input.projectId]
      note = 'スキップを取り消しました。'
    } else if (action === 'clearBot') {
      const id = input.bot
      if (![...s.includedBots, ...s.excludedBots].includes(id)) throw Error('回答が見つかりません。')
      s.includedBots = s.includedBots.filter((x) => x !== id)
      s.excludedBots = s.excludedBots.filter((x) => x !== id)
      s.reconfirmBots = setMembership(s.reconfirmBots || [], id, true)
      note = '回答を消しました。依頼履歴とスキップは残ります。'
    } else if (action === 'toggle') {
      const id = input.bot
      if (!s.excludedBots.includes(id) && !(await allBots(true)).bots.some((b) => b.id === id))
        throw Error('対象のbotが見つかりません。')
      if (typeof input.value !== 'boolean') throw Error('対象の設定をご確認ください。')
      setBotTarget(s, id, input.value)
      note = input.value ? '対象にしました。' : 'このbotを対象から外しました。'
    } else if (action === 'resume') {
      const bot = (await allBots(true)).bots.find((b) => b.id === input.bot)
      if (!bot) throw Error('対象のbotが見つかりません。')
      if (!input.version || s.skipped[bot.id] !== input.version)
        throw Error('スキップしたバージョンが変わりました。再確認してください。')
      delete s.skipped[bot.id]
      note = 'スキップを取り消しました。'
    } else throw Error('操作を確認できません。')
    c.revision++
    await storage.set(key, c)
    return note
  }
  return { snapshot, act, refreshLocal }
}
