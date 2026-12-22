// Devnet settlement gate — same interface as merchant/gate.mjs (offline),
// but purchases settle against the deployed thaw-vault program on Solana
// devnet: in-cap = agent_pay tx, over-threshold = propose_payment freeze,
// human thaw = owner-signed thaw tx, release = execute_thawed tx +
// Thaw Receipt carrying the real executionTx and the canonical action
// hash (=== onchain ticket hash). Clearly labelled: devnet, self-minted
// demo-USD, demo burner keys, NO real funds. Owner key is the devnet
// deployer burner (keys/deployer.json) standing in for the human wallet;
// production = Phantom/owner wallet signature.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CATALOG } from '../merchant/gate.mjs';
import { verifyReceipt, generateApproverKey, purposeHash } from '../receipt/receipt.mjs';
import { ThawClient, PROGRAM_ID, DEVNET_RPC } from '../integrations/thaw-client.mjs';

const require = createRequire(new URL('../integrations/package.json', import.meta.url));
const { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } = require('@solana/web3.js');

const disc = (n) => createHash('sha256').update(`global:${n}`).digest().subarray(0, 8);
const k = (pubkey, s, w) => ({ pubkey, isSigner: s, isWritable: w });
const explorerTx = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const loadKp = (path) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
const errName = (e) => {
  const s = (e?.logs ?? []).join('\n') + ' ' + (e?.message ?? e);
  const m = s.match(/Error Code: (\w+)/);
  return m ? m[1] : String(e?.message ?? e).slice(0, 200);
};

export class DevnetGate {
  constructor(config) {
    this.mode = 'devnet';
    this.config = config;
    this.threshold = config.threshold; this.currency = 'demo-USD (devnet)';
    this.merchantId = 'demo-merchant (devnet)';
    this.conn = new Connection(config.rpcUrl ?? DEVNET_RPC, 'confirmed');
    this.programId = new PublicKey(config.programId ?? PROGRAM_ID);
    this.owner = loadKp(new URL('../keys/deployer.json', import.meta.url));
    this.agentKp = loadKp(new URL('../keys/devnet-demo-agent.json', import.meta.url));
    this.merchantKp = loadKp(new URL('../keys/devnet-demo-merchant.json', import.meta.url));
    const issuer = generateApproverKey();
    this.issuerPublicKeyPem = issuer.publicKeyPem;
    this.client = new ThawClient({
      rpcUrl: config.rpcUrl ?? DEVNET_RPC, vault: config.vault, mint: config.mint,
      agentKeypair: this.agentKp,
      issuer: { privateKeyPem: issuer.privateKeyPem, id: 'thaw-devnet-demo-issuer (demo burner)' },
      ownerId: this.owner.publicKey.toBase58(), agentId: this.agentKp.publicKey.toBase58(),
    });
    this.tickets = new Map(); this.seenNonces = new Set(); this.audit = []; this.seq = 0;
  }
  static fromConfigFile() {
    let config;
    try { config = JSON.parse(readFileSync(new URL('./devnet-config.json', import.meta.url), 'utf8')); }
    catch { throw new Error('ui/devnet-config.json missing — run: node ui/devnet-setup.mjs'); }
    return new DevnetGate(config);
  }
  reset() { this.tickets.clear(); this.seenNonces.clear(); this.audit = []; this.seq = 0; }
  log(event, detail) { this.audit.push({ seq: ++this.seq, at: new Date().toISOString(), event, detail }); }
  info() {
    return { mode: 'devnet', cluster: 'devnet', programId: this.programId.toBase58(),
      vault: this.config.vault, mint: this.config.mint,
      merchant: this.merchantKp.publicKey.toBase58(), agent: this.agentKp.publicKey.toBase58(),
      owner: this.owner.publicKey.toBase58(),
      vaultExplorer: `https://explorer.solana.com/address/${this.config.vault}?cluster=devnet` };
  }
  actionFor(item) {
    return { type: 'payment', amount: item.price, currency: this.currency,
             recipient: this.merchantKp.publicKey.toBase58(), purpose: `Buy ${item.name}`,
             merchant: this.merchantId, resource: item.resource };
  }
  baseUnits(item) { return String(Math.round(Number(item.price) * 1_000_000)); }

  async purchase({ itemId, agent, receipt = null }) {
    const item = CATALOG.find(i => i.id === itemId);
    if (!item) return { status: 404, error: 'unknown item' };
    const action = this.actionFor(item);
    if (receipt) {
      const v = verifyReceipt(receipt, { issuerPublicKeyPem: this.issuerPublicKeyPem, expectedAction: action, seenNonces: this.seenNonces });
      if (!v.ok) { this.log('RECEIPT_REJECTED', { itemId, reason: v.reason }); return { status: 403, error: v.reason }; }
      const executionTx = receipt.payload.executionTx;
      this.log('RELEASED_WITH_RECEIPT', { itemId, receiptId: v.receiptId, actionHash: v.actionHash, executionTx });
      return { status: 200, released: item.resource, receiptId: v.receiptId, executionTx,
               explorer: executionTx ? explorerTx(executionTx) : null,
               data: `DEMO DATA for ${item.name} (settled on devnet, demo-USD, no real funds)` };
    }
    if (Number(item.price) <= Number(this.threshold)) {
      try {
        const r = await this.client.pay({ amount: this.baseUnits(item), recipient: this.merchantKp.publicKey.toBase58(), purpose: action.purpose });
        this.log('AUTO_APPROVED_IN_CAP', { itemId, amount: item.price, agent: agent.id, signature: r.signature });
        return { status: 200, released: item.resource, autoApproved: true, signature: r.signature,
                 explorer: explorerTx(r.signature),
                 data: `DEMO DATA for ${item.name} (in-cap agent_pay on devnet)` };
      } catch (e) {
        this.log('RECEIPT_REJECTED', { itemId, reason: errName(e) });
        return { status: 403, error: `devnet agent_pay rejected: ${errName(e)}` };
      }
    }
    const frozen = await this.client.proposePayment({
      amount: this.baseUnits(item), recipient: this.merchantKp.publicKey.toBase58(), purpose: action.purpose });
    const ticketId = 'devnet-ticket-' + frozen.nonce;
    this.tickets.set(ticketId, { ticketId, nonce: frozen.nonce, item, action, agent, status: 'FROZEN' });
    this.log('FROZEN_OVER_THRESHOLD', { ticketId, amount: item.price, threshold: this.threshold, signature: frozen.signature });
    return { status: 402, error: 'approval_required', challenge: {
      ticketId, nonce: frozen.nonce, ticket: frozen.ticket, action, actionHash: frozen.actionHash,
      onchain: { vault: this.config.vault, nonce: frozen.nonce, mint: this.config.mint,
                 amountBaseUnits: this.baseUnits(item), purposeHash: purposeHash(action.purpose),
                 expiry: frozen.expiry, policyVersion: frozen.policyVersion, ticket: frozen.ticket, cluster: 'devnet' },
      freezeTx: frozen.signature, explorer: explorerTx(frozen.signature),
      reason: `Amount ${item.price} ${this.currency} exceeds per-tx cap ${this.threshold} ${this.currency} (onchain)`,
      expiresAt: new Date(frozen.expiry * 1000).toISOString() } };
  }

  async ownerIx(name, nonce, data, signer) {
    const tx = new Transaction().add(new TransactionInstruction({
      programId: this.programId,
      keys: [k(signer.publicKey, true, false), k(new PublicKey(this.config.vault), false, false),
             k(this.client.ticketPda(nonce), false, true)],
      data: Buffer.concat([disc(name), data]) }));
    const { sendAndConfirmTransaction } = require('@solana/web3.js');
    return sendAndConfirmTransaction(this.conn, tx, [signer], { commitment: 'confirmed' });
  }

  async thaw({ ticketId, approverId, decision = 'approve' }) {
    const t = this.tickets.get(ticketId);
    if (!t) return { status: 404, error: 'unknown ticket' };
    if (t.status !== 'FROZEN') return { status: 409, error: `ticket already ${t.status}` };
    const status = await this.client.ticketStatus(t.nonce);
    if (approverId === t.agent.id) {
      // Real self-thaw attempt signed by the agent key: program rejects.
      try {
        await this.ownerIx('thaw', t.nonce, Buffer.from(status.actionHash, 'hex'), this.agentKp);
        return { status: 500, error: 'UNEXPECTED: agent self-thaw succeeded onchain' };
      } catch (e) {
        this.log('SELF_APPROVAL_BLOCKED', { ticketId, reason: errName(e) });
        return { status: 403, error: `agent cannot approve its own action — program rejected self-thaw (${errName(e)})` };
      }
    }
    if (decision === 'deny') {
      const sig = await this.ownerIx('deny', t.nonce, Buffer.alloc(0), this.owner);
      t.status = 'DENIED';
      this.log('DENIED', { ticketId, approverId, signature: sig });
      return { status: 200, ticketStatus: 'DENIED', signature: sig, explorer: explorerTx(sig) };
    }
    const thawTx = await this.ownerIx('thaw', t.nonce, Buffer.from(status.actionHash, 'hex'), this.owner);
    const executed = await this.client.execute({
      nonce: t.nonce, recipient: this.merchantKp.publicKey.toBase58(),
      purpose: t.action.purpose, amountDisplay: t.item.price });
    t.status = 'THAWED';
    this.log('THAWED_RECEIPT_ISSUED', { ticketId, receiptId: executed.receipt.payload.receiptId,
      thawTx, executionTx: executed.signature });
    return { status: 200, ticketStatus: 'THAWED', receipt: executed.receipt,
             thawTx, executionTx: executed.signature, explorer: executed.explorer,
             thawExplorer: explorerTx(thawTx) };
  }
}
