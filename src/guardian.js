import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { binary, withHome } from './sandbox.js';
import { installCatalog, recordedMcpCall } from './bridge.js';
import { HumanApprovalRequired, ReviewerUnavailable } from './review.js';

const config = `approval_policy = "on-request"
approvals_reviewer = "auto_review"
default_permissions = "review"
[permissions.review.filesystem]
":minimal" = "read"
[permissions.review.network]
enabled = false
[features]
guardian_approval = true
exec_permission_approvals = true
[features.guardianv2]
enabled = false
[features.guardianv3]
enabled = false`;

// Pinned Codex 0.180.0 reports the managed human-only decision as an
// RPC error. Unknown errors (including unsupported calls) must fail closed.
export function guardianRpcResult(msg, id, method) {
  if (msg?.id !== id) throw new Error('Unexpected Guardian response');
  if (Object.hasOwn(msg, 'error')) {
    if (!Object.hasOwn(msg, 'result') && method === 'thread/guardianReview' &&
        Number.isInteger(msg.error?.code) &&
        msg.error.message === 'Managed command policy requires human approval.') {
      throw new HumanApprovalRequired();
    }
    throw new Error('Guardian RPC rejected: ' + method);
  }
  if (!msg.result || typeof msg.result !== 'object' || Array.isArray(msg.result)) {
    throw new Error('Malformed Guardian response');
  }
  return msg.result;
}

// A new server for each assessment: never share authentication, history or an
// execution channel with sandbox commands. No credentials in argv, logs or config.
export async function withServer(signal, review, definition, createHome = withHome) {
  return createHome(config, async (home, env) => {
    if (definition) await installCatalog(home, definition);
    const cwd = join(home, 'review');
    await mkdir(cwd);
    for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy']) {
      if (process.env[k]) env[k] = process.env[k];
    }
    signal.throwIfAborted();
    const child = spawn(binary, ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = once(child, 'close').catch(() => {});
    const kill = () => child.kill('SIGKILL');
    signal.addEventListener('abort', kill, { once: true });
    child.stdin.on('error', kill);
    const lines = createInterface({ input: child.stdout });
    const iterator = lines[Symbol.asyncIterator]();
    let id = 0;
    const send = msg => child.stdin.write(JSON.stringify(msg) + '\n');
    async function rpc(method, params) {
      signal.throwIfAborted();
      send({ id: ++id, method, params });
      for (;;) {
        const line = await iterator.next();
        if (line.done) throw new ReviewerUnavailable('Guardian disconnected');
        const msg = JSON.parse(line.value);
        if (typeof msg?.method === 'string' && !('result' in msg) && !('error' in msg)) {
          if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: 'Not supported' } });
          continue;
        }
        return guardianRpcResult(msg, id, method);
      }
    }
    try {
      await rpc('initialize', { clientInfo: { name: 'pi_codex_permissions', version: '0.1' },
        capabilities: { experimentalApi: true } });
      send({ method: 'initialized' });
      return await review(rpc, cwd);
    } finally {
      signal.removeEventListener('abort', kill);
      lines.close();
      kill();
      await closed;
    }
  });
}

export function guardianDecision(result, id) {
  if (!id || result?.usedRootEvidence !== true || result.callId !== id) return 'deny';
  const a = result.assessment;
  // All four fields are required by ThreadGuardianAssessment in 0.180.0.
  if (a?.outcome !== 'allow' || typeof a.rationale !== 'string' ||
      !['low', 'medium', 'high', 'critical'].includes(a.riskLevel) ||
      !['unknown', 'low', 'medium', 'high'].includes(a.userAuthorization)) return 'deny';
  return 'allow';
}

export async function guardian(registry, request, signal) {
  const token = await registry.getApiKeyForProvider('openai-codex');
  if (!token) return null;
  if (token.split('.').length !== 3) return 'deny';
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  const account = claims['https://api.openai.com/auth']?.chatgpt_account_id;
  if (typeof account !== 'string' || !account) return 'deny';
  return withServer(signal, async (rpc, cwd) => {
    const login = await rpc('account/login/start', {
      type: 'chatgptAuthTokens', accessToken: token, chatgptAccountId: account,
    });
    if (login.type !== 'chatgptAuthTokens') return 'deny';
    return recordedReview(rpc, cwd, request);
  }, request.external?.definition);
}

export async function recordedReview(rpc, cwd, request) {
  const session = await rpc('thread/start', {
    ephemeral: true, cwd, approvalPolicy: 'on-request',
    ...(request.external ? { useSearchMcp: false } : {}),
  });
  const threadId = session.thread?.id;
  if (typeof threadId !== 'string' || !threadId) return 'deny';
  const id = randomUUID();
  const toolCall = request.external
    ? await recordedMcpCall(rpc, threadId, id, request.external)
    : { type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({
      cmd: request.command, login: false, workdir: request.cwd,
      sandbox_permissions: 'with_additional_permissions', additional_permissions: { network: { enabled: true } },
      justification: 'One network-enabled Bash command with host reads and workspace and Pi writes. ' +
        (request.writeRoot ? 'Additional human-gated write directory: ' + JSON.stringify(request.writeRoot) + '. ' : '') +
        request.reason,
    }) };
  await rpc('thread/inject_items', { threadId, items: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: request.userRequest }] },
  ] });
  const result = await rpc('thread/guardianReview', {
    threadId, toolCall,
    rootEvidence: { messages: [{ role: 'user', text: request.userRequest }],
      missingUserInstructions: true, missingAssistantContext: true },
  });
  return guardianDecision(result, id);
}
