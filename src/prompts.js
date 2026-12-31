// Approval text is untrusted. Escape invisible controls and isolate values
// from Markdown; only the formatter may create headings, links or list items.
function visible(text) {
  return text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function scalar(value) {
  const plain = typeof value === 'string' && value && value.trim() === value &&
    !/[\u0000-\u001f]/.test(value);
  return visible(plain ? value : JSON.stringify(value));
}

// Choose delimiters longer than any run in the payload, including heredocs
// that themselves contain fenced code. Do not reflow or parse the command.
function ticks(text, min) {
  let n = min;
  for (const run of text.matchAll(/`+/g)) n = Math.max(n, run[0].length + 1);
  return '`'.repeat(n);
}

function inline(value) {
  const text = scalar(value);
  const tick = ticks(text, 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return tick + pad + text + pad + tick;
}

// Use the normal prose font for explanations. Keep Markdown syntax and
// link-like tokens literal even in clients that auto-link bare domains.
function prose(value) {
  return scalar(value).replace(/\S+/gu, word =>
    /[\\`*_~^$<>\[\]&|@]|:\/\/|[\p{L}\p{N}]\.[\p{L}\p{N}]/u.test(word) ? inline(word) : word);
}

// The transport mode does not reliably identify the renderer: Pi Web can
// render a terminal-mode dialog as Markdown. Always fence executable text
// and JSON, even when the surrounding labels use the plain terminal layout.
function block(text, language) {
  const body = visible(text);
  const fence = ticks(body, 3);
  return fence + language + '\n' + body + '\n' + fence;
}

export function revealPrompt({ path, field, provider, model, cwd, command }) {
  return {
    title: field === '*' ? 'Reveal the entire credential file to AI?' : 'Reveal one credential field to AI?',
    message: [
      'File: ' + inline(path) + '  \n' +
        (field === '*' ? 'Scope: ALL fields, including all credentials' : 'Field (including nested values): ' + inline(field)),
      'Model: ' + inline(model) + '  \nProvider: ' + inline(provider) + '  \nWorkspace: ' + inline(cwd),
      command ? 'Requested with the reveal command.' : 'Requested by the agent. Only your confirmation can release this data.',
      'This sends unredacted data to the model. The provider may retain it, and model replies or tool calls ' +
        'could expose it in session history. Disclosure cannot be undone.',
      'Next model context only. No ongoing file access.',
    ].join('\n\n'),
  };
}

export function customizationPrompt(path, before, after, append) {
  const action = before === null ? 'Create' : append ? 'Append to' : 'Replace';
  const sections = [
    action + ' ' + inline(path),
    'Persistent instructions for future Pi sessions across projects. Review the entire change. ' +
      'The draft is untrusted and may influence future tool use.',
  ];
  if (append && before !== null) {
    sections.push('Text to append (existing instructions stay unchanged):\n\n' +
      block(after.slice(before.length), 'text'));
  } else {
    if (before !== null) sections.push('Current file:\n\n' + block(before, 'text'));
    sections.push('Proposed file:\n\n' + block(after, 'text'));
  }
  return { title: 'Apply global Pi customization?', message: sections.join('\n\n') };
}

const webActions = new Map([
  ['fetch_content', 'Fetch content once?'],
  ['web_search', 'Search the web once?'],
  ['source_check', 'Check sources online once?'],
  ['get_search_content', 'Read saved web results once?'],
  ['web_enable', 'Enable web tools for this session?'],
]);
const targets = new Map([
  ['path', 'File'], ['url', 'URL'], ['urls', 'URLs'], ['query', 'Search'],
  ['queries', 'Searches'], ['claim', 'Claim'],
]);
const options = new Map([
  ['pages', 'Pages'], ['mode', 'Mode'], ['scale', 'Scale'], ['maxPages', 'Page limit'],
  ['provider', 'Provider'], ['numResults', 'Results'], ['auth', 'Authentication'],
  ['redirects', 'Redirects'], ['responseId', 'Result ID'], ['workflow', 'Workflow'],
  ['recencyFilter', 'Recency'], ['includeContent', 'Include content'], ['category', 'Category'],
  ['model', 'Model'], ['timestamp', 'Timestamp'], ['frames', 'Frames'],
]);

function label(text, md) {
  return md ? '**' + text + '**' : text;
}

function optionRows(rows, md) {
  if (md && rows.length > 1 && rows.every(([, v]) => scalar(v).length <= 48 && !scalar(v).includes('|'))) {
    return ['| Option | Value |', '| --- | --- |',
      ...rows.map(([key, v]) => '| ' + key + ' | ' + inline(v) + ' |')].join('\n');
  }
  return rows.map(([key, v]) => label(key + ':', md) + ' ' + inline(v)).join('  \n');
}

export function externalPrompt(call, mode) {
  const md = mode !== 'tui';
  const { tool, source, path, cwd, arguments: args } = call;
  const web = source === 'npm:pi-web-access';
  const pdf = tool === 'read_pdf';
  const title = (web && webActions.get(tool)) || (pdf && 'Read this PDF once?') ||
    'Run this external tool once?';
  const sections = [], rows = [];
  const rest = new Map(Object.entries(args));
  if (!pdf && !(web && webActions.has(tool))) {
    sections.push(label('Tool:', md) + ' ' + inline(tool));
  } else {
    for (const [key, name] of targets) {
      const value = rest.get(key);
      if (typeof value === 'string') {
        sections.push(label(name + ':', md) + ' ' + inline(value));
      } else if (Array.isArray(value) && value.length && value.every(v => typeof v === 'string')) {
        sections.push(label(name + ' (' + value.length + ')', md) + '\n\n' +
          value.map(v => '- ' + inline(v)).join('\n'));
      } else continue;
      rest.delete(key);
    }
    for (const [key, name] of options) {
      const value = rest.get(key);
      if (!rest.has(key) || typeof value === 'object') continue;
      rows.push([name, value]);
      rest.delete(key);
    }
  }
  if (!web && !(pdf && typeof args.path === 'string' && args.path.startsWith('/'))) {
    rows.push(['Folder', cwd]);
  }
  if (rows.length) sections.push(optionRows(rows, md));
  if (rest.size) {
    const json = JSON.stringify(Object.fromEntries(rest), null, 2);
    sections.push(label('Arguments', md) + '\n\n' + block(json, 'json'));
  }

  let warning = 'Runs with your host permissions.';
  if (pdf) warning = 'Can write local cache and temporary files.';
  else if (web && ['fetch_content', 'web_search', 'source_check'].includes(tool)) {
    warning = 'Can send data to external services using your account.';
  }
  const identity = inline(source === 'auto' ? path : source);
  const scope = label('Outside the sandbox', md) + ' · ' + identity + '  \n' + warning;
  // For long requests, don't put the permission boundary below the fold.
  const compact = sections.join('  \n');
  const long = compact.length > 400 || compact.split('\n').length > 12;
  const divider = md ? '\n\n---\n\n' : '\n\n';
  const details = md || long ? sections.join('\n\n') : compact;
  const message = !details ? scope : long ? scope + divider + details : details + divider + scope;
  return { title, message };
}

// Display hint only. A quoted delimiter prevents shell expansion in the
// body. Keep the entire Bash invocation in one copyable block. Never label
// a pipeline, unquoted heredoc or trailing shell command as Python.
function standalonePython(lines) {
  const start = /^(?:\/usr\/bin\/)?python(?:3(?:\.\d+)?)?(?:[ \t]+-I)?(?:[ \t]+-)?[ \t]*<<[ \t]*(['"])([a-zA-Z_][a-zA-Z_0-9]*)\1[ \t]*$/.exec(lines[0]);
  if (!start) return false;
  const end = lines.indexOf(start[2], 1);
  return end > 1 && lines.slice(end + 1).every(line => line === '');
}

export function networkPrompt({ cwd, command, reason: purpose, writeRoot }, reason, mode) {
  const md = mode !== 'tui';
  const sections = [];
  if (purpose) sections.push(label('Agent’s reason (unverified):', md) + ' ' + prose(purpose));
  const folder = label('Folder:', md) + ' ' + inline(cwd);
  let access = 'Network for this command and its children. Can read host files and write to the workspace and Pi.';
  if (reason === 'policy') access += ' Policy requires human approval.';
  if (reason === 'context') access += ' Not enough context for automatic review.';
  if (reason === 'unavailable') access += ' Reviewers unavailable.';
  sections.push(folder + '  \n' + label('Access:', md) + ' ' + access);
  if (writeRoot) sections.push('Additional write request (separate confirmation): ' + inline(writeRoot));
  sections.push(commandBlock(command, md));
  return { title: 'Allow network access for this command once?', message: sections.join('\n\n') };
}

export function writePrompt(request, mode) {
  const { kind, path, cwd, content, command, network } = request;
  const file = kind === 'file';
  const sections = ['Workspace: ' + inline(cwd), (file ? 'File: ' : 'Directory: ') + inline(path)];
  if (file) {
    sections.push('Create or overwrite this file once, including any missing parent directories.',
      'Full resulting content (' + Buffer.byteLength(content) + ' bytes):\n\n' + block(content, 'text'));
  } else {
    sections.push('This command and its children may create, change or delete files throughout this directory. ' +
      (network ? 'Network access is also enabled.' : 'Network access is disabled.'),
      commandBlock(command, mode !== 'tui'));
  }
  return { title: file ? 'Allow this outside file write once?' : 'Allow extra directory writes once?',
    message: sections.join('\n\n') };
}

function commandBlock(command, md) {
  const sections = [];
  const lines = command.split('\n');
  const python = standalonePython(lines);
  const name = python ? 'Bash command with embedded Python' : 'Command';
  const heading = lines.length > 1 ? name + ' (' + lines.length + ' lines)' : name;
  if (lines.some(line => line.length > 100)) {
    sections.push('Long command — check the end of each line before approving.');
  }
  sections.push(label(heading, md) + '\n\n' + block(command, python ? 'python' : 'bash'));
  return sections.join('\n\n');
}
