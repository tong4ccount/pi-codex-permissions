import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { customizationPrompt } from './prompts.js';
import { fileOps } from './sandbox.js';

// Only a user-facing command, never an agent tool or a Bash filesystem grant.
// Restrict destinations structurally; no arbitrary extension or asset paths.
const destination = /^(?:AGENTS\.md|prompts\/[a-z0-9][a-z0-9-]{0,63}\.md|skills\/[a-z0-9][a-z0-9-]{0,63}\/SKILL\.md)$/;
const usage = 'Use /apply-customization AGENTS.md, prompts/name.md or skills/name/SKILL.md. ' +
  'Draft the matching file under .pi-customize/ in this project first.';
const maxBytes = 12000;
const maxInstructions = 128 * 1024;

// Never forward arbitrary filesystem or subprocess diagnostics to the UI.
class Rejected extends Error {}

function text(bytes, limit) {
  if (bytes.length > limit || !isUtf8(bytes)) throw new Rejected('Expected UTF-8 text within the byte limit.');
  const value = bytes.toString('utf8');
  // Never show a sanitized approximation of the persistent instructions.
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value.replaceAll('\n', ''))) {
    throw new Rejected('Use LF line endings, spaces instead of tabs, and no hidden controls.');
  }
  return value;
}

// The host side handles only user-owned, private-to-write paths outside the
// workspace. Do not follow symlinks or rewrite shared inodes.
function targetPath(root, name, create = false) {
  if (!isAbsolute(root) || realpathSync(root) !== resolve(root)) {
    throw new Rejected('The agent directory must be an absolute path without symlinks.');
  }
  const parts = name.split('/');
  const file = parts.pop();
  let dir = root;
  for (const part of ['', ...parts]) {
    dir = join(dir, part);
    let info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info && create && part) {
      mkdirSync(dir, { mode: 0o700 });
      info = lstatSync(dir);
    }
    if (!info && part) break;
    if (!info?.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022)) {
      throw new Rejected('Destination directories must be user-owned, not linked or group or world writable.');
    }
  }
  return join(root, ...parts, file);
}

function existing(path, append) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile()) throw new Rejected('The target must be a regular file, not a link.');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    const limit = append ? maxInstructions : maxBytes;
    if (!file.isFile() || file.uid !== process.getuid() || file.nlink !== 1 ||
        (file.mode & 0o133) || file.size > limit) {
      throw new Rejected('Check target ownership, permissions, size and hard links.');
    }
    // Existing instructions are preserved byte-for-byte, not displayed or
    // reinterpreted. Unlike a new draft they can already contain CRLF or tabs.
    const bytes = readFileSync(fd);
    if (append && isUtf8(bytes) && !bytes.includes(0)) return bytes.toString('utf8');
    return text(bytes, limit);
  } finally {
    closeSync(fd);
  }
}

// No asynchronous work between revalidation and publication. Never open the
// destination for writing. A new file must not silently replace an existing one.
function publish(root, name, before, after, append) {
  const path = targetPath(root, name, true);
  const temp = join(dirname(path), '.pi-draft-' + randomUUID());
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeFileSync(fd, after);
    if (existing(targetPath(root, name), append) !== before) throw new Rejected('Target changed during review.');
    if (before === null) linkSync(temp, path);
    else renameSync(temp, path);
  } finally {
    closeSync(fd);
    try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export function registerCustomization(pi, {
  agentDir, workspace, approvalSignal, revision, operations = fileOps,
}) {
  let busy = false;
  pi.registerCommand('apply-customization', {
    description: 'Review a .pi-customize Markdown draft and apply it to your global Pi profile',
    async handler(args, ctx) {
      if (!ctx.hasUI) return;
      const name = args.trim();
      if (!destination.test(name)) return ctx.ui.notify(usage, 'warning');
      if (busy || !ctx.isIdle()) return ctx.ui.notify('Wait until Pi is idle.', 'warning');
      busy = true;
      try {
        const signal = ctx.signal ? AbortSignal.any([ctx.signal, approvalSignal()]) : approvalSignal();
        const start = revision(), cwd = workspace(ctx.cwd);
        const check = () => {
          signal.throwIfAborted();
          if (!ctx.isIdle() || revision() !== start || workspace(ctx.cwd) !== cwd) {
            throw new Error('Session changed');
          }
        };
        const source = join(cwd, '.pi-customize', name);
        const readDraft = async () => {
          const bytes = await operations(cwd, signal, { agentDir, draftOnly: true }).readFile(source).catch(() => {
            throw new Rejected('Cannot read the sandboxed draft at .pi-customize/' + name);
          });
          return text(bytes, maxBytes);
        };
        const draft = await readDraft();
        check();
        if (!draft.trim()) throw new Rejected('The draft is empty.');
        const path = targetPath(agentDir, name);
        const append = name === 'AGENTS.md';
        const before = existing(path, append);
        const previous = append && before ? before.replaceAll('\r\n', '\n') : '';
        if (before === draft || (append && ('\n' + previous + '\n').includes('\n' + draft.trimEnd() + '\n'))) {
          return ctx.ui.notify('Already applied. No changes.', 'info');
        }
        let after = draft;
        if (append && before) {
          const heading = draft.trimStart().split('\n')[0];
          if (/^#{1,6} /.test(heading) && previous.split('\n').includes(heading)) {
            return ctx.ui.notify('That heading already exists. Review the existing instructions manually.', 'warning');
          }
          const gap = before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
          after = before + gap + draft;
          if (Buffer.byteLength(after) > maxInstructions) throw new Rejected('AGENTS.md would exceed 128 KiB.');
        }
        const { title, message } = customizationPrompt(path, before, after, append);
        const approved = await ctx.ui.confirm(title, message, { signal, timeout: 90000 });
        if (approved !== true) return;
        check();
        if (await readDraft() !== draft) throw new Rejected('Draft changed during review.');
        check();
        publish(agentDir, name, before, after, append);
        ctx.ui.notify('Global ' + name + ' updated. Run /reload to load the change.', 'info');
      } catch (error) {
        ctx.ui.notify(error instanceof Rejected ? error.message :
          'Customization failed. Check the session and destination before retrying.', 'error');
      } finally {
        busy = false;
      }
    },
  });
}
