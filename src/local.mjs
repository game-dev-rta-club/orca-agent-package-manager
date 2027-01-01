import { skillNames, fingerprint, reference, readReference, managed } from './references.mjs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { lstat, realpath, mkdir, readdir, readFile, rename, rm, writeFile, chmod } from 'node:fs/promises'
import { keyFor, blobId, download, readLock, lockFor } from './github.mjs'

export const botRoot = join(homedir(), '.orca', 'bots')
const stat = (file) =>
  lstat(file).catch((e) => {
    if (e.code !== 'ENOENT') throw e
  })
const lockPath = (bot, source) => join(bot.dir, '.orca-agent-package-manager', keyFor(source) + '.json')
async function directory(path, optional = false) {
  const s = await stat(path)
  if (!s && optional) return false
  if (!s?.isDirectory() || (await realpath(path)) !== path)
    throw Error('リンクまたは不正なフォルダのため変更できません。')
  return true
}
async function regular(file) {
  const s = await stat(file)
  if (!s?.isFile() || s.size > 2 * 1024 * 1024 || s.nlink > 1)
    throw Error('通常のファイル以外が含まれています。')
  return readFile(file)
}
async function identity(dir) {
  await directory(dir)
  const { id, name } = JSON.parse(await regular(join(dir, 'bot.json')))
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id) || typeof name !== 'string') throw Error('bot情報を確認できません。')
  return { id, name, dir }
}

export async function listBots(root = botRoot) {
  const bots = [],
    warnings = []
  if (!(await directory(root, true))) return { bots, warnings }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const dir = join(root, entry.name)
    if (!(await stat(join(dir, 'bot.json')))) continue
    try {
      bots.push(await identity(dir))
    } catch {
      warnings.push(entry.name + ' のbot情報を確認できません。')
    }
  }
  return {
    bots: bots.filter((b) => {
      if (bots.filter((x) => x.id === b.id).length === 1) return true
      warnings.push(b.name + ' のbot IDが重複しています。')
      return false
    }),
    warnings,
  }
}

async function filesAt(base, name) {
  const result = []
  async function walk(path) {
    for (const e of await readdir(join(base, path), { withFileTypes: true })) {
      const rel = path + '/' + e.name
      if (e.isDirectory()) {
        await walk(rel)
        continue
      }
      if (!e.isFile() || result.length >= 500) throw Error(name + ' に未管理のファイルかリンクがあります。')
      const file = join(base, rel)
      result.push({
        path: rel.normalize('NFC'),
        sha: blobId(await regular(file)),
        mode: (await lstat(file)).mode & 0o111 ? '100755' : '100644',
      })
    }
  }
  await walk(name)
  return result
}

// Only read the selected paths. Never follow an intermediate symlink or
// recursively claim a shared directory such as instructions/.
async function inspectCopies(root, copies, actual) {
  const checked = new Map()
  for (const [path] of copies ?? []) {
    const parts = path.split('/')
    let parent = root
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part)
      if (!checked.has(parent)) checked.set(parent, await directory(parent, true))
      if (!checked.get(parent)) break
    }
    if (!checked.get(parent)) continue
    const file = join(root, path)
    const info = await stat(file)
    if (!info) continue
    if (!info.isFile() || (await realpath(file)).normalize('NFC') !== file.normalize('NFC'))
      throw Error('同名のファイルや外部リンクがあります。' + path)
    const mode = info.mode & 0o111 ? '100755' : '100644'
    actual.set(path, fingerprint([{ path, sha: blobId(await regular(file)), mode }]))
  }
}

// Old queued requests still use the original on-disk lock and may only apply
// against that exact baseline. New notifications only inspect the files.
export function inspectLocal(bot, pkg, transaction = false) {
  if (pkg.copies?.length) throw Error('コピーするフォルダを確認してください。')
  return scan(bot, pkg.name, reference(pkg), transaction)
}
export async function inspectInstalled(bot, pkg, storage, save = true) {
  const key = 'packages.skills.v1.' + bot.id
  const records = (await storage.get(key)) ?? {}
  const prior = records[pkg.name]
  const result = await scan(bot, pkg.name, reference(pkg), false, records)
  if (save && result.record && JSON.stringify(result.record) !== JSON.stringify(prior))
    await storage.set(key, { ...records, [pkg.name]: result.record })
  const { record, ...status } = result
  return status
}

// A failed upstream check on the host need not block a paired Mac with a
// fresh source. Use history only to identify files to read again, never as
// evidence of what is still installed. Do not advance the saved reference.
export async function inspectRecorded(bot, source, storage) {
  const records = await storage.get('packages.skills.v1.' + bot.id)
  const history = records?.[source]
  const known = readReference(history?.installed ?? history?.recent?.[0])
  if (known) return scan(bot, source, known, false, records)
}

async function scan(bot, sourceName, wanted, transaction, records) {
  if ((await identity(bot.dir)).id !== bot.id) throw Error('botが変更されました。')
  const base = join(bot.dir, 'skills'),
    file = lockPath(bot, sourceName)
  const metadata = await directory(dirname(file), true)
  if (metadata && !transaction && (await stat(join(dirname(file), 'pending'))))
    throw Error(
      '処理中または中断された更新があります。.orca-agent-package-manager/pending を確認してください。',
    )
  const disk = metadata && (await stat(file)) ? reference(readLock(await regular(file), sourceName)) : null
  const current = new Map(managed(wanted))
  const history = records?.[sourceName]
  let old = readReference(history?.installed) ?? disk
  const recent = (history?.recent ?? []).map(readReference)
  const names = [...new Set([...wanted.skills, ...(old?.skills ?? [])].map(([name]) => name))]
  const overlaps = (n) => names.some((x) => x.toLowerCase() === n.toLowerCase())
  // Include claimed names even when the corresponding directory is missing.
  // A newer source on a paired Mac may introduce one of these names.
  const occupied = new Set()
  function otherPackage(source, skills) {
    if (skills.some(overlaps)) throw Error(source + ' が同じ名前のスキルを管理しています。')
    for (const name of skills) occupied.add(name.toLowerCase())
  }
  for (const [source, info] of Object.entries(records ?? {})) {
    if (source !== sourceName && info.installed) {
      otherPackage(
        source,
        info.installed.skills.map(([name]) => name),
      )
      if (wanted.copies && info.installed.copies) {
        const claimed = new Set(info.installed.copies.map(([path]) => path.normalize('NFC').toLowerCase()))
        if (wanted.copies.some(([path]) => claimed.has(path.normalize('NFC').toLowerCase())))
          throw Error('コピー先が別のパッケージと重複しています。')
      }
    }
  }
  if (metadata) {
    for (const name of await readdir(dirname(file))) {
      if (!/^[a-f0-9]{16}\.json$/.test(name) || join(dirname(file), name) === file) continue
      const raw = await regular(join(dirname(file), name))
      const other = readLock(raw, JSON.parse(raw).name)
      otherPackage(other.name, skillNames(other.files))
    }
  }
  const actual = new Map(),
    linked = []
  if (await directory(base, true)) {
    const entries = await readdir(base)
    for (const name of entries) occupied.add(name.toLowerCase())
    for (const name of names) {
      const path = join(base, name)
      if ((await stat(path))?.isSymbolicLink()) {
        // The notification scan counts a linked skill just like a copy. The
        // legacy writer must never stage or replace a link, even in a mix.
        const resolved = await realpath(path).catch(() => null)
        if (!resolved?.endsWith('/skills/' + name) || (!records && old) || !entries.includes(name))
          throw Error(name + ' のリンク先を確認してください。')
        const files = await filesAt(dirname(resolved), name)
        if (!files.some((f) => f.path === name + '/SKILL.md'))
          throw Error(name + ' のリンク先を確認してください。')
        const hash = fingerprint(files)
        if (!records && hash !== current.get(name))
          throw Error(name + ' のリンク先に差分があります。リンク先で更新してください。')
        if (records) actual.set(name, hash)
        linked.push(name)
        continue
      }
      if (!(await directory(path, true))) continue
      if (!entries.includes(name)) throw Error(name + ' の大文字と小文字が競合しています。')
      actual.set(name, fingerprint(await filesAt(base, name)))
    }
  }
  if (!records && linked.length) {
    if (linked.length !== names.length)
      throw Error('一部が外部リンクです。リンク先と導入状況をご確認ください。')
    return { state: 'linked', from: wanted.head, names, present: [...actual.keys()] }
  }

  await inspectCopies(bot.dir, wanted.copies, actual)
  const exact = (ref) => {
    if (!ref) return false
    const expected = managed(ref)
    return actual.size === expected.length && expected.every(([name, hash]) => actual.get(name) === hash)
  }
  const inventory = {
    actual,
    linked,
    occupied,
    ...(wanted.copies && { copyPaths: wanted.copies.map(([path]) => path) }),
  }
  // A request is never proof of installation. Even when a previous release
  // was requested just before HEAD moved, only accept a complete file match.
  if (records && exact(wanted)) {
    const state = linked.length === wanted.skills.length ? 'linked' : 'current'
    return { state, from: wanted.head, inventory, record: { installed: wanted } }
  }
  const matched = recent.find(exact)
  if (matched) old = matched
  else if (exact(disk) || (disk?.version === wanted.version && !exact(old))) old = disk
  const expected = old ? new Map(managed(old)) : current
  const changedLink = linked.some((name) => actual.get(name) !== current.get(name))
  for (const [name, hash] of actual) {
    // A different linked version can be installed as a bot-local copy
    // without writing to the shared directory. Keep protecting local edits.
    if (linked.includes(name) || ((linked.length || wanted.copies) && hash === current.get(name))) continue
    if (hash !== expected.get(name)) throw Error(name + ' に独自の変更があります。上書きしません。')
  }
  const from = old?.head ?? null
  if (!records) {
    // Only the legacy direct writer needs the original, file-level operations.
    const incomplete = actual.size < names.length
    let state
    if (old && old.version !== wanted.version) state = 'update'
    else if (old) state = incomplete ? 'repair' : 'current'
    else state = incomplete ? 'install' : 'adopt'
    return { state, from, names, present: [...actual.keys()] }
  }
  // Exact matches returned above. A repository with any installed content
  // gets one update offer, including when the release added new skills.
  const previous = recent.find((r) => r.version !== wanted.version && r.version !== old?.version)
  // Only reuse a scan across source revisions when every installed file has
  // a verified baseline. A partial, unowned copy needs the exact source check.
  const verified = !actual.size || (old && [...actual].every(([name, hash]) => expected.get(name) === hash))
  return {
    state: actual.size ? 'update' : 'install',
    from,
    ...(verified && { inventory }),
    ...(linked.length && { links: linked.map((name) => [name, actual.get(name)]), changedLink }),
    record: { installed: old, recent: previous ? [wanted, previous] : [wanted] },
  }
}

export async function applyLocal(api, bot, pkg, expected) {
  const first = await inspectLocal(bot, pkg)
  if (first.state !== expected || !['install', 'adopt', 'repair', 'update'].includes(first.state))
    throw Error('状態が変わりました。再確認してください。')
  const base = join(bot.dir, 'skills'),
    file = lockPath(bot, pkg.name),
    metadata = dirname(file)
  await mkdir(metadata, { recursive: true, mode: 0o700 })
  await directory(metadata)
  const pending = join(metadata, 'pending')
  await mkdir(pending, { mode: 0o700 })
  const next = join(pending, 'next'),
    backup = join(pending, 'before')
  const moved = [],
    placed = []
  let preserve = false
  try {
    await mkdir(backup)
    const targets = skillNames(pkg.files)
    for (const f of pkg.files) {
      if (first.state === 'adopt') break
      const out = join(next, f.path)
      await mkdir(dirname(out), { recursive: true })
      await writeFile(out, await download(api, pkg, f), { flag: 'wx' })
      await chmod(out, f.mode === '100755' ? 0o755 : 0o644)
    }
    const receipt = join(pending, 'receipt.json')
    await writeFile(receipt, JSON.stringify(lockFor(pkg)) + '\n', { flag: 'wx' })
    const now = await inspectLocal(bot, pkg, true)
    if (JSON.stringify(first) !== JSON.stringify(now)) throw Error('準備中にファイルが変更されました。')
    await mkdir(base, { recursive: true })
    await directory(base)
    if (first.state !== 'adopt') {
      for (const name of now.present) {
        await rename(join(base, name), join(backup, name))
        moved.push(name)
      }
      for (const name of targets) {
        if (await stat(join(base, name))) throw Error('別のファイルが追加されました。')
        await rename(join(next, name), join(base, name))
        placed.push(name)
      }
    }
    await rename(receipt, file)
  } catch (error) {
    try {
      for (const n of placed.reverse()) await rename(join(base, n), join(next, n))
      for (const n of moved.reverse()) await rename(join(backup, n), join(base, n))
    } catch {
      preserve = true
      throw Error('復旧が必要です。.orca-agent-package-manager/pending/before に元のファイルを残しました。')
    }
    throw error
  } finally {
    if (!preserve) await rm(pending, { recursive: true, force: true })
  }
}
