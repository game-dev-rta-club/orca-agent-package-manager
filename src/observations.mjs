import { createHash } from 'node:crypto'
import { reference, managed as managedEntries } from './references.mjs'

// Orca doesn't expose another installation's files. Compare the most recent
// local scan in this plugin's diagnostic buffer via an existing Orca pairing.
// Never log bot IDs, repository names, paths, commits, settings or errors.
const prefix = 'packages.scan.v1 '
// Orca returns up to 200 lines at once. Leave room in the CLI response for
// the other lines, even with large skill collections and many bots.
const maxReportSize = 64 * 1024
const maxAge = 100000
const clockSkew = 5000
const states = ['install', 'partial', 'update', 'current', 'linked', 'repair', 'adopt', 'conflict']
// Read older scans during a rolling upgrade. Never expose a link policy to the panel.
const withLinks = ['links-partial', 'links-update', 'links-repair', 'copy-update']
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
const key = (id, pkg, state) => digest(id, pkg.name, pkg.version, state)
// An unchecked path is not proof of a missing file. Only reuse a report
// when the host actually checked the same additional paths as the viewer.
const scopeFor = (id, pkg, paths = pkg.copies?.map((f) => f.path)) =>
  paths?.length ? digest('inventory', id, pkg.name, paths) : digest('inventory', id, pkg.name)
const contents = (scope, skills) =>
  digest(
    scope,
    'files',
    [...skills].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )
const occupiedName = (scope, name) => digest(scope, 'occupied', name.toLowerCase())
const installedName = (scope, name) => digest(scope, 'installed', name)
const link = (scope, name, hash) => digest(scope, 'link', name, hash)

// The proof stays valid when both Macs catch up to the same upstream commit.
// Changing the files, a symlink or the verified baseline invalidates it.
function baseline(scope, local) {
  const { actual, linked } = local.inventory
  return digest(scope, local.from, contents(scope, actual), [...linked].sort())
}

export function observation(id, pkg, local) {
  // Only the legacy direct writer still supplies a file list for old queued requests.
  const state = local.state === 'install' && local.present?.length ? 'partial' : local.state
  if (!states.includes(state)) return ''
  const kind = local.links ? 'copy-update' : state
  const token = key(id, pkg, kind)
  if (state === 'update' && local.inventory) return token + '.' + baseline(scopeFor(id, pkg), local)
  if (local.links) return token + '.' + digest(token, local.from, local.links)
  // A changed prior revision invalidates the selection before the sender hands it off.
  return state === 'update' || state === 'repair' ? token + '.' + digest(token, local.from) : token
}

// Keep the version-bound token for older readers. A second token describes
// the verified installation, so a newer reader can compare its own source
// immediately. Each hash is scoped to this bot and this repository.
export function scanTokens(id, pkg, local) {
  const proof = observation(id, pkg, local)
  return local.inventory ? [proof, inventoryToken(id, pkg, local)] : [proof]
}

export function inventoryToken(id, pkg, local) {
  const scope = scopeFor(id, pkg, local.inventory.copyPaths)
  const { actual, occupied, linked } = local.inventory
  const block = (values) => values.sort().join('')
  const body = [
    '~' + scope,
    contents(scope, actual),
    baseline(scope, local),
    block([...occupied].map((name) => occupiedName(scope, name))),
    block([...actual.keys()].map((name) => installedName(scope, name))),
    block(linked.map((name) => link(scope, name, actual.get(name)))),
  ].join(':')
  return body + ':' + digest(body)
}

function compareFiles(tokens, id, pkg, checkedAt) {
  if (!pkg.files) return
  const scope = scopeFor(id, pkg)
  const found = tokens.filter((t) => t.startsWith('~' + scope + ':'))
  if (found.length !== 1) return
  const parts = found[0].split(':')
  const check = parts.pop()
  if (parts.length !== 6 || digest(parts.join(':')) !== check) return
  const [, files, prior, reserved, managed, symlinks] = parts
  if (![files, prior].every((s) => /^[a-f0-9]{24}$/.test(s))) return
  if (![reserved, managed, symlinks].every((s) => s.length % 24 === 0 && /^[a-f0-9]*$/.test(s))) return
  const set = (s) => new Set(s.match(/.{24}/g))
  const occupied = set(reserved)
  const known = set(managed)
  const wanted = managedEntries(reference(pkg))
  // A newly introduced skill may collide with a different package or a
  // user-owned directory. Only the host can check those files safely.
  for (const [name] of wanted) {
    if (occupied.has(occupiedName(scope, name)) && !known.has(installedName(scope, name))) return
  }
  if (!symlinks && files === contents(scope, wanted))
    return { state: 'current', proof: key(id, pkg, 'current'), checkedAt }
  if (files === contents(scope, [])) return { state: 'install', proof: key(id, pkg, 'install'), checkedAt }
  return {
    state: 'update',
    proof: key(id, pkg, symlinks ? 'copy-update' : 'update') + '.' + prior,
    checkedAt,
  }
}

export function scanLine(tokens) {
  // Exact matches sort before the optional inventories. Omit an oversized
  // inventory as a whole so a missing name can never look unoccupied.
  let line = prefix
  for (const token of tokens.filter(Boolean).sort()) {
    const separator = line === prefix ? '' : ' '
    if (line.length + separator.length + token.length <= maxReportSize) line += separator + token
  }
  return line === prefix ? prefix + '-' : line
}

// Only the newest complete report counts. Never search older reports for a match.
// No value in a diagnostic can supply a name, destination, path or command.
export function fromScan(lines, now = Date.now()) {
  const entry = lines.findLast((v) => v.level === 'info' && v.line?.startsWith(prefix))
  if (!entry || !Number.isSafeInteger(entry.ts) || now - entry.ts > maxAge || entry.ts > now + clockSkew)
    return () => undefined
  const tokens = entry.line.slice(prefix.length).split(' ')
  return (id, pkg, sourceCheckedAt) => {
    // Reading GitHub can itself take long enough to expire the report.
    if (sourceCheckedAt > entry.ts + maxAge) return
    const possible = new Map([...states, ...withLinks].map((state) => [key(id, pkg, state), state]))
    const matches = tokens.filter((token) => possible.has(token.split('.')[0]))
    // Don't turn a stale viewer's cached target into a downgrade offer.
    // A live check normally reads the peer first, then revalidates HEAD.
    if (!matches.length && Number.isSafeInteger(sourceCheckedAt) && sourceCheckedAt >= entry.ts - clockSkew)
      return compareFiles(tokens, id, pkg, entry.ts)
    if (matches.length !== 1) return
    const [proof] = matches
    const kind = possible.get(proof.split('.')[0])
    const extended = withLinks.includes(kind) || kind === 'update' || kind === 'repair'
    if (!(extended ? /^[a-f0-9]{24}\.[a-f0-9]{24}$/ : /^[a-f0-9]{24}$/).test(proof)) return
    // Older hosts called a mix of matching links and copies "current".
    if (kind === 'current') {
      const files = compareFiles(tokens, id, pkg, entry.ts)
      if (files?.state === 'update') return files
    }
    const state =
      extended || kind === 'linked' || kind === 'partial' ? 'update' : kind === 'adopt' ? 'current' : kind
    return { state, proof, checkedAt: entry.ts }
  }
}
