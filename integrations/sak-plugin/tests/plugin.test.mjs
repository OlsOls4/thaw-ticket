import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createThawPlugin } from '../src/index.mjs';
import { DemoBackend } from '../../mcp/src/demo-backend.mjs';

// Mock client = labelled demo backend (not onchain); plugin shape is what's under test.
const plugin = createThawPlugin(() => new DemoBackend());

test('plugin matches SAK v2 shape: name/methods/actions/initialize', () => {
  assert.equal(plugin.name, 'thaw');
  assert.equal(typeof plugin.initialize, 'function');
  for (const a of plugin.actions) {
    assert.ok(a.name && a.description && Array.isArray(a.similes) && a.examples.length && a.schema && a.handler, a.name);
  }
  assert.ok(!plugin.actions.some((a) => /^(APPROVE|THAW)$/.test(a.name)), 'no self-approval action');
});

test('initialize binds methods; pay/propose/status flow via actions', async () => {
  const agent = { methods: {} };
  plugin.initialize(agent);
  assert.equal(typeof agent.methods.thawPay, 'function');
  const byName = Object.fromEntries(plugin.actions.map((a) => [a.name, a]));
  const paid = await byName.THAW_PAY.handler(agent, { amount: '3.5', recipient: 'demo-merchant' });
  assert.equal(paid.ok, true); assert.equal(paid.status, 'executed');
  const over = await byName.THAW_PAY.handler(agent, { amount: '25', recipient: 'demo-merchant' });
  assert.equal(over.ok, false); assert.match(over.message, /OverPerTxCap/);
  const frozen = await byName.THAW_PROPOSE_PAYMENT.handler(agent, { amount: '25', recipient: 'demo-merchant', purpose: 'dataset' });
  assert.equal(frozen.ok, true); assert.equal(frozen.status, 'frozen'); assert.equal(frozen.nonce, '0');
  const st = await byName.THAW_TICKET_STATUS.handler(agent, { nonce: 0 });
  assert.equal(st.status, 'frozen');
  const exec = await byName.THAW_EXECUTE.handler(agent, { nonce: 0, recipient: 'demo-merchant' });
  assert.equal(exec.ok, false); assert.match(exec.message, /not thawed/);
});

test('zod schemas validate inputs', () => {
  const pay = plugin.actions.find((a) => a.name === 'THAW_PAY');
  assert.equal(pay.schema.safeParse({ amount: '1', recipient: 'x' }).success, true);
  assert.equal(pay.schema.safeParse({ amount: 1 }).success, false);
});
