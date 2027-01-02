import { hasCodexHook } from './codex-hook.mjs'
import { randomUUID } from 'node:crypto'
import { requestJobs } from './request-data.mjs'
import { ownerChat } from './remote.mjs'
import { checkFiles, cli, keyFor } from './github.mjs'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
function address(id) {
  if (typeof id !== 'string' || !id) throw Error('依頼先を選び直してください。')
  if (!id.startsWith('paired:')) return { host: 'local', id }
  const [, host, ref, ...rest] = id.split(':')
  if (!uuid.test(host) || !uuid.test(ref) || rest.length) throw Error('端末と対象を確認してください。')
  return { host, id: ref }
}
// Show one line per selected repository. Skill names are not user choices.
function packageLink({ source, head, version, from, action }, pkg) {
  if (pkg) {
    if (
      pkg.name !== source ||
      pkg.head !== head ||
      pkg.version !== version ||
      !['skills', '.agents/skills', '.claude/skills', '', null].includes(pkg.directory)
    )
      throw Error('配布元とスキルの場所を再確認してください。')
    checkFiles(pkg.files)
  }
  const base = 'https://github.com/' + source + '/tree/'
  const path = pkg?.directory ? '/' + pkg.directory : ''
  let link = '[' + source + '](' + base + head + path + ')'
  if (pkg?.directory === null) link += ' (put the entire repository in a folder with the same name)'
  if (pkg?.copies?.length) {
    checkFiles(pkg.copies, true)
    for (const name of new Set(pkg.copies.map((file) => file.path.split('/')[0])))
      link += ' · [`' + name + '/`](' + base + head + '/' + encodeURIComponent(name) + ')'
  }
  if (['update', 'updateProject'].includes(action) && from && from !== head)
    link += ' ([previous version](' + base + from + '))'
  return link
}

// Agent requests have a single format and language across all panels and hosts.
// Only validated repository coordinates and revisions become part of the prompt.
export function brief(request, sources) {
  const jobs = requestJobs(request)
  if (sources && sources.length !== jobs.length) throw Error('配布元をご確認ください。')
  const update = (job) => job.action === 'update' || job.action === 'updateProject'
  const updating = jobs.some(update)
  const mixed = updating && jobs.some((job) => !update(job))
  const items = jobs.map((job, i) => {
    const label = mixed ? (update(job) ? 'Update ' : 'New ') : ''
    return '- ' + label + packageLink(job, sources?.[i])
  })
  const root = request.target ? 'project' : 'bot'
  const task = mixed
    ? 'install the new packages and update the others to the linked versions'
    : updating
      ? 'update the packages to the linked versions'
      : 'install the linked versions'
  const goal = request.target
    ? 'In `' + request.target + '`, please ' + task + '.'
    : mixed
      ? 'In this bot’s `skills/` directory, please ' + task + '. Include all skills and accompanying files.'
      : request.action === 'repair'
        ? 'Please restore only the skills and accompanying files missing from this bot’s `skills/` directory.'
        : updating
          ? 'In this bot’s `skills/` directory, please update all skills and accompanying files from the listed packages to the linked versions.'
          : 'Please install all skills and accompanying files from the listed packages in this bot’s `skills/` directory.'

  // Stage outside the destination: skills add may replace whole directories.
  // Commands are fixed. Never interpolate package data into a shell command.
  const lines = [
    '**Packages**',
    '',
    ...items,
    '',
    '**Request**',
    '',
    goal,
    '',
    '**1. Stage and verify skills**',
    "- For each package, run `npx --yes skills@1.13.1 add SOURCE --agent codex claude-code --copy --skill '*' --yes --no-gitignore` in a fresh temporary directory. Replace SOURCE with the first URL on that package’s line.",
    '- Verify the staged skills against the linked commit, including file modes. Apply only the requested files, preserve unrelated files and stop on conflicts.',
  ]
  if (request.target)
    lines.push('- Include all skills and accompanying files in both `.agents/skills/` and `.claude/skills/`.')
  else {
    if (updating)
      lines.push(
        '- For each update, identify previously managed skills, including renamed or removed ones. Check `skills-lock.json` or the package history. For unrecorded links, verify the target repository and tracked skill path. Stop on unclear ownership or modified local copies.',
        '- Move managed skill symlinks themselves (even if versions match) and obsolete unmodified copies to a backup outside `skills/`. Remove only the corresponding obsolete lock entries. Never write through links or change shared files.',
      )
    lines.push(
      '- Install and verify each requested skill as a regular, independent copy in this bot’s `skills/`. Preserve unrelated skills and the bot’s `.agents/skills` and `.claude/skills` directory links.',
    )
  }
  lines.push(
    '- Merge only complete, verified skill entries into `skills-lock.json` at the ' + root + ' root.',
  )

  if (sources?.some((pkg) => pkg.copies?.length))
    lines.push(
      '',
      '**2. Copy additional folders**',
      '- Copy only the additional folders linked beside each package to the ' +
        root +
        ' root, preserving their relative paths and contents. Leave other files in shared folders intact.',
    )

  const register = sources?.some(hasCodexHook)
  if (register) {
    lines.push(
      '',
      '**3. Register the Codex hook**',
      '- Register this for `game-dev-rta-club/agentic-stack` even if Claude Code is handling the request or the files already match.',
      '- Review `hooks/agentic-stack/codex-session-start.rb` and `hooks/agentic-stack/setup.rb`. Verify both against the linked commit before running anything from this folder.',
      '- From the ' +
        root +
        ' root run `ruby hooks/agentic-stack/setup.rb`. Preserve other hooks. Do not change Claude Code settings or approve the project or hook for the user.',
      '- Verify that the agentic-stack SessionStart command appears exactly once in `.codex/hooks.json` for new sessions. If blocked, explain what remains.',
    )
    if (request.target)
      lines.push('- Include the `.codex/hooks.json` change in the agentic-stack pull request.')
    else
      lines.push('- The bot may link `.agents/skills` to `skills/`. Check the link target before reporting missing skills.')
  }

  lines.push('', '**Report**')
  if (register)
    lines.push(
      '- Report file installation, Codex registration and approval separately. If approval is pending or unknown, explain how to check project trust and `/hooks` in Codex.',
    )
  if (request.target)
    lines.push(
      items.length === 1
        ? '- Open a pull request and include the package’s source link in its description.'
        : '- Open a separate pull request for each package. Include its source link in the description.',
      '- Do not merge. Share the pull request ' + (items.length === 1 ? 'URL' : 'URLs') + ' in this chat.',
    )
  else
    lines.push(register ? '- Please share the result in this chat.' : 'Please share the result in this chat.')
  return lines.join('\n')
}

export function requestSender(exe, createWorkspace, run = cli) {
  async function read(args, host, signal) {
    const reply = JSON.parse(await run(exe, [...args, '--environment', host, '--json'], { signal }))
    if (!reply.ok || !reply.result) throw Error('Orcaの応答を確認できません。')
    return reply.result
  }
  // All reads and name resolution precede the durable reservation. Only the
  // returned function can send, and only the worker calls it after saving.
  async function bot(item, packages, state, signal, sources) {
    const { host, id } = address(item.id)
    if (!uuid.test(id)) throw Error('botのIDを確認してください。')
    if (
      !['install', 'update', 'repair'].includes(state) ||
      (sources && sources.length !== packages.length) ||
      !packages.every((p) => (host === 'local' ? !p.proof : !!p.proof))
    )
      throw Error('botの状態を再確認してください。')
    const body = brief({ action: state, bot: id, packages }, sources)
    const roster = await read(['bot', 'list'], host, signal)
    const found = roster.bots.filter((b) => b.id === id && !b.server && !b.client)
    if (found.length !== 1 || found[0].paused) throw Error('botが不在または一時停止中です。')
    const { dest, folder } = await ownerChat((args) => read(args, host, signal), id)
    if (item.folder && item.folder !== folder) throw Error('botの作業場所が変わりました。')
    return async () => {
      // No --now. A busy bot receives the request after its current turn.
      const { status, receipt } = await read(['agent', 'send', '--id', dest, '--text', body], host, signal)
      if (
        status !== 'accepted' ||
        !receipt?.requestId ||
        !['admitted_queued', 'admitted_submitted'].includes(receipt.delivery)
      )
        throw Error('送信結果を確認できません。')
      return receipt.delivery === 'admitted_queued'
        ? 'ホームチャットで受付済み（送信時は順番待ち）'
        : 'ホームチャットに依頼済み'
    }
  }

  async function project(item, packages, setup, signal, sources) {
    const { host, id } = address(item.id)
    const installed = await read(['agent', 'installed'], host, signal)
    const agent = installed.agents.find((a) => a.default === true)?.id
    if (!agent || !/^[a-z][a-z0-9_-]*$/i.test(agent))
      throw Error('対象の端末で既定のagentを設定してください。')
    const prompt = brief(
      {
        action: setup ? 'setup' : 'updateProject',
        target: item.target,
        packages,
      },
      sources,
    )
    const name = 'packages-' + keyFor(packages[0].source).slice(0, 6) + '-' + randomUUID().slice(0, 8)
    return async () => {
      if (host === 'local') {
        const created = await createWorkspace({
          projectId: id,
          hostId: 'local',
          name,
          agent,
          prompt,
          setup: 'skip',
          open: false,
        })
        if (!created?.workspaceId || !created.terminalId) throw Error('agentの起動を確認できません。')
      } else {
        const { launch } = await read(
          [
            'worktree',
            'create',
            '--repo',
            'id:' + id,
            '--name',
            name,
            '--no-parent',
            '--setup',
            'skip',
            '--agent',
            agent,
            '--prompt',
            prompt,
          ],
          host,
          signal,
        )
        if (!launch?.outcome?.handle || !['journaled', 'handed-to-terminal'].includes(launch.prompt?.outcome))
          throw Error('agentの起動を確認できません。')
      }
      return agent + ' に依頼済み（' + name + '）'
    }
  }
  return { bot, project }
}
