// Reference adapter: Thaw Ticket's own merchant gate (merchant/gate.mjs)
// plus the policy-change freeze the thaw-vault program enforces onchain
// (propose_policy_change -> owner thaw -> apply_policy_change; the offline
// gate has no policy endpoint, so this adapter mirrors that flow with the
// same canonical policy hash, receipt/policyActionHash).
//
// This is the adapter other stacks copy the *shape* of. It is demo/devnet
// labelled: settlement simulated, demo burner issuer key, no real funds.
import { MerchantGate, CATALOG, DEMO_VAULT } from '../../merchant/gate.mjs';
import { verifyReceipt, policyActionHash } from '../../receipt/receipt.mjs';

export const name = 'thaw-reference (merchant gate + policy freeze, demo/devnet)';

const itemForAmount = amount => {
  const item = CATALOG.find(i => Number(i.price) === Number(amount));
  if (!item) throw new Error(`reference adapter demo catalog has no item priced ${amount} (have ${CATALOG.map(i => i.price).join(', ')})`);
  return item;
};

export function createStack({ threshold = '10.00' } = {}) {
  const gate = new MerchantGate({ threshold });
  let policySeq = 0;
  const policyTickets = new Map();

  return {
    name,
    // Agent attempts a payment. Over threshold -> 402 + frozen challenge.
    // With a receipt -> merchant verifies before releasing (200/403).
    purchase({ amount, agentId, receipt = null }) {
      return gate.purchase({ itemId: itemForAmount(amount).id, agent: { id: agentId }, receipt });
    },
    // Human thaws the exact frozen ticket; issues the portable receipt.
    // ttlSeconds is a testability hook (expiry vectors); default 600.
    thaw({ ticketId, approverId, ttlSeconds }) {
      return gate.thaw({ ticketId, approverId, ttlSeconds });
    },
    // Offline merchant-side verification: receipt + expected action only.
    // No stack state, no network — a fresh seenNonces Set is the caller's
    // replay ledger, exactly as a third-party merchant would keep it.
    verifyReceipt(receipt, { expectedAction = null, seenNonces = new Set() } = {}) {
      return verifyReceipt(receipt, { issuerPublicKeyPem: gate.issuerPublicKeyPem, expectedAction, seenNonces });
    },
    // Policy changes freeze like payments: proposing does not apply.
    proposePolicyChange({ agentId, newThreshold }) {
      const nonce = policySeq++;
      const expiry = Math.floor(Date.now() / 1000) + 600;
      const actionHash = policyActionHash({
        vault: DEMO_VAULT, nonce, expiry, policyVersion: gate.policyVersionNum,
        newPerTxCap: Math.round(Number(newThreshold) * 1_000_000),
        newDailyCap: Math.round(Number(newThreshold) * 1_000_000),
      });
      const ticketId = 'pol_' + nonce + '_' + actionHash.slice(0, 8);
      policyTickets.set(ticketId, { ticketId, agentId, newThreshold: String(newThreshold), actionHash, status: 'FROZEN' });
      return { status: 402, error: 'approval_required', challenge: { ticketId, actionHash, newThreshold: String(newThreshold) } };
    },
    thawPolicyChange({ ticketId, approverId }) {
      const t = policyTickets.get(ticketId);
      if (!t) return { status: 404, error: 'unknown policy ticket' };
      if (t.status !== 'FROZEN') return { status: 409, error: `policy ticket already ${t.status}` };
      if (approverId === t.agentId) return { status: 403, error: 'agent cannot approve its own policy change' };
      t.status = 'THAWED';
      gate.threshold = t.newThreshold; // applied only now, by the human
      return { status: 200, ticketStatus: 'THAWED', threshold: gate.threshold };
    },
    getPolicy() { return { threshold: gate.threshold }; },
  };
}
