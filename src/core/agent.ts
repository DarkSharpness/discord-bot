// One agent: its input queue, its process and everything it reports.
//
// Events change the record synchronously, so no lock is needed: whatever awaits
// must check afterwards that the thing it acted on is still the same.
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { checkEffort, type Answer, type Backend, type ContextReport, type Event, type LaunchSpec, type Outcome, type RunRef, type Session, type TurnId } from './backend.ts';
import { LaunchUncertain, UserError } from './errors.ts';
import { isWaiting, nextInput, prune, stateAfterTurn, stateAfterVerdict, type Input, type InputId, type InputState, type Verdict } from './input.ts';
import { queuedInputs, statusOf, type AgentRecord, type Display, type Run, type Status } from './record.ts';

/** How long a start or a delivery may take before the thread is told, once. */
export const STALL_MS = 60_000;

type StallTarget = { what: 'start'; key: string } | { what: 'input'; input: InputId; key: string };

export interface AgentOptions {
  record: AgentRecord;
  backend: Backend;
  /** The agent's own directory. */
  dir: string;
  save(): Promise<void>;
  /** What each launch gets from the rest of the relay. */
  launchContext(record: AgentRecord, run: RunRef): Pick<LaunchSpec, 'instructions' | 'note' | 'mcp' | 'directory'>;
  /** Checked again just before an input is sent: its sender may have lost access. */
  mayStillPost(input: Input): Promise<boolean>;
  /** Show one item. If it throws, the item is shown again later. */
  show(item: Display): Promise<void>;
  /** Pause before that. */
  showRetryMs?: number;
  /** Pid of the process that has the session open, if any. */
  lockHolder(lock: string): number | undefined;
  log(message: string): void;
}

export class Agent {
  readonly record: AgentRecord;
  readonly backend: Backend;
  private readonly o: AgentOptions;
  private session: Session | undefined;
  /** Follows the current process; resolves when its end was handled. */
  private following: Promise<void> = Promise.resolve();
  private launching: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  private restarting = false;
  /** It ends, and what waits for it goes with it. */
  private halting = false;
  /** This relay process cannot follow the current run. The run itself may be fine. */
  private lost = false;
  private readonly closed = new AbortController();
  private pumping = false;
  /** Stored as `sending`, but not submitted yet. */
  private unsent: InputId | undefined;
  /** Resolves when the input that is being sent was submitted. */
  private sending: Promise<void> = Promise.resolve();
  private showing = false;
  private drained: Promise<void> = Promise.resolve();
  private stall: { target: StallTarget; timer: NodeJS.Timeout } | undefined;

  constructor(options: AgentOptions) {
    this.o = options;
    this.record = options.record;
    this.backend = options.backend;
  }

  get status(): Status {
    return this.lost ? 'detached' : statusOf(this.record);
  }

  /** Pick up where an earlier relay process stopped. */
  async restore(): Promise<void> {
    const { run } = this.record;
    this.showAll();
    if (!run) return;
    let session: Session;
    try {
      session = await this.backend.reattach(this.runRef(run));
    } catch (error) {
      return this.lose(run, error as Error);
    }
    this.follow(session, run);
    this.watchForStall();
    // The relay may have stopped between storing "sending" and handing the input over.
    await this.lookUpAll(session);
  }

  /** Stop following. The agent's process keeps running. */
  detach(): void {
    this.closed.abort();
    this.clearStall();
  }

  // ---- process ------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.record.run) throw new UserError(`${this.record.name} is already running.`);
    const { name } = this.record;
    // tmux rewrites dots and colons in display names. A new run also needs its own target.
    const id = randomUUID();
    const run: Run = { id, tmux: `relay-${id}`, startedAt: Date.now(), phase: 'starting', activeAt: Date.now() };
    const ref = this.runRef(run);
    if (this.o.lockHolder(ref.lock)) throw new UserError(`${this.record.name} is still open in a terminal. Quit it there first.`);
    this.record.run = run;
    delete this.record.stopAt;
    await (this.launching = this.launch(run, ref).finally(() => (this.launching = undefined)));
  }

  private async launch(run: Run, ref: RunRef): Promise<void> {
    const { record } = this;
    try {
      // Stored first: after a crash the process is found again by its run.
      await this.changed();
      // Earlier runs have ended and their journals were read.
      await rm(join(this.o.dir, 'runs'), { recursive: true, force: true });
      await mkdir(ref.dir, { recursive: true, mode: 0o700 });
      const copyOf = record.start.type === 'fork' ? record.start.session : undefined;
      const start = record.session ? { type: 'resume' as const, session: record.session, ...(copyOf && { copyOf }) } : record.start;
      const { name, cwd, model, effort, profile } = record;
      const session = await this.backend.launch({ run: ref, start, name, cwd, model, effort, profile, ...this.o.launchContext(record, ref) });
      this.follow(session, run);
      if (session.startupWarning) this.display({ type: 'warning', text: session.startupWarning });
      void this.checkVersion();
    } catch (error) {
      if (error instanceof LaunchUncertain) {
        run.phase = 'detached';
        this.display({ type: 'detached', reason: error.message });
      } else {
        record.run = undefined;
      }
      await this.changed();
      throw error;
    }
  }

  /** CLIs update themselves: say once when this version is not one the relay was tested with. */
  private async checkVersion(): Promise<void> {
    const version = await this.backend.untestedVersion().catch(() => undefined);
    if (!version || version === this.record.noticedVersion) return;
    this.record.noticedVersion = version;
    this.display({ type: 'untested-version', version });
    await this.changed();
  }

  /** Resolves once the process is gone and its end was handled. The queue is kept. */
  stop(): Promise<void> {
    return (this.stopping ??= this.stopRun().finally(() => (this.stopping = undefined)));
  }

  private async stopRun(): Promise<void> {
    await this.launching?.catch(() => {});
    const { run } = this.record;
    if (!run) return;
    const session = this.session ?? (await this.reopen(run));
    await session?.stop();
    await this.following;
    if (this.record.run !== run || this.closed.signal.aborted) return;
    // Nobody followed it to its end: read what it still reported. If even that fails, it is over all the same.
    if (session) await this.consume(session, run).catch((error: Error) => this.o.log(`${this.record.name}: events lost: ${error.message}`));
    if (this.record.run === run) await this.ended(session, { type: 'exited', code: null });
  }

  /**
   * Stop a subagent for good: without this, the next message in its queue would start it again.
   * Returns how many messages it had not read.
   */
  async halt(): Promise<number> {
    this.halting = true;
    try {
      const before = this.record.inputs.filter((i) => i.state.type === 'recalled').length;
      await this.stop();
      this.dropQueue();
      return this.record.inputs.filter((i) => i.state.type === 'recalled').length - before;
    } finally {
      this.halting = false;
      await this.changed();
    }
  }

  private dropQueue(): void {
    for (const input of queuedInputs(this.record)) this.setState(input, { type: 'recalled' });
  }

  /** The session of a run that was lost; undefined if it cannot be opened, but its process is gone. */
  private async reopen(run: Run): Promise<Session | undefined> {
    const ref = this.runRef(run);
    try {
      return await this.backend.reattach(ref);
    } catch (error) {
      const pid = this.o.lockHolder(ref.lock);
      if (pid) throw new UserError(`The relay cannot reach the process of ${this.record.name} (${(error as Error).message}). End process ${pid} on the machine, then use /restart.`);
      return undefined;
    }
  }

  get isRestarting(): boolean {
    return this.restarting;
  }

  async restart(): Promise<void> {
    this.restarting = true;
    try {
      await this.stop();
      await this.start();
    } finally {
      this.restarting = false;
    }
  }

  /** End the running turn and nothing else; the queue goes on with its next input. */
  async interrupt(): Promise<void> {
    const turn = this.record.run?.turn;
    if (!this.session || !turn) throw new UserError(`${this.record.name} is not working on anything.`);
    await this.session.interrupt(turn);
  }

  /** Whether a waiting input could be put before the running turn. */
  get canHurry(): boolean {
    const { run, inputs } = this.record;
    return !!this.session && !!run?.turn && !inputs.some((i) => i.state.type === 'unknown');
  }

  /** End the running turn and go on with this input, before all others that wait. False if it does not wait any more. */
  async hurry(id: InputId): Promise<boolean> {
    if (this.unsent === id) await this.sending;
    const { inputs, run } = this.record;
    const input = inputs.find((i) => i.id === id);
    if (!input || !isWaiting(input) || !this.canHurry) return false;
    inputs.splice(inputs.indexOf(input), 1);
    inputs.splice(inputs.findIndex(isWaiting) >= 0 ? inputs.findIndex(isWaiting) : inputs.length, 0, input);
    await this.session!.interrupt(run!.turn!, input.state.type === 'sending' ? id : undefined);
    await this.changed();
    return true;
  }

  /** False if the request was already answered or has gone. */
  async answer(request: string, answer: Answer): Promise<boolean> {
    if (!this.session || !this.record.requests.some((r) => r.id === request)) return false;
    return this.session.answer(request, answer);
  }

  context(): Promise<ContextReport> {
    if (!this.session || this.record.run?.phase !== 'ready') throw new UserError(`${this.record.name} is not running.`);
    return this.session.context();
  }

  /**
   * Use another model or effort; null: what the CLI uses by itself. Returns from when on: the next turn, or
   * the next process, if there is none now or the present one cannot change it.
   */
  async configure(change: { model?: string | null; effort?: string | null }): Promise<'next-turn' | 'next-process'> {
    const { record } = this;
    const { model = record.model, effort = record.effort } = change;
    if (effort) await checkEffort(this.backend, model ?? undefined, effort);
    const { session } = this;
    if (record.run && (!session || record.run.phase !== 'ready')) throw new UserError(`${record.name} is not ready. Try again in a moment, or use /restart if this lasts.`);
    let live = !!session;
    // The record is for later processes in any case.
    if (change.model !== undefined) {
      live &&= !!change.model && (await session!.setModel(change.model));
      record.model = change.model ?? undefined;
    }
    if (change.effort !== undefined) {
      const set = !!session && !!change.effort && (await session.setEffort(change.effort));
      live &&= set;
      record.effort = change.effort ?? undefined;
    }
    await this.changed();
    return live ? 'next-turn' : 'next-process';
  }

  async stopAt(when: 'turn-end' | 'idle'): Promise<void> {
    this.record.stopAt = when;
    // What the CLI's side holds would begin a turn of its own. It stays in the queue instead.
    await this.sending;
    if (when === 'turn-end') for (const { id, state } of this.record.inputs) if (state.type === 'sending' && state.held) void this.session?.recall?.(id);
    await this.changed();
    this.stopIfDue();
  }

  private stopIfDue(): void {
    const { run, inputs, owner } = this.record;
    const stopAt = this.record.stopAt ?? (owner && 'idle');
    if (!stopAt || !run || run.phase !== 'ready' || run.turn) return;
    if (stopAt === 'idle' && (run.background || inputs.some((i) => i.state.type === 'queued' || i.state.type === 'sending'))) return;
    void this.stop().catch((error: Error) => this.o.log(`${this.record.name}: could not stop: ${error.message}`));
  }

  /** Its current process. */
  get ref(): RunRef | undefined {
    return this.record.run && this.runRef(this.record.run);
  }

  private runRef({ id, tmux }: Pick<Run, 'id' | 'tmux'>): RunRef {
    return { id, dir: join(this.o.dir, 'runs', id), lock: join(this.o.dir, 'lock'), tmux };
  }

  /** Whether its session can be opened in the CLI's own TUI with a command, now that it is stopped. */
  get opensInTerminal(): boolean {
    return !!this.backend.terminalCommand && !this.record.run && !!this.record.session;
  }

  /** That command. */
  async terminalCommand(): Promise<string | undefined> {
    const { record, backend } = this;
    if (!backend.terminalCommand || record.run || !record.session) return undefined;
    const { name, cwd, model, effort, profile } = record;
    const run = this.runRef({ id: 'terminal', tmux: '' });
    return backend.terminalCommand({ run, name, cwd, model, effort, profile, ...this.o.launchContext(record, run) }, record.session);
  }

  // ---- input --------------------------------------------------------------------

  /** Queue an input. Resolves once it is stored; false if this id was queued before. */
  async post(input: Omit<Input, 'state' | 'at'>): Promise<boolean> {
    const known = this.record.inputs.some((i) => i.id === input.id);
    if (!known) {
      const added: Input = { ...input, at: Date.now(), state: { type: 'queued' } };
      this.record.inputs = prune([...this.record.inputs, added]);
      this.display(shownInput(added));
    }
    await this.changed();
    return !known;
  }

  /** Change what the relay remembers about this agent. Resolves once it is stored. */
  update(change: (record: AgentRecord) => void): Promise<void> {
    change(this.record);
    return this.changed();
  }

  /** Show something in this agent's thread that did not come from its session. */
  announce(item: Display): Promise<void> {
    this.display(item);
    return this.changed();
  }

  /** Resolves once everything so far is stored. */
  saved(): Promise<void> {
    return this.o.save();
  }

  /** A subagent has no process while it has nothing to do. */
  private wake(): void {
    const { record } = this;
    if (!record.owner || record.run || this.launching || this.halting || !queuedInputs(record).length) return;
    this.start().catch((error: Error) => {
      for (const input of queuedInputs(record)) this.setState(input, { type: 'failed', reason: error.message });
      return this.changed();
    });
  }

  /** Take back an input that the agent has not got yet. */
  async recall(id: InputId): Promise<boolean> {
    const input = this.record.inputs.find((i) => i.id === id);
    if (!input || !isWaiting(input)) return false;
    if (input.state.type === 'sending' && this.unsent !== id) {
      if (!(await this.session?.recall?.(id))) return false;
      if ((input.state as InputState).type === 'recalled') return true; // its event was faster
    }
    this.setState(input, { type: 'recalled' });
    await this.changed();
    return true;
  }

  /** A person says what became of an unknown input. */
  async resolve(id: InputId, verdict: Verdict): Promise<boolean> {
    const input = this.record.inputs.find((i) => i.id === id);
    if (input?.state.type !== 'unknown') return false;
    this.setState(input, stateAfterVerdict(verdict));
    await this.changed();
    return true;
  }

  private setState(input: Input, state: InputState): void {
    input.state = state;
    this.display(shownInput(input));
  }

  /** Send everything that may go now, one after the other. */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (let input = this.next(); input; input = this.next()) await (this.sending = this.send(input));
    } finally {
      this.pumping = false;
    }
  }

  private next(): Input | undefined {
    const { inputs, run, owner, stopAt } = this.record;
    if (!this.session || run?.phase !== 'ready' || stopAt === 'turn-end') return undefined;
    // Each message of an owner gets an answer of its own.
    return nextInput(inputs, { busy: !!run.turn, steer: !owner });
  }

  private async send(input: Input): Promise<void> {
    const { record } = this;
    const run = record.run!;
    const allowed = await this.o.mayStillPost(input).catch(() => false);
    const { session } = this;
    if (!session || record.run !== run || this.next() !== input) return;
    if (!allowed) {
      this.setState(input, { type: 'failed', reason: 'its sender may no longer post here' });
      return void (await this.changed());
    }

    // Behind others that are held, it waits with them, also if their turn has just ended.
    const when = run.turn || record.inputs.some((i) => i.state.type === 'sending') ? 'steer' : 'new-turn';
    const sending: InputState = { type: 'sending', ...(when === 'steer' && session.recall && { held: true as const }) };
    this.setState(input, sending);
    this.unsent = input.id;
    await this.changed();
    this.unsent = undefined;
    if (record.run !== run || input.state !== sending) return;
    try {
      await session.submit(input, when);
    } catch (error) {
      if (input.state !== sending) return;
      this.setState(input, { type: 'failed', reason: (error as Error).message });
      await this.changed();
    }
  }

  /** Settle what was being sent when the relay or the CLI stopped. */
  private async lookUpAll(session: Session | undefined): Promise<void> {
    for (const input of this.record.inputs.filter((i) => i.state.type === 'sending')) await this.lookUp(session, input);
  }

  private async lookUp(session: Session | undefined, input: Input): Promise<void> {
    const { state } = input;
    const found = (await session?.lookup(input.id).catch(() => undefined)) ?? { type: 'unknown' as const };
    if (input.state !== state) return; // an event told meanwhile
    switch (found.type) {
      case 'pending': return;
      case 'read': this.setState(input, found); break;
      case 'absent': this.setState(input, { type: 'queued' }); break;
      case 'unknown':
        // A person decides, but a subagent has no thread to ask one in.
        this.setState(input, this.record.owner ? { type: 'failed', reason: 'its process ended, and it is not known whether it had read the message' } : { type: 'unknown' });
        break;
    }
    await this.changed();
  }

  // ---- events -------------------------------------------------------------------

  private follow(session: Session, run: Run): void {
    this.session = session;
    this.lost = false;
    this.following = this.consume(session, run).catch((error: Error) => this.lose(run, error));
  }

  /** Nothing more is sent to this run or heard from it. /restart and /stop open it again to end it. */
  private async lose(run: Run, error: Error): Promise<void> {
    this.o.log(`${this.record.name}: event stream failed: ${error.stack}`);
    if (this.record.run !== run) return;
    this.session = undefined;
    this.lost = true;
    this.display({ type: 'detached', reason: 'its reports could not be read; the log has the details' });
    await this.changed();
    // Nobody can restart a subagent, and its owner waits for an answer.
    if (this.record.owner) void this.stop().catch((e: Error) => this.o.log(`${this.record.name}: could not stop: ${e.message}`));
  }

  private async consume(session: Session, run: Run): Promise<void> {
    for await (const { cursor, event } of session.events(run.cursor, this.closed.signal)) {
      if (event.type === 'exited') return await this.ended(session, event);
      this.apply(run, event);
      run.cursor = cursor;
      void this.changed();
    }
  }

  private apply(run: Run, event: Exclude<Event, { type: 'exited' }>): void {
    const { record } = this;
    const input = 'input' in event ? record.inputs.find((i) => i.id === event.input) : undefined;
    switch (event.type) {
      case 'ready':
        if (record.session && record.session !== event.session) this.display({ type: 'session-changed' });
        record.session = event.session;
        run.phase = 'ready';
        return;
      case 'input-taken':
        if (input?.state.type === 'sending' && input.state.held) this.setState(input, { type: 'sending' });
        return;
      case 'input-recalled':
        if (input?.state.type === 'sending' || input?.state.type === 'queued') this.setState(input, { type: record.stopAt === 'turn-end' ? 'queued' : 'recalled' });
        return;
      case 'input-read':
        if (input && ['queued', 'sending', 'unknown'].includes(input.state.type)) this.setState(input, { type: 'read', turn: event.turn });
        return;
      case 'input-returned':
        if (input?.state.type === 'sending') this.setState(input, { type: 'queued' });
        return;
      case 'input-rejected':
        if (input?.state.type === 'sending') this.setState(input, { type: 'failed', reason: event.reason });
        return;
      case 'turn-start':
        run.turn = event.turn;
        run.activeAt = Date.now();
        return this.display(event);
      case 'turn-end':
        this.settleRead(stateAfterTurn(event.outcome), event.turn);
        if (run.turn === event.turn) delete run.turn;
        run.background = event.background;
        run.activeAt = Date.now();
        this.display(event);
        if (!event.background) this.answerOwner(event.outcome, event.error);
        return this.stopIfDue();
      case 'request':
        if (record.requests.some((r) => r.id === event.request.id)) return;
        record.requests.push(event.request);
        // Nobody is there: the agent has to decide by itself.
        if (record.owner) return void this.session?.answer(event.request.id, { type: 'dismiss' });
        return this.display(event);
      case 'request-closed':
        if (!record.requests.some((r) => r.id === event.id)) return;
        record.requests = record.requests.filter((r) => r.id !== event.id);
        return this.display(event);
      case 'menu':
        if (event.what === null) return void delete run.menu;
        run.menu = event.what;
        return this.display({ type: 'menu', what: event.what });
      case 'text':
        record.said = event.text;
        return this.display(event);
      case 'detached':
        run.phase = 'detached';
        return this.display(event);
      default:
        return this.display(event);
    }
  }

  /** The turn that read these inputs is over. */
  private settleRead(state: InputState, turn?: TurnId): void {
    const { record } = this;
    const sent = state.type === 'done' && !!record.run?.sentMessage;
    if (record.run) delete record.run.sentMessage;
    for (const input of record.inputs) {
      if (input.state.type !== 'read' || (turn !== undefined && input.state.turn !== turn)) continue;
      this.setState(input, state);
      if (record.owner && !(input.origin.type === 'agent' && sent)) (record.unanswered ??= []).push(input.id);
    }
  }

  /** A subagent answers with its last words, once nothing it started is still running. */
  private answerOwner(outcome: Outcome, error?: string): void {
    const { record } = this;
    for (const id of record.unanswered ?? []) {
      const origin = record.inputs.find((i) => i.id === id)?.origin;
      const replyTo = origin?.type === 'agent' ? origin.name : undefined;
      this.display({ type: 'answer', id, text: record.said ?? '', outcome, ...(error && { error }), ...(replyTo && { replyTo }) });
    }
    delete record.unanswered;
  }

  /** The process is gone: settle everything that depended on it, in one step. */
  private async ended(session: Session | undefined, event: Extract<Event, { type: 'exited' }>): Promise<void> {
    const { record } = this;
    this.session = undefined;
    this.lost = false;
    // Before anything is stored: after a crash here the whole step is repeated.
    await this.lookUpAll(session);
    if (this.halting) this.dropQueue();
    this.settleRead({ type: 'interrupted' });
    this.answerOwner('interrupted');
    for (const { id } of record.requests) this.display({ type: 'request-closed', id, by: 'gone' });
    record.requests = [];
    record.run = undefined;
    delete record.stopAt;
    // The code of a process that was told to end says nothing.
    this.display(this.stopping ? { type: 'exited', code: null } : event);
    await this.changed();
  }

  // ---- display ------------------------------------------------------------------

  private display(item: Display): void {
    this.record.outbox.push(item);
    this.showAll();
  }

  private showAll(): void {
    if (!this.showing) this.drained = this.drainOutbox();
  }

  /** Resolves once everything so far was shown. While Discord cannot be reached, that takes as long as it lasts. */
  shown(): Promise<void> {
    return this.drained;
  }

  private async drainOutbox(): Promise<void> {
    this.showing = true;
    const { outbox } = this.record;
    let failed: Display | undefined;
    while (outbox.length && !this.closed.signal.aborted) {
      try {
        await this.o.show(outbox[0]!);
        outbox.shift();
        await this.o.save();
      } catch (error) {
        if (outbox[0] !== failed) this.o.log(`${this.record.name}: could not show ${outbox[0]?.type}: ${(error as Error).message}`);
        failed = outbox[0];
        await new Promise((resolve) => setTimeout(resolve, this.o.showRetryMs ?? 5000).unref());
      }
    }
    this.showing = false;
  }

  /** Save, then see what the change allows. */
  private async changed(): Promise<void> {
    this.watchForStall();
    this.wake();
    const saved = this.o.save();
    void this.pump().catch((error: Error) => this.o.log(`${this.record.name}: ${error.message}`));
    await saved;
  }

  private clearStall(): void {
    if (!this.stall) return;
    clearTimeout(this.stall.timer);
    this.stall = undefined;
  }

  /** What the agent is currently waiting on that should not take longer than STALL_MS. */
  private stallTarget(): StallTarget | undefined {
    const { run, inputs } = this.record;
    if (!run || this.lost || this.closed.signal.aborted) return undefined;
    if (run.phase === 'starting') return run.slowNoticed ? undefined : { what: 'start', key: run.id };
    if (run.phase !== 'ready' || run.turn) return undefined;
    const input = inputs.find((i) => i.state.type === 'sending');
    return input && run.stalledInput !== input.id ? { what: 'input', input: input.id, key: `${run.id}:${input.id}` } : undefined;
  }

  /** A start or a delivery that takes long may wait for a person: say so once, change nothing. */
  private watchForStall(): void {
    const target = this.stallTarget();
    if (!target) return this.clearStall();
    if (this.stall?.target.what === target.what && this.stall.target.key === target.key) return;
    this.clearStall();
    const run = this.record.run!;
    const timer = setTimeout(() => {
      this.stall = undefined;
      const now = this.stallTarget();
      if (this.record.run !== run || !now || now.what !== target.what || now.key !== target.key) return;
      if (target.what === 'start') run.slowNoticed = true;
      else run.stalledInput = target.input;
      this.display({ type: 'stalled', what: target.what });
      void this.changed();
    }, STALL_MS);
    timer.unref();
    this.stall = { target, timer };
  }

  /** Number of inputs that the agent has not got yet. */
  get waiting(): number {
    return this.record.inputs.filter(isWaiting).length;
  }
}

function shownInput({ id, origin, state }: Input): Display {
  return { type: 'input', id, origin, state };
}
