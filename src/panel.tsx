import { plugin, type PanelContext } from 'orca'
import { closeDetails, noticePage, resetNotices } from './notices'
import { clearSubmitted, resetSelection } from './package-list'
import { createPanel } from './panel-shell'

const screen = createPanel({
  settings: false,
  clear: closeDetails,
  scopeChanged() {
    resetSelection()
    resetNotices()
  },
  changed(c, state) {
    // Only clear submitted choices after an acknowledgement, never on a failed save.
    if (c.action.startsWith('request') || c.action.startsWith('defer')) clearSubmitted(c)
    // A restored package can be outside the current notification filter.
    // Reveal its notification without triggering an install or a resend.
    const restoring = ['resume', 'resumeProject', 'restoreProject'].includes(c.action)
    const enabledBot = c.action === 'toggle' && c.value && c.bot
    if (
      restoring ||
      (enabledBot && state.sources.find((s) => s.name === c.source)?.excludedBots.includes(enabledBot))
    ) {
      // A previous send may have saved the opt-out before losing its reply.
      clearSubmitted(c)
    }
    if (restoring || enabledBot) resetNotices()
  },
})

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(
    plugin.on('packages.showNotifications', () => {
      resetNotices()
      screen.clearNotice()
      void screen.load()
    }),
  )
  screen.setup(ctx)
}

export default function Panel() {
  return screen.render((s) =>
    noticePage(s, {
      busy: screen.locked(),
      refreshing: screen.refreshing(),
      refresh: () => screen.load(true),
      failed: screen.failed(),
      change: screen.change,
      settings: (source, add) => screen.navigate(add ? { add: true } : source ? { source } : undefined),
    }),
  )
}
