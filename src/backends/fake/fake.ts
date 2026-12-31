// A CLI that exists only in memory, to test the relay without a real one. Its
// "processes" live in a FakeMachine, which outlives any backend object, as real
// processes outlive the relay.
//
// Prompts it understands: "reply WORD", "sleep MS WORD", "ask". Anything else
// is answered with "ok".
import { randomUUID } from 'node:crypto';
import { promptText } from '../../core/envelope.ts';
import { UserError } from '../../core/errors.ts';
import type { Answer, AskSpec, Backend, Caps, ContextReport, Cursor, Event, LaunchSpec, Lookup, McpServer, Outcome, RunRef, Session, SessionId, When } from '../../core/backend.ts';
import type { Input, InputId } from '../../core/input.ts';

interface Turn {
  id: string;
  input: Input;
  /** Continue after the current tool or question. */
  finish: (answer?: string) => void;
  timer?: NodeJS.Timeout;
  request?: string;
}

/** What a session remembers on disk. */
interface History {
  read: Map<InputId, string>;
  texts: string[];
}

export class FakeProcess {
  readonly log: Event[] = [];
  alive = true;
  effort: string | undefined;
  model: string | undefined;
  instructions: string | undefined;
  mcp: McpServer[] = [];
  turn: Turn | undefined;
  private readonly steered: Input[] = [];
  private listeners = new Set<() => void>();
  readonly session: SessionId;
  readonly history: History;
  private readonly machine: FakeMachine;

  constructor(machine: FakeMachine, session: SessionId, history: History) {
    this.machine = machine;
    this.session = session;
    this.history = history;
  }

  emit(event: Event): void {
    this.log.push(event);
    for (const wake of this.listeners) wake();
  }

  changed(): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        this.listeners.delete(wake);
        resolve();
      };
      this.listeners.add(wake);
    });
  }

  wake(): void {
    for (const wake of this.listeners) wake();
  }

  accept(input: Input): void {
    if (this.turn) this.steered.push(input);
    else this.begin(input);
  }

  /** A steered input is held until the running tool has ended. */
  recall(id: InputId): boolean {
    const at = this.steered.findIndex((input) => input.id === id);
    if (at < 0) return false;
    this.steered.splice(at, 1);
    this.emit({ type: 'input-recalled', input: id });
    return true;
  }

  private read(input: Input, turn: string): void {
    this.history.read.set(input.id, turn);
    this.history.texts.push(promptText(input));
    this.emit({ type: 'input-read', input: input.id, turn });
  }

  private begin(input: Input): void {
    const id = randomUUID();
    this.emit({ type: 'turn-start', turn: id });
    this.read(input, id);
    this.work(id, input);
  }

  /** `rest`: read as well, and answered after this one. */
  private work(id: string, input: Input, rest: Input[] = []): void {
    const [verb, first, second] = input.text.split(' ');
    const turn: Turn = { id, input, finish: () => {} };
    this.turn = turn;
    turn.finish = (answer = 'ok') => {
      if (!this.alive || this.turn !== turn) return;
      if (verb === 'sleep') this.emit({ type: 'tool-ended' });
      this.emit({ type: 'text', text: answer });
      for (const next of this.steered.splice(0)) {
        this.read(next, id);
        rest.push(next);
      }
      const next = rest.shift();
      if (next) this.work(id, next, rest);
      else this.end('answered');
    };
    if (verb === 'sleep') {
      this.emit({ type: 'tool', step: { summary: `Bash · sleep ${first}` } });
      turn.timer = setTimeout(turn.finish, Number(first), second);
    } else if (verb === 'ask') {
      turn.request = randomUUID();
      const options = ['red', 'blue'].map((label) => ({ id: label, label }));
      this.emit({ type: 'request', request: { id: turn.request, type: 'question', questions: [{ id: 'q', text: 'Which color?', options, multiple: false, freeText: true }] } });
    } else {
      turn.timer = setTimeout(turn.finish, 0, verb === 'reply' ? first : undefined);
    }
  }

  answer(request: string, answer: Answer, by: 'relay' | 'terminal'): boolean {
    if (!this.turn || this.turn.request !== request) return false;
    delete this.turn.request;
    this.emit({ type: 'request-closed', id: request, by });
    this.turn.finish(answer.type === 'answers' ? (answer.answers.q?.text ?? answer.answers.q?.options.join()) : 'dismissed');
    return true;
  }

  interrupt(turn: string, first?: InputId): void {
    if (first) {
      const at = this.steered.findIndex((input) => input.id === first);
      if (at < 0) return;
      this.steered.unshift(...this.steered.splice(at, 1));
    }
    if (this.turn?.id === turn) this.end('interrupted');
  }

  end(outcome: Outcome): void {
    const { turn } = this;
    if (!turn) return;
    clearTimeout(turn.timer);
    this.turn = undefined;
    if (turn.request) this.emit({ type: 'request-closed', id: turn.request, by: 'gone' });
    this.emit({ type: 'turn-end', turn: turn.id, outcome, point: turn.id });
    const next = this.steered.shift();
    if (next) this.begin(next);
  }

  /** A person types in the shared terminal. */
  type(text: string): void {
    this.emit({ type: 'terminal-input', text });
    this.accept({ id: randomUUID(), origin: { type: 'person', user: 'terminal' }, text, files: [], at: 0, state: { type: 'queued' } });
  }

  kill(code: number | null): void {
    if (!this.alive) return;
    this.alive = false;
    clearTimeout(this.turn?.timer);
    this.emit({ type: 'exited', code });
  }
}

/** What a real machine would keep while the relay restarts. */
export class FakeMachine {
  caps: Caps = { remoteApproval: true, terminal: 'shared' };
  readonly processes = new Map<string, FakeProcess>();
  readonly histories = new Map<SessionId, History>();
  /** Delay before a new process is ready. */
  startMs = 0;
  /** Called with each submitted input before the CLI gets it. Return false to lose it silently. */
  onSubmit: (input: Input, process: FakeProcess) => boolean = () => true;
  /** Makes lookups fail as if there were no records. */
  forgetful = false;
  untestedVersion: string | undefined;
  /** Whether model and effort can be changed while it runs. */
  changeable = true;

  openedBy(session: SessionId): FakeProcess | undefined {
    return [...this.processes.values()].find((p) => p.alive && p.session === session);
  }
}

class FakeSession implements Session {
  private readonly process: FakeProcess;
  private readonly machine: FakeMachine;

  constructor(machine: FakeMachine, process: FakeProcess) {
    this.machine = machine;
    this.process = process;
  }

  async submit(input: Input, _when: When): Promise<void> {
    if (this.machine.onSubmit(input, this.process) && this.process.alive) this.process.accept(input);
  }

  async recall(input: InputId): Promise<boolean> {
    return this.process.recall(input);
  }

  async interrupt(turn: string, first?: InputId): Promise<void> {
    this.process.interrupt(turn, first);
  }

  async answer(request: string, answer: Answer): Promise<boolean> {
    return this.process.answer(request, answer, 'relay');
  }

  async lookup(input: InputId): Promise<Lookup> {
    if (this.machine.forgetful) return { type: 'unknown' };
    const turn = this.process.history.read.get(input);
    return turn ? { type: 'read', turn } : { type: 'absent' };
  }

  async setModel(model: string): Promise<boolean> {
    if (this.machine.changeable) this.process.model = model;
    return this.machine.changeable;
  }

  async setEffort(effort: string): Promise<boolean> {
    if (this.machine.changeable) this.process.effort = effort;
    return this.machine.changeable;
  }

  async context(): Promise<ContextReport> {
    return { used: 1, total: 100, categories: [], limits: [] };
  }

  async stop(): Promise<void> {
    this.process.kill(0);
  }

  async *events(after: Cursor | undefined, signal: AbortSignal): AsyncGenerator<{ cursor: Cursor; event: Event }> {
    const { process } = this;
    const abort = () => process.wake();
    signal.addEventListener('abort', abort);
    try {
      for (let at = Number(after ?? 0); !signal.aborted; ) {
        const event = process.log[at];
        if (!event) {
          await process.changed();
          continue;
        }
        yield { cursor: String(++at), event };
        if (event.type === 'exited') return;
      }
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
}

export class FakeBackend implements Backend {
  readonly name = 'fake';
  private readonly machine: FakeMachine;

  constructor(machine: FakeMachine) {
    this.machine = machine;
  }

  get caps(): Caps {
    return this.machine.caps;
  }

  async launch({ run, start, model, effort, instructions, mcp }: LaunchSpec): Promise<Session> {
    const { machine } = this;
    const session = start.type === 'resume' ? start.session : randomUUID();
    if (machine.openedBy(session)) throw new UserError('Another process has this session open.');
    const from = start.type === 'new' ? undefined : machine.histories.get(start.session);
    const history = start.type === 'resume' && from ? from : { read: new Map(from?.read), texts: [...(from?.texts ?? [])] };
    machine.histories.set(session, history);
    const process = new FakeProcess(machine, session, history);
    Object.assign(process, { model, effort, instructions, mcp });
    machine.processes.set(run.id, process);
    setTimeout(() => process.alive && process.emit({ type: 'ready', session }), machine.startMs);
    return new FakeSession(machine, process);
  }

  async reattach(run: RunRef): Promise<Session> {
    let process = this.machine.processes.get(run.id);
    if (!process) {
      // The relay stopped before it could start this run.
      process = new FakeProcess(this.machine, '', { read: new Map(), texts: [] });
      process.kill(null);
    }
    return new FakeSession(this.machine, process);
  }

  async ask({ session, signal }: AskSpec, question: string): Promise<{ text: string; session: SessionId }> {
    if (question === 'forever') await new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted'))));
    if (question === 'fail') throw new Error('no answer');
    return { text: `${question} (after ${this.machine.histories.get(session)?.texts.length ?? 0} inputs)`, session: randomUUID() };
  }

  async models(): Promise<{ value: string; label: string; efforts?: string[] }[]> {
    return [{ value: 'fake', label: 'fake', efforts: ['low', 'medium', 'high'] }, { value: 'small', label: 'Small — cheap', efforts: ['medium', 'low'] }, { value: 'plain', label: 'plain' }];
  }

  async untestedVersion(): Promise<string | undefined> {
    return this.machine.untestedVersion;
  }
}
