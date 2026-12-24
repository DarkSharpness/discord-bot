// The relay's end inside Claude Code. It carries out commands from the relay
// and reports what happens, one JSON object per line through bridge.sh. It
// decides nothing: whatever can be worked out from the reports is worked out in
// ../session.ts.
import type { EngineInterface, Register } from 'claude-code'

type Json = Record<string, any>
type Submit = { type: 'submit'; id: string; text: string; asUser: boolean; steer: boolean }
type Command =
  | Submit
  | { type: 'interrupt'; id: string }
  | { type: 'context'; id: string }

/** Longest string reported from a tool call's arguments. */
const MAX_ARGUMENT = 2000

let bridge: any
let sent: Promise<unknown> = Promise.resolve()
/** Commands carried out before, also by an earlier load of this mod. */
const taken = new Set<string>()
let turn: string | undefined

/**
 * An organization's guard refuses to pass on a tool call that is not allowed
 * (yet). That report is then missing; the request for it comes from ../hooks.ts.
 */
function report($: EngineInterface, event: Json): void {
  const text = JSON.stringify(event) + '\n'
  sent = sent.then(() => $.process.send({ token: bridge, text })).catch(() => {})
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
  if (text) report($, { type: 'text', text })
  report($, { type: 'turn-end', turn: id, outcome: 'answered' })
}

async function context($: EngineInterface, id: string): Promise<void> {
  report($, { type: 'context', id, model: await $.session.model(), usage: await $.session.usage({ breakdown: 'summary' }) })
}

async function carryOut($: EngineInterface, c: Command): Promise<void> {
  if (taken.has(c.id)) return
  taken.add(c.id)
  report($, { type: 'taken', id: c.id, at: await $.clock.now() })
  switch (c.type) {
    case 'submit': return submit($, c)
    case 'interrupt': return turn ? $.turn.abort({ turnId: turn }).catch(() => {}) : undefined
    case 'context': return context($, c.id)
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
      report($, { type: 'turn-start', turn })
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) {
      turn = undefined
      report($, { type: 'turn-complete', turn: e.turnId, reason: e.reason, ...((e.reason === 'error' || e.reason === 'refusal') && { answer: e.answer }), point: await lastRow($) })
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const step = yield* next(e)
    if (step.answer.trim()) report($, { type: 'said', agent: e.agentId, text: step.answer })
    for (const use of step.toolUses as readonly Json[]) report($, { type: 'called', agent: e.agentId, tool: use.name, input: clip(use.input) })
    return step
  })

  on('session.state', ($, e, next) => {
    report($, { type: 'state', status: e.status, waitingFor: e.waitingFor })
    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    const counts = !e.agentId && e.trigger !== 'precompute'
    if (counts) report($, { type: 'compacting' })
    const result = await next(e)
    if (counts) report($, 'skip' in result && result.skip ? { type: 'warning', text: `Not compacted: ${result.skip}` } : { type: 'compacted', auto: e.trigger === 'auto', tokens: (result as Json).tokensBefore })
    return result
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
