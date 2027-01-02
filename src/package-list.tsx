import { t } from './i18n'
import { atom, Box, Button, read, Row, Separator, set, Stack, Text, Toolbar, type OrcaNode } from 'orca'
import type { Change, Selection } from './protocol'

export type Choice = {
  data: Selection
  destination: Pick<Change, 'action' | 'bot' | 'projectId' | 'target'>
  label: string
  tip: string
  warning?: string
  menu: OrcaNode
  detail?: OrcaNode
}

type Handlers = { busy: boolean; change: (input: Change) => Promise<void> }
type Decision = 'request' | 'defer'
type Draft = Record<string, { fingerprint: string; decision: Decision }>
const selection = atom<Record<string, Draft>>({})

// One recipient per list.
function keyFor({ bot, projectId, target }: Partial<Change>) {
  return JSON.stringify([bot, projectId, target])
}

export function resetSelection() {
  set(selection, {})
}

// A restored notification must never inherit a previous opt-out. Keep any
// unfinished decisions currently hidden by a filter or pagination.
export function clearSubmitted(input: Change) {
  const drafts = read(selection)
  const key = keyFor(input)
  if (!drafts[key]) return
  const remaining = { ...drafts[key] }
  for (const row of [input, ...(input.additional || []), ...(input.deferred || [])])
    delete remaining[row.source]
  const next = { ...drafts }
  if (Object.keys(remaining).length) next[key] = remaining
  else delete next[key]
  set(selection, next)
}

function choiceControl(
  source: string,
  action: string,
  value: Decision | undefined,
  busy: boolean,
  select: (next: Decision) => void,
) {
  const status = value === 'request' ? action : value === 'defer' ? t('skip') : t('undecided')
  // Reserve the check's space on both sides so switching never moves the other option.
  function option(id: Decision, label: string, width: number) {
    const selected = value === id
    return (
      <Box
        key={'highlight:' + id + ':' + source}
        width={width}
        align="stretch"
        border={selected ? 'accent' : false}
        background={selected ? 'accent' : 'none'}
        radius="md"
      >
        <Button
          key={id + ':' + source}
          size="sm"
          icon={selected ? 'check' : undefined}
          variant="ghost"
          disabled={busy}
          onPress={() => {
            if (!selected) select(id)
          }}
        >
          {label}
        </Button>
      </Box>
    )
  }
  return (
    <Toolbar key={'choice:' + source} label={t('choiceLabel', { source, choice: status })} gap="none">
      <Box direction="row" minHeight={44} padding="xs" radius="lg" background="muted" border>
        {option('request', action, 154)}
        {option('defer', t('skip'), 84)}
      </Box>
    </Toolbar>
  )
}

function list(key: string, rows: Choice[], ui: Handlers) {
  const { bot, target } = rows[0].destination
  const current = read(selection)[key]
  // Initially suggest the left side. After any edit, a new or changed row
  // needs a fresh choice. Never infer an opt-out from an unanswered group.
  const draft: Draft =
    current ||
    Object.fromEntries(
      rows.map(({ data }) => [data.source, { fingerprint: JSON.stringify(data), decision: 'request' }]),
    )
  const decision = ({ data }: Choice) => {
    const item = draft[data.source]
    return item?.fingerprint === JSON.stringify(data) ? item.decision : undefined
  }
  const chosen = rows.filter((row) => decision(row) === 'request')
  const deferred = rows.filter((row) => decision(row) === 'defer')
  const pending = chosen.length + deferred.length !== rows.length
  const deferAll = !pending && !chosen.length
  const updatesOnly = chosen.length > 0 && chosen.every(({ data }) => data.state === 'update')
  const command = !bot ? t('askAgent') : updatesOnly ? t('askBotUpdate') : t('askBot')

  function mark({ data }: Choice, choice: Decision) {
    if (ui.busy) return
    const drafts = read(selection)
    set(selection, {
      ...drafts,
      [key]: {
        ...(drafts[key] || draft),
        [data.source]: { fingerprint: JSON.stringify(data), decision: choice },
      },
    })
  }
  function confirm() {
    if (pending || ui.busy) return
    const [item, ...others] = deferAll ? deferred : chosen
    return ui.change({
      ...item.destination,
      ...item.data,
      ...(deferAll ? { action: bot ? 'deferBot' : 'deferProject' } : {}),
      ...(others.length ? { additional: others.map((row) => row.data) } : {}),
      ...(!deferAll && deferred.length ? { deferred: deferred.map((row) => row.data) } : {}),
    })
  }
  const tip = (chosen[0] || rows[0]).tip
  const warnings = [...new Set(chosen.map((r) => r.warning).filter(Boolean))]
  const shared = chosen.some((row) => row.data.private)
  return (
    <Stack gap="sm">
      {target && (
        <Text muted size="xs">
          {target}
        </Text>
      )}
      {rows.map((row, index) => {
        const { source, state, projectState } = row.data
        const [owner, name] = source.split('/')
        const update = state === 'update' || projectState === 'update'
        const action = update ? t('update') : t('install')
        const value = decision(row)
        const skip = update ? t('nextVersion') : t('noMore')
        const hint = value === 'defer' ? skip : row.label
        return (
          <Stack key={source} gap="xs">
            {index > 0 && <Separator />}
            <Box direction="row" align="center" gap="sm" paddingY="xs" wrap>
              <Box width={210} grow shrink minWidth={0} gap="none">
                <Row align="center" gap="xs" wrap>
                  <Text size="sm" weight="semibold">
                    {name}
                  </Text>
                  {row.data.private && (
                    <Text muted size="xs">
                      {t('privateRepo')}
                    </Text>
                  )}
                </Row>
                <Box direction="row" align="center" gap="xs">
                  <Box minWidth={0} shrink>
                    <Text size="xs" muted truncate>
                      {owner}
                    </Text>
                  </Box>
                  <Text size="xs" muted={value === 'defer'}>
                    {value === 'defer' ? '·' : '🔴'}
                  </Text>
                  <Box shrink={false} maxWidth={170}>
                    <Text
                      size="xs"
                      muted={value !== 'defer'}
                      weight={value === 'defer' ? 'medium' : 'regular'}
                    >
                      {hint}
                    </Text>
                  </Box>
                </Box>
              </Box>
              <Box
                width={276}
                grow
                shrink
                minWidth={0}
                direction="row"
                align="center"
                justify="between"
                gap="xs"
              >
                {choiceControl(source, action, value, ui.busy, (next) => mark(row, next))}
                {row.menu}
              </Box>
            </Box>
            {row.detail}
          </Stack>
        )
      })}
      <Separator />
      {warnings.map((w) => (
        <Text tone="warning" size="sm">
          {w}
        </Text>
      ))}
      {shared && (
        <Text tone="warning" size="xs">
          {t('sharing')}
        </Text>
      )}
      {target && chosen.length > 0 && (
        <Text size="xs" muted>
          {chosen.length > 1 ? t('prPerPackage') : t('prOnMerge')}
        </Text>
      )}
      {pending && (
        <Text size="xs" tone="warning">
          {t('chooseNew')}
        </Text>
      )}
      <Row justify="end" align="center" gap="xs">
        <Button
          size="sm"
          variant="solid"
          tone="accent"
          icon={deferAll ? undefined : bot ? 'bot' : 'agent'}
          disabled={ui.busy || pending}
          tooltip={deferAll ? t('saveSkipsHint') : deferred.length ? t('withSkips', { tip }) : tip}
          onPress={confirm}
        >
          {deferAll ? t('confirmSkips') : command}
        </Button>
      </Row>
    </Stack>
  )
}

export function packageLists(choices: Choice[], ui: Handlers) {
  const groups = new Map<string, Choice[]>()
  for (const choice of choices) {
    const key = keyFor(choice.destination)
    const group = groups.get(key) || []
    group.push(choice)
    groups.set(key, group)
  }
  return [...groups].map(([key, group]) => list(key, group, ui))
}
