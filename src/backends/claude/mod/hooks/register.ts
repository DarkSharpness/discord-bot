// The relay's end inside Claude Code. It carries out commands from the relay
// and reports what happens, one JSON object per line through bridge.sh. It
// decides nothing: whatever can be worked out from the reports is worked out in
// ../session.ts.
import type { EngineInterface, Register } from 'claude-code'

type Json = Record<string, any>
type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
type Submit = { type: 'submit'; id: string; text: string; asUser: boolean; steer: boolean }
type Command =
  | Submit
  | { type: 'recall'; id: string; input: string }
  | { type: 'interrupt'; id: string; turn: string; first?: string }
  | { type: 'context'; id: string }
  | { type: 'model'; id: string; model: string }
  | { type: 'effort'; id: string; effort: Effort }

/** Longest string reported from a tool call's arguments. */
const MAX_ARGUMENT = 2000
/** Longest time that a hand-over may hold up the agent. */
const HAND_OVER_MS = 2000

let bridge: any
let sent: Promise<unknown> = Promise.resolve()
/** Commands carried out before, also by an earlier load of this mod. */
const taken = new Set<string>()
let turn: string | undefined

/** One answer of the model and its tool calls. Once all of them have ended, the agent reads on. */
interface Step {
  calls?: number
  ended: number
  over?: true
  /** The relay was told that no tool of it runs any more. */
  told?: true
}
let step: Step = { ended: 0 }
/** Messages for the running turn. They can be taken back until the agent reads on. */
const held: Submit[] = []

/** Set while an interrupt waits for the end of the turn. Nothing is handed over to it any more. */
let aborting = false
let turnEnded = () => {}
/** Commands that this interrupt has moved to the background instead of ending them. */
const pushed: { task: string; command: string }[] = []

const send = ($: EngineInterface, event: Json) => $.process.send({ token: bridge, text: JSON.stringify(event) + '\n' })

/** The guard refuses an event whose text names certain files, such as Claude's settings. Then `instead` is sent. */
function report($: EngineInterface, event: Json, instead?: Json): void {
  sent = sent.then(() => send($, event)).catch(() => instead && send($, instead)).catch(() => {})
}

const unshown = (what: string): Json => ({ type: 'warning', text: `${what} could not be shown here, because Claude Code does not let the relay pass on text that names some of its own files. /screen shows it.` })

/**
 * An organization's guard refuses to pass on a tool call that is not allowed yet:
 * one that a person has to approve, or the second of two side by side. It is
 * offered again when a call has ended.
 */
let refused: Json[] = []

function reportCalls($: EngineInterface, calls: readonly Json[]): void {
  sent = sent.then(async () => {
    const all = [...refused, ...calls]
    refused = []
    for (const call of all) await send($, call).catch(() => refused.push(call))
  })
}

async function ready($: EngineInterface): Promise<void> {
  report($, { type: 'ready', session: await $.session.id(), transcript: (await $.session.info()).transcriptPath })
}

async function submit($: EngineInterface, c: Submit): Promise<void> {
  try {
    const slash = c.asUser ? /^\/([\w:-]+)(?:\s+([\s\S]*))?$/.exec(c.text) : null
    if (slash && (await $.command.list()).some(known => known.name === slash[1])) return await run($, c.id, slash[1]!, slash[2] ?? '')
    const entered = await $.prompt.submit({ text: c.text, ...(c.asUser && { asUser: true as const }), ...(c.steer && { wait: false }) })
    if (entered.drop !== undefined) report($, { type: 'input-rejected', input: c.id, reason: entered.drop })
    else report($, { type: 'input-read', input: c.id, turn })
  } catch (error) {
    report($, { type: 'input-rejected', input: c.id, reason: String(error) })
  }
}

/** A slash command has no turn of its own: it is reported as one, so that its input has an end. */
async function run($: EngineInterface, id: string, command: string, args: string): Promise<void> {
  report($, { type: 'input-read', input: id, turn: id })
  const { text } = await $.command.run({ command, args })
  if (text) report($, { type: 'text', text }, unshown(`The output of /${command}`))
  report($, { type: 'turn-end', turn: id, outcome: 'answered' })
}

async function context($: EngineInterface, id: string): Promise<void> {
  report($, { type: 'context', id, model: wanted.model?.to ?? await $.session.model(), usage: await $.session.usage({ breakdown: 'summary' }) })
}

// ---- another model or effort ----------------------------------------------------------

/**
 * What the relay chose, and what the session had then: a choice at the terminal, which comes later, or a
 * fallback of the engine is left alone. The commands /model and /effort would do this as well, but they also
 * change the person's default for all new sessions.
 */
interface Choice {
  model?: { from: string; to: string }
  effort?: { from?: string | number; to: Effort }
}
let wanted: Choice = {}
/** The same for the running turn: a change waits for the next one. */
let chosen: Choice = {}
/** The effort that the session's own setting gives. */
let sessionEffort: string | number | undefined

const plain = (model: string) => model.replace(/\[.*\]$/, '')

/** Subagents that take the session's model and effort get the chosen ones, too. */
function asChosen<T extends { model: string; effort?: string | number; agentId?: string }>(e: T): T {
  if (!e.agentId) {
    sessionEffort = e.effort
    if (chosen.effort && !('from' in chosen.effort)) chosen.effort.from = e.effort
  }
  const { model, effort } = chosen
  return {
    ...e,
    ...(model && plain(e.model) === model.from && { model: model.to }),
    ...(effort && e.effort === effort.from && { effort: effort.to }),
  }
}

async function choose($: EngineInterface, c: Command & { type: 'model' | 'effort' }): Promise<void> {
  if (c.type === 'model') wanted = { ...wanted, model: { from: plain(await $.session.model()), to: c.model } }
  // Before the first request it is not known what the session's own effort is.
  else wanted = { ...wanted, effort: { ...(sessionEffort !== undefined && { from: sessionEffort }), to: c.effort } }
  report($, { type: c.type, id: c.id })
}

// ---- messages for the running turn ---------------------------------------------------

/** Hand-overs that are due, each with what to do afterwards. */
const due: (() => void)[] = []
let wake = () => {}

/** Hand over what is held: to the running turn, or as a new one. */
function release(): Promise<void> {
  return new Promise(resolve => {
    due.push(resolve)
    wake()
  })
}

/** The engine refuses submissions from hooks that hold up the turn, so this runs beside them. */
async function deliver($: EngineInterface): Promise<void> {
  for (;;) {
    const done = due.shift()
    if (!done) {
      await new Promise<void>(resolve => { wake = resolve })
      continue
    }
    for (const c of held.splice(0)) {
      await take($, c.id)
      // It resolves only when the agent has read it.
      void submit($, { ...c, steer: turn !== undefined })
    }
    // The engine has queued them all when it answers the next call.
    await $.clock.now()
    done()
  }
}

function tellEnded($: EngineInterface, s: Step): void {
  reportCalls($, [])
  if (!s.calls || s.told) return
  s.told = true
  report($, { type: 'tool-ended' })
}

/** Called when a tool call or the answer has ended. The agent reads on when this returns. */
async function readOn($: EngineInterface, s: Step): Promise<void> {
  if (aborting || s !== step || !s.calls || s.ended < s.calls) return
  tellEnded($, s)
  s.over = true
  if (held.length) await Promise.race([release(), $.clock.sleep(HAND_OVER_MS)])
}

function recall($: EngineInterface, { id, input }: Command & { type: 'recall' }): void {
  const at = held.findIndex(c => c.id === input)
  if (at < 0) return report($, { type: 'failed', id, reason: 'The agent has it already.' })
  held.splice(at, 1)
  report($, { type: 'input-recalled', id, input })
}

// ---- commands ----------------------------------------------------------------------

/** End the turn as Esc does. The engine keeps the running command alive when a mod asks, so it is ended as well. */
async function interrupt($: EngineInterface, { turn: which, first }: Command & { type: 'interrupt' }): Promise<void> {
  if (first) {
    const at = held.findIndex(c => c.id === first)
    if (at < 0) return
    held.unshift(...held.splice(at, 1))
  }
  if (turn !== which) return
  const ended = new Promise<void>(resolve => { turnEnded = resolve })
  aborting = true
  try {
    await $.turn.abort({ turnId: which })
    await ended
  } finally {
    aborting = false
  }
  for (const { task, command } of pushed.splice(0)) {
    const { deny } = await $.tool.call({ tool: 'TaskStop', task_id: task }).catch(error => ({ deny: String(error) }))
    if (deny) report($, { type: 'still-running', command })
  }
}

async function take($: EngineInterface, id: string): Promise<void> {
  report($, { type: 'taken', id, at: await $.clock.now() })
}

async function carryOut($: EngineInterface, c: Command): Promise<void> {
  if (taken.has(c.id)) return
  taken.add(c.id)
  if (c.type === 'submit' && c.steer && (turn ? !step.over : held.length) && !(c.asUser && c.text.startsWith('/'))) return void held.push(c)
  await take($, c.id)
  switch (c.type) {
    case 'submit': return submit($, c)
    case 'recall': return recall($, c)
    case 'interrupt': return interrupt($, c)
    case 'context': return context($, c.id)
    case 'model': case 'effort': return choose($, c)
  }
}

/** Open the bridge and carry out what comes through it. If it dies, open another. */
async function connect($: EngineInterface): Promise<void> {
  bridge = (await $.process.open({ argv: ['sh', '-c', 'exec sh "$RELAY_RUN_DIR/mod/bridge.sh"'] })).token
  await ready($)
  $.clock.after(1, async () => {
    await listen($).catch(() => {})
    $.clock.after(1000, () => connect($))
  })
}

/** Returns when the bridge has ended. */
async function listen($: EngineInterface): Promise<void> {
  let buffer = ''
  for (;;) {
    const piece = await $.process.read({ token: bridge })
    if ('exit' in piece && piece.exit) return
    if (!('text' in piece) || piece.stream !== 'stdout') continue
    const lines = (buffer + piece.text).split('\n')
    buffer = lines.pop()!
    for (const line of lines) {
      if (!line.trim()) continue
      const record = JSON.parse(line)
      if (record.type === 'taken') taken.add(record.id)
      else if (record.type === 'input-recalled') taken.add(record.input)
      else void carryOut($, record).catch(error => report($, { type: 'failed', id: record.id, reason: String(error) }))
    }
  }
}

/** The latest row of the conversation: where the turn that ends now can be forked. */
async function lastRow($: EngineInterface): Promise<string | undefined> {
  const rows = await $.session.messages({ last: 1 })
  return Array.isArray(rows) ? rows.at(-1)?.uuid : undefined
}

const clip = (value: unknown): unknown =>
  typeof value === 'string' ? value.slice(0, MAX_ARGUMENT)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).slice(0, 20).map(([k, v]) => [k, clip(v)]))
  : value

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await connect($)
    $.clock.after(1, () => void deliver($))
    return result
  })

  on('session.load', async ($, e, next) => {
    const result = await next(e)
    if (!('skip' in result) || !result.skip) await ready($)
    return result
  })

  on('prompt.submit', ($, e, next) => {
    report($, { type: 'prompt', text: e.text, origin: e.origin, command: e.command?.name })
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    if (!e.agentId) {
      turn = e.turnId
      chosen = wanted
      report($, { type: 'turn-start', turn })
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) {
      turn = undefined
      refused = []
      step = { ended: 0 }
      aborting = false
      turnEnded()
      if (held.length) void release()
      const end = { type: 'turn-complete', turn: e.turnId, reason: e.reason, point: await lastRow($) }
      report($, { ...end, ...((e.reason === 'error' || e.reason === 'refusal') && { answer: e.answer }) }, end)
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const mine: Step = { ended: 0 }
    if (!e.agentId) {
      tellEnded($, step)
      step = mine
      // Left over if a tool call ended unseen: the agent reads them one step later.
      if (held.length) void release()
    }
    const answer = yield* next(asChosen(e))
    // The final answer is added by the Stop hook of the settings file (../../hooks.ts).
    const goesOn = !e.agentId && answer.toolUses.length > 0
    if (answer.answer.trim()) report($, { type: 'said', agent: e.agentId, text: answer.answer }, goesOn ? unshown('Something the agent said') : undefined)
    reportCalls($, (answer.toolUses as readonly Json[]).map(use => ({ type: 'called', agent: e.agentId, tool: use.name, input: clip(use.input) })))
    mine.calls = answer.toolUses.length
    await readOn($, mine)
    return answer
  })

  on('tool.call', async ($, e, next) => {
    const mine = 'agentId' in e && e.agentId ? undefined : step
    try {
      const ran = await next(e)
      const result = ran.result as Json | undefined
      if (result?.backgroundedByTurnAbort) pushed.push({ task: result.backgroundTaskId, command: String((e as Json).command) })
      return ran
    } finally {
      if (mine) {
        mine.ended++
        reportCalls($, [])
        if (!next.signal.aborted) await readOn($, mine)
      }
    }
  })

  on('session.state', ($, e, next) => {
    report($, { type: 'state', status: e.status, waitingFor: e.waitingFor })
    if (e.status === 'waiting') {
      // The guard hides calls that a person has to allow, so their end would be missed.
      step.over = true
      if (held.length) void release()
    }
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const result = await next(e)
    if (!result.deny && result.agentId) report($, { type: 'subagent', id: result.agentId, label: [e.subagentType, e.description].filter(Boolean).join(' · '), state: 'started' })
    return result
  })

  on('agent.report', ($, e, next) => {
    report($, { type: 'subagent', id: e.agentId, label: e.subagentType, state: 'ended' })
    return next(e)
  })
}
