// DEMO backend (labelled): in-memory mirror of thaw-vault semantics for
// offline MCP protocol tests and first-run evaluation. NOT onchain.
// Real mode uses ThawClient against the devnet program.
import { issueReceipt, verifyReceipt, generateApproverKey, paymentActionHash, purposeHash, demoId } from '../../../receipt/receipt.mjs';

// Labelled demo identifiers; same canonical hash encoding as onchain.
const DEMO_VAULT = demoId('vault'), DEMO_MINT = demoId('mint');

export class DemoBackend {
  constructor() {
    this.perTxCap = 10_000_000n; this.dailyCap = 20_000_000n; this.spent = 0n;
    this.tickets = new Map(); this.nonce = 0; this.paused = false;
    const k = generateApproverKey();
    this.issuer = { privateKeyPem: k.privateKeyPem, publicKeyPem: k.publicKeyPem, id: 'thaw-demo-issuer' };
  }
  async getPolicy() {
    return { demo: true, cluster: 'demo (not onchain)', perTxCap: String(this.perTxCap),
      dailyCap: String(this.dailyCap), spentInWindow: String(this.spent), paused: this.paused,
      policyVersion: '1', ticketNonce: String(this.nonce), allowlist: ['demo-merchant'] };
  }
  async pay({ amount, recipient }) {
    amount = BigInt(amount);
    if (this.paused) throw new Error('Paused');
    if (amount > this.perTxCap) throw new Error('OverPerTxCap: freeze a ticket instead (thaw_propose_payment)');
    if (this.spent + amount > this.dailyCap) throw new Error('OverDailyCap: freeze a ticket instead');
    this.spent += amount;
    return { demo: true, status: 'executed', signature: 'demo-sig-' + this.spent, amount: String(amount), recipient };
  }
  async proposePayment({ amount, recipient, purpose = '', expirySeconds = 3600 }) {
    const nonce = this.nonce++;
    const expiry = Math.floor(Date.now() / 1000) + expirySeconds;
    // recipient may be a demo label, not a pubkey: hash the labelled demo id.
    const recipientId = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(recipient) ? recipient : demoId('recipient:' + recipient);
    const onchain = { vault: DEMO_VAULT, nonce: String(nonce), mint: DEMO_MINT,
      amountBaseUnits: String(amount), purposeHash: purposeHash(purpose), expiry,
      policyVersion: '1', ticket: null, cluster: 'demo-offline (labelled demo identifiers, not onchain)' };
    const actionHash = paymentActionHash({ ...onchain, recipient: recipientId });
    const t = { nonce: String(nonce), status: 'frozen', amount: String(amount), recipient, recipientId, purpose,
      actionHash, expiry, policyVersion: '1', onchain };
    this.tickets.set(nonce, t);
    return { demo: true, ...t, approval: 'Human owner thaws outside the agent session (demo: ownerThaw). Agent cannot self-approve.' };
  }
  // Owner-only, deliberately NOT exposed as an MCP tool.
  ownerThaw(nonce, actionHash) {
    const t = this.tickets.get(Number(nonce));
    if (!t || t.status !== 'frozen') throw new Error('NotFrozen');
    if (t.actionHash !== actionHash) throw new Error('ActionHashMismatch');
    t.status = 'thawed'; return t;
  }
  async ticketStatus(nonce) {
    const t = this.tickets.get(Number(nonce));
    return t ? { demo: true, ...t } : { nonce: String(nonce), status: 'not_found' };
  }
  async execute({ nonce, recipient, purpose = '' }) {
    const t = this.tickets.get(Number(nonce));
    if (!t || t.status !== 'thawed') throw new Error(`ticket ${nonce} is ${t?.status ?? 'not_found'}, not thawed`);
    if (t.recipient !== recipient) throw new Error('RecipientMismatch');
    t.status = 'executed';
    const signature = 'demo-exec-sig-' + nonce;
    const receipt = issueReceipt({
      action: { type: 'payment', amount: t.amount, currency: 'demo-USD (demo)', recipient: t.recipientId, purpose: t.purpose, merchant: recipient, resource: `ticket:${nonce}` },
      onchain: t.onchain,
      agent: { id: 'agent', wallet: null },
      mandate: { id: 'mandate-1', owner: 'owner', description: 'demo mandate' },
      policy: { version: '1', threshold: String(this.perTxCap), currency: 'base-units', triggeredRule: 'over_per_tx_cap' },
      approvals: [{ approverId: 'owner', approvedAt: new Date().toISOString() }],
      quorum: { required: 1, of: 1 }, executionTx: signature,
      issuerPrivateKeyPem: this.issuer.privateKeyPem, issuerId: this.issuer.id,
    });
    return { demo: true, status: 'executed', signature, nonce: String(nonce), receipt, issuerPublicKeyPem: this.issuer.publicKeyPem };
  }
  verifyReceipt(receipt, issuerPublicKeyPem, expectedAction = null) {
    return verifyReceipt(receipt, { issuerPublicKeyPem: issuerPublicKeyPem ?? this.issuer.publicKeyPem, expectedAction });
  }
}
