import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MerchantGate } from '../merchant/gate.mjs';
import { verifyReceipt } from '../receipt/receipt.mjs';

const agent = { id: 'agent-1', wallet: 'demo-agent-wallet' };
const human = 'olly (demo burner)';

function thawedReceipt(gate, itemId = 'api-deep') {
  const ch = gate.purchase({ itemId, agent });
  assert.equal(ch.status, 402);
  const th = gate.thaw({ ticketId: ch.challenge.ticketId, approverId: human });
  assert.equal(th.status, 200);
  return { challenge: ch, receipt: th.receipt };
}

test('in-cap purchase flows unaided', () => {
  const g = new MerchantGate();
  const r = g.purchase({ itemId: 'api-ping', agent });
  assert.equal(r.status, 200); assert.equal(r.autoApproved, true);
});

test('over-threshold freezes, human thaws exact ticket, merchant releases with receipt', () => {
  const g = new MerchantGate();
  const { receipt } = thawedReceipt(g);
  const r = g.purchase({ itemId: 'api-deep', agent, receipt });
  assert.equal(r.status, 200); assert.ok(r.released);
});

test('swap-after-approval rejected: receipt for one item cannot buy another', () => {
  const g = new MerchantGate();
  const { receipt } = thawedReceipt(g, 'api-deep'); // 25.00 approved
  const r = g.purchase({ itemId: 'compute-1h', agent, receipt }); // try 80.00
  assert.equal(r.status, 403); assert.match(r.error, /does not authorise/);
});

test('tampered receipt rejected (amount edited post-issuance)', () => {
  const g = new MerchantGate();
  const { receipt } = thawedReceipt(g);
  const forged = structuredClone(receipt);
  forged.payload.action.amount = '0.01';
  const v = verifyReceipt(forged, { issuerPublicKeyPem: g.issuerPublicKeyPem });
  assert.equal(v.ok, false);
});

test('replay rejected: same receipt redeemed twice', () => {
  const g = new MerchantGate();
  const { receipt } = thawedReceipt(g);
  assert.equal(g.purchase({ itemId: 'api-deep', agent, receipt }).status, 200);
  const again = g.purchase({ itemId: 'api-deep', agent, receipt });
  assert.equal(again.status, 403); assert.match(again.error, /replay/);
});

test('expired receipt rejected', () => {
  const g = new MerchantGate();
  const { receipt } = thawedReceipt(g);
  const v = verifyReceipt(receipt, { issuerPublicKeyPem: g.issuerPublicKeyPem, now: Date.now() + 601_000 });
  assert.equal(v.ok, false); assert.match(v.reason, /expired/);
});

test('agent cannot thaw its own ticket (self-approval blocked)', () => {
  const g = new MerchantGate();
  const ch = g.purchase({ itemId: 'api-deep', agent });
  const th = g.thaw({ ticketId: ch.challenge.ticketId, approverId: agent.id });
  assert.equal(th.status, 403);
});

test('deny path: denied ticket issues no receipt and cannot be thawed after', () => {
  const g = new MerchantGate();
  const ch = g.purchase({ itemId: 'api-deep', agent });
  assert.equal(g.thaw({ ticketId: ch.challenge.ticketId, approverId: human, decision: 'deny' }).ticketStatus, 'DENIED');
  assert.equal(g.thaw({ ticketId: ch.challenge.ticketId, approverId: human }).status, 409);
});

test('receipt carries mandate/policy/quorum/action hash for auditors', () => {
  const g = new MerchantGate();
  const { receipt } = thawedReceipt(g);
  const p = receipt.payload;
  assert.equal(p.mandate.owner, human); assert.equal(p.policy.version, 'policy/3');
  assert.equal(p.quorum.required, 1); assert.match(p.actionHash, /^[0-9a-f]{64}$/);
  assert.equal(p.action.amount, '25.00'); assert.equal(p.agent.id, 'agent-1');
});
