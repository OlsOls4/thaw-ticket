import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DemoBackend } from '../src/demo-backend.mjs';

async function rpcSession(requests) {
  const proc = spawn('node', ['src/server.mjs'], { cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, THAW_DEMO: '1' }, stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = ''; const out = [];
  proc.stdout.on('data', (d) => { buf += d; });
  for (const r of requests) proc.stdin.write(JSON.stringify(r) + '\n');
  const deadline = Date.now() + 20000; // solana web3 import is slow
  while (Date.now() < deadline && buf.trim().split('\n').filter(Boolean).length < requests.length)
    await new Promise((res) => setTimeout(res, 200));
  proc.kill();
  return buf.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

test('MCP protocol: initialize, tools/list has no approve tool', async () => {
  const [init, list] = await rpcSession([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]);
  assert.equal(init.result.serverInfo.name, 'thaw-ticket-mcp');
  const names = list.result.tools.map((t) => t.name);
  assert.deepEqual(names.sort(), ['thaw_apply_policy_change', 'thaw_execute', 'thaw_pay', 'thaw_policy',
    'thaw_propose_payment', 'thaw_propose_policy_change', 'thaw_propose_quorum_change',
    'thaw_propose_velocity_change', 'thaw_ticket_status', 'thaw_verify_receipt']);
  assert.ok(!names.some((n) => /approve|deny|owner/.test(n)), 'no self-approval tool');
});

test('MCP demo flow: in-cap pay, over-cap rejected, propose freezes, execute blocked pre-thaw', async () => {
  const res = await rpcSession([
    call(1, 'thaw_policy', {}),
    call(2, 'thaw_pay', { amount: '3.5', recipient: 'demo-merchant' }),
    call(3, 'thaw_pay', { amount: '25', recipient: 'demo-merchant' }),
    call(4, 'thaw_propose_payment', { amount: '25', recipient: 'demo-merchant', purpose: 'dataset' }),
    call(5, 'thaw_ticket_status', { nonce: 0 }),
    call(6, 'thaw_execute', { nonce: 0, recipient: 'demo-merchant' }),
  ]);
  const byId = Object.fromEntries(res.map((r) => [r.id, r.result]));
  assert.equal(byId[1].structuredContent.demo, true);
  assert.equal(byId[2].structuredContent.status, 'executed');
  assert.equal(byId[3].isError, true); assert.match(byId[3].content[0].text, /OverPerTxCap/);
  assert.equal(byId[4].structuredContent.status, 'frozen');
  assert.equal(byId[5].structuredContent.status, 'frozen');
  assert.equal(byId[6].isError, true); assert.match(byId[6].content[0].text, /not thawed/);
});

test('demo backend: owner thaw -> execute issues receipt with executionTx, verify + tamper reject', async () => {
  const b = new DemoBackend();
  const t = await b.proposePayment({ amount: '25000000', recipient: 'demo-merchant', purpose: 'dataset' });
  assert.throws(() => b.ownerThaw(t.nonce, '00'.repeat(32)), /ActionHashMismatch/);
  b.ownerThaw(t.nonce, t.actionHash);
  const out = await b.execute({ nonce: t.nonce, recipient: 'demo-merchant' });
  assert.equal(out.receipt.payload.executionTx, out.signature);
  assert.equal(b.verifyReceipt(out.receipt).ok, true);
  const tampered = structuredClone(out.receipt); tampered.payload.action.amount = '1';
  assert.equal(b.verifyReceipt(tampered).ok, false);
  await assert.rejects(() => b.execute({ nonce: t.nonce, recipient: 'demo-merchant' }), /not thawed/);
});

test('demo backend: velocity aggregate freezes split slices; policy change freezes then applies after owner thaw', async () => {
  const b = new DemoBackend(); // perTx 10, velocity threshold 10 / 600s
  await b.pay({ amount: '6000000', recipient: 'demo-merchant', purpose: 'api' });
  await assert.rejects(() => b.pay({ amount: '6000000', recipient: 'demo-merchant', purpose: 'api' }), /OverVelocityAggregate/);
  await b.pay({ amount: '6000000', recipient: 'demo-merchant', purpose: 'other' }); // different purpose passes
  const t = await b.proposePolicyChange({ perTxCap: '50000000', dailyCap: '100000000' });
  assert.equal(t.status, 'frozen'); assert.equal(t.kind, 'policy_change');
  await assert.rejects(() => b.applyPolicyChange({ nonce: t.nonce }), /not thawed/);
  b.ownerThaw(t.nonce, t.actionHash);
  assert.equal((await b.applyPolicyChange({ nonce: t.nonce })).status, 'applied');
  assert.equal((await b.getPolicy()).perTxCap, '50000000');
  const q = await b.proposeQuorumChange({ approvers: ['owner', 'alice'], quorum: 2 });
  assert.equal(q.kind, 'quorum_change'); assert.equal(q.status, 'frozen');
  const v = await b.proposeVelocityChange({ windowSecs: 0, threshold: '0' });
  assert.equal(v.kind, 'velocity_change'); assert.equal(v.status, 'frozen');
});
