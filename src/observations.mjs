import { createHash } from 'node:crypto'

// Orca doesn't expose another installation's files. Compare the most recent
// local scan in this plugin's diagnostic buffer via an existing Orca pairing.
// Never log bot IDs, repository names, paths, commits, settings or errors.
const prefix = 'packages.scan.v1 '
const states = ['install', 'partial', 'update', 'current', 'linked', 'repair', 'adopt', 'conflict']
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
const key = (id, pkg, state) => digest(id, pkg.name, pkg.version, state)

export function observation(id, pkg, local) {
  const state = local.state === 'install' && local.present?.length ? 'partial' : local.state
  if (!states.includes(state)) return ''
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
    const possible = new Map(states.map((state) => [key(id, pkg, state), state]))
    const matches = tokens.filter((token) => possible.has(token.split('.')[0]))
    if (matches.length !== 1) return
    const [proof] = matches
    const state = possible.get(proof.split('.')[0])
    if (
      !(state === 'update' || state === 'repair' ? /^[a-f0-9]{24}\.[a-f0-9]{24}$/ : /^[a-f0-9]{24}$/).test(
        proof,
      )
    )
      return
    return {
      // An older peer called an exact match without a lock "adopt".
      state: state === 'partial' ? 'install' : state === 'adopt' ? 'current' : state,
      ...(state === 'partial' ? { partial: true } : {}),
      proof,
      checkedAt: entry.ts,
    }
  }
}
