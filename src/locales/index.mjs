import en from './en.mjs'
import ja from './ja.mjs'
import zh from './zh.mjs'
import zhHant from './zh-Hant.mjs'
import ko from './ko.mjs'
import es from './es.mjs'
import fr from './fr.mjs'
import pt from './pt.mjs'
import ru from './ru.mjs'
import tr from './tr.mjs'
import de from './de.mjs'

export const catalogs = { en, ja, zh, 'zh-Hant': zhHant, ko, es, fr, pt, ru, tr, de }

// Use Orca's language tag. Explicit script beats region for Chinese.
export function language(tag) {
  if (typeof tag !== 'string' || tag.length > 100) return 'en'
  if (Object.hasOwn(catalogs, tag)) return tag
  try {
    const { language: code, script, region } = new Intl.Locale(tag)
    if (code === 'zh') {
      if (script) return script === 'Hant' ? 'zh-Hant' : script === 'Hans' ? 'zh' : 'en'
      return ['TW', 'HK', 'MO'].includes(region) ? 'zh-Hant' : 'zh'
    }
    return Object.hasOwn(catalogs, code) ? code : 'en'
  } catch {
    return 'en'
  }
}

// Substitute once, leaving braces and dollar signs in names untouched.
export function interpolate(text, values = {}) {
  return text.replace(/\{(\w+)\}/g, (_, key) => String(values[key]))
}
