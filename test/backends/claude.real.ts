// The contract against the real Claude Code, by hand:
//   node --test test/backends/claude.real.ts        (RELAY_ONLY=regex runs a part)
import { execFileSync } from 'node:child_process';
import { ClaudeBackend, INHERITED_IDENTITY } from '../../src/backends/claude/claude.ts';
import { Tmux } from '../../src/host/tmux.ts';
import { contract, type Harness } from './contract.ts';
import { killCli, sleeps } from '../support/crash.ts';

let count = 0;

async function open(): Promise<Harness> {
  const socket = `relay-real-${process.pid}-${count++}`;
  const tmux = new Tmux({ socket, drop: INHERITED_IDENTITY });
  return {
    backend: new ClaudeBackend(tmux, { command: 'claude', args: ['--model', 'haiku', '--strict-mcp-config', '--allowedTools', 'Bash(sleep:*)'] }),
    cwd: process.cwd(),
    running: sleeps,
    say: {
      reply: (word) => `Reply with only the word ${word}.`,
      also: (word) => `In addition, include the word ${word} in your final reply. If a command was interrupted, do not run it again.`,
      work: (ms, word) => `Run exactly this with Bash, in the foreground (not in the background): sleep ${Math.round(ms / 1000)}   Then reply with the word ${word}.`,
      ask: () => 'Use AskUserQuestion to ask me one question: red or blue. Then say which one I picked.',
    },
    crash: killCli,
    type: async (agent, text) => {
      await tmux.sendKeys(agent.ref!.tmux, ['-l', text]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tmux.sendKeys(agent.ref!.tmux, ['Enter']);
    },
    close: async () => void execFileSync('sh', ['-c', `tmux -L ${socket} kill-server 2>/dev/null || true`]),
  };
}

const only = process.env.RELAY_ONLY ? new RegExp(process.env.RELAY_ONLY) : undefined;
contract('Claude Code', open, { patience: 45_000, workMs: 6000, only, concurrency: 4 });
