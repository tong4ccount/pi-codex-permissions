import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardian } from './guardian.js';
import { networkPrompt, writePrompt } from './prompts.js';
import { decide, loadFallback } from './review.js';

// Identify the running module, not whatever a later deployment put on disk.
const runtime = basename(fileURLToPath(new URL('../', import.meta.url)));
const build = /^v\d+\.\d+\.\d+-[a-f0-9]{12}$/.test(runtime) ? runtime : 'development';
const labels = { 'auto-review': 'Approve for me', manual: 'Ask me for approval' };

// A mode belongs to one live Pi session. Changing it revokes pending decisions,
// not the permissions of a command that has already started.
export function registerPermissions(pi, configFile) {
  let mode = 'auto-review';
  let lifetime = new AbortController();
  let queue = Promise.resolve();

  function confirm(ctx, prompt, signal, check) {
    const task = queue.then(() => {
      signal.throwIfAborted();
      check?.();
      if (!ctx.hasUI) return false;
      return ctx.ui.confirm(prompt.title, prompt.message, { timeout: 90000, signal });
    });
    queue = task.then(() => {}, () => {});
    return task;
  }

  // An outside write is always a human decision, even in automatic mode.
  function writeApproval(ctx, toolSignal, valid) {
    const signal = toolSignal ? AbortSignal.any([toolSignal, lifetime.signal]) : lifetime.signal;
    const check = () => {
      signal.throwIfAborted();
      if (!valid()) throw new Error('Write context changed');
    };
    return {
      check,
      async confirm(request) {
        check();
        if (!ctx.hasUI) return false;
        const result = await confirm(ctx, writePrompt(request, ctx.mode), signal, check);
        check();
        return result === true;
      },
    };
  }

  function setMode(next, ctx) {
    lifetime.abort();
    lifetime = new AbortController();
    mode = next;
    ctx.ui.setStatus('codex-permissions', 'Codex · workspace and Pi writes · ' + mode);
  }

  pi.on('session_start', (_, ctx) => setMode('auto-review', ctx));
  pi.on('session_shutdown', () => lifetime.abort());
  // A distinct command remains reachable even if an older /permissions wins
  // the unsuffixed command name. No settings, tokens or conversation data.
  pi.registerCommand('codex-permissions-info', {
    description: 'Identify the running permission build and conflicting command sources',
    handler: async (_, ctx) => {
      const commands = pi.getCommands()
        .filter(c => /^permissions(?::\d+)?$/.test(c.name))
        .map(c => '/' + c.name + ': ' + JSON.stringify(c.sourceInfo?.path ?? 'unknown'));
      const report = [
        'Build: ' + build,
        'Process: ' + process.pid,
        'Pi mode: ' + (ctx.mode ?? 'not reported'),
        'Module: ' + JSON.stringify(fileURLToPath(import.meta.url)),
        ...commands,
      ].join('\n');
      if (ctx.hasUI) ctx.ui.notify(report, 'info');
      else if (ctx.mode === 'print') process.stdout.write(report + '\n');
    },
  });
  pi.registerCommand('permissions', {
    description: 'Choose who approves escalations this session; /permissions status shows the reviewer chain',
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      const { signal } = lifetime;
      if (args.trim() === 'status') {
        const chain = mode === 'manual' ? 'Human confirmation only'
          : ['Guardian', ...await loadFallback(configFile), 'human confirmation'].join(' → ');
        if (!signal.aborted) ctx.ui.notify(
          'Codex · workspace and Pi writes · ' + labels[mode] + '\nNetwork: ' + chain +
          '\nExternal reviews: ' + (mode === 'manual' ? 'human confirmation only'
            : 'Guardian for eligible tools, otherwise human confirmation') +
          '\nFiles: host reads except protected paths; workspace and Pi writes; other writes ask you' +
          '\nWeb search settings: redacted by default; reveal requires your confirmation' +
          '\nBuild: ' + build + '\n' + configFile, 'info');
        return;
      }
      if (args.trim()) {
        ctx.ui.notify('Use /permissions to select a mode or /permissions status to inspect it.', 'warning');
        return;
      }
      const other = mode === 'manual' ? 'auto-review' : 'manual';
      const selected = await ctx.ui.select('Approval mode until reload or session change',
        [labels[mode] + ' (current)', labels[other]], { signal });
      if (!signal.aborted && selected === labels[other]) setMode(other, ctx);
    },
  });

  async function reviewNetwork(request, ctx, toolSignal) {
    const signal = toolSignal ? AbortSignal.any([toolSignal, lifetime.signal]) : lifetime.signal;
    signal.throwIfAborted();
    const current = mode;
    const reviewers = current === 'manual' ? {} : {
      fallback: await loadFallback(configFile),
      registry: ctx.modelRegistry,
      guardian: s => guardian(ctx.modelRegistry, request, s),
    };
    const decision = await decide({
      request, signal, mode: current, ...reviewers,
      confirm: ctx.hasUI ? (_, reason) => {
        return confirm(ctx, networkPrompt(request, reason, ctx.mode), signal);
      } : undefined,
    });
    signal.throwIfAborted();
    return decision;
  }
  return { reviewNetwork, writeApproval, confirm, approvalSignal: () => lifetime.signal, approvalMode: () => mode };
}
