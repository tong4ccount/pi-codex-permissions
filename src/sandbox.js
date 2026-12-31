import { spawn } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const vendor = join(root, 'node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl');
export const binary = join(vendor, 'bin/codex');
export const shell = ['/bin/bash', '--noprofile', '--norc', '-c'];

export async function withHome(config, run) {
  const home = await mkdtemp('/tmp/pi-codex-');
  try {
    await writeFile(join(home, 'config.toml'), config + '\n[analytics]\nenabled = false\n', { mode: 0o600 });
    return await run(home, { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: home, CODEX_HOME: home });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function contains(base, path) {
  return base === '/' || path === base || path.startsWith(base + '/');
}

export function workspace(cwd, agentDir) {
  const work = realpathSync(cwd);
  const protectedPaths = [realpathSync(root), process.execPath, homedir(), '/tmp', '/usr', '/etc',
    '/bin', '/lib', '/proc', '/sys', '/dev', '/var', '/run', '/opt', '/boot'];
  if (protectedPaths.some(p => contains(work, p)) ||
      [realpathSync(root), agentDir, join(homedir(), '.pi'), join(homedir(), '.codex'),
       '/proc', '/dev', '/sys'].some(p => p && contains(resolve(p), work)) ||
      (agentDir && contains(work, resolve(agentDir))) || /[*?\[\]{}\\\x00-\x1f]/.test(work)) {
    throw new Error('Use a separate project directory outside Pi and its extension installation.');
  }
  return work;
}

export function profile(cwd, network) {
  const rules = new Map([[':minimal', 'read'], [vendor, 'read'], [dirname(process.execPath), 'read'],
    [cwd, 'write']]);
  // Codex protects these names even under a writable root. Include missing
  // directories for git init, but never grant a symlink or a gitfile's target.
  for (const name of ['.git', '.codex']) {
    const path = join(cwd, name);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry || entry.isDirectory()) rules.set(path, 'write');
  }
  // WSL links /etc/resolv.conf outside Codex's minimal filesystem. Never
  // grant a path chosen by an arbitrary symlink, or expose the rest of /mnt/wsl.
  if (network === true) {
    const resolver = '/mnt/wsl/resolv.conf';
    try {
      if (realpathSync('/etc/resolv.conf') === resolver) rules.set(resolver, 'read');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return ['default_permissions = "pi"', '[permissions.pi.filesystem]',
    ...Array.from(rules, ([p, access]) => JSON.stringify(p) + ' = "' + access + '"'),
    '[permissions.pi.network]', 'enabled = ' + (network === true)].join('\n');
}

// Resolve policy only in our private Codex home. Enter the project *inside* the sandbox.
export async function run(cwd, argv, { signal, network = false, input, onData, timeout = 120 } = {}) {
  signal?.throwIfAborted();
  if (workspace(cwd) !== cwd) throw new Error('Workspace changed');
  const config = profile(cwd, network);
  return withHome(config, async (home, env) => {
    signal?.throwIfAborted();
    // Preparing the private home involved asynchronous filesystem operations.
    if (workspace(cwd) !== cwd || profile(cwd, network) !== config) {
      throw new Error('Workspace permissions changed during sandbox setup');
    }
    env.PATH = dirname(process.execPath) + ':' + env.PATH;
    const args = ['sandbox', '-P', 'pi', '--', '/usr/bin/env', '-C', cwd, ...argv];
    return new Promise((res, reject) => {
      const proc = spawn(binary, args, { cwd: home, env, detached: true });
      const chunks = [];
      let bytes = 0, error, stderr = '';
      const stop = reason => {
        error ??= reason;
        if (proc.pid) { try { process.kill(-proc.pid, 'SIGKILL'); } catch {} }
      };
      const abort = () => stop(new Error('aborted'));
      const timer = setTimeout(() => stop(new Error('timeout:' + timeout)), timeout * 1000);
      signal?.addEventListener('abort', abort, { once: true });
      proc.on('error', err => { error = err; });
      proc.stdin.on('error', err => { if (err.code !== 'EPIPE') stop(err); });
      proc.stdin.end(input);
      proc.stdout.on('data', buf => {
        if (onData) return onData(buf);
        bytes += buf.length;
        if (bytes > 16 * 1024 * 1024) return stop(new Error('File exceeds 16 MiB'));
        chunks.push(buf);
      });
      // The optional PATH-alias warning may arrive across multiple pipe chunks.
      const warning = 'WARNING: proceeding, even though we could not create PATH aliases: Cannot create Codex helper binaries ';
      let first = Buffer.alloc(0);
      const emit = buf => {
        if (buf.length) onData?.(buf);
        if (stderr.length < 4096) stderr += buf.toString();
      };
      proc.stderr.on('data', buf => {
        if (!first) return emit(buf);
        first = Buffer.concat([first, buf]);
        const line = first.indexOf(10);
        const header = first.subarray(0, warning.length).toString();
        const matches = warning.startsWith(header);
        if (matches && line < 0 && first.length < 4096) return;
        emit(matches && line >= 0 ? first.subarray(line + 1) : first);
        first = null;
      });
      proc.once('close', exitCode => {
        if (first) emit(first);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else res({ exitCode, stdout: Buffer.concat(chunks), stderr });
      });
    });
  });
}

export function bashOps(work, network = false) {
  return { exec(command, _cwd, { onData, timeout, signal }) {
    return run(work, [...shell, command], { network, onData, timeout, signal });
  } };
}

// Pi still computes the edits. All actual file I/O goes through the same sandbox as Bash.
const helper = `import sys, os, shutil
op, path = sys.argv[1:]
try:
    if op == 'access': os.stat(path)
    elif op == 'mkdir': os.makedirs(path, exist_ok=True)
    elif op == 'read':
        with open(path, 'rb') as f: shutil.copyfileobj(f, sys.stdout.buffer)
    elif op == 'write':
        with open(path, 'wb') as f: shutil.copyfileobj(sys.stdin.buffer, f)
except FileNotFoundError:
    sys.exit(44)`;

export function fileOps(work, signal) {
  async function call(op, path, input) {
    if (!contains(work, resolve(path))) throw new Error('Outside workspace: ' + path);
    const result = await run(work, ['/usr/bin/python3', '-I', '-c', helper, op, path], { input, signal });
    if (result.exitCode === 44) throw Object.assign(new Error('Not found: ' + path), { code: 'ENOENT' });
    if (result.exitCode !== 0) throw new Error(result.stderr || 'Sandbox file operation failed');
    return result.stdout;
  }
  return {
    access: async p => { await call('access', p); },
    mkdir: async p => { await call('mkdir', p); },
    readFile: p => call('read', p),
    writeFile: async (p, data) => { await call('write', p, data); },
  };
}
