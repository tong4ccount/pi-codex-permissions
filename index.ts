import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Type } from 'typebox';
import {
  createBashToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  createEditToolDefinition, getAgentDir, type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';
import { registerPermissions } from './src/permissions.js';
import { registerCustomization } from './src/customize.js';
import { registerToolGate } from './src/external.js';
import { bashOps, fileOps, workspace } from './src/sandbox.js';

const configFile = join(getAgentDir(), 'codex-permissions.json');

export default function permissions(pi: ExtensionAPI) {
  let userRequest = '';
  let pending = '';
  let revision = 0;
  const work = (cwd: string) => workspace(cwd, getAgentDir());

  const recentTools: { name: string; id: string; error: boolean }[] = [];
  const { reviewNetwork, approvalSignal, approvalMode } = registerPermissions(pi, configFile);
  pi.on('session_start', () => {
    userRequest = pending = '';
    revision++;
  });
  // Only raw user input, never an agent's justification or expanded template.
  pi.on('input', event => {
    revision++;
    userRequest = '';
    pending = event.source === 'extension' || event.images?.length ? '' : event.text;
  });
  pi.on('before_agent_start', event => {
    recentTools.length = 0;
    userRequest = event.messageType === 'user' && event.prompt === pending ? pending : '';
    pending = '';
    revision++;
  });
  pi.on('tool_result', event => {
    if (!userRequest) return;
    recentTools.push({ name: event.toolName, id: event.toolCallId, error: event.isError });
    if (recentTools.length > 4) recentTools.shift();
  });
  pi.on('agent_end', () => { userRequest = ''; recentTools.length = 0; revision++; });

  registerCustomization(pi, {
    agentDir: getAgentDir(), workspace: work, approvalSignal, revision: () => revision,
  });
  registerToolGate(pi, {
    adapterPath: fileURLToPath(import.meta.url), configFile, approvalSignal, approvalMode,
    evidence: () => ({ userRequest, recentTools: recentTools.slice() }),
    revision: () => revision, workspace: work,
  });
  pi.on('user_bash', event => ({ operations: bashOps(work(event.cwd)) }));

  const bash = createBashToolDefinition(process.cwd());
  pi.registerTool({
    ...bash,
    parameters: Type.Object({
      command: Type.String({ minLength: 1 }),
      timeout: Type.Optional(Type.Number({ minimum: 1, maximum: 1800 })),
      network: Type.Optional(Type.Boolean({ description: 'Request one execution with network access.' })),
      reason: Type.Optional(Type.String({ maxLength: 500 })),
    }, { additionalProperties: false }),
    description: 'Bash in the Codex workspace sandbox. Network disabled by default. Timeout defaults to 120 seconds.',
    promptGuidelines: [
      'Use network:true and a short reason when network is needed. No automatic retries. Respect denials.',
      'Writes are limited to the workspace and subject to native Codex restrictions. Host shell settings are not inherited.',
    ],
    async execute(id, args, signal, update, ctx) {
      const cwd = work(ctx.cwd);
      const { command, timeout } = args;
      const network = args.network === true;
      if (network) {
        const current = revision;
        const request = Object.freeze({ userRequest, cwd, command, reason: args.reason ?? '', network });
        const decision = await reviewNetwork(request, ctx, signal);
        if (!decision.allowed) throw new Error('Network permission denied: ' + decision.reviewer);
        if (revision !== current || work(ctx.cwd) !== cwd) throw new Error('Review context changed');
        ctx.ui.notify('Network once: ' + decision.reviewer, 'info');
      }
      signal?.throwIfAborted();
      const tool = createBashToolDefinition(cwd, { operations: bashOps(cwd, network) });
      return tool.execute(id, { command, timeout }, signal, update, ctx);
    },
  });

  for (const make of [createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition]) {
    const template = make(process.cwd());
    pi.registerTool({
      ...template,
      async execute(id, input, signal, update, ctx) {
        const cwd = work(ctx.cwd);
        const tool = make(cwd, { operations: fileOps(cwd, signal) });
        return tool.execute(id, input, signal, update, ctx);
      },
    });
  }
}
