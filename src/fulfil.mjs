// Legacy requests already queued before plain-language handoffs. Neither
// new bot nor new project requests invoke this entry point.
import { realpath } from 'node:fs/promises'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { cli, gitHub, repoName, sourceInfo } from './github.mjs'
import { githubOrigin } from './discovery.mjs'
import { applyLocal, inspectLocal, listBots } from './local.mjs'
import { createProjectPR } from './projects.mjs'
import { observation } from './observations.mjs'
import { checkOverlap, requestJobs } from './request-data.mjs'

async function verifiedPackage(job, api) {
  const source = repoName(job.source)
  if (!/^[a-f0-9]{64}$/.test(job.version) || !/^[a-f0-9]{40}$/.test(job.head))
    throw Error('依頼の版を確認してください。')
  const pkg = await sourceInfo(api, source)
  if (pkg.version !== job.version || pkg.head !== job.head)
    throw Error('配布元が変わりました。再確認してください。')
  return pkg
}

async function apply(job, pkg, { api, cwd, root }) {
  const source = pkg.name
  if (job.action === 'setup' || job.action === 'updateProject') {
    const target = repoName(job.target)
    const origin = githubOrigin(await cli('git', ['-C', cwd, 'remote', 'get-url', 'origin']))
    if (origin !== target) throw Error('作業場所のGitHub接続先が一致しません。')
    return createProjectPR({
      api,
      target,
      source,
      expected: pkg.version,
      install: job.action === 'setup',
    })
  }
  const dir = await realpath(cwd)
  const { bots } = await listBots(root)
  const bot = bots.find((b) => b.id === job.bot && b.dir === dir)
  if (!bot) throw Error('依頼先のbotと作業場所が一致しません。')
  const status = await inspectLocal(bot, pkg)
  if (['linked', 'current'].includes(status.state)) return { state: status.state, head: pkg.head }
  const matches =
    job.proof === undefined ? status.from === job.from : observation(bot.id, pkg, status) === job.proof
  if (job.action !== 'check' && (status.state !== job.action || !matches))
    throw Error('依頼後にbotの状態が変わりました。')
  await applyLocal(api, bot, pkg, status.state)
  const after = await inspectLocal(bot, pkg)
  if (after.state !== 'current') throw Error('導入後の版を確認できません。')
  return { state: 'current', head: pkg.head }
}

// Keep accepting the one-package requests already in users' chat queues.
export async function fulfil(job, { api = gitHub(), cwd = process.cwd(), root } = {}) {
  return apply(job, await verifiedPackage(job, api), { api, cwd, root })
}

export async function fulfilSelection(input, { api = gitHub(), cwd = process.cwd(), root } = {}) {
  const jobs = requestJobs(input)
  const packages = []
  for (const job of jobs) packages.push(await verifiedPackage(job, api))
  checkOverlap(packages)
  // The bot has a single staging directory. Work sequentially, and don't
  // roll back another package's successful install or already opened PR.
  const results = []
  for (const [i, job] of jobs.entries()) {
    try {
      const { state, head, url } = await apply(job, packages[i], { api, cwd, root })
      results.push({ source: job.source, state, head: head || job.head, ...(url ? { url } : {}) })
    } catch (error) {
      results.push({ source: job.source, state: 'error', error: error.message })
    }
  }
  return results
}

// macOS temporary paths can start with /var or /tmp while the module URL
// resolves under /private. Comparing the raw argv path silently skipped work.
if (process.argv[1] && fileURLToPath(import.meta.url) === (await realpath(process.argv[1]).catch(() => ''))) {
  try {
    if (process.argv[2] === '--stdin') {
      const results = await fulfilSelection(JSON.parse(await text(process.stdin)))
      console.log(JSON.stringify(results))
      if (results.some((r) => r.state === 'error')) process.exitCode = 1
    } else {
      const result = await fulfil(JSON.parse(process.argv[2]))
      console.log(JSON.stringify({ state: result.state, head: result.head, url: result.url }))
    }
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
  }
}
