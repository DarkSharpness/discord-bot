// Env-gated stdio MCP shim for CLIs with global MCP registration (agy).
// Usage: node proxy.ts <ENV_VAR> <command> [args...]
// When process.env[ENV_VAR] === '1', spawns the real MCP server transparently.
// Otherwise responds to initialize / ping / tools/list with an empty tool list,
// so sessions that did not opt into this MCP never see or start it.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const [, , gateVar = '', cmd = '', ...cmdArgs] = process.argv;

if (gateVar && cmd && process.env[gateVar] === '1') {
  const child = spawn(cmd, cmdArgs, { stdio: 'inherit', env: process.env });
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 0);
  });
  child.on('error', (err) => {
    process.stderr.write(`mcp-proxy: failed to start ${cmd}: ${err.message}\n`);
    process.exit(1);
  });
} else {
  type Req = { jsonrpc: '2.0'; id?: number | string; method: string; params?: { protocolVersion?: string } };
  const respond = (id: Req['id'], body: { result: unknown } | { error: { code: number; message: string } }) => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
  };
  createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return;
    let req: Req;
    try {
      req = JSON.parse(line) as Req;
    } catch {
      return respond(null as never, { error: { code: -32700, message: 'Parse error' } });
    }
    if (req.id === undefined) return;
    if (req.method === 'initialize') {
      return respond(req.id, {
        result: {
          protocolVersion: req.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'mcp-proxy-disabled', version: '1.0.0' },
        },
      });
    }
    if (req.method === 'ping') return respond(req.id, { result: {} });
    if (req.method === 'tools/list') return respond(req.id, { result: { tools: [] } });
    return respond(req.id, { error: { code: -32601, message: `Method not found: ${req.method}` } });
  });
}
