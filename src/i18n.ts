import { env } from 'orca'
import { catalogs, language, interpolate } from './locales/index.mjs'

type Messages = typeof catalogs.en
export type Key = keyof Messages
type Fields<T extends string> = T extends `${string}{${infer K}}${infer R}` ? K | Fields<R> : never
type Args<K extends Key> =
  Fields<Messages[K]> extends never ? [] : [values: Record<Fields<Messages[K]>, string | number>]

function locale() {
  return language(env.locale) as keyof typeof catalogs
}

export function t<K extends Key>(key: K, ...args: Args<K>): string {
  return interpolate(catalogs[locale()][key] ?? catalogs.en[key], args[0])
}

// Worker errors and older receipts are plain strings. Translate known messages
// only, keeping API status codes, file names and user-provided values intact.
const plain = new Map<string, Key>()
const patterns: { pattern: RegExp; key: Key; fields: string[] }[] = []
for (const key of Object.keys(catalogs.ja) as Key[]) {
  if (!key.startsWith('msg')) continue
  const value = catalogs.ja[key]
  const fields = Array.from(value.matchAll(/\{(\w+)\}/g), (m) => m[1])
  if (!fields.length) plain.set(value, key)
  else {
    const pattern = value
      .split(/\{\w+\}/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('(.+)')
    patterns.push({ pattern: new RegExp('^' + pattern + '$'), key, fields })
  }
}

export function diagnostic(message: string): string {
  const tag = locale()
  if (tag === 'ja' || !message) return message
  const en = catalogs.en
  const ja = catalogs.ja
  const copy = catalogs[tag]
  const code = message.match(/ \(HTTP \d{3}\)$/)?.[0] || ''
  const text = message.slice(0, message.length - code.length)
  const key = plain.get(text)
  if (key) return (copy[key] ?? en[key]) + code
  if (text === ja.msgSavedBefore + ja.msgPossible) return copy.msgSavedBefore + ' ' + copy.msgPossible
  const remote = '　' + ja.msgNoRemote
  if (text.endsWith(remote)) {
    const host = text.slice(0, -remote.length)
    return (host === ja.destination ? copy.destination : host) + ' · ' + copy.msgNoRemote
  }
  for (const entry of patterns) {
    const match = entry.pattern.exec(text)
    if (!match) continue
    const values = Object.fromEntries(entry.fields.map((field, i) => [field, match[i + 1]]))
    return interpolate(copy[entry.key] ?? en[entry.key], values) + code
  }
  return message
}

export function wasQueued(label: string) {
  return label.includes('順番待ち')
}
