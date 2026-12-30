// Private stdio MCP catalog. One definition per disposable review, no Pi
// imports, model credentials, dispatch callback or implementation of tools/call.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const tool = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const input = createInterface({ input: process.stdin });
for await (const line of input) {
  let request;
  try { request = JSON.parse(line); } catch { continue; }
  if (request?.jsonrpc !== '2.0' || request.id == null) continue;
  const reply = { jsonrpc: '2.0', id: request.id };
  switch (request.method) {
    case 'initialize':
      reply.result = {
        protocolVersion: request.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'pi-review-catalog', version: '1' },
      };
      break;
    case 'ping': reply.result = {}; break;
    case 'tools/list': reply.result = { tools: [tool] }; break;
    default:
      reply.error = { code: -32601, message: 'Review only: execution is disabled' };
  }
  process.stdout.write(JSON.stringify(reply) + '\n');
}
