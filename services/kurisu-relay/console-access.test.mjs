import assert from 'node:assert/strict';
import test from 'node:test';
import { consoleAccess } from './console-access.mjs';

test('controller credentials, login attempts and one-use desktop grants are scoped independently', () => {
  let now = Date.now();
  const auth = consoleAccess('unit test secret', () => now);
  const cookie = auth.cookie('123').split(';')[0].split('=')[1];
  assert.ok(auth.trusted('123', cookie));
  assert.equal(auth.trusted('456', cookie), false);
  assert.equal(auth.trusted('123', cookie.slice(0,-3)), false);
  const id = 'c'.repeat(64);
  auth.start(id);
  for (let i=0;i<5;i++) assert.equal(auth.attempt(id), id);
  assert.equal(auth.attempt(id), null);
  const grant = auth.issue('123','pc1','home');
  for (const scope of [['456','pc1','home'],['123','pc2','home'],['123','pc1','project']]) {
    assert.equal(auth.consume(grant,...scope), false);
  }
  assert.ok(auth.consume(grant,'123','pc1','home'));
  assert.equal(auth.consume(grant,'123','pc1','home'), false);
  const expired = auth.issue('123','pc1','home');
  now += 21000;
  assert.equal(auth.consume(expired,'123','pc1','home'), false);
  now += 31*86400000;
  assert.equal(auth.trusted('123',cookie), false);
});
