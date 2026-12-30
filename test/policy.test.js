import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateExternalTool as evaluate } from '../src/policy.js';

test('missing and partial annotations keep the conservative defaults', () => {
  assert.equal(evaluate(), 'review');
  for (const annotations of [
    null, {}, { readOnlyHint: false }, { destructiveHint: false }, { openWorldHint: false },
    { idempotentHint: true }, { readOnlyHint: 'true' }, { destructiveHint: 0, openWorldHint: false },
  ]) {
    assert.equal(evaluate({ annotations }), 'review');
  }
  assert.equal(evaluate({ annotations: { readOnlyHint: true } }), 'skip-review');
  assert.equal(evaluate({ annotations: { destructiveHint: false, openWorldHint: false } }), 'skip-review');
});

test('all four modes match the ordinary Codex truth table regardless of idempotence', () => {
  const modes = ['auto', 'writes', 'prompt', 'approve'];
  const skip = 'skip-review', ask = 'review';
  // Columns: read-only, destructive, open-world, then one decision per mode.
  for (const [readOnlyHint, destructiveHint, openWorldHint, ...expected] of [
    [true,  true,  true,  skip, skip, ask, skip],
    [true,  true,  false, skip, skip, ask, skip],
    [true,  false, true,  skip, skip, ask, skip],
    [true,  false, false, skip, skip, ask, skip],
    [false, true,  true,  ask,  ask,  ask, skip],
    [false, true,  false, ask,  ask,  ask, skip],
    [false, false, true,  ask,  ask,  ask, skip],
    [false, false, false, skip, ask,  ask, skip],
  ]) {
    for (const idempotentHint of [true, false, undefined]) {
      const annotations = { readOnlyHint, destructiveHint, openWorldHint, idempotentHint };
      assert.deepEqual(modes.map(toolMode => evaluate({ toolMode, annotations })), expected);
    }
  }
});

test('tool mode overrides the provider default, which overrides auto', () => {
  const annotations = { readOnlyHint: true, openWorldHint: true };
  assert.equal(evaluate({ annotations }), 'skip-review');
  assert.equal(evaluate({ annotations, providerMode: 'prompt' }), 'review');
  assert.equal(evaluate({ annotations, providerMode: 'prompt', toolMode: 'auto' }), 'skip-review');
  assert.equal(evaluate({ providerMode: 'approve' }), 'skip-review');
  assert.equal(evaluate({ providerMode: 'approve', toolMode: 'writes' }), 'review');
});

test('disabled tools, hard denials and malformed settings cannot be preapproved', () => {
  for (const toolMode of ['auto', 'writes', 'prompt', 'approve']) {
    const options = { toolMode, annotations: { readOnlyHint: true } };
    assert.equal(evaluate({ ...options, enabled: false }), 'deny');
    assert.equal(evaluate({ ...options, hardDeny: true }), 'deny');
  }
  for (const invalid of [
    { enabled: 'false' }, { hardDeny: 0 }, { toolMode: 'allow' }, { providerMode: 'bad' },
  ]) {
    assert.equal(evaluate({ toolMode: 'approve', ...invalid }), 'deny');
  }
});
