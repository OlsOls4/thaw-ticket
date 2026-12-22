// Rolling-window velocity aggregation: split-payment defence.
// Released payments to the same recipient+purpose inside a configurable
// 10-minute window aggregate toward the threshold. Policy changes never
// reset the window; slow-drip across windows is bounded by the daily cap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MerchantGate } from '../merchant/gate.mjs';
import { createGate, createAgentClient, createOwnerClient } from '../sdk/src/index.mjs';
import { LabGate } from '../landing/lab-logic.mjs';

const agent = { id: 'agent-1' };
const sliceCatalog = [
  { id: 'slice-a', name: 'Dataset slice A', price: '9.99', resource: '/data/a' },
  { id: 'slice-b', name: 'Dataset slice B', price: '9.99', resource: '/data/b' },
  { id: 'ping', name: 'API ping', price: '0.50', resource: '/data/ping' },
];

test('velocity: merchant gate freezes second 9.99 slice at aggregate', () => {
  let clock = 1_700_000_000_000;
  const g = new MerchantGate({ threshold: '10.00', now: () => clock });
  // Default catalog has no 9.99 item; use SDK-shaped custom catalog via
  // subclass-free path: merchant gate catalog is fixed, so test with
  // repeated 0.50 pings aggregating to the threshold instead.
  for (let i = 1; i <= 20; i++) assert.equal(g.purchase({ itemId: 'api-ping', agent }).status, 200, `slice ${i}`);
  const frozen = g.purchase({ itemId: 'api-ping', agent });
  assert.equal(frozen.status, 402);
  assert.equal(frozen.challenge.triggeredRule, 'velocity-aggregate>threshold');
  assert.equal(frozen.challenge.velocity.aggregateBeforeBase, 10_000_000);
  assert.equal(frozen.challenge.velocity.aggregateAfterBase, 10_500_000);
  assert.match(frozen.challenge.reason, /Split-payment velocity/);
  // Human thaw releases the aggregate slice; receipt names the rule.
  const thawed = g.thaw({ ticketId: frozen.challenge.ticketId, approverId: 'owner' });
  assert.equal(thawed.status, 200);
  assert.equal(thawed.receipt.payload.policy.triggeredRule, 'velocity-aggregate>threshold');
  assert.equal(g.purchase({ itemId: 'api-ping', agent, receipt: thawed.receipt }).status, 200);
  clock += 1; // silence unused-var style checks; clock is the injected now()
});

test('velocity: sdk 2x9.99 second slice freezes; spaced and different-purpose pass', () => {
  let clock = 1_700_000_000_000;
  const gate = createGate({ threshold: '10.00', catalog: sliceCatalog, now: () => clock });
  const a = createAgentClient(gate, { agentId: 'agent-1' });
  assert.equal(a.purchase('slice-a').status, 200);            // 9.99 released
  const second = a.purchase('slice-a');                        // aggregate 19.98
  assert.equal(second.status, 402);
  assert.equal(second.challenge.triggeredRule, 'velocity-aggregate>threshold');
  assert.equal(a.purchase('slice-b').status, 200);            // different purpose: own window
  assert.equal(a.purchase('ping').status, 200);               // small routine, different purpose
  clock += 600_000;                                            // window expiry (boundary)
  assert.equal(a.purchase('slice-a').status, 200);            // spaced legit payment passes
});

test('velocity: window expiry is rolling, not fixed-bucket', async () => {
  let clock = 1_700_000_000_000;
  const gate = await new LabGate().init();
  gate.now = () => clock;
  assert.equal((await gate.purchase({ amountBase: 9_990_000 })).outcome, 'RELEASED');
  clock += 599_999; // still inside the 10-minute window
  assert.equal((await gate.purchase({ amountBase: 9_990_000 })).outcome, 'FROZEN');
  clock += 1;       // first slice exactly at window edge: expired
  assert.equal((await gate.purchase({ amountBase: 9_990_000 })).outcome, 'RELEASED');
});

test('velocity: different recipient has its own window (lab)', async () => {
  const gate = await new LabGate().init();
  const other = '11111111111111111111111111111111';
  assert.equal((await gate.purchase({ amountBase: 9_990_000 })).outcome, 'RELEASED');
  assert.equal((await gate.purchase({ amountBase: 9_990_000, recipient: other })).outcome, 'RELEASED');
  assert.equal((await gate.purchase({ amountBase: 9_990_000 })).outcome, 'FROZEN'); // same payee aggregates
});

test('velocity: policy change (proposed or human-thawed) does not reset window', () => {
  const gate = createGate({ threshold: '10.00', catalog: sliceCatalog });
  const a = createAgentClient(gate, { agentId: 'agent-1' });
  const owner = createOwnerClient(gate, { ownerId: 'owner-1' });
  assert.equal(a.purchase('slice-a').status, 200);            // 9.99 in window
  const p = a.proposePolicyChange('15.00');
  assert.equal(p.status, 402);
  assert.equal(a.purchase('slice-a').status, 402);            // proposal alone: still frozen (agg 19.98 > 10)
  assert.equal(owner.thawPolicyChange(p.challenge.ticketId).status, 200);
  assert.equal(a.policy.threshold, '15.00');
  // If thawing the policy change had reset the window, 9.99 <= 15 would
  // flow. Aggregate is still 19.98 > 15, so it must still freeze.
  const after = a.purchase('slice-a');
  assert.equal(after.status, 402);
  assert.equal(after.challenge.triggeredRule, 'velocity-aggregate>threshold');
});

test('velocity: slow-drip across windows bounded by daily cap (lab)', async () => {
  let clock = 1_700_000_000_000;
  const gate = await new LabGate().init(); // $10 threshold, $25 daily cap
  gate.now = () => clock;
  assert.equal((await gate.purchase({ amountBase: 9_990_000 })).outcome, 'RELEASED');
  clock += 600_001; // wait out the window
  assert.equal((await gate.purchase({ amountBase: 9_990_000 })).outcome, 'RELEASED'); // 19.98/day
  clock += 600_001; // wait out again — velocity no longer binds…
  const third = await gate.purchase({ amountBase: 9_990_000 });
  assert.equal(third.outcome, 'FROZEN'); // …but the $25 daily cap does
  assert.match(third.reason, /daily cap/);
});

test('velocity: merchant dailyCap option bounds slow-drip; window 0 disables aggregation', () => {
  let clock = 1_700_000_000_000;
  const capped = createGate({ threshold: '10.00', catalog: sliceCatalog, dailyCap: '25.00', now: () => clock });
  const a = createAgentClient(capped, { agentId: 'agent-1' });
  assert.equal(a.purchase('slice-a').status, 200);
  clock += 600_001;
  assert.equal(a.purchase('slice-a').status, 200);
  clock += 600_001;
  const third = a.purchase('slice-a');
  assert.equal(third.status, 402);
  assert.equal(third.challenge.triggeredRule, 'daily-cap');

  const off = createGate({ threshold: '10.00', catalog: sliceCatalog, velocityWindowMs: 0 });
  const b = createAgentClient(off, { agentId: 'agent-1' });
  assert.equal(b.purchase('slice-a').status, 200);
  assert.equal(b.purchase('slice-a').status, 200); // aggregation disabled by config
});
