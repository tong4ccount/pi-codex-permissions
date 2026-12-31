// Offline integration test with the Pi SDK bundled in Pi Web. All data is synthetic.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageBuild } from './stage.mjs';

const web = process.argv[2] ?? resolve(dirname(process.execPath), '../lib/node_modules/@agegr/pi-web');
const packages = join(web, 'node_modules/@earendil-works');
const root = await mkdtemp(resolve('.deployment-test-'));
const cwd = join(root, 'work'), agentDir = join(root, 'profile');
const secret = 'SYNTHETIC_CANARY', other = 'SECOND_CANARY';
const config = join(agentDir, 'web-search.json');
const source = fileURLToPath(new URL('../', import.meta.url));
let session, runtime;
try {
  await mkdir(cwd);
  await mkdir(agentDir);
  const { runtime: staged } = await stageBuild(source, join(agentDir, 'extensions/pi-codex-permissions'));
  const entry = join(staged, 'index.ts');
  Object.assign(process.env, { HOME: root, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', TMPDIR: root });
  await writeFile(config, JSON.stringify({ provider: 'exa', exaApiKey: secret, proxy: other }), { mode: 0o600 });
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fake: {
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'unused', models: [{ id: 'actor' }],
  } } }));
  const sdk = await import(join(packages, 'pi-coding-agent/dist/index.js'));
  const { createAssistantMessageEventStream } = await import(join(packages, 'pi-ai/dist/utils/event-stream.js'));
  runtime = await sdk.ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json') });
  const loader = new sdk.DefaultResourceLoader({ cwd, agentDir, additionalExtensionPaths: [entry, 'builtin:codemode'],
    extensionFactories: [{ name: 'codemode', builtin: true, factory: sdk.createCodemodeExtension() }],
    noExtensions: true, noSkills: true,
    noContextFiles: true, noPromptTemplates: true, noThemes: true });
  await loader.reload();
  const model = runtime.getModel('fake', 'actor');
  assert.ok(model);
  const requests = [], prompts = [], errors = [];
  let next, approve = true;
  runtime.streamSimple = (_, ctx) => {
    requests.push(JSON.stringify(ctx.messages));
    const stream = createAssistantMessageEventStream();
    const call = next;
    next = undefined;
    const message = { role: 'assistant', api: model.api, model: model.id, provider: model.provider,
      timestamp: Date.now(), stopReason: call ? 'toolUse' : 'stop',
      usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
      content: call ? [{ type: 'toolCall', id: 'call_' + requests.length, ...call }] : [{ type: 'text', text: 'done' }] };
    stream.push({ type: 'start', partial: { ...message, content: [] } });
    stream.push({ type: 'done', reason: message.stopReason, message });
    stream.end();
    return stream;
  };
  ({ session } = await sdk.createAgentSession({ cwd, agentDir, model, modelRuntime: runtime,
    resourceLoader: loader, sessionManager: sdk.SessionManager.inMemory(cwd), noTools: 'builtin', tools: ['read', 'codemode'] }));
  await session.bindExtensions({ mode: 'tui', onError: e => errors.push(e.message),
    uiContext: { setStatus() {}, notify() {}, confirm: async (title, message) => {
      prompts.push({ title, message });
      return approve;
    } } });
  async function run(prompt, call) {
    next = call;
    const start = requests.length;
    await session.prompt(prompt);
    await session.waitForIdle();
    assert.deepEqual(errors, []);
    assert.ok(requests.length > start);
    assert.ok(!JSON.stringify([session.sessionManager.getEntries(), prompts]).includes(secret));
    assert.ok(!requests.some(s => s.includes(other)));
    return requests.at(-1);
  }
  const clean = await run('Read settings', { name: 'read', arguments: { path: config } });
  assert.ok(clean.includes('[REDACTED]') && !clean.includes(secret), clean.slice(-900));
  assert.equal(prompts.length, 0);
  const args = { path: config, reveal: 'exaApiKey' };
  const direct = await run('Request field', { name: 'read', arguments: args });
  assert.ok(direct.includes(secret), direct.slice(-900));
  assert.equal(prompts.length, 1);
  assert.ok(!(await run('Next request')).includes(secret));
  const nested = await run('Request field via Codemode', { name: 'codemode',
    arguments: { code: 'return await tools.read(' + JSON.stringify(args) + ')' } });
  assert.ok(nested.includes(secret), nested.slice(-900));
  assert.equal(prompts.length, 2);
  assert.ok((await run('/reveal ' + config + ' exaApiKey')).includes(secret));
  assert.equal(prompts.length, 3);
  assert.ok(!(await run('Next request')).includes(secret));
  approve = false;
  const refused = await run('Refuse disclosure', { name: 'read', arguments: args });
  assert.equal(prompts.length, 4);
  assert.ok(refused.includes('Credential disclosure denied') && !refused.includes(secret));
  assert.equal(requests.filter(r => r.includes(secret)).length, 3);
  console.log('Pi SDK: sanitized read, direct, nested and command reveal, refusal, one-use delivery and clean history passed.');
} finally {
  session?.dispose();
  runtime?.dispose();
  await rm(root, { recursive: true, force: true });
}
