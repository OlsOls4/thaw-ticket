// DEMO backend (labelled): in-memory mirror of thaw-vault semantics for
// offline MCP protocol tests and first-run evaluation. NOT onchain.
// Real mode uses ThawClient against the devnet program.
import { issueReceipt, verifyReceipt, generateApproverKey, paymentActionHash, purposeHash, demoId } from '../../../receipt/receipt.mjs';

// Labelled demo identifiers; same canonical hash encoding as onchain.
const DEMO_VAULT = demoId('vault'), DEMO_MINT = demoId('mint');

export class DemoBackend {
  constructor() {
    this.perTxCap = 10_000_000n; this.dailyCap = 20_000_000n; this.spent = 0n;
    this.velocityWindowSecs = 600; this.velocityThreshold = 10_000_000n;
    this.velocity = new Map(); // recipient|purpose -> {start, aggregate}
    this.approvers = ['owner']; this.quorum = 1;
    this.tickets = new Map(); this.nonce = 0; this.paused = false;
    const k = generateApproverKey();
    this.issuer = { privateKeyPem: k.privateKeyPem, publicKeyPem: k.publicKeyPem, id: 'thaw-demo-issuer' };
  }
  async getPolicy() {
    return { demo: true, cluster: 'demo (not onchain)', perTxCap: String(this.perTxCap),
      dailyCap: String(this.dailyCap), spentInWindow: String(this.spent), paused: this.paused,
      velocityWindowSecs: this.velocityWindowSecs, velocityThreshold: String(this.velocityThreshold),
      approvers: this.approvers, quorum: this.quorum,
      policyVersion: '1', ticketNonce: String(this.nonce), allowlist: ['demo-merchant'] };
  }
  async pay({ amount, recipient, purpose = '' }) {
    amount = BigInt(amount);
    if (this.paused) throw new Error('Paused');
    if (amount > this.perTxCap) throw new Error('OverPerTxCap: freeze a ticket instead (thaw_propose_payment)');
    if (this.spent + amount > this.dailyCap) throw new Error('OverDailyCap: freeze a ticket instead');
    // Rolling velocity aggregate per recipient+purpose, mirroring onchain.
    const now = Math.floor(Date.now() / 1000), key = `${recipient}|${purpose}`;
    let slot = this.velocity.get(key);
    if (!slot || now >= slot.start + this.velocityWindowSecs) slot = { start: now, aggregate: 0n };
    if (this.velocityWindowSecs > 0 && slot.aggregate + amount > this.velocityThreshold)
      throw new Error('OverVelocityAggregate: split slices aggregate toward the threshold — freeze a ticket instead (thaw_propose_payment)');
    slot.aggregate += amount; this.velocity.set(key, slot);
    this.spent += amount;
    return { demo: true, status: 'executed', signature: 'demo-sig-' + this.spent, amount: String(amount), recipient };
  }
  freeze(kind, fields) {
    const nonce = this.nonce++;
    const expiry = Math.floor(Date.now() / 1000) + (fields.expirySeconds ?? 3600);
    const t = { nonce: String(nonce), kind, status: 'frozen', expiry,
      actionHash: purposeHash(JSON.stringify({ kind, nonce, ...fields })), ...fields };
    this.tickets.set(nonce, t);
    return { demo: true, ...t, approval: 'Human approvers thaw outside the agent session (demo: ownerThaw). Agent cannot self-approve.' };
  }
  async proposePolicyChange({ perTxCap, dailyCap, expirySeconds }) {
    return this.freeze('policy_change', { newPerTxCap: String(perTxCap), newDailyCap: String(dailyCap), expirySeconds });
  }
  async proposeQuorumChange({ approvers, quorum, expirySeconds }) {
    return this.freeze('quorum_change', { newApprovers: approvers, newQuorum: quorum, expirySeconds });
  }
  async proposeVelocityChange({ windowSecs, threshold, expirySeconds }) {
    return this.freeze('velocity_change', { newVelocityWindowSecs: windowSecs, newVelocityThreshold: String(threshold), expirySeconds });
  }
  async applyPolicyChange({ nonce }) {
    const t = this.tickets.get(Number(nonce));
    if (!t || t.status !== 'thawed') throw new Error(`ticket ${nonce} is ${t?.status ?? 'not_found'}, not thawed — human quorum approval required first`);
    if (t.kind === 'policy_change') { this.perTxCap = BigInt(t.newPerTxCap); this.dailyCap = BigInt(t.newDailyCap); }
    if (t.kind === 'quorum_change') { this.approvers = t.newApprovers; this.quorum = t.newQuorum; }
    if (t.kind === 'velocity_change') { this.velocityWindowSecs = t.newVelocityWindowSecs; this.velocityThreshold = BigInt(t.newVelocityThreshold); }
    t.status = 'executed';
    return { demo: true, status: 'applied', signature: 'demo-apply-sig-' + nonce, nonce: String(nonce) };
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
    const t = { nonce: String(nonce), kind: 'payment', status: 'frozen', amount: String(amount), recipient, recipientId, purpose,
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
