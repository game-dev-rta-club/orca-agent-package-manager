import { diagnostic, t } from './i18n'
import {
  atom,
  Badge,
  Box,
  Button,
  Collapsible,
  Heading,
  IconButton,
  Input,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Stack,
  Switch,
  Text,
  type OrcaNode,
  type PanelContext,
} from 'orca'
import type { OrcaProject, PairedHost, Snapshot, Source } from './protocol'
import { createPanel, projectLabel } from './panel-shell'

const form = atom('')
const candidates = atom<OrcaProject[] | null>(null)
const paired = atom<PairedHost[]>([])
const host = atom('local')
const pickerWarning = atom('')
let requestId = 0
const draft = atom('')

const confirming = atom('')
const collapsed = atom<string[]>([])
const conversations = atom<string[]>([])
const first = atom('')
const addingProject = atom(false)
const detail = atom('')

function membership(names: string[], name: string, on: boolean) {
  return on ? [...names.filter((item) => item !== name), name] : names.filter((item) => item !== name)
}

function focusRepository(name: string) {
  set(first, name)
  set(collapsed, membership(read(collapsed), name, false))
}

const {
  setup: setupPanel,
  render,
  locked,
  clearNotice,
  change,
} = createPanel({
  settings: true,
  changed(c, before, after) {
    clearEditor()
    if (c.action === 'add') {
      const added = after.sources.find((s) => !before.sources.some((previous) => previous.name === s.name))
      if (added) focusRepository(added.name)
    } else if (c.action === 'remove') {
      if (read(first) === c.source) set(first, '')
      set(collapsed, membership(read(collapsed), c.source, false))
      set(conversations, membership(read(conversations), c.source, false))
    }
  },
  target(target) {
    clearEditor()
    if ('add' in target) set(form, 'source')
    else {
      focusRepository(target.source)
      set(conversations, membership(read(conversations), target.source, true))
    }
  },
})

function clearEditor() {
  requestId++
  set(addingProject, false)
  set(detail, '')
  set(host, 'local')
  set(paired, [])
  set(pickerWarning, '')
  set(candidates, null)
  set(draft, '')
  set(form, '')
  set(confirming, '')
}

// Keep the same row heights, dividers, and owner/name typography as GitHub Bridge.
function card(rows: OrcaNode[]) {
  return (
    <Box gap="none" border radius="lg" background="card" paddingX="md">
      {rows.filter(Boolean).map((child, i) => (
        <Box gap="none">
          {i > 0 && <Separator />}
          <Box minHeight={42} gap="sm" justify="center" paddingY="xs">
            {child}
          </Box>
        </Box>
      ))}
    </Box>
  )
}
function repository(repo: string, action?: OrcaNode, before?: OrcaNode) {
  const i = repo.indexOf('/') + 1
  return (
    <Row align="center" gap="sm">
      {before}
      <Box grow shrink minWidth={0}>
        <Row wrap gap="none" align="center">
          <Text size="sm" muted>
            {repo.slice(0, i)}
          </Text>
          <Text size="sm" weight="medium">
            {repo.slice(i)}
          </Text>
        </Row>
      </Box>
      {action}
    </Row>
  )
}

function reveal(key: string) {
  clearNotice()
  clearEditor()
  set(form, key)
}
async function loadCandidates(source: string, hostId: string) {
  const request = ++requestId
  set(host, hostId)
  set(candidates, null)
  set(draft, '')
  set(pickerWarning, '')
  try {
    const result = await plugin.request(
      'packages.candidates',
      hostId === 'local' ? { source } : { source, hostId },
      { timeoutMs: 15000 },
    )
    if (request !== requestId) return
    if (result.hosts) set(paired, result.hosts)
    set(candidates, result.projects)
    set(pickerWarning, result.warnings.map(diagnostic).join(' '))
  } catch {
    if (request !== requestId) return
    set(candidates, [])
    set(pickerWarning, t('projectsFailed'))
  }
}

function addButton(key: string, label: string) {
  const open = read(form) === key
  return (
    <IconButton
      icon={open ? 'close' : 'add'}
      variant={key === 'source' ? 'outline' : 'ghost'}
      size="xs"
      label={open ? t('close') : label}
      disabled={locked()}
      onPress={() => (open ? clearEditor() : reveal(key))}
    />
  )
}
function addEditor() {
  function submit(value: string) {
    if (value.trim()) return change({ action: 'add', source: value })
  }
  return card([
    <Stack gap="sm">
      <Input
        label={t('sourceRepo')}
        placeholder="owner/repo"
        value={read(draft)}
        maxLength={190}
        disabled={locked()}
        onChange={(v) => set(draft, v)}
        onSubmit={submit}
      />
      <Row justify="end" align="center">
        <Button size="sm" variant="ghost" disabled={locked()} onPress={clearEditor}>
          {t('cancel')}
        </Button>
        <Button size="sm" disabled={locked() || !read(draft).trim()} onPress={() => submit(read(draft))}>
          {t('add')}
        </Button>
      </Row>
    </Stack>,
  ])
}
function removeButton(source: string) {
  return (
    <IconButton
      icon="remove"
      size="xs"
      variant="ghost"
      label={t('removeRepo', { name: source })}
      disabled={locked()}
      onPress={() => {
        clearNotice()
        clearEditor()
        set(confirming, source)
      }}
    />
  )
}
function confirmRemove(source: string) {
  return (
    <Stack gap="sm">
      <Text size="sm">{t('removeHint')}</Text>
      <Row wrap justify="end" gap="xs">
        <Button size="xs" variant="outline" disabled={locked()} onPress={clearEditor}>
          {t('back')}
        </Button>
        <Button
          size="xs"
          tone="danger"
          disabled={locked()}
          onPress={() => change({ action: 'remove', source })}
        >
          {t('remove')}
        </Button>
      </Row>
    </Stack>
  )
}

type Option = {
  id: string
  name: string
  target?: string
  hostName?: string
  unavailable?: boolean
  missing?: boolean
}
function botOption(s: Snapshot, id: string): Option {
  const bot = s.bots.find((b) => b.id === id)
  if (bot?.name && bot.name !== id) return bot
  return { id, name: t('unknownBot'), missing: true }
}
function targetList(s: Snapshot, src: Source, yes: boolean) {
  const title = yes ? t('include') : t('exclude')
  const key = src.name + (yes ? '/yes' : '/no')
  const savedBots = (yes ? src.includedBots : src.excludedBots).map((id) => botOption(s, id))
  const severalMissing = savedBots.filter((b) => b.missing).length > 1
  const listed: Option[] = [...savedBots, ...(yes ? src.targets : src.excludedProjects)]
  const open = read(form) === key
  const bots = !read(addingProject)
  const fetching = !bots && open && read(candidates) === null
  const options: Option[] = !open
    ? []
    : bots
      ? s.bots.filter(
          (b) =>
            (!src.onlyBots || src.onlyBots.includes(b.id)) &&
            !src.includedBots.includes(b.id) &&
            !src.excludedBots.includes(b.id),
        )
      : read(candidates) || []
  const available = options.filter((b) => !listed.some((v) => v.id === b.id && v.target === b.target))
  const query = read(draft).trim().toLowerCase()
  const choices = open
    ? available.filter((b) => (b.name + ' ' + (b.target || '')).toLowerCase().includes(query))
    : []

  function choice(item: Option, add: boolean) {
    const { id, target } = item
    const name =
      item.missing && severalMissing
        ? t('unknownBotId', { id: id.slice(-6) })
        : id.startsWith('previous:')
          ? t('previous')
          : projectLabel(item)
    const bot = target === undefined
    const action = add ? t('addTo', { name, list: title }) : t('clearAnswer', { name })
    const ref = key + (bot ? '/bot/' : '/project/') + id
    const expanded = read(detail) === ref
    const info = item.missing ? id : !add && target !== name ? target : undefined
    const changeAnswer = () => {
      if (bot)
        return change(
          add
            ? { action: 'toggle', source: src.name, bot: id, value: yes }
            : { action: 'clearBot', source: src.name, bot: id },
        )
      const project = { source: src.name, projectId: id, target }
      return change(
        add && !yes
          ? { ...project, action: 'ignoreProject' }
          : { ...project, action: 'selectProject', value: add },
      )
    }

    return (
      <Row gap="sm" align="center">
        <Box grow shrink minWidth={0} gap="none">
          <Text size="sm">{name}</Text>
          {add && target && target !== name && (
            <Text size="xs" muted>
              {target}
            </Text>
          )}
          {expanded && info && (
            <Text size="xs" muted>
              {info}
            </Text>
          )}
          {item.unavailable && (
            <Text size="xs" tone="warning">
              {id.startsWith('previous:') ? t('chooseAgain') : t('pausedUnknown')}
            </Text>
          )}
        </Box>

        {!add && <Badge>{bot ? t('bot') : t('project')}</Badge>}
        {!!info && (
          <IconButton
            icon="info"
            variant="ghost"
            size="xs"
            label={t(expanded ? 'hideInfo' : 'showInfo', { name })}
            tooltip={info}
            onPress={() => set(detail, expanded ? '' : ref)}
          />
        )}
        <IconButton
          icon={add ? 'add' : 'remove'}
          variant={add ? 'outline' : 'ghost'}
          size="xs"
          disabled={locked()}
          label={action}
          onPress={changeAnswer}
        />
      </Row>
    )
  }
  return (
    <Stack gap="xs">
      <Row align="center" justify="between" gap="sm">
        <Text size="sm" weight="medium">
          {title}
        </Text>
        {addButton(key, t('addTarget', { list: title }))}
      </Row>
      {open && (
        <Box gap="sm" padding="sm" radius="md" background="muted">
          <Select
            label={t('targetType')}
            labelHidden
            value={bots ? 'bots' : 'projects'}
            options={[
              { value: 'bots', label: t('bot') },
              { value: 'projects', label: t('project') },
            ]}
            disabled={locked()}
            onChange={(value) => {
              requestId++
              set(addingProject, value === 'projects')
              set(draft, '')
              set(pickerWarning, '')
              if (value === 'projects') return loadCandidates(src.name, 'local')
            }}
          />
          {!bots && read(paired).length > 0 && (
            <Select
              label={t('projectDevice')}
              labelHidden
              value={read(host)}
              options={[
                { value: 'local', label: t('thisDevice') },
                ...read(paired).map((h) => ({ value: h.id, label: h.name })),
              ]}
              onChange={(id) => loadCandidates(src.name, id)}
            />
          )}
          {!bots && !!read(pickerWarning) && (
            <Stack gap="xs">
              <Text tone="warning" size="sm">
                {read(pickerWarning)}
              </Text>
              <Button variant="outline" size="xs" onPress={() => loadCandidates(src.name, read(host))}>
                {t('retry')}
              </Button>
            </Stack>
          )}
          {(available.length > 5 || !!query) && (
            <Input
              label={bots ? t('searchBots') : t('searchProjects')}
              labelHidden
              placeholder={bots ? t('searchBots') : t('searchByName')}
              value={read(draft)}
              maxLength={190}
              disabled={locked()}
              onChange={(value) => set(draft, value)}
            />
          )}
          {choices.slice(0, 12).map((b) => choice(b, true))}
          {fetching && (
            <Text muted size="sm">
              {t('fetchingProjects')}
            </Text>
          )}
          {!fetching && !choices.length && !read(pickerWarning) && (
            <Text muted size="sm">
              {!bots && !available.length
                ? t('noProjects')
                : !available.length
                  ? t('noBots')
                  : t('noMatches')}
            </Text>
          )}
          {choices.length > 12 && (
            <Text size="xs" muted>
              {t('firstTwelve')}
            </Text>
          )}
        </Box>
      )}
      {listed.length > 0 && (
        <Box gap="xs" maxHeight={224} scroll="y">
          {listed.map((item) => choice(item, false))}
        </Box>
      )}
    </Stack>
  )
}

function settingsFor(s: Snapshot, src: Source) {
  const name = src.name
  const open = !read(collapsed).includes(name)
  const showing = read(conversations).includes(name)
  const skipped = showing && src.all ? s.skipped.filter((r) => r.source === name) : []
  function clearIfEditing() {
    if (read(form).startsWith(name + '/') || read(confirming) === name) clearEditor()
    if (read(detail).startsWith(name + '/')) set(detail, '')
  }
  const toggle = (
    <IconButton
      icon={open ? 'collapse' : 'expand'}
      variant="ghost"
      size="xs"
      label={t(open ? 'collapseRepo' : 'expandRepo', { name })}
      onPress={() => {
        if (open) clearIfEditing()
        set(collapsed, membership(read(collapsed), name, open))
      }}
    />
  )
  return card([
    <Stack gap="xs">
      {repository(name, removeButton(name), toggle)}
      {src.error && (
        <Text size="sm" tone="warning">
          {diagnostic(src.error)}
        </Text>
      )}
    </Stack>,
    read(confirming) === name && confirmRemove(name),
    open && (
      <Row gap="none">
        <Box width="16%" maxWidth={48} shrink={false} />
        <Box grow shrink minWidth={0} gap="sm" paddingY="sm">
          <Switch
            label={t('autoBots')}
            checked={src.all}
            disabled={locked()}
            onChange={(value) => change({ action: 'default', source: name, value })}
          />
          {src.all && !!src.onlyBots && (
            <Stack gap="xs">
              <Text size="xs" muted>
                {t('oldBots')}
              </Text>
              <Button
                size="xs"
                disabled={locked()}
                variant="outline"
                onPress={() => change({ action: 'expandBots', source: src.name })}
              >
                {t('moreBots')}
              </Button>
            </Stack>
          )}

          <Switch
            key={'github:' + name}
            label={t('autoProjects')}
            checked={src.github}
            disabled={locked()}
            onChange={(value) => change({ action: 'github', source: name, value })}
          />
          <Collapsible
            key={'conversations:' + name}
            title={t('conversations')}
            open={showing}
            onChange={(value) => {
              if (!value) clearIfEditing()
              set(conversations, membership(read(conversations), name, value))
            }}
          >
            {showing && (
              <Box gap="sm" paddingY="xs">
                {targetList(s, src, true)}
                <Separator />
                {targetList(s, src, false)}
                {skipped.length > 0 && (
                  <Text size="sm" muted>
                    {t('skippedVersions')}
                  </Text>
                )}
                {skipped.map((r) => (
                  <Row wrap justify="between" align="center">
                    <Text size="sm">{botOption(s, r.bot).name}</Text>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={locked()}
                      onPress={() => change({ ...r, action: 'resume' })}
                    >
                      {t('undoSkip')}
                    </Button>
                  </Row>
                ))}
              </Box>
            )}
          </Collapsible>
        </Box>
      </Row>
    ),
  ])
}
export function setup(ctx: PanelContext) {
  setupPanel(ctx)
}
export default function Settings() {
  return render((s) => {
    const focus = read(first)
    const sources = focus
      ? [...s.sources.filter((r) => r.name === focus), ...s.sources.filter((r) => r.name !== focus)]
      : s.sources
    return (
      <Stack gap="md">
        {s.warnings.map((w) => (
          <Text size="sm" tone="warning">
            {diagnostic(w)}
          </Text>
        ))}
        <Row align="center" gap="sm">
          <Box grow shrink minWidth={0}>
            <Heading level={2}>{t('repositories')}</Heading>
          </Box>
          {addButton('source', t('addRepo'))}
        </Row>
        {read(form) === 'source' && addEditor()}
        {!s.sources.length && !read(form) && <Text muted>{t('addSourceTip')}</Text>}
        {sources.map((src) => settingsFor(s, src))}
      </Stack>
    )
  })
}
