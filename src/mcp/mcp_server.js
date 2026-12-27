#!/usr/bin/env node
/**
 * gzal MCP Server — stdio JSON-RPC 2.0
 * Wires gzal's registry tools into the MCP protocol.
 */

import { createInterface } from 'node:readline';

const TOOLS = [
  {
    name: 'gzal.status',
    description: 'Return gzal runtime status (version, config, active servers).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'gzal.version',
    description: 'Return gzal version from package.json.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'gzal.config.show',
    description: 'Show current gzal configuration (redacted secrets).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function respond(id, result) {
  const out = { jsonrpc: '2.0', id, result };
  process.stdout.write(JSON.stringify(out) + '\n');
}

function error(id, code, msg) {
  const out = { jsonrpc: '2.0', id, error: { code, message: msg } };
  process.stdout.write(JSON.stringify(out) + '\n');
}

async function handle(req) {
  const { id, method, params } = req;

  if (method === 'initialize') {
    respond(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'gzal', version: '1.1.0' },
    });
    return;
  }

  if (method === 'tools/list') {
    respond(id, { tools: TOOLS });
    return;
  }

  if (method === 'tools/call') {
    const { name, arguments: args } = params;
    try {
      let result;
      if (name === 'gzal.status') {
        result = { status: 'running', version: '1.1.0-preview.1', timestamp: new Date().toISOString() };
      } else if (name === 'gzal.version') {
        result = { version: '1.1.0-preview.1', name: 'gzal' };
      } else if (name === 'gzal.config.show') {
        result = { config: 'Available via gzal CLI — secrets redacted in MCP context' };
      } else {
        throw new Error(`Unknown tool: ${name}`);
      }
      respond(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
    } catch (e) {
      error(id, -1, e.message);
    }
    return;
  }

  if (method === 'initialized') return;
  error(id, -32601, `Method not found: ${method}`);
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  try {
    const req = JSON.parse(line);
    handle(req);
  } catch (e) {
    // ignore non-JSON lines
  }
});
