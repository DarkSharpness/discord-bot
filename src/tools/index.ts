import { listAgents } from './list-agents.ts';
import { listReadableSessions, READER, readSession } from './read-session.ts';
import { sendMessage } from './send-message.ts';
import { spawnAgent } from './spawn-agent.ts';
import { spawnSubagent } from './spawn-subagent.ts';
import { stopAgent } from './stop-agent.ts';
import { todoAdd, todoList, todoUpdate } from './todo.ts';
import type { Tool } from './tool.ts';
import { watchAgent } from './watch-agent.ts';

/** The tools of each MCP server the relay offers. */
export const TOOL_SETS: Record<string, Tool[]> = {
  relay: [listAgents, sendMessage, spawnAgent, watchAgent, spawnSubagent, stopAgent, todoAdd, todoList, todoUpdate],
  'relay-subagent': [listAgents, sendMessage],
  [READER]: [listReadableSessions, readSession],
};

/** Tool sets that belong only to the session's own agent; native subagents are refused. */
export const MAIN_AGENT_ONLY = new Set(['relay', 'relay-subagent']);
