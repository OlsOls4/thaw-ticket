// Canonical action-hash unification (council wave 3): receipt hash ===
// onchain thaw-vault ticket hash, one encoding everywhere; legacy
// pre-unification receipts still verify.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { paymentActionHash, policyActionHash, purposeHash, issueReceipt, verifyReceipt, generateApproverKey, demoId } from '../receipt/receipt.mjs';
import { MerchantGate } from '../merchant/gate.mjs';

// Real devnet ticket FfAAdqmDov43EoW9WWFkWdhaNKK2HVNGEZS97M68hyuF
// (vault 4Ze2nWm8…, executed 21 Dec 2026): fields decoded from chain,
// actionHash read from the ticket account. This pins JS === Rust encoding.
const ONCHAIN_VECTOR = {
  vault: '4Ze2nWm8T3XJgEvs8vFfU7Z93MVTPy4qqU1nTwQ2JoVs', nonce: 0n,
  amountBaseUnits: 25_000_000n, recipient: '9noLK9De6WTUEjUjnMs1fbckvkxMESaNsY1VQx5LigJX',
  mint: '4523qWZAv3qQGVmPAsM4XreKGJ9FF24jkKjNxCSiH5PJ',
  purposeHash: '5d267e78b8a0c1bb8d3802c2ae3faf2022cb68a1a90c8188678abd772cfce2a5',
  expiry: 1797847541, policyVersion: 1n,
  expected: 'a15b8910d3c4935cdf39d1358d3bc407bf2a8e6c3529901ee85b7d05eae90d3c',
};

test('paymentActionHash matches deployed program ticket hash (known vector)', () => {
  assert.equal(paymentActionHash(ONCHAIN_VECTOR), ONCHAIN_VECTOR.expected);
  // purpose text form hashes identically
  assert.equal(purposeHash('buy premium dataset (devnet demo)'), ONCHAIN_VECTOR.purposeHash);
});

test('any field change changes the canonical hash (swap/replay binding)', () => {
  const base = paymentActionHash(ONCHAIN_VECTOR);
  for (const mutate of [
    { amountBaseUnits: 25_000_001n }, { nonce: 1n }, { expiry: ONCHAIN_VECTOR.expiry + 1 },
    { policyVersion: 2n }, { recipient: demoId('attacker') }, { vault: demoId('other-vault') },
  ]) assert.notEqual(paymentActionHash({ ...ONCHAIN_VECTOR, ...mutate }), base);
  assert.match(policyActionHash({ vault: ONCHAIN_VECTOR.vault, nonce: 0, newPerTxCap: 10, newDailyCap: 20, expiry: 1, policyVersion: 1 }), /^[0-9a-f]{64}$/);
});

test('receipt with onchain context: actionHash is canonical, verifier enforces it', () => {
  const k = generateApproverKey();
  const receipt = issueReceipt({
    action: { type: 'payment', amount: '25.00', currency: 'demo-USD (devnet)', recipient: ONCHAIN_VECTOR.recipient, purpose: 'buy premium dataset (devnet demo)', merchant: ONCHAIN_VECTOR.recipient, resource: 'ticket:0' },
    onchain: { vault: ONCHAIN_VECTOR.vault, nonce: '0', mint: ONCHAIN_VECTOR.mint, amountBaseUnits: '25000000', purposeHash: ONCHAIN_VECTOR.purposeHash, expiry: ONCHAIN_VECTOR.expiry, policyVersion: '1', ticket: 'FfAAdqmDov43EoW9WWFkWdhaNKK2HVNGEZS97M68hyuF', cluster: 'devnet' },
    agent: { id: 'agent-1' }, mandate: { id: 'm1', owner: 'owner', description: 'd' },
    policy: { version: '1', threshold: '5000000', currency: 'base-units', triggeredRule: 'over_per_tx_cap' },
    approvals: [{ approverId: 'owner', approvedAt: new Date().toISOString() }],
    quorum: { required: 1, of: 1 }, executionTx: 'somesig',
    issuerPrivateKeyPem: k.privateKeyPem, issuerId: 'test-issuer',
  });
  assert.equal(receipt.payload.actionHash, ONCHAIN_VECTOR.expected);
  assert.equal(receipt.payload.actionHashAlg, 'thaw-payment-v1');
  assert.equal(verifyReceipt(receipt, { issuerPublicKeyPem: k.publicKeyPem, expectedActionHash: ONCHAIN_VECTOR.expected }).ok, true);
  // Tampering with onchain amount breaks recomputation even if re-signed fields look plausible
  const forged = structuredClone(receipt);
  forged.payload.onchain.amountBaseUnits = '1';
  assert.equal(verifyReceipt(forged, { issuerPublicKeyPem: k.publicKeyPem }).ok, false);
});

test('offline gate receipts use canonical encoding with labelled demo identifiers', () => {
  const g = new MerchantGate();
  const agent = { id: 'agent-1' };
  const ch = g.purchase({ itemId: 'api-deep', agent });
  assert.equal(ch.status, 402);
  assert.match(ch.challenge.onchain.cluster, /demo-offline/);
  const th = g.thaw({ ticketId: ch.challenge.ticketId, approverId: 'olly' });
  assert.equal(th.receipt.payload.actionHash, ch.challenge.actionHash);
  assert.equal(th.receipt.payload.actionHashAlg, 'thaw-payment-v1');
  assert.equal(verifyReceipt(th.receipt, { issuerPublicKeyPem: g.issuerPublicKeyPem }).ok, true);
});

test('legacy pre-unification receipt still verifies (compat path)', () => {
  const artefact = JSON.parse(readFileSync(new URL('../integrations/devnet-receipt.json', import.meta.url), 'utf8'));
  const issued = Date.parse(artefact.receipt.payload.issuedAt);
  const v = verifyReceipt(artefact.receipt, { issuerPublicKeyPem: artefact.issuerPublicKeyPem, now: issued + 60_000 });
  assert.equal(v.ok, true);
  assert.equal(v.actionHashAlg, 'legacy-json-v1');
});
