import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Type } from 'typebox';
import {
  createBashToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  createEditToolDefinition, getAgentDir, type ExtensionAPI, type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { registerPermissions } from './src/permissions.js';
import { registerCustomization } from './src/customize.js';
import { redactedReads, registerCredentials } from './src/credentials.js';
import { registerToolGate } from './src/external.js';
import { bashOps, fileOps, workspace } from './src/sandbox.js';
import { piInstallation } from './src/filesystem.js';

const agentDir = getAgentDir();
const configFile = join(agentDir, 'codex-permissions.json');

export default function permissions(pi: ExtensionAPI) {
  let userRequest = '';
  let pending = '';
  let revision = 0;
  const work = (cwd: string) => workspace(cwd, agentDir);
  const baseAccess = { agentDir, installation: piInstallation() };

  const recentTools: { name: string; id: string; error: boolean }[] = [];
  const { reviewNetwork, writeApproval, confirm, approvalSignal, approvalMode } = registerPermissions(pi, configFile);
  function access(ctx: ExtensionContext, cwd: string, signal?: AbortSignal) {
    const start = revision;
    return { ...baseAccess, ...writeApproval(ctx, signal, () => revision === start && work(ctx.cwd) === cwd) };
  }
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

  const reveal = registerCredentials(pi, {
    access: baseAccess, workspace: work, revision: () => revision, approvalSignal, confirm,
  });
  registerCustomization(pi, {
    agentDir, workspace: work, approvalSignal, revision: () => revision,
  });
  registerToolGate(pi, {
    adapterPath: fileURLToPath(import.meta.url), configFile, approvalSignal, approvalMode, confirm,
    evidence: () => ({ userRequest, recentTools: recentTools.slice() }),
    revision: () => revision, workspace: work,
  });
  pi.on('user_bash', event => ({ operations: bashOps(work(event.cwd), false, baseAccess) }));

  const bash = createBashToolDefinition(process.cwd());
  pi.registerTool({
    ...bash,
    parameters: Type.Object({
      command: Type.String({ minLength: 1 }),
      timeout: Type.Optional(Type.Number({ minimum: 1, maximum: 1800 })),
      network: Type.Optional(Type.Boolean({ description: 'Request one execution with network access.' })),
      writeRoot: Type.Optional(Type.String({ minLength: 1, description: 'Ask the user for writes to one existing absolute directory for this command only.' })),
      reason: Type.Optional(Type.String({ maxLength: 500 })),
    }, { additionalProperties: false }),
    description: 'Bash in the Codex workspace sandbox. Network disabled by default. Timeout defaults to 120 seconds.',
    promptGuidelines: [
      'Use network:true and a short reason when network is needed. No automatic retries. Respect denials.',
      'Host files are readable except protected paths. Write in the workspace and Pi; for other Bash writes request writeRoot before execution. Never retry automatically.',
      'Host shell settings and HOME are not inherited. Use absolute paths. Pi agent directory: ' + agentDir,
    ],
    async execute(id, args, signal, update, ctx) {
      const cwd = work(ctx.cwd);
      const { command, timeout, writeRoot } = args;
      const scope = access(ctx, cwd, signal);
      const network = args.network === true;
      if (network) {
        const current = revision;
        const request = Object.freeze({ userRequest, cwd, command, reason: args.reason ?? '', network, writeRoot });
        const decision = await reviewNetwork(request, ctx, signal);
        if (!decision.allowed) throw new Error('Network permission denied: ' + decision.reviewer);
        if (revision !== current || work(ctx.cwd) !== cwd) throw new Error('Review context changed');
        ctx.ui.notify('Network once: ' + decision.reviewer, 'info');
      }
      signal?.throwIfAborted();
      const tool = createBashToolDefinition(cwd, { operations: bashOps(cwd, network, scope, writeRoot) });
      return tool.execute(id, { command, timeout }, signal, update, ctx);
    },
  });

  const read = createReadToolDefinition(process.cwd());
  pi.registerTool({
    ...read,
    parameters: Type.Object({
      ...read.parameters.properties,
      reveal: Type.Optional(Type.String({
        description: 'Only for the active Pi web-search.json: request human approval for one unredacted ' +
          'top-level field, or "*" for all. No offset or limit. Delivered to the model, not the tool result.',
      })),
    }, { additionalProperties: false }),
    promptGuidelines: [
      ...(read.promptGuidelines ?? []),
      'Read ' + join(agentDir, 'web-search.json') + ' normally for a sanitized view. Use reveal only if ' +
        'the user needs raw credentials. Never repeat secrets in responses or tool arguments.',
    ],
    async execute(id, input, signal, update, ctx) {
      if (input.reveal !== undefined) return reveal(input, ctx, signal);
      const cwd = work(ctx.cwd);
      const scope = access(ctx, cwd, signal);
      const operations = redactedReads(fileOps(cwd, signal, scope), cwd, scope);
      return createReadToolDefinition(cwd, { operations }).execute(id, input, signal, update, ctx);
    },
  });

  for (const make of [createWriteToolDefinition, createEditToolDefinition]) {
    const template = make(process.cwd());
    pi.registerTool({
      ...template,
      async execute(id, input, signal, update, ctx) {
        const cwd = work(ctx.cwd);
        const tool = make(cwd, { operations: fileOps(cwd, signal, access(ctx, cwd, signal)) });
        return tool.execute(id, input, signal, update, ctx);
      },
    });
  }
}
