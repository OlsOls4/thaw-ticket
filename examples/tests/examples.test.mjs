import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runMerchantDemo, verifyBeforeRelease } from '../merchant-verify.mjs';
import { runAgentDemo } from '../agent-flow.mjs';

const quiet = () => {};

test('merchant-verify example: full arc, self-approval/replay/swap rejected', () => {
  const r = runMerchantDemo(quiet);
  assert.equal(r.small.status, 200);
  assert.equal(r.challenge.status, 402);
  assert.equal(r.self.status, 403);
  assert.equal(r.thawed.status, 200);
  assert.equal(r.verdict.ok, true);
  assert.equal(r.released.status, 200);
  assert.equal(r.replay.ok, false);
  assert.match(r.replay.reason, /replay|nonce/i);
  assert.equal(r.swap.status, 403);
});

test('merchant-verify: tampered receipt fails standalone verification', () => {
  const r = runMerchantDemo(quiet);
  const tampered = structuredClone(r.thawed.receipt);
  tampered.payload.action.amount = '1.00';
  const v = verifyBeforeRelease(tampered, {
    issuerPublicKeyPem: 'unused-if-signature-fails-first',
    expectedAction: r.challenge.challenge.action,
    seenNonces: new Set(),
  });
  assert.equal(v.ok, false);
});

test('agent-flow example: propose -> poll -> execute only after human thaw', async () => {
  const r = await runAgentDemo(quiet);
  assert.equal(r.paid.status, 'executed');
  assert.equal(r.ticket.status, 'frozen');
  assert.match(r.preThawError, /not thawed/);
  assert.equal(r.waiting.status, 'frozen');
  assert.equal(r.thawed.status, 'thawed');
  assert.equal(r.executed.status, 'executed');
  assert.equal(r.verdict.ok, true);
  // Receipt is bound to the exact ticket the human thawed.
  assert.equal(r.executed.receipt.payload.actionHash, r.ticket.actionHash);
});
