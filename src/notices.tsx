import { diagnostic, t, wasQueued } from './i18n'
import {
  atom,
  Badge,
  Box,
  Button,
  Collapsible,
  Heading,
  IconButton,
  Image,
  Link,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type OrcaNode,
  type Tone,
} from 'orca'
import { projectLabel } from './panel-shell'
import { packageLists, type Choice } from './package-list'
import type { Change, Project, Receipt, RowInfo, Selection, Snapshot, Source, State } from './protocol'

type Actions = {
  busy: boolean
  refreshing: boolean
  failed: boolean
  refresh: () => Promise<void>
  change: (input: Change) => Promise<void>
  settings: (source?: string, add?: boolean) => Promise<void>
}

const filter = atom('')
const details = atom('')
const limit = atom(12)
const inventoryOpen = atom(false)
const inventoryLimit = atom(12)
const sendTo = atom<Record<string, string>>({})

export function closeDetails() {
  set(details, '')
}

export function resetNotices(source = '') {
  set(filter, source)
  set(limit, 12)
  set(inventoryOpen, false)
  set(inventoryLimit, 12)
  closeDetails()
}

const botLabel = (s: Snapshot, id: string) => s.bots.find((b) => b.id === id)?.name || id

// The worker supplies only one workspace. Name it once, even with multiple packages.
function context(s: Snapshot) {
  const { scope } = s
  const bot = scope.kind === 'bot'
  const current =
    scope.kind === 'project'
      ? [
          ...s.projects.flatMap((p) => p.projects),
          ...s.sources.flatMap((src) => [src.candidate, ...src.targets, ...src.excludedProjects]),
        ].find((p) => p?.id === scope.id)
      : null
  const name = bot
    ? botLabel(s, scope.id)
    : (scope.kind === 'project' && scope.name) || (current && projectLabel(current))
  if (!name)
    return (
      <Text size="sm" muted>
        {t('thisProject')}
      </Text>
    )
  return (
    <Row gap="sm" align="center">
      <Badge>{bot ? t('bot') : t('project')}</Badge>
      <Box grow shrink minWidth={0}>
        <Text size="sm" weight="medium">
          {name}
        </Text>
      </Box>
    </Row>
  )
}

function packageCard(source: string, badge: string, tone: Tone, body: OrcaNode, menu?: OrcaNode) {
  const [owner, name] = source.split('/')
  return (
    <Box gap="md" border radius="lg" background="card" padding="md">
      <Box direction="row" align="center" gap="none">
        <Box grow shrink minWidth={0} direction="row" gap="sm" align="center">
          <Box width={36} height={36} shrink={false}>
            <Image src="assets/package.png" alt="" />
          </Box>
          <Box grow shrink minWidth={0} direction="row" wrap gap="xs" align="center">
            <Box grow minWidth={108} gap="none">
              <Text weight="semibold">{name || source}</Text>
              {name && (
                <Text size="xs" muted>
                  {owner}
                </Text>
              )}
            </Box>
            <Badge tone={tone}>{badge}</Badge>
          </Box>
        </Box>
        {menu}
      </Box>
      {body}
    </Box>
  )
}

function receiptStatus(receipt: Receipt, task = t('sent')): [string, Tone] {
  return receipt.uncertain ? [t('sentUnknown'), 'warning'] : [task, 'neutral']
}

function sent(
  receipt: Receipt,
  request: Change,
  ui: Actions,
  [label, tone]: [string, Tone],
  menu: OrcaNode,
  detail: OrcaNode,
  warning?: string,
) {
  const other = receipt.projectId && receipt.projectId !== request.projectId
  const bot = request.action === 'requestBot'
  const unverified = bot && !commands[request.state || 'unknown']
  const [owner, name] = request.source.split('/')
  const hint = other
    ? t('retryOriginal')
    : unverified
      ? t('remoteUnknown')
      : receipt.uncertain
        ? t('retryWarning')
        : bot
          ? wasQueued(receipt.label)
            ? t('queued')
            : t('botResult')
          : t('prResult')
  return (
    <Box gap="sm" border radius="lg" background="card" padding="sm">
      <Row justify="between" align="center" gap="xs">
        <Badge tone={tone}>{label}</Badge>
        {menu}
      </Row>
      <Box direction="row" gap="sm" align="center" wrap>
        <Box grow shrink minWidth={110} gap="none">
          <Text weight="semibold" size="sm">
            {name}
          </Text>
          <Text size="xs" muted>
            {owner} · <RelativeTime at={receipt.at} />
          </Text>
        </Box>
        {!other &&
          (unverified ? (
            <Button size="xs" variant="outline" icon="refresh" disabled={ui.busy} onPress={ui.refresh}>
              {ui.refreshing ? t('checking') : t('checkStatus')}
            </Button>
          ) : (
            <Button
              size="xs"
              variant="outline"
              disabled={ui.busy}
              tooltip={bot ? t('resendBot') : t('resendAgent')}
              onPress={() => ui.change({ ...request, retryAt: receipt.at })}
            >
              {t('resend')}
            </Button>
          ))}
      </Box>
      <Text size="xs" tone={receipt.uncertain ? 'warning' : undefined} muted={!receipt.uncertain}>
        {hint}
      </Text>
      {!!warning && (
        <Text size="xs" tone="warning">
          {diagnostic(warning)}
        </Text>
      )}
      {detail && (
        <Stack gap="sm">
          <Text size="xs" muted>
            {diagnostic(receipt.label)}
          </Text>
          {!!request.target && (
            <Text size="xs" muted>
              {request.target}
            </Text>
          )}
          {detail}
        </Stack>
      )}
    </Box>
  )
}

function more(key: string, label: string, busy: boolean, hint = t('notificationSettings')) {
  const open = read(details) === key
  return (
    <IconButton
      icon={open ? 'close' : 'more'}
      label={label}
      size="xs"
      variant="ghost"
      tooltip={open ? t('close') : hint}
      disabled={busy}
      onPress={() => set(details, open ? '' : key)}
    />
  )
}

const statusKeys = {
  remote: 'statusRemote',
  linked: 'statusLinked',
  install: 'statusInstall',
  partial: 'statusPartial',
  update: 'statusUpdate',
  current: 'statusCurrent',
  off: 'statusOff',
  repair: 'statusRepair',
  conflict: 'statusConflict',
  skipped: 'statusSkipped',
  unknown: 'statusUnknown',
} as const
const status = (state: State | 'partial') => t(statusKeys[state])
const commands: Partial<Record<State, 'sentInstall' | 'sentUpdate' | 'sentRepair'>> = {
  install: 'sentInstall',
  update: 'sentUpdate',
  repair: 'sentRepair',
}
type Notice = { card: OrcaNode } | { choice: Choice }

function botStatus(r: RowInfo): [string, Tone] {
  if (r.request) {
    const state = r.request.state
    const key = commands[state && state !== 'setup' ? state : r.state]
    return receiptStatus(r.request, key ? t(key) : undefined)
  }
  if (r.partial) return [status('partial'), 'warning']
  if (r.state === 'remote') return [status('remote'), 'neutral']
  if (r.state === 'conflict') return [t('statusCheck'), 'warning']
  if (r.state === 'current' || r.state === 'linked') return [status(r.state), 'success']
  return [status(r.state), r.state === 'update' ? 'accent' : 'warning']
}

// Keep the full source and version visible on demand even when the sidebar
// only has space for a shortened owner and the selected operation.
function versionDetails(source: string, to?: string, from?: string | null) {
  return (
    <Row justify="between" align="center" wrap gap="xs">
      <Text size="xs" muted>
        {source}
      </Text>
      {!!to && (
        <Text size="xs" muted>
          {(from ? from.slice(0, 8) + ' → ' : t('source') + ' · ') + to.slice(0, 8)}
        </Text>
      )}
    </Row>
  )
}

function notification(s: Snapshot, r: RowInfo, ui: Actions): Notice {
  const key = r.source + ':' + r.bot
  const update = r.state === 'update'
  const install = r.state === 'install'
  const answered = s.sources.find((src) => src.name === r.source)?.includedBots.includes(r.bot)
  const toggle = (value: boolean) => ui.change({ source: r.source, bot: r.bot, action: 'toggle', value })
  const choices = (
    <Row gap="xs" wrap justify="end">
      {(!install || r.reconfirm || r.request) && (
        <Button
          variant="ghost"
          size="sm"
          disabled={ui.busy}
          onPress={() => toggle(false)}
          tooltip={t('stopBot')}
        >
          {t('exclude')}
        </Button>
      )}
      {!answered && (
        <Button
          variant={r.reconfirm ? 'solid' : 'outline'}
          tone={r.reconfirm ? 'accent' : 'neutral'}
          size="sm"
          disabled={ui.busy}
          tooltip={t('includeOnlyHint')}
          onPress={() => toggle(true)}
        >
          {r.reconfirm ? t('include') : t('includeOnly')}
        </Button>
      )}
    </Row>
  )
  const { source, version, to, state, from, proof } = r
  const destination = { action: 'requestBot' as const, bot: r.bot }
  const data = {
    source,
    version,
    to,
    state,
    ...(from !== undefined ? { from } : {}),
    ...(proof ? { proof } : {}),
  }
  if (r.reconfirm)
    return {
      card: packageCard(
        r.source,
        botStatus(r)[0],
        r.request?.uncertain ? 'warning' : 'neutral',
        <Stack gap="sm">
          <Text size="sm">{t('includeBot')}</Text>
          {choices}
        </Stack>,
      ),
    }
  const command = commands[r.state]
  const retry = r.state === 'remote'
  if (r.error || (!r.request && !command && !retry))
    return {
      card: packageCard(
        r.source,
        t('statusConflict'),
        'warning',
        <Text size="sm" tone="warning">
          {r.error ? diagnostic(r.error) : t('unknownInstall')}
        </Text>,
      ),
    }
  const menu = more(
    key,
    t('botMenu', { source: r.source }),
    ui.busy,
    r.request ? t('requestDetails') : t('sourceDetails'),
  )
  const detail = read(details) === key && (
    <Stack gap="sm">
      <Separator />
      {versionDetails(source, to, update ? from : null)}
      <Text size="sm" weight="medium">
        {t('thisBotSettings')}
      </Text>
      {!answered && !retry && (
        <Text size="xs" muted>
          {t('includeOnSend')}
        </Text>
      )}
      {choices}
    </Stack>
  )
  const warning = r.links === 'copy' ? t('linkedCopy') : undefined
  if (r.request)
    return { card: sent(r.request, { ...destination, ...data }, ui, botStatus(r), menu, detail, warning) }
  if (retry)
    return {
      card: packageCard(
        source,
        ...botStatus(r),
        <Stack gap="sm">
          {!ui.refreshing && <Text size="sm">{t('remoteFailed')}</Text>}
          <Row justify="end">
            <Button
              size="sm"
              variant="outline"
              icon="refresh"
              disabled={ui.busy}
              tooltip={t('retryCheckHint')}
              onPress={ui.refresh}
            >
              {ui.refreshing ? t('checking') : t('checkStatus')}
            </Button>
          </Row>
          {detail}
        </Stack>,
        menu,
      ),
    }
  const tip = answered ? t('botBatch') : t('botBatchInclude')
  if (!install && !update)
    return {
      card: packageCard(
        source,
        ...botStatus(r),
        <Stack gap="sm">
          <Text size="sm">{t('missingSkills')}</Text>
          <Row justify="end">
            <Button
              icon="bot"
              size="sm"
              variant="solid"
              tone="accent"
              disabled={ui.busy}
              tooltip={tip}
              onPress={() => ui.change({ ...destination, ...data })}
            >
              {t('askRepair')}
            </Button>
          </Row>
          {detail}
        </Stack>,
        menu,
      ),
    }
  return {
    choice: {
      destination,
      data,
      menu,
      detail,
      tip,
      label: r.partial ? status('partial') : status(state),
      warning,
      command: t('askBot'),
    },
  }
}

function projectStatus(p: Project): [string, Tone] {
  if (p.request) return receiptStatus(p.request, t(p.state === 'setup' ? 'sentInstallPR' : 'sentUpdatePR'))
  if (p.state === 'pending') return [t('statusPending'), 'neutral']
  if (p.state === 'ready') return [t('statusReady'), 'success']
  if (p.state === 'setup') return [p.partial ? t('statusPartial') : t('statusInstall'), 'warning']
  if (p.state === 'update') return [t('statusUpdate'), 'accent']
  return [t('statusConflict'), 'warning']
}

function projectRow(s: Snapshot, p: Project, ui: Actions): Notice {
  const key = p.source + ':' + p.target
  const chosen = p.projects.find((project) => project.id === read(sendTo)[key]) || p.projects[0]
  const target = { source: p.source, target: p.target, projectId: chosen.id }
  const src = s.sources.find((r) => r.name === p.source)
  const version = src?.version
  const setup = p.state === 'setup'
  const data: Selection = {
    source: p.source,
    version,
    to: src?.head,
    projectState: setup ? 'setup' : 'update',
    ...(p.from ? { from: p.from } : {}),
    ...(p.partial ? { partial: true } : {}),
    private: !!p.private,
  }
  const action: Change['action'] = setup ? 'requestSetup' : 'requestUpdate'
  const destination = { action, target: p.target, projectId: chosen.id }
  const menu = more(
    key,
    t('projectMenu', { source: p.source }),
    ui.busy,
    p.request ? t('requestDetails') : t('sourceDetails'),
  )
  const detail = read(details) === key && (
    <Stack gap="sm">
      <Separator />
      {versionDetails(p.source, src?.head, p.state === 'update' ? p.from : null)}
      <Text muted size="xs">
        {t('restoreInfo')}
      </Text>
      {src?.candidate?.id === chosen.id && (
        <Row justify="end">
          <Button
            variant="outline"
            size="sm"
            disabled={ui.busy}
            tooltip={t('includeOnlyHint')}
            onPress={() => ui.change({ ...target, action: 'selectProject', value: true })}
          >
            {t('includeOnly')}
          </Button>
        </Row>
      )}
      {(!setup || p.request || p.projects.length > 1) && (
        <Row justify="end">
          <Button
            variant="outline"
            size="sm"
            disabled={ui.busy}
            onPress={() => {
              if (p.projects.length === 1) return ui.change({ ...target, action: 'ignoreProject' })
              return ui.settings(p.source)
            }}
          >
            {p.projects.length === 1 ? t('exclude') : t('editTargets')}
          </Button>
        </Row>
      )}
    </Stack>
  )
  if (p.request && version && !p.error && (setup || p.state === 'update'))
    return {
      card: sent(p.request, { ...destination, ...data }, ui, projectStatus(p), menu, detail, p.warning),
    }
  if (p.request || p.error || !version || !(setup || p.state === 'update'))
    return {
      card: packageCard(
        p.source,
        ...projectStatus(p),
        <Stack gap="sm">
          <Text muted size="xs">
            {p.target}
          </Text>
          {p.state === 'pending' && (
            <Row justify="between" gap="xs" wrap>
              <Text size="sm">{t('mergeHint')}</Text>
              {!!p.url && <Link href={p.url}>{t('viewPR')}</Link>}
            </Row>
          )}
          {!!p.warning && (
            <Text tone="warning" size="sm">
              {diagnostic(p.warning)}
            </Text>
          )}
          {!!p.error && (
            <Text tone="warning" size="sm">
              {diagnostic(p.error)}
            </Text>
          )}
          {detail}
        </Stack>,
        menu,
      ),
    }
  const selector = p.projects.length > 1 && (
    <Select
      label={t('agentProject')}
      value={chosen.id}
      disabled={ui.busy}
      options={p.projects.map((project) => ({ value: project.id, label: projectLabel(project) }))}
      onChange={(id) => set(sendTo, { ...read(sendTo), [key]: id })}
    />
  )
  const [label] = projectStatus(p)
  return {
    choice: {
      data,
      destination,
      label,
      menu,
      warning: p.warning && diagnostic(p.warning),
      detail:
        selector || detail ? (
          <Stack gap="sm">
            {selector}
            {detail}
          </Stack>
        ) : null,
      command: t('askAgent'),
      tip: t('agentTip', { host: chosen.hostName || t('thisDevice') }),
    },
  }
}

function quiet(mark: 'standby' | 'checked' | 'paused', title: string, detail?: OrcaNode, action?: OrcaNode) {
  return (
    <Box align="center" justify="center" minHeight={196} paddingY="lg" gap="md">
      <Box width={64} height={64}>
        <Image src={'assets/' + mark + '.png'} alt="" />
      </Box>
      <Box align="center" gap="xs">
        <Heading level={2}>{title}</Heading>
        {detail}
      </Box>
      {action}
    </Box>
  )
}

// The inventory is scoped to the open conversation, but deliberately ignores
// the notification filter. Its controls only restore visibility, never dispatch.
function inventory(s: Snapshot, ui: Actions) {
  const { scope } = s
  if (!s.sources.length || !('id' in scope)) return null
  const activeId = scope.id
  const open = read(inventoryOpen)
  const count = s.sources.length
  const limit = read(inventoryLimit)
  function entry(source: Source, index: number) {
    const name = source.name
    const [owner, repo] = name.split('/')
    const setting = (
      <Button size="xs" variant="ghost" disabled={ui.busy} onPress={() => ui.settings(name)}>
        {t('openSettings')}
      </Button>
    )
    const restore = (input: Change, skip = false) => (
      <Button
        variant="outline"
        size="xs"
        disabled={ui.busy}
        tooltip={t('restoreHint')}
        onPress={() => ui.change(input)}
      >
        {skip ? t('undoSkip') : t('resume')}
      </Button>
    )
    const row = (label: string, tone: Tone = 'neutral', action?: OrcaNode, detail?: string) => (
      <Stack gap="sm">
        {index > 0 && <Separator />}
        <Box direction="row" align="center" wrap gap="xs">
          <Box grow shrink minWidth={115} gap="xs">
            <Row align="center" gap="xs" wrap>
              <Text size="sm" weight="semibold">
                {repo}
              </Text>
              <Badge tone={tone}>{label}</Badge>
            </Row>
            <Text size="xs" muted>
              {owner}
              {detail ? ' · ' + detail : ''}
            </Text>
          </Box>
          {action}
        </Box>
      </Stack>
    )
    if (scope.kind === 'bot') {
      if (!source.all) return row(t('botOff'), 'neutral', setting)
      const item = s.rows.find((r) => r.source === name && r.bot === activeId)
      if (source.excludedBots.includes(activeId)) {
        const state = item?.observed
        return row(
          state === 'install' ? t('declined') : t('muted'),
          'neutral',
          restore({ source: name, action: 'toggle', bot: activeId, value: true }),
          state ? status(state) : status('remote'),
        )
      }
      if (item?.state === 'off') return row(t('statusOff'), 'neutral', setting)
      if (source.error || !item) return row(t('statusUnknown'), 'warning')
      if (item.state === 'skipped')
        return row(
          t('statusSkipped'),
          'neutral',
          restore({ source: name, action: 'resume', bot: activeId, version: item.version }, true),
          (item.observed === 'remote' ? status('remote') : status('update')) + ' · ' + item.to.slice(0, 8),
        )
      const [label, tone] = botStatus(item)
      const detail =
        item.state === 'update' && item.from
          ? item.from.slice(0, 8) + ' → ' + item.to.slice(0, 8)
          : ['current', 'linked'].includes(item.state)
            ? t('source') + ' ' + item.to.slice(0, 8)
            : undefined
      return row(label, tone, undefined, detail)
    }
    if (!source.github) return row(t('projectOff'), 'neutral', setting)
    const ignored = source.excludedProjects.find((p) => p.id === activeId)
    if (ignored)
      return row(
        ignored.declined ? t('declined') : t('muted'),
        'neutral',
        restore({
          action: 'restoreProject',
          source: name,
          target: ignored.target,
          projectId: activeId,
        }),
        ignored.declined ? t('muted') : t('notChecked'),
      )
    const target = source.targets.find((p) => p.id === activeId)
    if (target?.unavailable || source.error) return row(t('statusUnknown'), 'warning')
    const project = s.projects.find((p) => p.source === name && p.projects.some((p) => p.id === activeId))
    if (!project) return row(s.checking ? t('checkingStatus') : t('statusOff'))
    if (project.skipped)
      return row(
        t('statusSkipped'),
        'neutral',
        restore(
          {
            action: 'resumeProject',
            source: name,
            target: project.target,
            projectId: activeId,
            version: source.version,
          },
          true,
        ),
        t('statusUpdate') + ' · ' + source.head.slice(0, 8),
      )
    return row(...projectStatus(project), undefined, project.target)
  }
  return (
    <Stack gap="sm">
      <Separator />
      <Collapsible
        title={t('inventory', { count })}
        open={open}
        onChange={(value) => {
          set(inventoryOpen, value)
          set(inventoryLimit, 12)
        }}
      >
        {open && (
          <Box border radius="lg" background="card" padding="md" gap="sm">
            {s.sources.slice(0, limit).map(entry)}
            {count > limit && (
              <Button size="xs" variant="ghost" onPress={() => set(inventoryLimit, limit + 12)}>
                {t('more', { count: count - limit })}
              </Button>
            )}
          </Box>
        )}
      </Collapsible>
    </Stack>
  )
}

function noNotices(s: Snapshot, sources: Source[], rows: RowInfo[], projects: Project[], ui: Actions) {
  const source = sources.length === 1 ? sources[0].name : undefined
  const config = (label: string, target = source, add = false) => (
    <Button
      variant="outline"
      size="sm"
      icon={add ? 'add' : 'settings'}
      disabled={ui.busy}
      onPress={() => ui.settings(target, add)}
    >
      {label}
    </Button>
  )
  if (!sources.length) return quiet('standby', t('blank'), null, config(t('addRepo'), undefined, true))

  const bot = s.scope.kind === 'bot'
  const active = sources.filter((src) => (bot ? src.all : src.github))
  if (!active.length)
    return quiet('paused', bot ? t('botPaused') : t('projectPaused'), null, config(t('configure')))
  const id = 'id' in s.scope ? s.scope.id : ''
  if (
    rows.some((r) => r.state === 'skipped' || r.state === 'off') ||
    projects.some((p) => p.skipped) ||
    active.some((src) => !bot && src.excludedProjects.some((p) => p.id === id))
  )
    return quiet('standby', t('noAlerts'))

  const verified = new Set([
    ...rows.filter((r) => ['current', 'linked'].includes(r.state)).map((r) => r.source),
    ...projects.filter((p) => p.state === 'ready').map((p) => p.source),
  ])
  if (verified.size) {
    const [first] = verified
    const count = verified.size
    const name = first.split('/').at(-1)
    return quiet(
      'checked',
      count === 1 ? t('currentOne', { name: name || first }) : t('currentAll', { count }),
    )
  }
  return quiet('standby', t('nothingToCheck'), null, config(t('chooseTargets')))
}

export function noticePage(s: Snapshot, ui: Actions) {
  const { scope } = s
  if (scope.kind === 'loading') return <Spinner label={t('checking')} />
  if (!s.sources.length) return noNotices(s, [], [], [], ui)
  if (scope.kind === 'none') return quiet('standby', t('pickWorkspace'))
  if (scope.kind === 'unavailable')
    return quiet(
      'standby',
      t('noConnection'),
      null,
      <Button icon="refresh" size="sm" variant="outline" disabled={ui.busy} onPress={ui.refresh}>
        {t('checkAgain')}
      </Button>,
    )
  const id = s.sources.some((src) => src.name === read(filter)) ? read(filter) : ''
  const match = (name: string) => !id || name === id
  const sources = s.sources.filter((src) => match(src.name))
  const problems = sources.filter((src) => s.problems.includes(src.name))
  const rows = s.rows.filter((r) => match(r.source) && !s.problems.includes(r.source))
  const projects = s.projects.filter((p) => match(p.source))
  const todo = rows
    .filter(
      (r) =>
        r.reconfirm || r.error || r.request || !['current', 'linked', 'off', 'skipped'].includes(r.state),
    )
    .sort((a, b) => Number(!!a.request) - Number(!!b.request))
  const changes = projects.filter(
    (p) => !p.skipped && (p.state !== 'ready' || p.warning || p.error || p.request),
  )
  const items: Notice[] = [
    ...problems.map((src) => ({
      card: packageCard(
        src.name,
        t('statusUnknown'),
        'warning',
        <Text size="sm" tone="warning">
          {diagnostic(src.error || '')}
        </Text>,
      ),
    })),
    ...todo.map((r) => notification(s, r, ui)),
    ...changes.map((p) => projectRow(s, p, ui)),
  ]
  const visible = items.slice(0, read(limit))
  const choices = visible.flatMap((item) => ('choice' in item ? [item.choice] : []))
  const cards = visible.flatMap((item) => ('card' in item ? [item.card] : []))
  return (
    <Stack gap="md">
      {context(s)}
      {s.sources.length > 1 && (
        <Select
          label={t('filter')}
          labelHidden
          value={id || 'any'}
          onChange={(v) => resetNotices(v === 'any' ? '' : v)}
          options={[
            { value: 'any', label: t('allRepos') },
            ...s.sources.map((r) => ({ value: r.name, label: r.name })),
          ]}
        />
      )}
      {s.unavailable && <Text tone="warning">{t('unknownTarget')}</Text>}
      {packageLists(choices, ui)}
      {cards}
      {items.length > read(limit) && (
        <Button variant="ghost" size="sm" onPress={() => set(limit, read(limit) + 12)}>
          {t('more', { count: items.length - read(limit) })}
        </Button>
      )}
      {!!s.checking && <Spinner label={t('checkingInstall')} />}
      {!items.length &&
        !s.unavailable &&
        !s.checking &&
        !read(inventoryOpen) &&
        !ui.failed &&
        noNotices(s, sources, rows, projects, ui)}
      {inventory(s, ui)}
    </Stack>
  )
}
