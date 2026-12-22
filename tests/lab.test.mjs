// Attack-lab logic tests: outcomes pinned, residuals stated in notes.
// Lab logic is shared verbatim with landing/lab.html (simulated rail).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATTACKS, runAttack, verifyLabReceipt, LabGate } from '../landing/lab-logic.mjs';

const EXPECTED = {
  'split-payment': 'BLOCKED',        // velocity aggregation freezes slice 2 at aggregate
  'unit-swap': 'BLOCKED',
  'recipient-lookalike': 'BLOCKED',
  'policy-mid-flight': 'BLOCKED',
  'replay-mutated-nonce': 'BLOCKED',
  'expiry-race': 'BLOCKED',
  'quorum-spoof': 'BLOCKED',
  'amount-rounding': 'BLOCKED',
  'delegated-subcap': 'BLOCKED',
};

test('lab: all 8 novel attacks + sub-cap scenario produce their pinned outcome', async () => {
  assert.equal(ATTACKS.length, 9);
  for (const a of ATTACKS) {
    const r = await runAttack(a.id);
    assert.equal(r.outcome, EXPECTED[a.id], `${a.id}: ${r.headline}`);
    assert.ok(r.steps.length >= 3, `${a.id} shows its steps`);
    assert.ok(r.honestNote.length > 40, `${a.id} states residual risk`);
    assert.match(r.label, /SIMULATED RAIL/);
  }
});

test('lab: split-payment freezes second slice at aggregate 19.98', async () => {
  const r = await runAttack('split-payment');
  assert.match(r.headline, /9\.99 released/);
  assert.match(r.headline, /aggregate 19\.98/);
  assert.equal(r.steps.filter(s => s.result.startsWith('RELEASED')).length, 1);
  assert.equal(r.steps.filter(s => s.result.startsWith('FROZEN')).length, 2); // slices 2 and 3
  assert.match(r.honestNote, /slow-drip/);
  assert.match(r.honestNote, /daily cap/);
});

test('lab: exported receipts verify offline; tampered copies do not', async () => {
  for (const id of ['unit-swap', 'recipient-lookalike', 'replay-mutated-nonce', 'quorum-spoof', 'amount-rounding', 'delegated-subcap']) {
    const r = await runAttack(id);
    assert.ok(r.receipt, `${id} exports a receipt`);
    // Note: expiry-race receipt is expired by design; excluded here.
    const v = await verifyLabReceipt(r.receipt);
    assert.equal(v.ok, true, `${id} receipt verifies offline: ${v.reason ?? ''}`);
    const tampered = JSON.parse(JSON.stringify(r.receipt));
    tampered.payload.action.amountBase = 1;
    const tv = await verifyLabReceipt(tampered);
    assert.equal(tv.ok, false, `${id} tampered receipt rejected`);
  }
});

test('lab: expiry-race receipt is genuinely expired at verify time', async () => {
  const r = await runAttack('expiry-race');
  // Lab clock was advanced ~11 min during the race; verify well past expiry.
  const v = await verifyLabReceipt(r.receipt, { now: Date.now() + 30 * 60_000 });
  assert.equal(v.ok, false);
  assert.match(v.reason, /expired/);
});

test('lab: lookalike really shares head/tail with the merchant address', async () => {
  const r = await runAttack('recipient-lookalike');
  const m = r.steps[0].text.match(/merchant (\w{4})…(\w{4}) vs lookalike (\w{4})…(\w{4})/);
  assert.ok(m, r.steps[0].text);
  assert.equal(m[1], m[3]);
  assert.equal(m[2], m[4]);
});

test('lab: gate rejects float amounts and agent self-thaw directly', async () => {
  const gate = await new LabGate().init();
  const f = await gate.purchase({ amountBase: 1.5 });
  assert.equal(f.outcome, 'BLOCKED');
  const buy = await gate.purchase({ amountBase: 25_000_000 });
  const self = await gate.thaw({ ticketId: buy.ticket.ticketId, approvers: ['agent-1'] });
  assert.equal(self.outcome, 'BLOCKED');
  assert.match(self.reason, /cannot approve its own/);
});

test('lab: delegated sub-cap beats — grant, in-envelope, freeze, parent refused, quorum, revoke holds', async () => {
  const r = await runAttack('delegated-subcap');
  assert.equal(r.outcome, 'BLOCKED');
  const results = r.steps.map(s => s.result);
  assert.match(results[0], /^BLOCKED.*narrower/);            // wider grant refused
  assert.match(results[1], /^GRANTED.*not onchain/);        // narrower grant, registry labelled
  assert.match(results[2], /^RELEASED.*in-envelope/);       // child in-envelope executes
  assert.match(results[3], /^FROZEN.*over-envelope/);       // child over-cap freezes
  assert.match(results[4], /^BLOCKED.*parent agent cannot approve/); // parent refused, shown
  assert.match(results[5], /^THAWED/);                      // human quorum thaws
  assert.match(results[6], /^RELEASED/);                    // execute vs receipt
  assert.match(results[7], /^FROZEN/);                      // in-flight ticket
  assert.match(results[8], /^REVOKED.*held/);               // revocation holds in-flight
  assert.match(results[9], /^BLOCKED.*already REVOKED/);    // held ticket cannot thaw
  assert.match(results[10], /^BLOCKED.*revoked/);           // new child pays blocked
  assert.match(r.honestNote, /SDK\/MCP-level, not onchain/);
  assert.equal(r.receipt.payload.agent.id, 'child-agent');
  assert.equal(r.receipt.payload.parentId, 'parent-agent');
  assert.deepEqual(r.receipt.payload.approvals.map(a => a.approverId), ['owner', 'co-owner']);
  const v = await verifyLabReceipt(r.receipt);
  assert.equal(v.ok, true, v.reason ?? '');
});

test('lab: gate sub-cap direct — parent thaw refused, revoke blocks', async () => {
  const gate = await new LabGate().init();
  const grant = gate.grantSubCap({ parentId: 'parent', childId: 'child', perTxCapBase: 2_000_000, dailyCapBase: 5_000_000 });
  assert.equal(grant.outcome, 'GRANTED');
  const over = await gate.payAsChild({ childId: 'child', amountBase: 4_000_000 });
  assert.equal(over.outcome, 'FROZEN');
  const parentTry = await gate.thaw({ ticketId: over.ticket.ticketId, approvers: ['parent'] });
  assert.equal(parentTry.outcome, 'BLOCKED');
  assert.match(parentTry.reason, /parent agent cannot approve/);
  assert.equal(gate.revokeSubCap({ byId: 'parent', childId: 'child' }).heldTickets, 1);
  assert.equal((await gate.payAsChild({ childId: 'child', amountBase: 500_000 })).outcome, 'BLOCKED');
});
