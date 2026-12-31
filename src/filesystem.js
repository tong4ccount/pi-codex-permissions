import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtime = fileURLToPath(new URL('../', import.meta.url));
const system = ['/', '/usr', '/bin', '/etc', '/lib', '/proc', '/sys', '/dev', '/run', '/boot', '/var', '/opt', '/tmp', '/home'];
const credentialStores = [
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker/config.json', '.config/gh',
  '.config/glab-cli', '.config/gcloud', '.config/git/credentials', '.git-credentials',
  '.local/share/keyrings', '.npmrc', '.netrc', '.pypirc', '.password-store',
  '.codex/auth.json', '.codex/config.toml', '.claude/.credentials.json', '.env',
];
const piSecrets = ['auth.json', 'mcp-auth.json', 'models.json', 'mcp.json', 'web-search.json', '.env', '.npmrc'];

export function contains(base, path) {
  return base === '/' || path === base || path.startsWith(base + '/');
}

function literal(path) {
  if (!isAbsolute(path) || resolve(path) !== path || /[*?\[\]{}\\\x00-\x1f\x7f]/.test(path)) {
    throw new Error('Expected an absolute, normalized path without globs or controls');
  }
  return path;
}

// Discover only the actual launcher package, never all global Node modules.
// SDK/custom launchers still have the active Pi profile, not their host app.
export function piInstallation(launcher = process.argv[1]) {
  if (!launcher || !isAbsolute(launcher)) return;
  let file;
  try { file = realpathSync(launcher); } catch { return; }
  const match = file.match(/^(.+?\/node_modules\/(@agegr\/pi-web|@earendil-works\/pi-coding-agent))\//);
  if (!match) return;
  const [, path, name] = match;
  const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
  if (manifest.name === name && lstatSync(path).uid === process.getuid()) return literal(path);
}

function directory(path) {
  literal(path);
  if (system.includes(path) || path === homedir() || !lstatSync(path).isDirectory() ||
      realpathSync(path) !== path) throw new Error('Unsafe write directory: ' + path);
  return path;
}

// The same policy drives native mounts and the preflight checks for Pi tools.
// Only the trusted Pi host supplies the agent and installation directories.
export function filesystem(cwd, { agentDir, installation } = {}) {
  const home = homedir();
  const roots = [literal(cwd)];
  const locked = new Set();
  // workspace() separately refuses to run in the extension's source tree.
  if (!contains(resolve(runtime), cwd)) locked.add(resolve(runtime));
  const hidden = new Set(credentialStores.map(name => join(home, name)));
  if (agentDir) {
    directory(agentDir);
    let raw;
    try { raw = readFileSync(join(agentDir, 'codex-permissions.json'), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (raw !== undefined) {
      const { privatePaths: paths = [] } = JSON.parse(raw);
      if (!Array.isArray(paths)) throw new Error('privatePaths must be an array of absolute paths');
      for (const path of paths) hidden.add(literal(path));
    }
  }
  for (const name of ['.env', '.env.local', '.npmrc', '.netrc']) hidden.add(join(cwd, name));
  const webSearch = agentDir && join(agentDir, 'web-search.json');
  for (const dir of new Set([join(home, '.pi', 'agent'), agentDir].filter(Boolean))) {
    for (const name of piSecrets) {
      const path = join(dir, name);
      if (path !== webSearch) hidden.add(path);
    }
    for (const name of ['extensions/pi-codex-permissions', 'codex-permissions.json', 'settings.json', 'trust.json']) {
      locked.add(join(dir, name));
    }
  }
  for (const dir of [agentDir, installation].filter(Boolean)) {
    if (contains(dir, home) || contains(dir, cwd) || contains(cwd, dir)) {
      throw new Error('Use a workspace separate from Pi');
    }
    roots.push(dir === agentDir ? dir : directory(dir));
  }
  function protectTarget(paths, path) {
    literal(path);
    try { paths.add(literal(realpathSync(path))); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  for (const paths of [hidden, locked]) {
    for (const path of paths) protectTarget(paths, path);
  }
  // Independent masks (privatePaths and aliases included) override the
  // trusted reader. The sandbox always masks the file and its target.
  const canInspect = webSearch && ![...hidden, ...locked].some(p => contains(p, webSearch));
  if (webSearch) {
    hidden.add(webSearch);
    protectTarget(hidden, webSearch);
  }
  const protectedPaths = [...hidden, ...locked];
  if (roots.some(dir => protectedPaths.some(p => contains(p, dir)))) {
    throw new Error('A writable root overlaps protected data');
  }
  return { roots, hidden, locked, webSearch: canInspect ? webSearch : undefined };
}

// Reject redirects for new grants, including dangling symlinks, before asking.
// Only an existing directory can be handed to a general-purpose command.
function anchor(path, file) {
  literal(path);
  let dir = file ? dirname(path) : path;
  if (file) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('Write target must be a regular, unlinked file');
    while (!lstatSync(dir, { throwIfNoEntry: false })) dir = dirname(dir);
  }
  if (dir === '/' || !lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) {
    throw new Error('Use a real directory, not a symlink, for outside writes');
  }
  return dir;
}

export function checkPath(policy, path, write = false) {
  const paths = [path];
  try { paths.push(realpathSync(path)); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  for (const candidate of paths) {
    if ([...policy.hidden].some(p => contains(p, candidate))) throw new Error('Protected credential or private path');
    if (write && [...policy.locked].some(p => contains(p, candidate))) throw new Error('Protected permission files');
  }
  return paths.every(candidate => policy.roots.some(root => contains(root, candidate)));
}

export function writePlan(policy, request) {
  const { path, kind } = request;
  const file = kind === 'file';
  if (!file && kind !== 'bash') throw new Error('Invalid write request');
  if (!file) directory(path);
  const local = checkPath(policy, path, true);
  if (local) return;
  const parent = anchor(path, file);
  if (!file && (contains(path, homedir()) ||
    [...policy.roots, ...policy.hidden, ...policy.locked].some(p => contains(path, p)))) {
    throw new Error('Request a narrower writeRoot outside protected directories');
  }
  // For one file the parent is mounted only for the fixed, isolated writer,
  // never for a command. Remember the directory identity across the dialog.
  const stat = lstatSync(parent, { bigint: true });
  const target = file ? lstatSync(path, { bigint: true, throwIfNoEntry: false }) : undefined;
  return { parent, dev: stat.dev, ino: stat.ino, target: target && [target.dev, target.ino, target.ctimeNs] };
}

export function mountRules(policy, extra) {
  const rules = new Map([['/', 'read']]);
  for (const path of policy.roots) rules.set(path, 'write');
  const [cwd] = policy.roots;
  for (const name of ['.git', '.codex']) {
    const path = join(cwd, name);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry || entry.isDirectory()) rules.set(path, 'write');
  }
  if (extra) rules.set(extra.parent, 'write');
  // The root is already read-only. Only carve nested masks out of writes.
  const writes = [...rules].filter(([, mode]) => mode === 'write').map(([path]) => path);
  for (const path of policy.locked) {
    if (writes.some(root => contains(root, path))) rules.set(path, 'read');
  }
  for (const path of policy.hidden) {
    if (writes.some(root => contains(path, root))) throw new Error('Cannot grant a protected path');
    rules.set(path, 'none');
  }
  return rules;
}
