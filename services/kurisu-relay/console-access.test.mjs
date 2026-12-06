import assert from 'node:assert/strict';
import test from 'node:test';
import { consoleAccess } from './console-access.mjs';

test('one-use desktop console grants are scoped by owner, device, target and expiry', () => {
  let now = Date.now();
  const auth = consoleAccess(() => now);
  const grant = auth.issue('123', 'pc1', 'home');
  assert.throws(() => auth.issue('123', 'pc1', 'home'), { status: 409 });
  for (const scope of [['456', 'pc1', 'home'], ['123', 'pc2', 'home'], ['123', 'pc1', 'project']]) {
    assert.equal(auth.consume(grant, ...scope), false);
  }
  assert.ok(auth.consume(grant, '123', 'pc1', 'home'));
  assert.equal(auth.consume(grant, '123', 'pc1', 'home'), false);
  const discarded = auth.issue('123', 'pc1', 'home');
  auth.discard(discarded);
  assert.equal(auth.consume(discarded, '123', 'pc1', 'home'), false);
  const expired = auth.issue('123', 'pc1', 'home');
  now += 21000;
  assert.equal(auth.consume(expired, '123', 'pc1', 'home'), false);
});
