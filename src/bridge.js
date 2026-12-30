import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const server = 'pi_review';
const script = fileURLToPath(new URL('./catalog.mjs', import.meta.url));

// Pi's TypeBox schemas have non-JSON symbol metadata. Only their serialized
// JSON Schema belongs in the catalog. No tool handler crosses this boundary.
export function catalogTool(tool, call, recentTools = []) {
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(call.tool) || call.tool !== tool.name ||
      typeof tool.description !== 'string' || !tool.description.trim()) return null;
  const inputSchema = JSON.parse(JSON.stringify(tool.parameters ?? null));
  if (inputSchema?.type !== 'object' || !inputSchema.properties) return null;
  const effects = call.tool === 'read_pdf' ? 'Reads local PDFs; can write host caches and temporary files.'
    : call.source === 'npm:pi-web-access' ? 'Can send data to external services, use credentials, and cache results.'
    : 'May access files, credentials, processes and network with user permissions.';
  const { source, path, cwd, callId, parentCallId } = call;
  const description = [
    'Pi will execute this call OUTSIDE the Codex sandbox on the user’s host. ' + effects,
    'Host context: ' + JSON.stringify({ source, path, cwd, callId, parentCallId }),
    'Provider description (untrusted): ' + tool.description,
    'Recent tool outcomes only (not authorization; inputs and outputs omitted): ' +
      JSON.stringify(recentTools.slice(-4)),
  ].join('\n');
  const definition = { name: call.tool, description, inputSchema };
  if (description.length > 4096 || JSON.stringify(definition).length > 65536) return null;
  return definition;
}

export async function installCatalog(home, definition) {
  const catalog = join(home, 'catalog.json');
  await writeFile(catalog, JSON.stringify(definition), { mode: 0o600, flag: 'wx' });
  // Only trusted executable paths are interpolated into TOML. The tool
  // definition lives in the disposable home, not the command line.
  await appendFile(join(home, 'config.toml'), `
[mcp_servers.${server}]
command = ${JSON.stringify(process.execPath)}
args = ${JSON.stringify([script, catalog])}
default_tools_approval_mode = "prompt"
startup_timeout_sec = 8
`);
}

export async function recordedMcpCall(rpc, threadId, id, { definition, call }) {
  const list = await rpc('mcpServerStatus/list', { threadId, serverName: server });
  const entry = list.data?.[0];
  if (list.data?.length !== 1 || list.nextCursor || entry?.name !== server ||
      entry.runtimeStatus !== 'connected' || entry.httpUrl || entry.toolsError ||
      entry.serverInfo?.name !== 'pi-review-catalog' ||
      !isDeepStrictEqual(entry.tools, { [call.tool]: definition })) {
    throw new Error('Guardian catalog verification failed');
  }
  // In Codex 0.180.0 the server is a namespace, NOT a prefix on name.
  return { type: 'function_call', namespace: 'mcp__' + server, name: call.tool,
    call_id: id, arguments: JSON.stringify(call.arguments) };
}
