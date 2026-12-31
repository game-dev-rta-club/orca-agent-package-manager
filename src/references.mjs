import { createHash } from 'node:crypto'

export const skillNames = (files) => [...new Set(files.map((f) => f.path.split('/')[0]))]
// Compare a whole skill, including extra files and the executable bit. Keep
// just one fingerprint per directory, in the same format for bots and projects.
export function fingerprint(files) {
  const list = files.map(({ path, sha, mode }) => [path.normalize('NFC'), sha, mode])
  list.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return createHash('sha256').update(JSON.stringify(list)).digest('hex')
}
export function reference({ files, head, version }) {
  return {
    head,
    version,
    skills: skillNames(files).map((name) => [
      name,
      fingerprint(files.filter((f) => f.path.startsWith(name + '/'))),
    ]),
  }
}
export function readReference(ref) {
  if (!ref) return null
  if (
    !/^[a-f0-9]{40}$/.test(ref.head) ||
    !/^[a-f0-9]{64}$/.test(ref.version) ||
    !Array.isArray(ref.skills) ||
    !ref.skills.length ||
    ref.skills.length > 500 ||
    ref.skills.some(
      ([name, hash]) =>
        typeof name !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(name) ||
        !/^[a-f0-9]{64}$/.test(hash),
    )
  )
    throw Error('スキルの照合記録を確認できません。')
  return ref
}
