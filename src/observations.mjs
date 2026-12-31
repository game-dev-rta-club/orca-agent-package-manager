import { createHash } from 'node:crypto'

// Orca doesn't expose another installation's files. Compare the most recent
// local scan in this plugin's diagnostic buffer via an existing Orca pairing.
// Never log bot IDs, repository names, paths, commits, settings or errors.
const prefix = 'packages.scan.v1 '
const states = ['install', 'partial', 'update', 'current', 'linked', 'repair', 'adopt', 'conflict']
// Older senders must not offer a plain install for a package with shared links.
const withLinks = ['links-partial', 'links-update', 'links-repair', 'copy-update']
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
const key = (id, pkg, state) => digest(id, pkg.name, pkg.version, state)

export function observation(id, pkg, local) {
  // Only the legacy direct writer still supplies a file list for old queued requests.
  const state = local.state === 'install' && local.present?.length ? 'partial' : local.state
  if (!states.includes(state)) return ''
  if (local.links) {
    const token = key(id, pkg, local.changedLink ? 'copy-update' : 'links-' + state)
    return token + '.' + digest(token, local.from, local.links)
  }
  const token = key(id, pkg, state)
  // A changed prior revision invalidates the selection before the sender hands it off.
  return state === 'update' || state === 'repair' ? token + '.' + digest(token, local.from) : token
}

export function scanLine(tokens) {
  return prefix + (tokens.filter(Boolean).sort().join(' ') || '-')
}

// A missing peer, expired record, changed source or ambiguous result is unknown.
// No value in a diagnostic can supply a name, destination, path or command.
export function fromScan(lines, now = Date.now()) {
  const entry = lines.findLast((v) => v.level === 'info' && v.line?.startsWith(prefix))
  if (!entry || !Number.isSafeInteger(entry.ts) || now - entry.ts > 100000 || entry.ts > now + 5000)
    return () => undefined
  const tokens = entry.line.slice(prefix.length).split(' ')
  return (id, pkg) => {
    const possible = new Map([...states, ...withLinks].map((state) => [key(id, pkg, state), state]))
    const matches = tokens.filter((token) => possible.has(token.split('.')[0]))
    if (matches.length !== 1) return
    const [proof] = matches
    const kind = possible.get(proof.split('.')[0])
    const links = withLinks.includes(kind)
    const state = links ? kind.split('-')[1] : kind
    if (
      !(
        links || state === 'update' || state === 'repair' ? /^[a-f0-9]{24}\.[a-f0-9]{24}$/ : /^[a-f0-9]{24}$/
      ).test(proof)
    )
      return
    return {
      // Accept older scans while either Mac is still waiting for an upgrade.
      state: state === 'partial' || state === 'repair' ? 'update' : state === 'adopt' ? 'current' : state,
      ...(links ? { links: kind === 'copy-update' ? 'copy' : 'keep' } : {}),
      proof,
      checkedAt: entry.ts,
    }
  }
}
