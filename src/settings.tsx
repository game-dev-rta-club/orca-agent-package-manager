import { diagnostic, t } from './i18n'
import {
  atom,
  Box,
  Button,
  Collapsible,
  Heading,
  IconButton,
  Input,
  read,
  Row,
  Select,
  set,
  Stack,
  Switch,
  Text,
  type OrcaNode,
  type PanelContext,
} from 'orca'
import type { Snapshot, Source } from './protocol'
import { createPanel, projectLabel } from './panel-shell'

const adding = atom(false)
const draft = atom('')

const confirming = atom('')
const collapsed = atom<string[]>([])
const conversations = atom<string[]>([])
const first = atom('')
const earlier = atom<string[]>([])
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
      set(earlier, membership(read(earlier), c.source, false))
    }
  },
  target(target) {
    clearEditor()
    if ('add' in target) set(adding, true)
    else {
      focusRepository(target.source)
      set(conversations, membership(read(conversations), target.source, true))
    }
  },
})

function clearEditor() {
  set(detail, '')
  set(draft, '')
  set(adding, false)
  set(confirming, '')
}

function repository(repo: string, action: OrcaNode, before: OrcaNode) {
  const i = repo.indexOf('/') + 1
  return (
    <Row align="center" gap="xs">
      {before}
      <Box grow shrink minWidth={0}>
        <Row wrap gap="none" align="center">
          <Text size="sm" muted>
            {repo.slice(0, i)}
          </Text>
          <Text size="sm" weight="semibold">
            {repo.slice(i)}
          </Text>
        </Row>
      </Box>
      {action}
    </Row>
  )
}

function addEditor() {
  function submit(value: string) {
    if (value.trim()) return change({ action: 'add', source: value })
  }
  return (
    <Box gap="sm" border background="card" radius="lg" padding="md">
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
    </Box>
  )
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

type Answer = {
  id: string
  name: string
  target?: string
  hostName?: string
  unavailable?: boolean
  remembered?: boolean
  oldId?: boolean
}

function answerRow(src: Source, item: Answer) {
  const { id, target } = item
  const bot = target === undefined
  const name = !bot && id.startsWith('previous:') ? t('previous') : projectLabel(item)
  const ref = src.name + (bot ? '/bot/' : '/project/') + id
  const expanded = read(detail) === ref
  const info = target || id
  const kind = t(bot ? 'bot' : 'project')
  const clear = () =>
    bot
      ? change({ action: 'clearBot', source: src.name, bot: id })
      : change({ action: 'selectProject', source: src.name, projectId: id, target, value: false })

  return (
    <Row align="center" gap="xs">
      <IconButton
        icon={item.oldId ? 'info' : bot ? 'bot' : 'folder'}
        variant="ghost"
        size="xs"
        label={t(expanded ? 'hideInfo' : 'showInfo', { name })}
        tooltip={kind + ' · ' + (bot ? name : info)}
        onPress={() => set(detail, expanded ? '' : ref)}
      />
      <Box grow shrink minWidth={0} gap="none">
        <Text size="sm">{name}</Text>
        {item.remembered && (
          <Text size="xs" muted>
            {t('lastKnown')}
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
      <IconButton
        key={'clear:' + (bot ? 'bot:' : 'project:') + src.name + ':' + id}
        icon="remove"
        variant="ghost"
        size="xs"
        disabled={locked()}
        label={t('clearAnswer', { name })}
        onPress={clear}
      />
    </Row>
  )
}

function answerGroup(src: Source, yes: boolean, items: Answer[]) {
  if (!items.length) return null
  return (
    <Box gap="xs">
      <Box paddingX="sm" paddingY="xs" background="muted" radius="sm">
        <Text size="xs" weight="semibold" muted>
          {t(yes ? 'include' : 'exclude')}
        </Text>
      </Box>
      <Box gap="xs" maxHeight={224} scroll="y">
        {items.map((item) => answerRow(src, item))}
      </Box>
    </Box>
  )
}

function savedChats(s: Snapshot, src: Source) {
  const name = src.name
  const names = new Map((s.botLabels || []).map((bot) => [bot.id, bot.name]))
  const live = new Map(s.bots.map((b) => [b.id, b.name?.trim() && b.name !== b.id ? b.name : '']))
  const older: string[] = []
  function bots(ids: string[]): Answer[] {
    const result: Answer[] = []
    for (const id of ids) {
      const label = live.get(id) || names.get(id)
      if (label) result.push({ id, name: label, remembered: !live.get(id) })
      else if (live.has(id) || names.has(id)) older.push(id)
    }
    return result
  }
  const included = [...bots(src.includedBots), ...src.targets]
  const excluded = [...bots(src.excludedBots), ...src.excludedProjects]
  const skipped = src.all ? s.skipped.filter((r) => r.source === name && live.has(r.bot)) : []
  const reveal = read(earlier).includes(name)
  // Only a bot still on the roster can have an ID-only entry. Never expose
  // deleted bots through the earlier choices disclosure.
  const old = reveal
    ? older.map((id, index) => {
        const short = id.slice(-6)
        const unique = !older.some((other) => other !== id && other.endsWith(short))
        return { id, name: unique ? short : short + ' · ' + (index + 1), oldId: true }
      })
    : []

  return (
    <Box gap="sm" paddingY="xs">
      {!included.length && !excluded.length && !older.length && !skipped.length && (
        <Text size="sm" muted>
          {t('noAnswers')}
        </Text>
      )}
      {answerGroup(src, true, included)}
      {answerGroup(src, false, excluded)}
      {skipped.length > 0 && (
        <Box gap="xs">
          <Text size="xs" weight="semibold" muted>
            {t('skippedVersions')}
          </Text>
          {skipped.map((r) => (
            <Row wrap justify="between" align="center">
              <Text size="sm">{live.get(r.bot) || names.get(r.bot) || r.bot.slice(-6)}</Text>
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
      {!!older.length && (
        <Collapsible
          key={'earlier:' + name}
          title={t('previousBots')}
          open={reveal}
          onChange={(value) => {
            set(detail, '')
            set(earlier, membership(read(earlier), name, value))
          }}
        >
          {reveal && (
            <Box gap="sm" paddingY="xs">
              <Text size="xs" muted>
                {t('previousBotsHint')}
              </Text>
              {answerGroup(
                src,
                true,
                old.filter((o) => src.includedBots.includes(o.id)),
              )}
              {answerGroup(
                src,
                false,
                old.filter((o) => src.excludedBots.includes(o.id)),
              )}
            </Box>
          )}
        </Collapsible>
      )}
    </Box>
  )
}

function installFolders(src: Source) {
  const selected = src.folders ?? []
  const choices = (src.available ?? []).filter((name) => !selected.includes(name))
  if (!selected.length && !choices.length) return null
  const update = (folder: string, value: boolean) =>
    change({ action: 'folder', source: src.name, folder, value })
  return (
    <Box gap="sm">
      <Text size="sm" weight="semibold">
        {t('installFolders')}
      </Text>
      <Row align="center" gap="xs" wrap>
        <Text size="sm">{src.directory ? src.directory + '/' : t('skills')}</Text>
        <Text size="xs" muted>
          {t('installSkills')}
        </Text>
      </Row>
      {selected.map((folder) => (
        <Row key={'copy:' + folder} align="center" gap="xs">
          <Box grow shrink minWidth={0}>
            <Text size="sm">{folder + '/'}</Text>
          </Box>
          <Text size="xs" muted>
            {t(folder === 'hooks' && src.codexHook ? 'registerCodexHook' : 'copyFolder')}
          </Text>
          <IconButton
            icon="remove"
            label={t('removeFolder', { folder, name: src.name })}
            tooltip={t('keepFiles')}
            size="xs"
            variant="ghost"
            disabled={locked()}
            onPress={() => update(folder, false)}
          />
        </Row>
      ))}
      {!!choices.length && (
        <Select
          key={'folder:' + src.name + ':' + selected.join('/')}
          label={t('folderFor', { name: src.name })}
          labelHidden
          value=""
          placeholder={t('addFolder')}
          disabled={locked()}
          options={choices.map((folder) => ({ value: folder, label: folder + '/' }))}
          onChange={(folder) => update(folder, true)}
        />
      )}
    </Box>
  )
}

function settingsFor(s: Snapshot, src: Source) {
  const name = src.name
  const open = !read(collapsed).includes(name)
  const showing = read(conversations).includes(name)
  function closeDetails() {
    if (read(confirming) === name) set(confirming, '')
    if (read(detail).startsWith(name + '/')) set(detail, '')
    set(earlier, membership(read(earlier), name, false))
  }
  const toggle = (
    <IconButton
      icon={open ? 'collapse' : 'expand'}
      variant="ghost"
      size="xs"
      label={t(open ? 'collapseRepo' : 'expandRepo', { name })}
      onPress={() => {
        if (open) closeDetails()
        set(collapsed, membership(read(collapsed), name, open))
      }}
    />
  )
  return (
    <Box key={'package:' + name} gap="none" border radius="lg" background="card">
      <Box gap="xs" background="muted" paddingX="sm" paddingY="sm" radius="md">
        {repository(name, removeButton(name), toggle)}
        {src.error && (
          <Text size="sm" tone="warning">
            {diagnostic(src.error)}
          </Text>
        )}
        {read(confirming) === name && confirmRemove(name)}
      </Box>
      {open && (
        <Row gap="none">
          {/* Indent to the package name only when there is room for both switch labels. */}
          <Box width={0} maxWidth={24} grow />
          <Box width={288} grow shrink minWidth={0} gap="md" padding="md">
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
            {installFolders(src)}
            <Box key={'answers:' + name} border radius="md" gap="none" paddingX="sm">
              <Collapsible
                key={'conversations:' + name}
                title={t('conversations')}
                open={showing}
                onChange={(value) => {
                  if (!value) closeDetails()
                  set(conversations, membership(read(conversations), name, value))
                }}
              >
                {showing && savedChats(s, src)}
              </Collapsible>
            </Box>
          </Box>
        </Row>
      )}
    </Box>
  )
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
        <Row wrap align="center" justify="between" gap="sm">
          <Heading level={2}>{t('repositories')}</Heading>
          {!read(adding) && (
            <Button
              size="xs"
              variant="outline"
              disabled={locked()}
              onPress={() => {
                clearNotice()
                clearEditor()
                set(adding, true)
              }}
            >
              {t('addRepo')}
            </Button>
          )}
        </Row>
        {read(adding) && addEditor()}
        {!s.sources.length && !read(adding) && <Text muted>{t('addSourceTip')}</Text>}
        {sources.map((src) => settingsFor(s, src))}
      </Stack>
    )
  })
}
