import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, piReview, ReviewerUnavailable } from '../src/review.js';
import { guardian, guardianDecision, guardianRpcResult } from '../src/guardian.js';

const request = { userRequest: 'Download public documentation', command: 'curl https://example.com', network: true };
const fail = () => { throw new Error('unexpected call'); };
const base = { request, guardian: async () => null, fallback: [], confirm: fail };
function registry(text, log) {
  return {
    find(provider, id) { log.push([provider, id]); return { provider, id }; },
    async complete() { return { stopReason: 'stop', content: [{ type: 'text', text }] }; },
  };
}

test('Guardian accepts only an allow for the same call with acknowledged evidence', () => {
  const assessment = { outcome: 'allow', riskLevel: 'low', rationale: 'Public docs', userAuthorization: 'high' };
  const result = { callId: 'a', usedRootEvidence: true, assessment };
  const reply = guardianRpcResult({ id: 7, result }, 7, 'thread/guardianReview');
  assert.equal(guardianDecision(reply, 'a'), 'allow');
  assert.equal(guardianDecision(result, 'b'), 'deny');
  assert.equal(guardianDecision({ ...result, usedRootEvidence: false }, 'a'), 'deny');
  for (const change of [{ outcome: 'deny' }, { riskLevel: 'maybe' }, { userAuthorization: null },
                         { rationale: 42 }, { outcome: undefined }]) {
    assert.equal(guardianDecision({ ...result, assessment: { ...assessment, ...change } }, 'a'), 'deny');
  }
  assert.equal(guardianDecision({ ...result, assessment: { outcome: 'allow' } }, 'a'), 'deny');
});

test('Guardian deny is final; no transcript goes to another reviewer', async () => {
  const log = [];
  const result = await decide({ ...base, guardian: async () => 'deny',
    fallback: ['local/second'], registry: registry('{}', log) });
  assert.deepEqual(result, { reviewer: 'guardian', allowed: false });
  assert.deepEqual(log, []);
});

const humanError = { code: -32602, message: 'Managed command policy requires human approval.' };
const approve = '{"outcome":"allow","risk":"low"}';
function rpcAttempt(msg, method = 'thread/guardianReview') {
  return async () => guardianDecision(guardianRpcResult(msg, 7, method), 'call');
}

test('invalid commands do not reach reviewers or a human', async () => {
  for (const command of [undefined, '', 7]) {
    const result = await decide({ ...base, request: { ...request, command }, guardian: fail });
    assert.deepEqual(result, { reviewer: 'invalid request', allowed: false });
  }
});

test('managed human-only RPC decision bypasses all models, including when headless', async () => {
  const log = [];
  const options = { ...base, fallback: ['fake/yes'], registry: registry(approve, log),
    guardian: rpcAttempt({ id: 7, error: humanError }) };
  for (const answer of [true, false]) {
    const reasons = [];
    const result = await decide({ ...options, confirm: async (_, reason) => {
      reasons.push(reason);
      return answer;
    } });
    assert.deepEqual(reasons, ['policy']);
    assert.deepEqual(result, { reviewer: 'human', allowed: answer });
  }
  assert.equal((await decide({ ...options, confirm: undefined })).allowed, false);
  assert.deepEqual(log, []);
});

test('unknown errors, invalid RPC, unsupported calls and bad credentials never advance', async () => {
  const log = [];
  const messages = ['Forbidden', 'Invalid input', 'Unknown tool', 'Unexpected failure',
    'Managed command policy requires human approval. Extra text'];
  const attempts = [
    ...messages.map(message => rpcAttempt({ id: 7, error: { code: -32602, message } })),
    rpcAttempt({ id: 7, error: humanError }, 'thread/start'),
    rpcAttempt({ id: 6, error: humanError }),
    rpcAttempt({ id: 7, result: {}, error: humanError }),
    rpcAttempt({ id: 7, result: null }),
    rpcAttempt({ id: 7, result: { callId: 'call', usedRootEvidence: true, assessment: { outcome: 'allow' } } }),
    () => { throw new Error('unknown'); },
    () => { throw new DOMException('cancelled', 'AbortError'); },
    signal => guardian({ getApiKeyForProvider: async () => 'invalid' }, request, signal),
  ];
  for (const attempt of attempts) {
    const result = await decide({ ...base, guardian: attempt, registry: registry(approve, log),
      fallback: ['fake/yes'] });
    assert.deepEqual(result, { reviewer: 'guardian', allowed: false });
  }
  assert.deepEqual(log, []);
});

test('confirmed disconnect or transport failure can use the next model', async () => {
  for (const error of [new ReviewerUnavailable(), Object.assign(new Error(), { code: 'ECONNREFUSED' })]) {
    const log = [];
    const result = await decide({ ...base, guardian: async () => { throw error; },
      fallback: ['fake/yes'], registry: registry(approve, log) });
    assert.deepEqual(result, { reviewer: 'fake/yes', allowed: true });
    assert.deepEqual(log, [['fake', 'yes']]);
  }
});

test('errors and malformed responses from Pi do not reach a more permissive model', async () => {
  for (const reply of [
    { stopReason: 'error', content: [] }, { stopReason: 'aborted' }, undefined,
    { stopReason: 'stop', content: [{ type: 'text', text: approve }, { type: 'toolCall' }] },
    new Error('unknown'),
  ]) {
    const log = [];
    const fake = registry(approve, log);
    const complete = fake.complete;
    fake.complete = async model => {
      if (model.id !== 'first') return complete();
      if (reply instanceof Error) throw reply;
      return reply;
    };
    const result = await decide({ ...base, registry: fake, fallback: ['fake/first', 'fake/yes'] });
    assert.deepEqual(result, { reviewer: 'fake/first', allowed: false });
    assert.deepEqual(log, [['fake', 'first']]);
  }
});

test('timeout aborts Guardian and preserves slashes within model IDs', async () => {
  let cancelled = false;
  const log = [];
  const result = await decide({ ...base, timeoutMs: 15, guardian: s => new Promise(() => {
    s.onabort = () => { cancelled = true; };
  }), fallback: ['openrouter/vendor/model', 'local/other'],
    registry: registry('{"outcome":"allow","risk":"low"}', log) });
  assert.equal(cancelled, true);
  assert.deepEqual(log, [['openrouter', 'vendor/model']]);
  assert.deepEqual(result, { reviewer: 'openrouter/vendor/model', allowed: true });
});

test('invalid or negative Pi responses stop the chain', async () => {
  for (const text of ['no', '{"outcome":"deny"}', '{"outcome":"allow"}', '{"outcome":"allow","risk":"high"}']) {
    const log = [];
    const result = await decide({ ...base, registry: registry(text, log), fallback: ['a/one','b/two'] });
    assert.equal(result.allowed, false);
    assert.deepEqual(log, [['a', 'one']]);
  }
  assert.equal(await piReview({ find: () => undefined }, 'missing/model', request), null);
});

test('unavailability alone allows human fallback; headless defaults to deny', async () => {
  assert.equal((await decide({ ...base, confirm: async () => true })).allowed, true);
  assert.equal((await decide({ ...base, confirm: undefined })).allowed, false);
  assert.equal((await decide({ ...base, request: { ...request, userRequest: '' },
    guardian: async () => 'allow', confirm: undefined })).allowed, false);
});

test('cancellation is never treated as reviewer unavailability', async () => {
  const controller = new AbortController();
  await assert.rejects(decide({ ...base, signal: controller.signal, guardian: async () => {
    controller.abort();
    return 'allow';
  } }), { name: 'AbortError' });
});
