// 5-minute merchant-verify example (x402 seller side).
//
// You sell an API/compute/data over x402. Routine agent buys flow; a big
// buy should only release if a human approved THAT exact payment. This is
// the whole seller-side integration: verify a Thaw Receipt before
// releasing, using only the open verifier + the issuer public key.
//
// Run:  node examples/merchant-verify.mjs
// DEMO: offline, simulated settlement, labelled demo identifiers, no real
// funds. The receipt format/hash are identical to the devnet flow
// (receipt.actionHash === onchain ticket hash); in production the issuer
// key is the buyer's owner wallet and executionTx is the settlement tx.
import { MerchantGate } from '../merchant/gate.mjs';
import { verifyReceipt } from '../receipt/receipt.mjs';

/**
 * The one function a merchant actually ships. Call it with the receipt the
 * agent presents on its x402 retry, the action YOU are about to fulfil,
 * and the issuer public key you trust. Release only on { ok: true }.
 * `seenNonces` is your replay store (a Set here; a DB table in prod).
 */
export function verifyBeforeRelease(receipt, { issuerPublicKeyPem, expectedAction, seenNonces }) {
  return verifyReceipt(receipt, { issuerPublicKeyPem, expectedAction, seenNonces });
}

export function runMerchantDemo(log = console.log) {
  const gate = new MerchantGate({ threshold: '10.00', merchantId: 'demo-merchant' });
  const agent = { id: 'agent-1', wallet: 'demo-agent-wallet' };
  const seenNonces = new Set(); // merchant-side replay store

  // 1. In-cap buy: flows unaided, no approval needed.
  const small = gate.purchase({ itemId: 'api-ping', agent });
  log(`1. in-cap $0.50 buy        -> ${small.status} released=${small.released} (auto-approved)`);

  // 2. Over-threshold buy: 402 approval challenge, payment frozen.
  const challenge = gate.purchase({ itemId: 'api-deep', agent });
  log(`2. over-threshold $25 buy  -> ${challenge.status} ${challenge.error} ticket=${challenge.challenge.ticketId}`);

  // 3. Agent tries to approve itself: blocked. Approval must come from a
  //    place the agent cannot reach.
  const self = gate.thaw({ ticketId: challenge.challenge.ticketId, approverId: agent.id });
  log(`3. agent self-approval     -> ${self.status} ${self.error}`);

  // 4. Human owner thaws that exact ticket (outside the agent session);
  //    a signed Thaw Receipt is issued for the agent to present.
  const thawed = gate.thaw({ ticketId: challenge.challenge.ticketId, approverId: 'owner (demo human)' });
  log(`4. human thaw              -> ${thawed.status} receipt=${thawed.receipt.payload.receiptId}`);

  // 5. Merchant verifies the receipt standalone before releasing: signature,
  //    hash-bound exact action, quorum, agent != approver, expiry, replay.
  const expectedAction = challenge.challenge.action;
  const verdict = verifyBeforeRelease(thawed.receipt, {
    issuerPublicKeyPem: gate.issuerPublicKeyPem, expectedAction, seenNonces,
  });
  log(`5. merchant verify receipt -> ok=${verdict.ok} actionHash=${verdict.actionHash?.slice(0, 16)}…`);

  // 6. Release on the retry carrying the receipt.
  const released = gate.purchase({ itemId: 'api-deep', agent, receipt: thawed.receipt });
  log(`6. retry with receipt      -> ${released.status} released=${released.released}`);

  // 7. Same receipt replayed: rejected (nonce already seen).
  const replay = verifyBeforeRelease(thawed.receipt, {
    issuerPublicKeyPem: gate.issuerPublicKeyPem, expectedAction, seenNonces,
  });
  log(`7. replay same receipt     -> ok=${replay.ok} (${replay.reason})`);

  // 8. Receipt re-pointed at a different (pricier) item: rejected — the
  //    approval is bound to the exact amount/recipient/purpose.
  const swap = gate.purchase({ itemId: 'compute-1h', agent, receipt: thawed.receipt });
  log(`8. swap to $80 item        -> ${swap.status} ${swap.error}`);

  return { small, challenge, self, thawed, verdict, released, replay, swap };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log('Thaw Ticket merchant-verify example — DEMO (offline, no real funds)\n');
  runMerchantDemo();
  console.log('\nSeller integration = verifyBeforeRelease() above. Reply with your stack and I\'ll wire it.');
}
