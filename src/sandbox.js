import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { checkPath, contains, filesystem, mountRules, writePlan } from './filesystem.js';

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

export function profile(cwd, network, access = {}, grant) {
  const rules = mountRules(filesystem(cwd, access), grant);
  return ['default_permissions = "pi"', '[permissions.pi.filesystem]',
    ...Array.from(rules, ([p, access]) => JSON.stringify(p) + ' = "' + access + '"'),
    '[permissions.pi.network]', 'enabled = ' + (network === true)].join('\n');
}

export function run(cwd, argv, options) {
  return execute(cwd, argv, options);
}

// Only the fixed writer can request a file grant. Bash must name its scope
// before launch. No command is rerun on failure or outside the sandbox.
async function execute(cwd, argv, { signal, network = false, input, onData, timeout = 120,
  access = {} } = {}, request) {
  signal?.throwIfAborted();
  const verify = () => {
    if (workspace(cwd, access.agentDir) !== cwd) throw new Error('Workspace changed');
    return request && writePlan(filesystem(cwd, access), request);
  };
  const grant = verify();
  if (grant) {
    if (!access.confirm || await access.confirm(Object.freeze(request)) !== true) {
      throw new Error('Outside write requires explicit human approval');
    }
    signal?.throwIfAborted();
  }
  const config = profile(cwd, network, access, grant);
  if (grant && request.kind === 'file') {
    // Anchor the single-file helper to its approved parent. Do not follow a
    // replaced intermediate directory or open any other existing inode.
    argv = [...argv, grant.parent, String(grant.dev), String(grant.ino),
      ...(grant.target ?? []).map(String)];
  }
  return withHome(config, async (home, env) => {
    signal?.throwIfAborted();
    if (grant) access.check?.();
    if (!isDeepStrictEqual(verify(), grant) || profile(cwd, network, access, grant) !== config) {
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

export function bashOps(work, network = false, access = {}, writeRoot) {
  return { exec(command, _cwd, { onData, timeout, signal }) {
    const request = writeRoot === undefined ? undefined :
      { kind: 'bash', path: writeRoot, cwd: work, command, network };
    return execute(work, [...shell, command], { network, access, onData, timeout, signal }, request);
  } };
}

// Pi computes edits. This helper alone sees the extra parent mount for an
// approved file. No user imports, shell interpolation, or writable bytecode.
const helper = `import sys, os, shutil
op, path = sys.argv[1:3]
def approved_write():
    parent, dev, ino, *expected = sys.argv[3:]
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(parent, flags)
    st = os.fstat(fd)
    if (st.st_dev, st.st_ino) != (int(dev), int(ino)):
        sys.exit('Write directory changed')
    parts = os.path.relpath(path, parent).split('/')
    if '..' in parts: sys.exit('Invalid write target')
    for part in parts[:-1]:
        if op == 'create':
            try: os.mkdir(part, dir_fd=fd)
            except FileExistsError: pass
        child = os.open(part, flags, dir_fd=fd)
        os.close(fd)
        fd = child
    flags = os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    if not expected: flags |= os.O_CREAT | os.O_EXCL
    with os.fdopen(os.open(parts[-1], flags, 0o600, dir_fd=fd), 'wb') as f:
        st = os.fstat(f.fileno())
        if st.st_nlink != 1 or (expected and [st.st_dev, st.st_ino, st.st_ctime_ns] != list(map(int, expected))):
            sys.exit('Write target changed')
        f.truncate(0)
        shutil.copyfileobj(sys.stdin.buffer, f)
try:
    if len(sys.argv) > 3: approved_write()
    elif op == 'access': os.stat(path)
    elif op == 'mkdir': os.makedirs(path, exist_ok=True)
    elif op == 'read':
        with open(path, 'rb') as f: shutil.copyfileobj(f, sys.stdout.buffer)
    elif op in ('write', 'create'):
        if op == 'create': os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as f: shutil.copyfileobj(sys.stdin.buffer, f)
except FileNotFoundError:
    sys.exit(44)`;

export function fileOps(work, signal, access = {}) {
  let pendingParent;
  async function call(op, path, input) {
    const target = resolve(work, path);
    const write = op === 'write' || op === 'mkdir';
    const local = checkPath(filesystem(work, access), target, write);
    if (access.draftOnly && (!local || !contains(work, target) || !contains(work, realpathSync(target)))) {
      throw new Error('Customization drafts must stay inside the workspace');
    }
    // Pi calls mkdir before write. Defer any outside directory creation so
    // the user sees the exact filename and content before any side effects.
    if (op === 'mkdir' && !local) {
      if (!access.confirm) throw new Error('Outside write requires explicit human approval');
      pendingParent = target;
      return;
    }
    const request = op === 'write' ? { kind: 'file', path: target, cwd: work, content: input } : undefined;
    if (request && pendingParent === dirname(target)) op = 'create';
    pendingParent = undefined;
    const result = await execute(work, ['/usr/bin/python3', '-I', '-B', '-S', '-c', helper, op, target],
      { input, signal, access }, request);
    if (result.exitCode === 44) throw Object.assign(new Error('Not found: ' + target), { code: 'ENOENT' });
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
