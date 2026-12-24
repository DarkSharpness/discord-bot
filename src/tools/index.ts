import { listAgents } from './list-agents.ts';
import { sendMessage } from './send-message.ts';
import { spawnAgent } from './spawn-agent.ts';
import { spawnSubagent } from './spawn-subagent.ts';
import { stopAgent } from './stop-agent.ts';
import type { Tool } from './tool.ts';
import { watchAgent } from './watch-agent.ts';

export const TOOLS: Tool[] = [listAgents, sendMessage, spawnAgent, watchAgent, spawnSubagent, stopAgent];
