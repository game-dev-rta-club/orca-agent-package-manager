import { diagnostic, t } from './i18n'
import {
  atom,
  Heading,
  IconButton,
  plugin,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Text,
  type OrcaNode,
  type PanelContext,
} from 'orca'
import type { Change, SettingsTarget, Snapshot } from './protocol'

export const projectLabel = (p: { name: string; hostName?: string }) =>
  p.hostName ? t('onHost', { name: p.name, host: p.hostName }) : p.name

type Options = {
  settings: boolean
  clear?: () => void
  changed: (input: Change, before: Snapshot, after: Snapshot) => void
  scopeChanged?: () => void
  target?: (target: SettingsTarget) => void
}

export function createPanel(options: Options) {
  const { settings } = options
  const data = atom<Snapshot | null>(null)
  const busy = atom<'' | 'checking' | 'sending' | 'saving'>('')
  const navigating = atom(false)
  const message = atom('')
  const issue = atom('')
  const locked = () => !!read(busy) || read(navigating)
  const failed = () => t('loadFailed')

  function clearNotice() {
    options.clear?.()
    set(message, '')
    set(issue, '')
  }
  function receive(next: Snapshot) {
    const previous = read(data)
    if (previous && next.epoch < previous.epoch) return
    if (previous && previous.epoch !== next.epoch && !settings) {
      options.scopeChanged?.()
      clearNotice()
    }
    set(data, next)
  }
  async function load(refresh = false) {
    if (locked()) return
    set(busy, 'checking')
    clearNotice()
    try {
      const next = await plugin.request('packages.read', { refresh }, { timeoutMs: 120000 })
      receive(next)
      if (next.settingsTarget) options.target?.(next.settingsTarget)
    } catch {
      set(issue, failed())
    } finally {
      set(busy, '')
    }
  }
  async function change(input: Change) {
    const state = read(data)
    if (locked() || !state) return
    clearNotice()
    set(busy, input.action.startsWith('request') ? 'sending' : 'saving')
    try {
      const res = await plugin.request(
        'packages.act',
        { ...input, revision: state.revision, epoch: state.epoch },
        { timeoutMs: 120000 },
      )
      receive(res.data)
      if (!settings && read(data)?.epoch !== state.epoch) return
      if (res.error) set(issue, diagnostic(res.error))
      else {
        options.changed(input, state, res.data)
        if (input.action === 'remove' || input.retryAt !== undefined || input.action.startsWith('defer'))
          set(message, diagnostic(res.note || ''))
      }
    } catch {
      set(issue, failed())
    } finally {
      set(busy, '')
    }
  }
  async function navigate(target?: SettingsTarget) {
    if (read(navigating)) return
    set(navigating, true)
    try {
      const result = await plugin.request(
        'packages.navigate',
        settings ? { panel: 'panel' } : { panel: 'settings', ...(target ? { target } : {}) },
      )
      if (!result.opened) throw Error()
    } catch {
      set(issue, settings ? t('openAlertsHint') : t('openSettingsHint'))
    } finally {
      set(navigating, false)
    }
  }
  function setup(ctx: PanelContext) {
    ctx.subscriptions.push(plugin.on('packages.changed', receive))
    void load()
  }
  function render(body: (state: Snapshot) => OrcaNode) {
    const s = read(data)
    const activity = read(busy)
    return (
      <Stack gap={settings ? 'md' : 'sm'}>
        <Row align="center" justify="between" wrap gap="sm">
          <Heading>{settings ? t('settings') : t('packages')}</Heading>
          <Row align="center" gap="xs">
            {activity && <Spinner label={t(activity)} labelHidden />}
            <IconButton
              icon="refresh"
              label={t('refresh')}
              tooltip={t('refreshHint')}
              disabled={locked()}
              onPress={() => load(true)}
            />
            <IconButton
              icon={settings ? 'bell' : 'settings'}
              label={settings ? t('backToAlerts') : t('openSettings')}
              tooltip={settings ? t('backToAlerts') : t('packageSettings')}
              disabled={read(navigating)}
              onPress={() => navigate()}
            />
          </Row>
        </Row>
        {!!read(issue) && <Text tone="warning">{read(issue)}</Text>}
        {!!read(message) && <Text tone="success">{read(message)}</Text>}
        {s && body(s)}
      </Stack>
    )
  }
  return {
    setup,
    render,
    change,
    load,
    locked,
    clearNotice,
    navigate,
    refreshing: () => read(busy) === 'checking',
    failed: () => !!read(issue),
  }
}
