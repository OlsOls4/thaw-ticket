// Thaw client — agent-side interface to the thaw-vault devnet program.
// The agent key can pay in-cap and propose (freeze) over-cap payments.
// It can NEVER thaw: approval is approver-quorum-only, outside the agent session.
// DEVNET ONLY by default; no mainnet defaults anywhere in this file.
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { issueReceipt, verifyReceipt, purposeHash } from '../receipt/receipt.mjs';

export const PROGRAM_ID = 'BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g';
export const DEVNET_RPC = 'https://api.devnet.solana.com';
const disc = (n) => createHash('sha256').update(`global:${n}`).digest().subarray(0, 8);
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const k = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });
export const toBaseUnits = (amount, decimals = 6) => {
  const [w, f = ''] = String(amount).split('.');
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0');
};
export const STATUS = ['frozen', 'thawed', 'executed', 'denied', 'expired'];

export const VAULT_SPACE = 781, TICKET_SPACE = 567, MAX_ALLOWLIST = 8, MAX_VELOCITY_SLOTS = 4, MAX_APPROVERS = 5;
export function decodeVault(d) {
  // Fail closed on truncated/corrupt account data (fuzz finding, wave 3):
  // never return garbage fields from a short buffer.
  if (!d || d.length < VAULT_SPACE) throw new Error(`vault account data too short: ${d?.length ?? 0} < ${VAULT_SPACE} bytes`);
  const pk = (o) => new PublicKey(d.subarray(o, o + 32)).toBase58();
  const allowlistLen = d[409]; // 8 disc +96 pubkeys +16 caps +8 window +8 spent +1 paused +8 policyVer +8 nonce +256 allowlist
  if (allowlistLen > MAX_ALLOWLIST) throw new Error(`vault account allowlist_len ${allowlistLen} > MAX_ALLOWLIST ${MAX_ALLOWLIST} (corrupt account data)`);
  const allowlist = [];
  for (let i = 0; i < allowlistLen; i++) allowlist.push(pk(153 + i * 32));
  // Velocity fields appended after bump (offset 410): window i64 @411,
  // threshold u64 @419, slots @427 (48B each: keyHash32 windowStart8 aggregate8).
  const velocitySlots = [];
  for (let i = 0; i < MAX_VELOCITY_SLOTS; i++) {
    const o = 427 + i * 48;
    velocitySlots.push({ keyHash: Buffer.from(d.subarray(o, o + 32)).toString('hex'),
      windowStart: Number(d.readBigInt64LE(o + 32)), aggregate: d.readBigUInt64LE(o + 40).toString() });
  }
  // Quorum fields appended after velocity slots: approvers @619 (5x32),
  // approvers_len @779, quorum @780.
  const approversLen = d[779];
  if (approversLen > MAX_APPROVERS) throw new Error(`vault account approvers_len ${approversLen} > MAX_APPROVERS ${MAX_APPROVERS} (corrupt account data)`);
  const approvers = [];
  for (let i = 0; i < approversLen; i++) approvers.push(pk(619 + i * 32));
  return {
    owner: pk(8), agent: pk(40), mint: pk(72), approvers, quorum: d[780],
    perTxCap: d.readBigUInt64LE(104).toString(), dailyCap: d.readBigUInt64LE(112).toString(),
    windowStart: Number(d.readBigInt64LE(120)), spentInWindow: d.readBigUInt64LE(128).toString(),
    paused: d[136] === 1, policyVersion: d.readBigUInt64LE(137).toString(),
    ticketNonce: d.readBigUInt64LE(145).toString(), allowlist,
    velocityWindowSecs: Number(d.readBigInt64LE(411)),
    velocityThreshold: d.readBigUInt64LE(419).toString(), velocitySlots,
  };
}
export function decodeTicket(d) {
  if (!d || d.length < TICKET_SPACE) throw new Error(`ticket account data too short: ${d?.length ?? 0} < ${TICKET_SPACE} bytes`);
  return {
    vault: new PublicKey(d.subarray(8, 40)).toBase58(),
    nonce: d.readBigUInt64LE(40).toString(), kind: ['payment', 'policy_change', 'quorum_change', 'velocity_change'][d[48]] ?? `unknown(${d[48]})`,
    status: STATUS[d[49]] ?? `unknown(${d[49]})`, amount: d.readBigUInt64LE(50).toString(),
    recipient: new PublicKey(d.subarray(58, 90)).toBase58(),
    mint: new PublicKey(d.subarray(90, 122)).toBase58(),
    purposeHash: Buffer.from(d.subarray(122, 154)).toString('hex'),
    actionHash: Buffer.from(d.subarray(154, 186)).toString('hex'),
    expiry: Number(d.readBigInt64LE(186)), policyVersion: d.readBigUInt64LE(194).toString(),
    // Quorum snapshot appended after bump @226: approvals @227 (5x32),
    // approvals_len @387, quorum_required @388, new_approvers @389,
    // new_approvers_len @549, new_quorum @550.
    approvals: Array.from({ length: Math.min(d[387], MAX_APPROVERS) }, (_, i) =>
      new PublicKey(d.subarray(227 + i * 32, 259 + i * 32)).toBase58()),
    quorumRequired: d[388],
    newApprovers: Array.from({ length: Math.min(d[549], MAX_APPROVERS) }, (_, i) =>
      new PublicKey(d.subarray(389 + i * 32, 421 + i * 32)).toBase58()),
    newQuorum: d[550],
    // Velocity-change payload appended @551: window i64, threshold u64.
    newVelocityWindowSecs: Number(d.readBigInt64LE(551)),
    newVelocityThreshold: d.readBigUInt64LE(559).toString(),
  };
}

export class ThawClient {
  constructor({ rpcUrl = DEVNET_RPC, programId = PROGRAM_ID, vault, mint, agentKeypair, connection = null,
                issuer = null, ownerId = 'owner', agentId = 'agent', mandate = null } = {}) {
    if (!vault || !mint) throw new Error('vault and mint are required');
    this.conn = connection ?? new Connection(rpcUrl, 'confirmed');
    this.programId = new PublicKey(programId);
    this.vault = new PublicKey(vault); this.mint = new PublicKey(mint);
    this.agent = agentKeypair; // Keypair or null for read-only
    this.issuer = issuer; this.ownerId = ownerId; this.agentId = agentId;
    this.mandate = mandate ?? { id: 'mandate-1', owner: ownerId, description: 'Agent spend mandate enforced by thaw-vault (devnet)' };
  }
  static fromEnv(env = process.env) {
    const agentKeypair = env.THAW_AGENT_KEYPAIR
      ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(env.THAW_AGENT_KEYPAIR, 'utf8')))) : null;
    const issuer = env.THAW_ISSUER_PRIVATE_KEY_PEM
      ? { privateKeyPem: readFileSync(env.THAW_ISSUER_PRIVATE_KEY_PEM, 'utf8'), id: env.THAW_ISSUER_ID ?? 'thaw-demo-issuer' } : null;
    return new ThawClient({
      rpcUrl: env.THAW_RPC_URL ?? DEVNET_RPC, programId: env.THAW_PROGRAM_ID ?? PROGRAM_ID,
      vault: env.THAW_VAULT, mint: env.THAW_MINT, agentKeypair, issuer,
      ownerId: env.THAW_OWNER_ID ?? 'owner', agentId: env.THAW_AGENT_ID ?? 'agent',
    });
  }
  ix(name, keys, data) { return new TransactionInstruction({ programId: this.programId, keys, data: Buffer.concat([disc(name), data]) }); }
  vaultToken() { return getAssociatedTokenAddressSync(this.mint, this.vault, true); }
  ticketPda(nonce) { return PublicKey.findProgramAddressSync([Buffer.from('ticket'), this.vault.toBuffer(), u64(nonce)], this.programId)[0]; }
  requireAgent() { if (!this.agent) throw new Error('read-only client: THAW_AGENT_KEYPAIR not configured'); }

  async getPolicy() {
    const info = await this.conn.getAccountInfo(this.vault);
    if (!info) throw new Error(`vault ${this.vault} not found on this cluster`);
    return { vault: this.vault.toBase58(), programId: this.programId.toBase58(), cluster: 'devnet', ...decodeVault(info.data) };
  }
  async ticketStatus(nonce) {
    const pda = this.ticketPda(nonce);
    const info = await this.conn.getAccountInfo(pda);
    if (!info) return { nonce: String(nonce), status: 'not_found', ticket: pda.toBase58() };
    return { ticket: pda.toBase58(), ...decodeTicket(info.data) };
  }
  /** In-cap payment. Throws (program rejects) if over cap / velocity aggregate / not allowlisted / paused — then use proposePayment. */
  async pay({ amount, recipient, purpose = '' }) {
    this.requireAgent();
    const recip = new PublicKey(recipient);
    const recipToken = getAssociatedTokenAddressSync(this.mint, recip, true);
    const tx = new Transaction().add(this.ix('agent_pay',
      [k(this.agent.publicKey, true, false), k(this.vault, false, true), k(this.vaultToken(), false, true), k(recipToken, false, true), k(TOKEN_PROGRAM_ID, false, false)],
      Buffer.concat([u64(amount), createHash('sha256').update(purpose).digest()])));
    const signature = await sendAndConfirmTransaction(this.conn, tx, [this.agent], { commitment: 'confirmed' });
    return { status: 'executed', signature, amount: String(amount), recipient, cluster: 'devnet' };
  }
  /** Freeze an over-cap payment as a hash-bound ticket for human thaw. Returns ticket + action hash. */
  async proposePayment({ amount, recipient, purpose = '', expirySeconds = 3600 }) {
    this.requireAgent();
    const policy = await this.getPolicy();
    const nonce = policy.ticketNonce;
    const expiry = Math.floor(Date.now() / 1000) + expirySeconds;
    const purposeHash = createHash('sha256').update(purpose).digest();
    const tx = new Transaction().add(this.ix('propose_payment',
      [k(this.agent.publicKey, true, true), k(this.vault, false, true), k(this.ticketPda(nonce), false, true), k(SystemProgram.programId, false, false)],
      Buffer.concat([u64(amount), new PublicKey(recipient).toBuffer(), purposeHash, i64(expiry)])));
    const signature = await sendAndConfirmTransaction(this.conn, tx, [this.agent], { commitment: 'confirmed' });
    const ticket = await this.ticketStatus(nonce);
    return { status: 'frozen', signature, purpose, expiry, ...ticket,
             approval: 'Human approvers must thaw this exact ticket (action hash above) outside the agent session, m-of-n quorum. The agent cannot approve itself.' };
  }
  /** Freeze a cap/policy change as a policy ticket (kind 1). Agent may
   *  propose raising its own caps; only the current approver quorum can
   *  thaw it — the I-HITL self-approval path is closed onchain. */
  async proposePolicyChange({ perTxCap, dailyCap, expirySeconds = 3600 }) {
    this.requireAgent();
    const policy = await this.getPolicy();
    const nonce = policy.ticketNonce;
    const expiry = Math.floor(Date.now() / 1000) + expirySeconds;
    const tx = new Transaction().add(this.ix('propose_policy_change',
      [k(this.agent.publicKey, true, true), k(this.vault, false, true), k(this.ticketPda(nonce), false, true), k(SystemProgram.programId, false, false)],
      Buffer.concat([u64(perTxCap), u64(dailyCap), i64(expiry)])));
    const signature = await sendAndConfirmTransaction(this.conn, tx, [this.agent], { commitment: 'confirmed' });
    const ticket = await this.ticketStatus(nonce);
    return { status: 'frozen', signature, expiry, ...ticket,
             approval: 'Cap changes are policy: human approvers must thaw this exact ticket (m-of-n quorum) outside the agent session. The agent cannot raise its own limits.' };
  }
  /** Freeze an approver-set/quorum change (kind 2), thaw-gated by the
   *  CURRENT quorum. The agent cannot lower quorum or add itself. */
  async proposeQuorumChange({ approvers, quorum, expirySeconds = 3600 }) {
    this.requireAgent();
    const policy = await this.getPolicy();
    const nonce = policy.ticketNonce;
    const expiry = Math.floor(Date.now() / 1000) + expirySeconds;
    const vecPk = Buffer.concat([Buffer.from([approvers.length, 0, 0, 0]),
      ...approvers.map((a) => new PublicKey(a).toBuffer())]);
    const tx = new Transaction().add(this.ix('propose_quorum_change',
      [k(this.agent.publicKey, true, true), k(this.vault, false, true), k(this.ticketPda(nonce), false, true), k(SystemProgram.programId, false, false)],
      Buffer.concat([vecPk, Buffer.from([quorum]), i64(expiry)])));
    const signature = await sendAndConfirmTransaction(this.conn, tx, [this.agent], { commitment: 'confirmed' });
    const ticket = await this.ticketStatus(nonce);
    return { status: 'frozen', signature, expiry, ...ticket,
             approval: 'Quorum changes freeze under the CURRENT quorum: human approvers must thaw this exact ticket outside the agent session.' };
  }
  /** Freeze a velocity-parameter change as a policy ticket (kind 3).
   *  Agent may propose; only the current approver quorum can thaw it.
   *  Disable is explicit: windowSecs 0 AND threshold 0. */
  async proposeVelocityChange({ windowSecs, threshold, expirySeconds = 3600 }) {
    this.requireAgent();
    const policy = await this.getPolicy();
    const nonce = policy.ticketNonce;
    const expiry = Math.floor(Date.now() / 1000) + expirySeconds;
    const tx = new Transaction().add(this.ix('propose_velocity_change',
      [k(this.agent.publicKey, true, true), k(this.vault, false, true), k(this.ticketPda(nonce), false, true), k(SystemProgram.programId, false, false)],
      Buffer.concat([i64(windowSecs), u64(threshold), i64(expiry)])));
    const signature = await sendAndConfirmTransaction(this.conn, tx, [this.agent], { commitment: 'confirmed' });
    const ticket = await this.ticketStatus(nonce);
    return { status: 'frozen', signature, expiry, ...ticket,
             approval: 'Velocity params are policy: human approvers must thaw this exact ticket (m-of-n quorum) outside the agent session. Applying never resets velocity aggregates.' };
  }
  /** Apply a quorum-thawed policy/quorum/velocity-change ticket. */
  async applyPolicyChange({ nonce }) {
    this.requireAgent();
    const before = await this.ticketStatus(nonce);
    if (before.status !== 'thawed') throw new Error(`ticket ${nonce} is ${before.status}, not thawed — human quorum approval required first`);
    const tx = new Transaction().add(this.ix('apply_policy_change',
      [k(this.agent.publicKey, true, false), k(this.vault, false, true), k(this.ticketPda(nonce), false, true)], Buffer.alloc(0)));
    const signature = await sendAndConfirmTransaction(this.conn, tx, [this.agent], { commitment: 'confirmed' });
    return { status: 'applied', signature, nonce: String(nonce), cluster: 'devnet',
             explorer: `https://explorer.solana.com/tx/${signature}?cluster=devnet` };
  }
  /** Execute a thawed ticket; issues a Thaw Receipt carrying the real devnet execution tx. */
  async execute({ nonce, recipient, purpose = '', amountDisplay = null }) {
    this.requireAgent();
    const before = await this.ticketStatus(nonce);
    if (before.status !== 'thawed') throw new Error(`ticket ${nonce} is ${before.status}, not thawed — human approval required first`);
    const recipToken = getAssociatedTokenAddressSync(this.mint, new PublicKey(recipient), true);
    const tx = new Transaction().add(this.ix('execute_thawed',
      [k(this.agent.publicKey, true, false), k(this.vault, false, false), k(this.ticketPda(nonce), false, true),
       k(this.vaultToken(), false, true), k(recipToken, false, true), k(TOKEN_PROGRAM_ID, false, false)], Buffer.alloc(0)));
    const signature = await sendAndConfirmTransaction(this.conn, tx, [this.agent], { commitment: 'confirmed' });
    let receipt = null;
    if (this.issuer) {
      const policy = await this.getPolicy();
      receipt = issueReceipt({
        // purpose text only if it hashes to the onchain purposeHash; else
        // null (hash binds, text unrecoverable) — never fabricate it.
        action: { type: 'payment', amount: amountDisplay ?? before.amount, currency: 'demo-USD (devnet)', recipient,
                  purpose: purposeHash(purpose) === before.purposeHash ? purpose : null,
                  merchant: recipient, resource: `ticket:${nonce}` },
        onchain: { vault: this.vault.toBase58(), nonce: before.nonce, mint: this.mint.toBase58(),
                   amountBaseUnits: before.amount, purposeHash: before.purposeHash,
                   expiry: before.expiry, policyVersion: before.policyVersion,
                   ticket: before.ticket, cluster: 'devnet' },
        agent: { id: this.agentId, wallet: this.agent.publicKey.toBase58() },
        mandate: this.mandate,
        policy: { version: before.policyVersion, threshold: policy.perTxCap, currency: 'base-units', triggeredRule: 'over_per_tx_cap' },
        // Approvals are the onchain-recorded distinct approver pubkeys;
        // quorum is the ticket's snapshotted m-of-n, not assumed 1-of-1.
        approvals: (before.approvals?.length ? before.approvals : [this.ownerId]).map((a) =>
          ({ approverId: a, approvedAt: new Date().toISOString(), onchainTicket: before.ticket })),
        quorum: { required: before.quorumRequired || 1, of: policy.approvers?.length || 1 },
        executionTx: signature, // <-- real devnet tx, wired
        issuerPrivateKeyPem: this.issuer.privateKeyPem, issuerId: this.issuer.id,
      });
    }
    return { status: 'executed', signature, nonce: String(nonce), cluster: 'devnet',
             explorer: `https://explorer.solana.com/tx/${signature}?cluster=devnet`, receipt };
  }
  verifyReceipt(receipt, issuerPublicKeyPem, expectedAction = null) {
    return verifyReceipt(receipt, { issuerPublicKeyPem, expectedAction });
  }
}
