// Merchant / x402-style authorization gate.
// In-cap agent purchases flow unaided. Over-threshold purchases get an
// approval challenge (HTTP 402 semantics); the agent retries with a Thaw
// Receipt and the merchant verifies it before releasing the resource.
// DEMO: settlement is simulated and labelled; no real funds move.
// SDK copy: kept byte-close to merchant/gate.mjs in the repo root;
// the only change is an injectable catalog for SDK consumers.
import { issueReceipt, verifyReceipt, paymentActionHash, purposeHash, demoId, generateApproverKey } from './receipt.mjs';

// Offline demo identifiers (deterministic, labelled): the SAME canonical
// action-hash encoding as the devnet program, with demo vault/mint/merchant
// pubkeys standing in for real ones. In devnet mode (ui/devnet-gate.mjs)
// these are replaced by the real vault/mint/merchant pubkeys and the
// receipt actionHash equals the onchain ticket hash.
export const DEMO_VAULT = demoId('vault');
export const DEMO_MINT = demoId('mint');

export const CATALOG = [
  { id: 'api-ping', name: 'Market data ping (per call)', price: '0.50', resource: '/data/ping' },
  { id: 'api-deep', name: 'Deep research dataset', price: '25.00', resource: '/data/deep' },
  { id: 'compute-1h', name: 'GPU compute hour', price: '80.00', resource: '/compute/hour' },
];

export class MerchantGate {
  constructor({ threshold = '10.00', currency = 'USDC', merchantId = 'demo-merchant', catalog = CATALOG } = {}) {
    this.threshold = threshold; this.currency = currency; this.merchantId = merchantId; this.catalog = catalog;
    this.merchantWallet = demoId('merchant:' + merchantId);
    this.policyVersion = 'policy/3'; this.policyVersionNum = 3;
    // Demo burner issuer key — in production this is the owner's wallet key.
    const k = generateApproverKey();
    this.issuerPublicKeyPem = k.publicKeyPem; this.issuerPrivateKeyPem = k.privateKeyPem;
    this.tickets = new Map();       // ticketId -> frozen ticket
    this.seenNonces = new Set();    // replay protection
    this.audit = [];                // append-only demo audit log
    this.seq = 0; this.ticketSeq = 0;
  }
  log(event, detail) { this.audit.push({ seq: ++this.seq, at: new Date().toISOString(), event, detail }); }

  actionFor(item, agent) {
    return { type: 'payment', amount: item.price, currency: this.currency, recipient: this.merchantWallet,
             purpose: `Buy ${item.name}`, merchant: this.merchantId, resource: item.resource };
  }

  /** Agent attempts a purchase. Returns {status, ...} mirroring HTTP. */
  purchase({ itemId, agent, receipt = null }) {
    const item = this.catalog.find(i => i.id === itemId);
    if (!item) return { status: 404, error: 'unknown item' };
    const action = this.actionFor(item, agent);

    if (receipt) {
      const v = verifyReceipt(receipt, { issuerPublicKeyPem: this.issuerPublicKeyPem, expectedAction: action, seenNonces: this.seenNonces });
      if (!v.ok) { this.log('RECEIPT_REJECTED', { itemId, reason: v.reason }); return { status: 403, error: v.reason }; }
      this.log('RELEASED_WITH_RECEIPT', { itemId, receiptId: v.receiptId, actionHash: v.actionHash });
      return { status: 200, released: item.resource, data: `DEMO DATA for ${item.name} (simulated settlement, devnet/no real funds)`, receiptId: v.receiptId };
    }

    if (Number(item.price) <= Number(this.threshold)) {
      this.log('AUTO_APPROVED_IN_CAP', { itemId, amount: item.price, agent: agent.id });
      return { status: 200, released: item.resource, data: `DEMO DATA for ${item.name} (in-cap, simulated)`, autoApproved: true };
    }

    // Over threshold: freeze as a ticket, return approval challenge.
    // Canonical action hash (same encoding as onchain) over demo identifiers.
    const nonce = this.ticketSeq++;
    const expiry = Math.floor(Date.now() / 1000) + 600;
    const onchain = { vault: DEMO_VAULT, nonce: String(nonce), mint: DEMO_MINT,
      amountBaseUnits: String(Math.round(Number(item.price) * 1_000_000)),
      purposeHash: purposeHash(action.purpose), expiry, policyVersion: String(this.policyVersionNum),
      ticket: null, cluster: 'demo-offline (labelled demo identifiers, not onchain)' };
    const hash = paymentActionHash({ ...onchain, recipient: action.recipient });
    const ticketId = 'tkt_' + nonce + '_' + hash.slice(0, 8);
    const ticket = { ticketId, action, actionHash: hash, onchain, agent, status: 'FROZEN',
                     createdAt: new Date().toISOString(), expiresAt: new Date(expiry * 1000).toISOString() };
    this.tickets.set(ticketId, ticket);
    this.log('FROZEN_OVER_THRESHOLD', { ticketId, amount: item.price, threshold: this.threshold });
    return { status: 402, error: 'approval_required', challenge: { ticketId, action, actionHash: hash, onchain,
             reason: `Amount ${item.price} ${this.currency} exceeds mandate threshold ${this.threshold} ${this.currency}`, expiresAt: ticket.expiresAt } };
  }

  /** Human thaws (or denies) the exact frozen ticket. Issues the receipt. */
  thaw({ ticketId, approverId, decision = 'approve', ttlSeconds = 600 }) {
    const t = this.tickets.get(ticketId);
    if (!t) return { status: 404, error: 'unknown ticket' };
    if (t.status !== 'FROZEN') return { status: 409, error: `ticket already ${t.status}` };
    if (approverId === t.agent.id) { this.log('SELF_APPROVAL_BLOCKED', { ticketId }); return { status: 403, error: 'agent cannot approve its own action' }; }
    if (decision === 'deny') { t.status = 'DENIED'; this.log('DENIED', { ticketId, approverId }); return { status: 200, ticketStatus: 'DENIED' }; }
    t.status = 'THAWED';
    const receipt = issueReceipt({
      action: t.action, agent: t.agent,
      mandate: { id: 'mandate-demo-1', owner: approverId, description: 'Coding agent may buy APIs/compute; over-threshold needs human thaw' },
      policy: { version: this.policyVersion, threshold: this.threshold, currency: this.currency, triggeredRule: 'amount>threshold' },
      approvals: [{ approverId, approvedAt: new Date().toISOString() }],
      quorum: { required: 1, of: 1 },
      executionTx: null, // offline demo: no settlement; devnet mode sets the real tx
      ttlSeconds,
      onchain: t.onchain,
      issuerPrivateKeyPem: this.issuerPrivateKeyPem, issuerId: 'thaw-demo-burner (DEVNET DEMO KEY)',
    });
    this.log('THAWED_RECEIPT_ISSUED', { ticketId, receiptId: receipt.payload.receiptId });
    return { status: 200, ticketStatus: 'THAWED', receipt };
  }
}
