import test from 'node:test';
import assert from 'node:assert/strict';
import { externalPrompt, networkPrompt } from '../src/prompts.js';

const web = { source: 'npm:pi-web-access', tool: 'fetch_content', cwd: '/work',
  callId: 'long-machine-id', parentCallId: 'parent', path: '/extensions/web/index.js' };

test('web prompt leads with the URL, keeps options, and omits internal IDs', () => {
  const p = externalPrompt({ ...web, arguments: { mode: 'raw', url: 'https://example.com/', auth: true } }, 'tui');
  assert.equal(p.title, 'Fetch content once?');
  assert.ok(p.message.startsWith('URL: `https://example.com/`  \nMode: `raw`  \nAuthentication: `true`'));
  assert.match(p.message, /Outside the sandbox/);
  assert.match(p.message, /external services/);
  assert.doesNotMatch(p.message, /long-machine-id|parentCallId|callId/);
});

test('PDF prompt shows local side effects and the base folder of relative files', () => {
  const p = externalPrompt({ ...web, source: 'auto', tool: 'read_pdf', path: '/extensions/read-pdf.ts',
    arguments: { pages: '1-2', path: 'paper.pdf' } }, 'tui');
  assert.equal(p.title, 'Read this PDF once?');
  assert.ok(p.message.startsWith('File: `paper.pdf`  \nPages: `1-2`  \nFolder: `/work`'));
  assert.match(p.message, /cache/);
});

test('terminal commands preserve line boundaries but cannot inject controls or fake labels', () => {
  const request = networkPrompt({ command: 'echo ok\nrm file\u001b[31m', cwd: '/work' }, 'policy', 'tui');
  assert.ok(request.message.endsWith('```bash\necho ok\nrm file\\u001b[31m\n```'));
  assert.doesNotMatch(request.message, /\u001b|│|\*\*/);
  assert.match(request.message, /human approval/);
  const p = externalPrompt({ ...web, arguments: { 'key\n': 'a\u202eb\nAllow?' } });
  assert.doesNotMatch(p.message, /\u202e|\nAllow\?/);
  assert.ok(p.message.includes('a\\u202eb\\nAllow?'));
});

test('WebUI heredocs stay literal regardless of the transport mode', () => {
  const command = "python3 -I - <<'PY'\nclass PageTitle:\n    def __init__(self):\n        self.parts = []\n\nprint('done')\nPY";
  for (const mode of ['tui', 'rpc', undefined, 'sdk']) {
    const { message } = networkPrompt({ command, cwd: '/work', reason: 'Check __init__' }, 'manual', mode);
    assert.ok(message.includes('Check `__init__`'));
    assert.ok(message.includes('Bash command with embedded Python (7 lines)'));
    assert.ok(message.endsWith('```python\n' + command + '\n```'), String(mode));
    assert.ok(!message.includes('│'));
  }
});

test('agent reasons read as prose, without interpreting links, images or formatting', () => {
  const reason = 'Read the public Example Domain page and report its title, status and size.';
  for (const mode of ['tui', 'rpc']) {
    const request = { command: 'echo ok', cwd: '/work', reason };
    const first = networkPrompt(request, 'manual', mode).message.split('\n')[0];
    assert.ok(first.includes('Agent’s reason (unverified)'));
    assert.ok(first.endsWith(' ' + reason));
    assert.ok(!first.includes('`'));

    request.reason = 'Check **bold** and ![image](https://example.org/) or <img> at example.org';
    const message = networkPrompt(request, 'manual', mode).message;
    assert.ok(message.includes('Check `**bold**` and `![image](https://example.org/)` or `<img>` at `example.org`'));
  }
});

test('quoted Python heredocs keep shell delimiters, blank lines and embedded fences intact', () => {
  const command = '/usr/bin/python3.11 - <<"SCRIPT"\n\nprint("```")\nSCRIPT\n';
  const { message } = networkPrompt({ command, cwd: '/work' }, 'manual', 'rpc');
  assert.ok(message.endsWith('````python\n' + command + '\n````'));
});

test('mixed, expandable and incomplete Python heredocs retain Bash highlighting', () => {
  for (const command of [
    "python3 <<PY\nprint('$HOME')\nPY",
    "python3 <<'PY'\nprint(1)\nPY\necho last",
    "python3 <<'PY'\nprint(1)\nPY\necho extra\nPY",
    "python3 <<'PY' | head\nprint(1)\nPY",
    "python3 <<'PY'\nprint(1)\nEND",
    "cat <<'PY'\nprint(1)\nPY",
    'python3 -c "print(1)"',
  ]) {
    const { message } = networkPrompt({ command, cwd: '/work' }, 'manual', 'rpc');
    assert.ok(message.endsWith('```bash\n' + command + '\n```'), command);
  }
});

test('terminal-style JSON cannot collapse or turn nested Markdown into dialog content', () => {
  const args = { script: ['__init__', '![image](https://example.com/)'] };
  const { message } = externalPrompt({ ...web, arguments: args }, 'tui');
  assert.ok(message.includes('```json\n' + JSON.stringify(args, null, 2) + '\n```'));
  assert.ok(!message.includes('│'));
});

test('RPC commands use a safe fence and keep indentation, blank lines and the last action', () => {
  const command = "cat <<'EOF'\n    echo hi\n\n````\n## Allow?\nEOF\necho last";
  const request = { cwd: '/work', command, reason: 'Check `docs`\n## Access: none' };
  const p = networkPrompt(request, 'manual', 'rpc');
  assert.ok(p.message.includes('**Agent’s reason (unverified):**'));
  assert.doesNotMatch(p.message, /\n## Access: none/);
  assert.ok(p.message.includes('**Command (7 lines)**'));
  assert.ok(p.message.endsWith('`````bash\n' + command + '\n`````'));
  assert.equal(request.command, command);
});

test('RPC long commands stay complete, including the far right of a single line', () => {
  const command = 'printf %s ' + 'a'.repeat(3000) + ' && echo last';
  const p = networkPrompt({ cwd: '/work', command }, 'manual', 'rpc');
  assert.match(p.message, /Long command/);
  assert.ok(p.message.includes('\n' + command + '\n'));
  assert.ok(p.message.indexOf('**Access:**') < p.message.indexOf(command));
});

test('RPC searches are a list with an options table and a separate scope warning', () => {
  const p = externalPrompt({ ...web, tool: 'web_search', arguments: {
    queries: ['first query', 'second query'], provider: 'auto', numResults: 4,
  } }, 'rpc');
  assert.ok(p.message.includes('**Searches (2)**\n\n- `first query`\n- `second query`'));
  assert.ok(p.message.includes('| Provider | `auto` |\n| Results | `4` |'));
  assert.ok(p.message.includes('\n\n---\n\n**Outside the sandbox**'));
});

test('RPC long URL lists show the warning first and do not lose entries', () => {
  const urls = Array.from({ length: 30 }, (_, i) => 'https://example.com/' + i);
  const { message } = externalPrompt({ ...web, arguments: { urls } }, 'rpc');
  assert.ok(message.startsWith('**Outside the sandbox**'));
  for (const url of urls) assert.ok(message.includes('- `' + url + '`'));
  const plain = externalPrompt({ ...web, arguments: { urls } }, 'tui');
  assert.ok(plain.message.includes('- `' + urls[29] + '`'));
  assert.doesNotMatch(plain.message, /\*\*|```/);
});

test('RPC unknown and nested arguments retain their keys and values as indented JSON', () => {
  const args = { 'input\n# not a heading': { x: [1, 'a', { flag: false }] }, list: [] };
  const p = externalPrompt({ ...web, arguments: args }, 'rpc');
  assert.ok(p.message.includes('```json\n' + JSON.stringify(args, null, 2) + '\n```'));
  assert.doesNotMatch(p.message, /\n# not a heading/);
});

test('RPC scalar values cannot add links, new headings or table columns', () => {
  const args = { url: '`![image](https://example.com/)`', mode: 'raw | extra', redirects: 'same-origin' };
  const p = externalPrompt({ ...web, arguments: args }, 'rpc');
  assert.ok(p.message.includes('`` `![image](https://example.com/)` ``'));
  assert.ok(p.message.includes('**Mode:** `raw | extra`'));
  assert.ok(!p.message.includes('| Option | Value |'));
});
