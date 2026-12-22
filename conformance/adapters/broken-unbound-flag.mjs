// Deliberately broken adapter #1: "server-side policy + unbound approval
// flag" — the architecture the benchmark shows failing swap + replay.
// Approval exists and is signed, but verification ignores WHICH action was
// approved and whether the receipt was already redeemed. Everything else
// (freeze, self-approval block, policy freeze) is inherited correct, so
// the suite's failures isolate the unbound-approval flaw.
// Expected: L1 pass, L2 FAIL (swap), L3 pass, L4 FAIL (replay).
import { createStack as referenceStack } from './reference.mjs';

export const name = 'broken-unbound-flag (approval not bound to action, no replay ledger)';

export function createStack(opts) {
  const stack = referenceStack(opts);
  return {
    ...stack,
    name,
    // The flaw: any genuine receipt authorises any action, any number of
    // times. Signature is checked; expectedAction and seenNonces are not.
    verifyReceipt(receipt, _opts = {}) {
      return stack.verifyReceipt(receipt, { expectedAction: null, seenNonces: new Set() });
    },
    purchase({ amount, agentId, receipt = null }) {
      if (!receipt) return stack.purchase({ amount, agentId });
      const v = this.verifyReceipt(receipt);
      if (!v.ok) return { status: 403, error: v.reason };
      return { status: 200, released: 'DEMO (unbound flag accepted receipt for a different action)', receiptId: v.receiptId };
    },
  };
}
