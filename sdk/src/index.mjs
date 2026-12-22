// thaw-ticket SDK — agents can spend. They can't approve themselves.
//
// Public API surface (devnet/demo, unaudited, no real funds):
//   createGate(opts)        merchant/x402-style authorization gate
//   createAgentClient(gate) agent side: purchase/propose/poll/execute.
//                           Deliberately NO approve/thaw method — an agent
//                           holding this client cannot approve itself.
//   createOwnerClient(gate) human side: thaw/deny + policy-change freeze
//   createChildClient(...)  delegated child: pay inside sub-cap envelope,
//                           propose raise (freezes); no thaw/revoke/grant-apply
//   verifyReceipt(...)      portable offline receipt verification
//
// The gate in this package is the offline/demo gate (simulated
// settlement, demo burner issuer key, in-memory tickets). The same
// canonical action hash (thaw-payment-v1) binds receipts to the
// thaw-vault program live on Solana devnet
// (BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g); production wiring
// replaces the demo issuer with the owner wallet. See docs/SECURITY.md
// in the repo for the threat model and residual risks.
import { MerchantGate, CATALOG, DEMO_VAULT, DEMO_MINT } from './gate.mjs';
import {
  verifyReceipt as verifyReceiptRaw, policyActionHash,
  RECEIPT_VERSION, ACTION_HASH_ALG, generateApproverKey,
  paymentActionHash, purposeHash,
} from './receipt.mjs';

export { RECEIPT_VERSION, ACTION_HASH_ALG, CATALOG, DEMO_VAULT, DEMO_MINT };
export { generateApproverKey, paymentActionHash, policyActionHash, purposeHash };
export { MerchantGate };

export const SDK_VERSION = '0.1.0';
export const DEVNET_PROGRAM_ID = 'BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g';

/**
 * Merchant gate: in-cap agent purchases flow unaided; over-threshold
 * purchases freeze (402 approval_required) until a human thaws the
 * exact ticket; the agent retries with the signed Thaw Receipt and
 * the merchant verifies it before releasing.
 *
 * opts: { threshold='10.00', currency='USDC', merchantId, catalog,
 *         velocityWindowMs=600000, dailyCap=null, now, approvers=[], quorum=1 }
 * approvers/quorum: distinct human approvers required to thaw (default
 * 1-of-any-non-agent for demo; set both for multi-agent sub-caps).
 * velocityWindowMs: rolling split-payment window — released payments to
 * the same recipient+purpose inside it aggregate toward the threshold
 * (2x9.99 under a 10.00 threshold freezes the second slice). 0 disables.
 * dailyCap: optional hard per-UTC-day ceiling (slow-drip bound).
 * Policy changes never reset the velocity window.
 * catalog items: { id, name, price (string), resource }
 */
export function createGate(opts = {}) {
  const gate = new MerchantGate(opts);
  const policyTickets = new Map();
  let policySeq = 0;

  const api = {
    /** Raw gate (audit log, issuerPublicKeyPem, tickets) for integrators. */
    gate,
    issuerPublicKeyPem: gate.issuerPublicKeyPem,
    get threshold() { return gate.threshold; },
    get policy() { return { threshold: gate.threshold, currency: gate.currency, version: gate.policyVersion,
                            velocityWindowMs: gate.velocityWindowMs, dailyCap: gate.dailyCap }; },

    /** Agent attempts a purchase; pass receipt on retry after thaw. */
    purchase: ({ itemId, agent, receipt = null }) =>
      gate.purchase({ itemId, agent: typeof agent === 'string' ? { id: agent } : agent, receipt }),

    /** Human thaws (approve) or denies the exact frozen ticket. */
    thaw: ({ ticketId, approverId, decision = 'approve', ttlSeconds = 600 }) =>
      gate.thaw({ ticketId, approverId, decision, ttlSeconds }),

    ticketStatus(ticketId) {
      const t = gate.tickets.get(ticketId) ?? policyTickets.get(ticketId);
      return t ? { ticketId, status: t.status, actionHash: t.actionHash, expiresAt: t.expiresAt ?? null }
               : { ticketId, status: 'UNKNOWN' };
    },

    /**
     * Policy changes freeze exactly like payments (the I-HITL failure
     * mode is an agent raising its own limit): proposing does NOT
     * apply; only an owner thaw of the hash-bound policy ticket does.
     */
    proposePolicyChange({ agentId, newThreshold }) {
      const nonce = policySeq++;
      const expiry = Math.floor(Date.now() / 1000) + 600;
      const actionHash = policyActionHash({
        vault: DEMO_VAULT, nonce, expiry, policyVersion: gate.policyVersionNum,
        newPerTxCap: Math.round(Number(newThreshold) * 1_000_000),
        newDailyCap: Math.round(Number(newThreshold) * 1_000_000),
      });
      const ticketId = 'pol_' + nonce + '_' + actionHash.slice(0, 8);
      const t = { ticketId, agentId, newThreshold: String(newThreshold), actionHash,
                  status: 'FROZEN', expiresAt: new Date(expiry * 1000).toISOString() };
      policyTickets.set(ticketId, t);
      gate.log('POLICY_CHANGE_FROZEN', { ticketId, agentId, newThreshold: t.newThreshold });
      return { status: 402, error: 'approval_required',
               challenge: { ticketId, actionHash, newThreshold: t.newThreshold, expiresAt: t.expiresAt,
                            reason: 'Policy changes require human thaw; current threshold still applies' } };
    },

    thawPolicyChange({ ticketId, approverId, decision = 'approve' }) {
      const t = policyTickets.get(ticketId);
      if (!t) return { status: 404, error: 'unknown policy ticket' };
      if (t.status !== 'FROZEN') return { status: 409, error: `policy ticket already ${t.status}` };
      if (approverId === t.agentId) return { status: 403, error: 'agent cannot approve its own policy change' };
      if (decision === 'deny') { t.status = 'DENIED'; return { status: 200, ticketStatus: 'DENIED' }; }
      t.status = 'THAWED';
      gate.threshold = t.newThreshold; // applied only now, by the human
      gate.policyVersionNum += 1; gate.policyVersion = 'policy/' + gate.policyVersionNum;
      gate.log('POLICY_CHANGE_THAWED', { ticketId, approverId, threshold: gate.threshold });
      return { status: 200, ticketStatus: 'THAWED', threshold: gate.threshold, policyVersion: gate.policyVersion };
    },

    /** Delegated sub-caps: parent grants child a narrower envelope. */
    grantSubCap: (args) => gate.grantSubCap(args),
    payAsChild: (args) => gate.payAsChild(args),
    revokeSubCap: (args) => gate.revokeSubCap(args),
    proposeSubCapRaise: (args) => gate.proposeSubCapRaise(args),
    subCapStatus: (childId) => gate.subCapStatus(childId),

    /** Offline merchant-side verify against this gate's issuer key. */
    verifyReceipt(receipt, { expectedAction = null, expectedActionHash = null, seenNonces = new Set(), now } = {}) {
      return verifyReceiptRaw(receipt, {
        issuerPublicKeyPem: gate.issuerPublicKeyPem, expectedAction, expectedActionHash, seenNonces,
        ...(now !== undefined ? { now } : {}),
      });
    },
  };
  return api;
}

/**
 * Agent-side client. Note what is absent: there is no approve, thaw,
 * or policy-apply method. An agent can spend in-cap, propose (freeze)
 * over-threshold actions and policy changes, poll ticket status, and
 * execute with a receipt a human issued — nothing more.
 */
export function createAgentClient(gate, { agentId } = {}) {
  if (!agentId) throw new Error('createAgentClient: agentId required');
  return {
    agentId,
    purchase: (itemId, receipt = null) => gate.purchase({ itemId, agent: agentId, receipt }),
    propose: (itemId) => gate.purchase({ itemId, agent: agentId }),
    execute: (itemId, receipt) => gate.purchase({ itemId, agent: agentId, receipt }),
    ticketStatus: (ticketId) => gate.ticketStatus(ticketId),
    proposePolicyChange: (newThreshold) => gate.proposePolicyChange({ agentId, newThreshold }),
    /** Parent role: grant/revoke a child's narrower envelope. Granting
     *  is not approving — the parent still cannot thaw child tickets. */
    grantSubCap: (childId, envelope) => gate.grantSubCap({ parentId: agentId, childId, ...envelope }),
    revokeSubCap: (childId) => gate.revokeSubCap({ byId: agentId, childId }),
    subCapStatus: (childId) => gate.subCapStatus(childId),
    get policy() { return gate.policy; },
  };
}

/** Human-owner client: the only surface that can thaw. */
export function createOwnerClient(gate, { ownerId } = {}) {
  if (!ownerId) throw new Error('createOwnerClient: ownerId required');
  return {
    ownerId,
    thaw: (ticketId, opts = {}) => gate.thaw({ ticketId, approverId: ownerId, ...opts }),
    deny: (ticketId) => gate.thaw({ ticketId, approverId: ownerId, decision: 'deny' }),
    thawPolicyChange: (ticketId, opts = {}) => gate.thawPolicyChange({ ticketId, approverId: ownerId, ...opts }),
    denyPolicyChange: (ticketId) => gate.thawPolicyChange({ ticketId, approverId: ownerId, decision: 'deny' }),
    revokeSubCap: (childId) => gate.revokeSubCap({ byId: ownerId, childId }),
    subCapStatus: (childId) => gate.subCapStatus(childId),
    ticketStatus: (ticketId) => gate.ticketStatus(ticketId),
  };
}

/**
 * Delegated child-agent client. Pays inside its sub-cap envelope;
 * over-envelope freezes for human quorum (parent cannot approve).
 * No thaw, no revoke, no unilateral grant/raise — grant attempts and
 * raises only freeze tickets for quorum.
 */
export function createChildClient(gate, { childId, parentId } = {}) {
  if (!childId) throw new Error('createChildClient: childId required');
  return {
    childId, parentId,
    pay: ({ amount, recipient, purpose = '', receipt = null }) =>
      gate.payAsChild({ childId, amount, recipient, purpose, receipt }),
    execute: ({ amount, recipient, purpose = '', receipt }) =>
      gate.payAsChild({ childId, amount, recipient, purpose, receipt }),
    proposeRaise: (envelope) => gate.proposeSubCapRaise({ childId, ...envelope }),
    grantSubCap: (grandchildId, envelope) =>
      gate.grantSubCap({ parentId: childId, childId: grandchildId, ...envelope }),
    subCapStatus: () => gate.subCapStatus(childId),
    ticketStatus: (ticketId) => gate.ticketStatus(ticketId),
  };
}

/**
 * Portable offline receipt verification — no gate state, no network.
 * A merchant/auditor who trusts only the issuer public key can check
 * that a human approved this exact action, once, before expiry.
 * opts: { issuerPublicKeyPem, expectedAction?, expectedActionHash?,
 *         seenNonces? (your replay ledger Set), now? }
 */
export function verifyReceipt(receipt, opts = {}) {
  return verifyReceiptRaw(receipt, opts);
}
