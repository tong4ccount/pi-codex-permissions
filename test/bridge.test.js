import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, open, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { catalogTool, recordedMcpCall } from '../src/bridge.js';
import { recordedReview, withServer } from '../src/guardian.js';

const call = { tool: 'read_pdf', source: 'auto', path: '/agent/extensions/read-pdf.ts',
  cwd: '/work', callId: 'parent/1', parentCallId: 'parent', arguments: { path: 'demo.pdf' } };
const tool = { name: 'read_pdf', description: 'Read a local document.',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } };
const definition = catalogTool(tool, call, [{ name: 'read', id: 'previous', error: false }]);
const request = { userRequest: 'Read the sample PDF demo.pdf', external: { definition, call } };

async function temporary(t) {
  const dir = await mkdtemp(resolve('.catalog-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('catalog advertises one exact schema but refuses execution and resources', async t => {
  const file = join(await temporary(t), 'catalog.json');
  await writeFile(file, JSON.stringify(definition));
  const methods = ['initialize', 'tools/list', 'tools/call', 'resources/read'];
  const input = methods.map((method, id) => JSON.stringify({ jsonrpc: '2.0', id, method,
    params: { name: tool.name, arguments: call.arguments } })).join('\n') + '\n';
  await writeFile(file + '.in', input);
  const stdin = await open(file + '.in', 'r');
  const stdout = await open(file + '.out', 'w');
  try {
    const child = spawnSync(process.execPath, [resolve('src/catalog.mjs'), file],
      { stdio: [stdin.fd, stdout.fd, 'inherit'], timeout: 4000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0);
  } finally {
    await stdin.close();
    await stdout.close();
  }
  const output = await readFile(file + '.out', 'utf8');
  const replies = output.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies[1].result.tools, [definition]);
  assert.deepEqual(definition.inputSchema, tool.parameters);
  assert.match(definition.description, /OUTSIDE/);
  assert.match(definition.description, /previous/);
  assert.ok(!JSON.stringify(definition).includes('demo.pdf'));
  assert.equal(replies[2].error.code, -32601);
  assert.equal(replies[3].error.code, -32601);
  assert.equal(catalogTool({ ...tool, parameters: null }, call), null);
});

test('actual pinned App Server reports the private catalog on this exact thread without authentication', async t => {
  const home = await temporary(t);
  const isolated = async (config, run) => {
    // This fixture has no agent credentials and does not need project instructions.
    await writeFile(join(home, 'config.toml'), 'project_doc_max_bytes=0\n' + config);
    return run(home, { HOME: home, CODEX_HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin' });
  };
  await withServer(AbortSignal.timeout(15000), async (rpc, cwd) => {
    const { thread } = await rpc('thread/start', { ephemeral: true, cwd, useSearchMcp: false });
    const proposal = await recordedMcpCall(rpc, thread.id, 'id', request.external);
    assert.equal(proposal.namespace, 'mcp__pi_review');
    assert.equal(proposal.name, 'read_pdf');
    assert.deepEqual(JSON.parse(proposal.arguments), call.arguments);
  }, definition, isolated);
});

test('real Codex recorded MCP review reaches a loopback model with the actual host action', async t => {
  const home = await temporary(t);
  const requests = [];
  const mock = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.stringify(JSON.parse(body).input));
    const outcome = { outcome: 'allow', user_authorization: 'high', risk_level: 'low', rationale: 'demo' };
    const item = { type: 'message', id: 'msg_test', role: 'assistant',
      content: [{ type: 'output_text', text: JSON.stringify(outcome) }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id: 'resp_test' } },
      { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [item] } },
    ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  t.after(() => mock.close());
  const isolated = async (config, run) => {
    await writeFile(join(home, 'config.toml'), `project_doc_max_bytes=0
model="gpt-5.4"
model_provider="fixture"
${config}
[model_providers.fixture]
name="fixture"
base_url="http://127.0.0.1:${mock.address().port}/v1"
wire_api="responses"
request_max_retries=0
stream_max_retries=0
`);
    return run(home, { HOME: home, CODEX_HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin' });
  };
  const decision = await withServer(AbortSignal.timeout(15000),
    (rpc, cwd) => recordedReview(rpc, cwd, request), definition, isolated);
  assert.equal(decision, 'allow');
  assert.equal(requests.length, 1);
  for (const text of ['mcp_tool_call', 'pi_review', 'read_pdf', 'demo.pdf', 'OUTSIDE', request.userRequest]) {
    assert.ok(requests[0].includes(text), text);
  }
});

test('review binds the namespace, actual arguments, raw intent, call ID and evidence; no dispatch', async () => {
  const status = { name: 'pi_review', runtimeStatus: 'connected',
    serverInfo: { name: 'pi-review-catalog' }, tools: { read_pdf: definition } };
  const methods = [];
  let reply = {};
  async function rpc(method, params) {
    methods.push(method);
    if (method === 'thread/start') {
      assert.equal(params.useSearchMcp, false);
      return { thread: { id: 't' } };
    }
    assert.equal(params.threadId, 't');
    if (method === 'mcpServerStatus/list') return { data: [status] };
    if (method === 'thread/inject_items') {
      assert.equal(params.items[0].content[0].text, request.userRequest);
      return {};
    }
    assert.equal(method, 'thread/guardianReview');
    assert.equal(params.toolCall.namespace, 'mcp__pi_review');
    assert.equal(params.toolCall.name, tool.name);
    assert.deepEqual(JSON.parse(params.toolCall.arguments), call.arguments);
    assert.deepEqual(params.rootEvidence.messages, [{ role: 'user', text: request.userRequest }]);
    return { usedRootEvidence: true, callId: params.toolCall.call_id, assessment: {
      outcome: 'allow', userAuthorization: 'high', riskLevel: 'low', rationale: 'sample' }, ...reply };
  }
  assert.equal(await recordedReview(rpc, '/review', request), 'allow');
  assert.deepEqual(methods, ['thread/start', 'mcpServerStatus/list', 'thread/inject_items', 'thread/guardianReview']);
  for (reply of [{ callId: 'wrong' }, { usedRootEvidence: false }, { assessment: { outcome: 'deny' } }]) {
    assert.equal(await recordedReview(rpc, '/review', request), 'deny');
  }
  status.tools.read_pdf = { ...definition, inputSchema: { type: 'object' } };
  await assert.rejects(recordedReview(rpc, '/review', request), /verification failed/);
  assert.equal(methods.at(-1), 'mcpServerStatus/list');
});
