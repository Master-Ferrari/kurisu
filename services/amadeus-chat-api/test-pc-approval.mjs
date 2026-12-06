import assert from 'node:assert/strict';
import test from 'node:test';
import { createPcApprovals } from './pc-approvals.mjs';
import { deliverPcApproval } from './public/modules/pc-approval.js';

const run = { sessionKey: 'test-chat', owner: '123', approvalClient: 'origin' };
const device = { deviceId: 'target', deviceLabel: 'test pc' };
const prompt = { deviceId: device.deviceId, requestId: 'ab'.repeat(8), client: 'desktop', command: 'git status -s' };
const httpError = status => Object.assign(new Error('unavailable'), {status});

test('local approval remains manual when recipient discovery is offline; access errors never grant approval', async () => {
  for (const [reply, expected] of [
    [() => ({local:true}), {local:true}],
    [() => { throw httpError(503); }, {local:true, onceOnly:true}],
    [() => { throw httpError(403); }, {decision:'unavailable'}],
  ]) {
    const actions = [];
    assert.deepEqual(await deliverPcApproval(action => { actions.push(action); return reply(); }), expected);
    assert.deepEqual(actions, ['locate']);
  }
});

test('an expired desktop login is renewed once before routing', async () => {
  let calls=0, renewals=0;
  const reply=await deliverPcApproval(() => {
    if (!calls++) throw httpError(401);
    return {local:true};
  }, () => { renewals++; });
  assert.deepEqual(reply,{local:true});
  assert.equal(calls,2);
  assert.equal(renewals,1);
});

test('legacy route errors after dispatch cannot open a second dialog', async () => {
  const reply = await deliverPcApproval(action => {
    if (action === 'locate') throw httpError(404);
    throw httpError(502);
  });
  assert.deepEqual(reply, {decision:'unavailable'});
});

for (const decision of ['once','deny']) test('lost HTTP responses preserve the single explicit decision: ' + decision, async () => {
  const router = createPcApprovals({getRun:() => run, notify:() => {}});
  let first=true, dropStatus=true, answers=0;
  await router.track(run, device, prompt.command, async () => {
    const reply = await deliverPcApproval(async action => {
      if (action === 'locate') {
        assert.deepEqual(router.list(run.owner,run.approvalClient),[]);
        return router.locate(run.owner,prompt);
      }
      if (action === 'dispatch') {
        const result=router.dispatch(run.owner,prompt);
        if (first) { first=false; throw httpError(502); }
        return result;
      }
      assert.equal(action,'status');
      if (dropStatus) { dropStatus=false; throw httpError(502); }
      return router.status(run.owner,prompt);
    }, null, async () => {
      const [item]=router.list(run.owner,run.approvalClient);
      if (item && !dropStatus && !answers) {
        assert.equal(router.answer('other',{id:item.id,client:run.approvalClient,decision}), false);
        assert.equal(router.answer(run.owner,{id:item.id,client:'other',decision}), false);
        assert.equal(router.answer(run.owner,{id:item.id,client:run.approvalClient,decision}),true);
        answers++;
      }
    });
    assert.deepEqual(reply,{decision});
    assert.equal(answers,1);
    assert.equal(router.status(run.owner,{...prompt,client:'other'}).reason,'unavailable');
    assert.equal(router.dispatch(run.owner,{...prompt,requestId:'bc'.repeat(8)}).reason,'unavailable');
  });
  assert.equal(router.status(run.owner,prompt).reason,'unavailable');
});

test('uncollected remote prompt is withdrawn before single-use local fallback', async () => {
  const router=createPcApprovals({getRun:()=>run,notify:()=>{},deliveryTimeoutMs:5,timeoutMs:1000});
  await router.track(run,device,prompt.command,async()=>{
    const reply=await deliverPcApproval(action => router[action](run.owner,prompt), null,
      () => new Promise(r=>setTimeout(r,15)));
    assert.deepEqual(reply,{local:true,onceOnly:true});
    assert.deepEqual(router.list(run.owner,run.approvalClient),[]);
  });
});

test('a fetched prompt stays with its recipient until an explicit decision or expiry', async () => {
  const router = createPcApprovals({ getRun: () => run, notify: () => {}, deliveryTimeoutMs: 5, timeoutMs: 1000 });
  await router.track(run, device, prompt.command, async () => {
    assert.deepEqual(router.dispatch(run.owner, prompt), { pending: true });
    const [item] = router.list(run.owner, run.approvalClient);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.deepEqual(router.status(run.owner, prompt), { pending: true });
    assert.equal(router.answer(run.owner, { id: item.id, client: run.approvalClient, decision: 'deny' }), true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(router.status(run.owner, prompt), { decision: 'deny' });
  });
});

test('remote timeout stays distinct from an explicit rejection even on an older desktop', async () => {
  const router=createPcApprovals({getRun:()=>run,notify:()=>{},timeoutMs:5});
  const result=await router.track(run,device,prompt.command,async()=>{
    assert.deepEqual(router.dispatch(run.owner,prompt),{pending:true});
    await new Promise(r=>setTimeout(r,12));
    assert.deepEqual(router.status(run.owner,prompt),{decision:'deny',reason:'expired'});
    return {ok:false,error:'Пользователь отклонил выполнение команды.'};
  });
  assert.match(result.error,/Истекло/);
});

test('per-dialog autoApprove grants commands for that dialog regardless of client or origin, without leaking to other dialogs', async () => {
  const autoDialogs = new Set(['auto-chat']);
  const runs = new Map([
    ['auto-chat', { sessionKey: 'auto-chat', owner: '123', approvalClient: 'remote-tab' }],
    ['tg-auto', { sessionKey: 'tg-auto', owner: '123', approvalClient: '' }],
    ['manual-chat', { sessionKey: 'manual-chat', owner: '123', approvalClient: 'desktop' }],
  ]);
  autoDialogs.add('tg-auto');
  const router = createPcApprovals({
    getRun: key => runs.get(key),
    isAutoApproved: key => autoDialogs.has(key),
    notify: () => {},
  });

  // Remote turn in an auto-approved dialog auto-approves immediately without queuing a remote prompt
  await router.track(runs.get('auto-chat'), device, prompt.command, async () => {
    const reply = await deliverPcApproval(action => router[action]('123', prompt));
    assert.deepEqual(reply, { decision: 'once' });
    assert.deepEqual(router.list('123', 'remote-tab'), []);
    assert.deepEqual(await router.route('123', prompt), { decision: 'once', autoApproved: true });
  });

  // Turn without approvalClient (e.g. Telegram or agent-to-agent) still honors dialog autoApprove
  await router.track(runs.get('tg-auto'), device, prompt.command, async () => {
    const reply = await deliverPcApproval(action => router[action]('123', prompt));
    assert.deepEqual(reply, { decision: 'once' });
  });

  // Manual dialog stays manual and reports its exact sessionKey even while other dialogs are auto-approved
  await router.track(runs.get('manual-chat'), device, prompt.command, async () => {
    const reply = await deliverPcApproval(action => router[action]('123', prompt));
    assert.deepEqual(reply, { local: true, sessionKey: 'manual-chat' });
  });

  // Untracked command never auto-approves
  assert.deepEqual(router.locate('123', prompt), { local: true });
});
