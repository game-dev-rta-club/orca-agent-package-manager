import { existsSync } from 'node:fs'
import { manager, errorText } from './manager.mjs'
import { locateWorkspace, visibleSnapshot, statusItem } from './focus.mjs'
import { cli } from './github.mjs'
import { isPackageManager, pairedProjects } from './remote.mjs'
import { requestSender } from './requests.mjs'

function orcaExecutable() {
  return (
    [process.env.ORCA_CLI_COMMAND, '/Applications/Orca.app/Contents/Resources/bin/orca'].find(
      (p) => p && existsSync(p),
    ) || 'orca'
  )
}
export async function openPanel(panelId, run = cli) {
  if (panelId !== 'panel' && panelId !== 'settings') throw Error('パネルを選択してください。')
  const exe = orcaExecutable()
  const list = JSON.parse(await run(exe, ['plugin', 'list', '--environment', 'local', '--json']))
  const match = list.result.plugins.filter(isPackageManager)
  if (match.length !== 1) throw Error('パネルを選択してください。')
  const result = JSON.parse(
    await run(exe, [
      'plugin',
      'open',
      match[0].pluginKey,
      '--panel',
      panelId,
      '--environment',
      'local',
      '--json',
    ]),
  )
  if (!result.ok || result.result?.panelId !== panelId) throw Error('パネルを選択してください。')
}

const peerRetryDelays = [1000, 4000, 12000, 30000]

export function start(orca, options = {}) {
  const app = manager(orca.storage, {
    listProjects: () => orca.host.call('project.list', {}),
    ...options,
  })
  let stopped = false,
    workspaceId = '',
    epoch = 0,
    controller = new AbortController(),
    bar = Promise.resolve(),
    latest = null,
    timer,
    debounce,
    peerRetry,
    peerAttempt = 0,
    generation = 0,
    projectQueue = Promise.resolve(),
    chain = Promise.resolve()
  const run = (fn) => {
    const job = chain.then(() => {
      if (!stopped) return fn()
    })
    chain = job.catch(() => {})
    return job
  }
  function accept({ panel, signal }) {
    if (
      signal.aborted ||
      stopped ||
      panel.surface !== 'panel' ||
      !['panel', 'settings'].includes(panel.contributionId)
    )
      throw Error('パッケージ画面を開いてください。')
    return panel.contributionId
  }
  function publish(data) {
    if (stopped) return
    latest = visibleSnapshot(data, epoch)
    orca.panels.post('packages.changed', latest)
    const current = latest
    // Serialize status writes so a delayed reply cannot supersede a later workspace.
    bar = bar
      .then(async () => {
        if (!stopped && latest === current) await orca.host.call('statusBar.update', statusItem(current))
      })
      .catch(() => orca.log('ステータスバーを更新できませんでした。'))
    return bar
  }
  function switchTo(next) {
    if (next === workspaceId) return
    workspaceId = next
    epoch++
    generation++
    clearTimeout(peerRetry)
    peerAttempt = 0
    controller.abort()
    controller = new AbortController()
    if (latest) {
      // Clear old actions immediately, even while a remote machine is slow or asleep.
      void publish({
        ...latest,
        scope: { kind: next ? 'loading' : 'none' },
        focused: null,
        checking: 0,
        sources: latest.sources.map(({ candidate, ...source }) => source),
        rows: latest.skipped,
        projects: [],
      })
    }
  }
  async function readActive() {
    const context = await orca.host.call('workspace.readContext', {})
    return context?.workspaceId || ''
  }
  // A sleeping Mac, a restarting plugin or a missed CLI reply can leave a
  // brief gap. Retry only the active view, then fall back to the minute tick.
  function retryPeer(data, current) {
    clearTimeout(peerRetry)
    const missing = data.rows.filter((r) => r.bot === data.focused && r.state === 'remote')
    const locating = data.scope?.kind === 'unavailable' && workspaceId.startsWith('folder:')
    if (!missing.length && !locating) {
      peerAttempt = 0
      return
    }
    if (peerAttempt >= peerRetryDelays.length) return
    if (peerAttempt < 2) for (const row of missing) row.checkingPeer = true
    peerRetry = setTimeout(() => {
      void run(() => {
        if (!current()) return
        peerAttempt++
        return scan()
      }).catch((e) => orca.log(errorText(e)))
    }, peerRetryDelays[peerAttempt])
    peerRetry.unref?.()
  }
  async function scan({ force = false, settings = false, checkSources = !settings } = {}) {
    if (force || !epoch) {
      const before = epoch
      const active = await readActive().catch(() => '')
      if (before === epoch) switchTo(active)
    }
    const id = ++generation
    const current = () => !stopped && id === generation
    const target = workspaceId
    const { signal } = controller
    let complete
    const resolve = (bots, sources) =>
      sources.length ? locateWorkspace(orca, options.remote, target, bots, sources, signal) : { kind: 'none' }
    const data = await app.snapshot(
      force,
      resolve,
      (fn) => {
        complete = fn
      },
      {
        refreshRoster: settings || force || ['loading', 'unavailable'].includes(latest?.scope.kind),
        checkSources,
      },
    )
    if (!current()) {
      if (stopped) return
      if (!latest)
        await publish({
          ...data,
          scope: { kind: 'loading' },
          focused: null,
          checking: 0,
          sources: data.sources.map(({ candidate, ...source }) => source),
        })
      return latest
    }
    if (force) peerAttempt = 0
    retryPeer(data, current)
    await publish(data)
    if (complete && current()) {
      // A slow response must never put a removed project back in the panel.
      projectQueue = projectQueue
        .then(async () => {
          if (!current()) return
          const finished = await complete(current)
          if (current()) await run(() => current() && publish(finished))
        })
        .catch((e) => orca.log(errorText(e)))
    }
    return latest
  }
  const background = () => run(() => scan()).catch((e) => orca.log(errorText(e)))
  // The entry point determines the screen. A one-shot hint only directs an
  // explicit "add" or "edit" link within settings, even on a cold mount.
  let settingsTarget
  async function navigate(panel, target) {
    settingsTarget = target
    try {
      await (options.openPanel ?? openPanel)(panel)
      // A notification panel that is already open can have a filter applied.
      if (panel === 'panel') orca.panels.post('packages.showNotifications', {})
      return { opened: true }
    } catch {
      if (settingsTarget === target) settingsTarget = undefined
      return { opened: false }
    }
  }
  orca.panels.handle('packages.navigate', (input, ctx) => {
    const from = accept(ctx)
    if (from === 'settings' && input?.panel === 'panel') return navigate('panel')
    if (from !== 'panel' || input?.panel !== 'settings') throw Error('パネルを選択してください。')
    const target = input.target
    if (target?.add === true) return navigate('settings', { add: true })
    if (target?.source && latest?.sources.some((s) => s.name === target.source))
      return navigate('settings', { source: target.source })
    return navigate('settings')
  })
  orca.panels.handle('packages.read', (input, ctx) => {
    const settings = accept(ctx) === 'settings'
    const target = settings && settingsTarget
    if (target) settingsTarget = undefined
    return run(async () => {
      // Reopening Settings should reflect a deletion immediately, without
      // invalidating the package and project caches on GitHub.
      const snapshot = await scan({ force: input?.refresh === true, settings })
      return target ? { ...snapshot, settingsTarget: target } : snapshot
    })
  })
  orca.panels.handle('packages.act', (input, ctx) => {
    if (
      accept(ctx) === 'settings' &&
      !(input?.action === 'selectProject' && input.value === false) &&
      ![
        'add',
        'remove',
        'folder',
        'default',
        'github',
        'expandBots',
        'clearBot',
        'resume',
        'resumeProject',
      ].includes(input?.action)
    )
      throw Error('依頼は通知画面から行ってください。')
    return run(async () => {
      let note, error
      try {
        const guard = async () => {
          const active = await readActive()
          const scope = latest?.scope
          const recipient =
            input.action === 'requestBot' || input.action === 'deferBot'
              ? scope?.kind === 'bot' && scope.id === input.bot
              : scope?.kind === 'project' && scope.id === input.projectId
          if (!active || stopped || input.epoch !== epoch || active !== workspaceId || !recipient)
            throw Error('作業場所が変わりました。依頼先を再確認してください。')
        }
        const scoped = ['requestBot', 'requestSetup', 'requestUpdate', 'deferBot', 'deferProject'].includes(
          input.action,
        )
        if (scoped) await guard()
        note = await app.act(input, ctx.signal, scoped ? guard : null, workspaceId)
      } catch (e) {
        error = errorText(e)
      }
      return { data: await scan({ checkSources: false }), ...(error ? { error } : { note }) }
    })
  })
  orca.commands.register('packages.open', async () => {
    if (!(await navigate('panel')).opened) return 'Open Packages in the right sidebar.'
  })
  orca.commands.register('packages.refresh', () =>
    run(async () => {
      const data = await scan({ force: true })
      return data.checking ? 'Checking GitHub projects…' : 'Package check complete.'
    }),
  )
  let terminals = new Set()
  orca.events.on('workspace.changed', ({ context }) => {
    if (stopped) return
    const id = context?.workspaceId || ''
    // Orca also emits this event on terminal renames and closes.
    const ids = (context?.terminals || []).map((t) => t.id)
    const opened = ids.some((key) => !terminals.has(key))
    terminals = new Set(ids)
    if (id === workspaceId && !opened) return
    switchTo(id)
    clearTimeout(debounce)
    debounce = setTimeout(background, 120)
    debounce.unref?.()
  })
  // Share one tick for local reports and the regular panel refresh. If a
  // remote reading is missing, check the open workspace again next minute.
  let minutes = 0
  timer = setInterval(() => {
    minutes = (minutes + 1) % 5
    if (!minutes || latest?.rows.some((r) => r.state === 'remote') || latest?.scope.kind === 'unavailable')
      void background()
    else if (options.report) void run(app.refreshLocal).catch((e) => orca.log(errorText(e)))
  }, 60000)
  timer.unref?.()
  const ready = background()
  return {
    ready,
    stop() {
      stopped = true
      controller.abort()
      clearInterval(timer)
      clearTimeout(debounce)
      clearTimeout(peerRetry)
    },
  }
}
let instance
export default function activate(orca) {
  const exe = orcaExecutable()
  instance = start(orca, {
    remote: pairedProjects(exe),
    report: (line) => orca.log(line),
    sender: requestSender(exe, (params) => orca.host.call('workspace.create', params)),
  })
}
export function deactivate() {
  instance?.stop()
}
