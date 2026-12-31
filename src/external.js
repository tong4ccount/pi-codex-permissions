import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { catalogTool } from './bridge.js';
import { guardian } from './guardian.js';
import { bounded } from './review.js';
import { evaluateExternalTool } from './policy.js';
import { externalPrompt } from './prompts.js';

const adapted = new Set(['bash', 'read', 'write', 'edit']);
const reserved = new Set(['ls', 'find', 'grep', 'powershell', 'tool_search']);
const block = reason => ({ block: true, reason });

function lookup(pi, name) {
  const matches = pi.getAllTools().filter(tool => tool.name === name);
  if (matches.length !== 1 || matches[0].exposure === 'hidden') throw new Error('Unknown tool');
  return matches[0];
}

// No implicit trust in annotations. Opting into the MCP gate requires an
// exact user-installed source AND entry path in protected user configuration.
async function policyFor(configFile, tool) {
  let raw;
  try {
    raw = await readFile(configFile, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const providers = raw === undefined ? [] : (JSON.parse(raw).externalProviders ?? []);
  if (!Array.isArray(providers)) return 'deny';
  const { source, path } = tool.sourceInfo;
  const matches = providers.filter(p => p.source === source && p.path === path);
  if (matches.length > 1) return 'deny';
  const provider = matches[0];
  const rules = provider?.tools ?? {};
  if (typeof rules !== 'object' || Array.isArray(rules)) return 'deny';
  const rule = Object.hasOwn(rules, tool.name) ? rules[tool.name] : {};
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return 'deny';

  const decision = evaluateExternalTool({
    enabled: rule.enabled, hardDeny: provider?.enabled !== undefined && provider.enabled !== true,
    toolMode: rule.mode, providerMode: provider?.mode,
    annotations: provider ? tool.annotations : undefined,
  });
  if (decision === 'deny') return decision;
  const web = source === 'npm:pi-web-access';
  const pdf = tool.name === 'read_pdf';
  if (decision === 'skip-review' && !pdf && !web) return decision;
  // Exposure changes and persistent caches still require a human.
  if (web && !['web_search', 'fetch_content', 'source_check'].includes(tool.name)) return 'review';
  const pdfRoot = join(dirname(configFile), 'extensions', 'read-pdf');
  const installedPdf = pdf && source === 'auto' &&
    [pdfRoot + '.ts', pdfRoot + '.js', join(pdfRoot, 'index.ts'), join(pdfRoot, 'index.js')].includes(path);
  const eligible = rule.guardian ?? provider?.guardian ?? (web || installedPdf);
  return eligible === true ? 'guardian' : 'review';
}

// The human must see the exact JSON arguments. Reject values that JSON would
// drop or coerce. Lock the reviewed object against later tool_call mutations.
function checkInput(value, lock = false, depth = 0) {
  if (depth > 40) throw new Error('Input too deep');
  if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
      Number.isFinite(value)) return;
  if (typeof value !== 'object') throw new Error('Non-JSON input');
  const array = Array.isArray(value);
  if (!array && ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new Error('Non-JSON input');
  }
  const keys = Object.keys(value);
  if (array && keys.length !== value.length) throw new Error('Sparse array');
  if (Reflect.ownKeys(value).length !== keys.length + Number(array)) throw new Error('Hidden input');
  for (const [i, key] of keys.entries()) {
    if (array && String(i) !== key) throw new Error('Non-index property');
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!Object.hasOwn(field, 'value')) throw new Error('Accessor input');
    checkInput(field.value, lock, depth + 1);
  }
  if (lock) Object.freeze(value);
}

function snapshot(event, cwd, tool) {
  const { source, path, scope } = tool.sourceInfo;
  if (scope !== 'user' || typeof source !== 'string' || !source || ['sdk', 'builtin'].includes(source) ||
      !isAbsolute(path) || typeof event.toolCallId !== 'string' || !event.toolCallId.trim() ||
      (event.parentToolCallId !== undefined && typeof event.parentToolCallId !== 'string') ||
      !event.input || Array.isArray(event.input) || typeof event.input !== 'object') {
    throw new Error('Not a user extension call');
  }
  checkInput(event.input);
  const message = JSON.stringify({
    tool: tool.name, source, path, cwd, callId: event.toolCallId,
    parentCallId: event.parentToolCallId, arguments: event.input,
  }, null, 2).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  if (message.length > 12000) throw new Error('Input too large to review');
  return message;
}

// This mediates dispatch only. Extensions already run in Pi's trusted process.
export function registerToolGate(pi, { adapterPath, configFile, approvalSignal, revision, workspace,
  approvalMode, evidence, assess = guardian, confirm }) {
  let queue = Promise.resolve();
  pi.on('tool_call', async (event, ctx) => {
    try {
      const name = event.toolName;
      const tool = lookup(pi, name);
      const { source, path } = tool.sourceInfo;
      if (adapted.has(name)) {
        if (path === adapterPath || path === dirname(adapterPath)) return;
        return block('Sandbox tool has been overridden');
      }
      if (name === 'codemode' && source === 'builtin') return;
      if (name === 'codemode' || reserved.has(name)) return block('Tool requires a verified adapter');

      const start = revision();
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, approvalSignal()]) : approvalSignal();
      const message = snapshot(event, workspace(ctx.cwd), tool);
      const decision = await policyFor(configFile, tool);
      if (decision === 'deny') return block('External tool disabled');
      const call = JSON.parse(message);
      let definition, history;
      const current = () => {
        signal.throwIfAborted();
        const latest = lookup(pi, name);
        if (start !== revision() || event.toolName !== name ||
            snapshot(event, workspace(ctx.cwd), latest) !== message ||
            (definition && !isDeepStrictEqual(definition, catalogTool(latest, call, history)))) {
          throw new Error('External tool context changed');
        }
        return latest;
      };
      let needsHuman = decision !== 'skip-review';
      if (decision === 'guardian' && approvalMode?.() === 'auto-review') {
        const { userRequest, recentTools } = evidence();
        if (userRequest.trim() && userRequest.length <= 12000) {
          history = recentTools;
          definition = catalogTool(current(), call, history);
          if (definition) {
            const request = { userRequest, external: { call, definition } };
            const outcome = await bounded(s => assess(ctx.modelRegistry, request, s), signal);
            current();
            if (outcome === 'allow') needsHuman = false;
            else if (outcome !== null && outcome !== 'human') return block('Guardian denied external tool');
          }
        }
      }
      if (needsHuman) {
        if (!ctx.hasUI) return block('External tool requires human approval');
        // Parallel Codemode calls must not overwrite each other's dialogs.
        const pending = queue.then(() => {
          current();
          const prompt = externalPrompt(call, ctx.mode);
          return confirm ? confirm(ctx, prompt, signal, current) :
            ctx.ui.confirm(prompt.title, prompt.message, { signal, timeout: 90000 });
        });
        queue = pending.then(() => {}, () => {});
        if (await pending !== true) return block('External tool permission denied');
      }
      // Check the policy again after the dialog, including operator revocation.
      if (await policyFor(configFile, current()) !== decision) return block('External policy changed');
      current();
      checkInput(event.input, true);
      Object.freeze(event);
    } catch {
      // Never rely on Pi's exception handling to enforce a denial.
      return block('Cannot verify external tool, approval or call context');
    }
  });
}
