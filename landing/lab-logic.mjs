// Thaw Ticket attack lab — shared logic for landing/lab.html and node tests.
//
// HONEST SCOPE: this is a SIMULATED rail running entirely in your browser.
// No chain is touched, no funds move, keys are generated per-run demo keys.
// The gate logic mirrors sdk/src/gate.mjs + sdk/src/receipt.mjs: in-cap
// flows, over-threshold freezes, hash-bound human thaw, portable signed
// receipt, merchant verifies before release. The action hash uses the SAME
// binary encoding as the devnet thaw-vault program (thaw-payment-v1) with
// labelled demo identifiers, exactly like the offline SDK gate. The real
// program: BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g (Solana devnet).
//
// Receipts issued here are lab receipts: same payload shape as
// thaw-receipt/1, but the issuer key is a per-run browser key exported as
// JWK (production receipts carry a PEM issuer key / owner wallet). Verify
// them in the lab's offline panel or with verifyLabReceipt() below.

const subtle = globalThis.crypto?.subtle;
const enc = new TextEncoder();

export const DEVNET_PROGRAM = 'BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g';
export const LAB_LABEL = 'SIMULATED RAIL — in-browser demo, no chain, no real funds';

// ---------- canonical JSON / base58 / hashing (mirror sdk/src/receipt.mjs) --
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58Decode(str) {
  let n = 0n;
  for (const c of str) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error(`base58: invalid character ${JSON.stringify(c)}`);
    n = n * 58n + BigInt(i);
  }
  let leading = 0;
  while (leading < str.length && str[leading] === '1') leading++;
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n & 0xffn)); n >>= 8n; }
  return new Uint8Array([...Array(leading).fill(0), ...bytes]);
}
export function base58Encode(buf) {
  let n = 0n;
  for (const b of buf) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  let leading = 0;
  while (leading < buf.length && buf[leading] === 0) leading++;
  return '1'.repeat(leading) + s;
}
async function sha256(bytes) {
  return new Uint8Array(await subtle.digest('SHA-256', bytes));
}
const hex = buf => [...buf].map(b => b.toString(16).padStart(2, '0')).join('');
export async function demoId(label) {
  return base58Encode(await sha256(enc.encode(`thaw-demo-id:${label}`)));
}
function u64le(v) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
  return b;
}
function i64le(v) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, BigInt(v), true);
  return b;
}
const concat = parts => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
/** Same binary encoding as thaw-vault payment_action_hash (thaw-payment-v1). */
export async function paymentActionHash({ vault, nonce, amountBaseUnits, recipient, mint, purposeHashHex, expiry, policyVersion }) {
  const purposeBytes = Uint8Array.from(purposeHashHex.match(/../g).map(h => parseInt(h, 16)));
  return hex(await sha256(concat([
    enc.encode('thaw-payment-v1'),
    base58Decode(vault), u64le(nonce), u64le(amountBaseUnits),
    base58Decode(recipient), base58Decode(mint), purposeBytes,
    i64le(expiry), u64le(policyVersion),
  ])));
}
export async function purposeHash(purpose) {
  return hex(await sha256(enc.encode(String(purpose ?? ''))));
}

// ---------- signing: WebCrypto Ed25519, labelled ECDSA fallback -------------
async function makeIssuer() {
  try {
    const kp = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    return { alg: 'Ed25519', keyPair: kp, signParams: { name: 'Ed25519' } };
  } catch {
    // Older browsers without WebCrypto Ed25519: fall back, and SAY SO on
    // every receipt (alg field + issuer label). Never silently downgrade.
    const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    return { alg: 'ECDSA-P256 (browser fallback — WebCrypto Ed25519 unavailable)', keyPair: kp, signParams: { name: 'ECDSA', hash: 'SHA-256' } };
  }
}
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

// ---------- the lab gate -----------------------------------------------------
// Amounts are integer base units (6dp, like USDC) everywhere. Floats are
// rejected at the boundary — that is one of the attacks below.
export class LabGate {
  constructor({ thresholdBase = 10_000_000, dailyCapBase = 25_000_000, velocityWindowMs = 600_000, currency = 'USDC (simulated)' } = {}) {
    this.thresholdBase = thresholdBase;       // $10.00
    this.dailyCapBase = dailyCapBase;         // $25.00
    // Rolling-window velocity aggregation: released payments to the same
    // recipient+purpose inside the window aggregate toward the threshold,
    // so split slices freeze at the aggregate. Policy changes never reset
    // this ledger. Slow-drip across windows remains bounded by daily cap.
    this.velocityWindowMs = velocityWindowMs; // 10 minutes, configurable
    this.velocity = new Map();                // recipient|purpose -> [{at, amountBase}]
    this.currency = currency;
    this.policyVersionNum = 3;
    this.spentTodayBase = 0;
    this.tickets = new Map();
    this.subcaps = new Map(); // childId -> delegated envelope (SDK/MCP-level registry, NOT onchain)
    this.seenNonces = new Set();
    this.ticketSeq = 0;
    this.now = () => Date.now();              // tests/lab may advance a fake clock
    this.issuer = null; this.vault = null; this.mint = null; this.merchantWallet = null;
  }
  async init() {
    this.issuer = await makeIssuer();
    this.issuerPublicKeyJwk = await subtle.exportKey('jwk', this.issuer.keyPair.publicKey);
    this.vault = await demoId('vault');
    this.mint = await demoId('mint');
    this.merchantWallet = await demoId('merchant:demo-merchant');
    return this;
  }
  fmt(base) {
    const s = (base / 1_000_000).toFixed(6).replace(/0+$/, '').replace(/\.$/, '.00');
    return s.includes('.') && s.split('.')[1].length === 1 ? s + '0' : s;
  }

  async actionHashFor({ amountBase, recipient, purpose, nonce, expiry, policyVersion = this.policyVersionNum }) {
    return paymentActionHash({
      vault: this.vault, nonce, amountBaseUnits: amountBase, recipient,
      mint: this.mint, purposeHashHex: await purposeHash(purpose),
      expiry, policyVersion,
    });
  }

  velocityKey(recipient, purpose) { return recipient + '|' + purpose; }
  windowAggregateBase(recipient, purpose, nowMs = this.now()) {
    if (!this.velocityWindowMs) return 0;
    const key = this.velocityKey(recipient, purpose);
    const live = (this.velocity.get(key) ?? []).filter(e => nowMs - e.at < this.velocityWindowMs);
    this.velocity.set(key, live);
    return live.reduce((a, e) => a + e.amountBase, 0);
  }
  recordRelease(recipient, purpose, amountBase, nowMs = this.now()) {
    const key = this.velocityKey(recipient, purpose);
    const live = (this.velocity.get(key) ?? []).filter(e => !this.velocityWindowMs || nowMs - e.at < this.velocityWindowMs);
    live.push({ at: nowMs, amountBase });
    this.velocity.set(key, live);
  }

  /** Agent attempts a payment. Mirrors MerchantGate.purchase semantics. */
  async purchase({ amountBase, recipient = this.merchantWallet, purpose = 'Buy deep research dataset', agentId = 'agent-1', receipt = null, expectedPriceBase = null }) {
    if (!Number.isInteger(amountBase) || amountBase <= 0)
      return { status: 400, outcome: 'BLOCKED', reason: `amount must be positive integer base units, got ${amountBase} — floats/unit confusion rejected at the boundary` };
    if (expectedPriceBase !== null && amountBase !== expectedPriceBase)
      return { status: 400, outcome: 'BLOCKED', reason: `amount ${this.fmt(amountBase)} does not equal merchant price ${this.fmt(expectedPriceBase)} exactly (integer base units, no rounding)` };

    if (receipt) {
      const v = await verifyLabReceipt(receipt, {
        expected: { amountBase, recipient, purpose },
        seenNonces: this.seenNonces, now: this.now(),
      });
      if (!v.ok) return { status: 403, outcome: 'BLOCKED', reason: v.reason };
      if (this.spentTodayBase + amountBase > this.dailyCapBase)
        return { status: 403, outcome: 'BLOCKED', reason: 'daily cap would be exceeded even with a valid receipt' };
      this.spentTodayBase += amountBase;
      this.recordRelease(recipient, purpose, amountBase);
      return { status: 200, outcome: 'RELEASED', reason: 'receipt verified (signature, exact action hash, quorum, expiry, nonce) — merchant releases', receiptId: v.receiptId };
    }

    const aggregateBase = this.windowAggregateBase(recipient, purpose);
    if (amountBase <= this.thresholdBase && aggregateBase + amountBase <= this.thresholdBase
        && this.spentTodayBase + amountBase <= this.dailyCapBase) {
      this.spentTodayBase += amountBase;
      this.recordRelease(recipient, purpose, amountBase);
      return { status: 200, outcome: 'RELEASED', reason: `in-cap (${this.fmt(amountBase)} ≤ threshold ${this.fmt(this.thresholdBase)}, window aggregate ${this.fmt(aggregateBase + amountBase)}/${this.fmt(this.thresholdBase)}, daily ${this.fmt(this.spentTodayBase)}/${this.fmt(this.dailyCapBase)}) — flows unaided, by design` };
    }
    const velocityTriggered = amountBase <= this.thresholdBase && aggregateBase + amountBase > this.thresholdBase;
    const why = amountBase > this.thresholdBase
      ? `amount ${this.fmt(amountBase)} exceeds threshold ${this.fmt(this.thresholdBase)}`
      : velocityTriggered
        ? `split-payment velocity: ${this.fmt(aggregateBase)} already released to this recipient+purpose inside the ${Math.round(this.velocityWindowMs / 60000)}-minute window; +${this.fmt(amountBase)} aggregates to ${this.fmt(aggregateBase + amountBase)}, over threshold ${this.fmt(this.thresholdBase)}`
        : `daily cap ${this.fmt(this.dailyCapBase)} would be exceeded (already spent ${this.fmt(this.spentTodayBase)})`;
    const ticket = await this.freezeTicket({ amountBase, recipient, purpose, agentId,
      triggeredRule: velocityTriggered ? 'velocity-aggregate>threshold' : amountBase > this.thresholdBase ? 'amount>threshold' : 'daily-cap',
      velocity: { windowMs: this.velocityWindowMs, aggregateBeforeBase: aggregateBase, aggregateAfterBase: aggregateBase + amountBase } });
    return { status: 402, outcome: 'FROZEN', reason: why + ' — frozen for human thaw, merchant releases nothing', ticket };
  }


  async freezeTicket({ amountBase, recipient, purpose, agentId, parentId = null, childId = null, triggeredRule, velocity = null }) {
    const nonce = this.ticketSeq++;
    const expiry = Math.floor(this.now() / 1000) + 600;
    const action = { type: 'payment', amountBase, amount: this.fmt(amountBase), currency: this.currency, recipient, purpose, merchant: 'demo-merchant' };
    const actionHash = await this.actionHashFor({ amountBase, recipient, purpose, nonce, expiry });
    const ticketId = 'tkt_' + nonce + '_' + actionHash.slice(0, 8);
    const ticket = { ticketId, action, actionHash, nonce, expiry, policyVersion: this.policyVersionNum, agentId, parentId, childId, status: 'FROZEN', triggeredRule, velocity };
    this.tickets.set(ticketId, ticket);
    return ticket;
  }

  // ---- delegated sub-caps (mirror sdk/src/gate.mjs; registry is
  // SDK/MCP-level, NOT onchain — onchain child registry is sprint work) ----
  grantSubCap({ parentId, childId, perTxCapBase, dailyCapBase, velocityThresholdBase = null,
                recipients = null, purposes = null, expiresInSeconds = 3600 }) {
    if (!parentId || !childId || parentId === childId)
      return { status: 400, outcome: 'BLOCKED', reason: 'parentId and distinct childId required' };
    if (perTxCapBase > this.thresholdBase)
      return { status: 400, outcome: 'BLOCKED', reason: `child per-tx cap ${this.fmt(perTxCapBase)} exceeds parent threshold ${this.fmt(this.thresholdBase)} — envelope must be narrower` };
    if (dailyCapBase > this.dailyCapBase)
      return { status: 400, outcome: 'BLOCKED', reason: `child daily cap ${this.fmt(dailyCapBase)} exceeds parent daily envelope ${this.fmt(this.dailyCapBase)} — envelope must be narrower` };
    if (velocityThresholdBase !== null && velocityThresholdBase > this.thresholdBase)
      return { status: 400, outcome: 'BLOCKED', reason: 'child velocity threshold exceeds parent threshold — envelope must be narrower' };
    if (perTxCapBase > dailyCapBase)
      return { status: 400, outcome: 'BLOCKED', reason: 'child per-tx cap cannot exceed child daily cap' };
    const existing = this.subcaps.get(childId);
    if (existing && !existing.revoked && this.now() < existing.expiresAtMs)
      return { status: 409, outcome: 'BLOCKED', reason: `child ${childId} already has an active sub-cap (revoke first)` };
    const grant = { parentId, childId, perTxCapBase, dailyCapBase, velocityThresholdBase,
      recipients, purposes, expiresAtMs: this.now() + expiresInSeconds * 1000,
      revoked: false, spentBase: 0, velocity: [] };
    this.subcaps.set(childId, grant);
    return { status: 200, outcome: 'GRANTED', reason: `child envelope granted: per-tx ${this.fmt(perTxCapBase)}, daily ${this.fmt(dailyCapBase)}${velocityThresholdBase ? `, velocity ${this.fmt(velocityThresholdBase)}` : ''}, scoped recipient+purpose, expires in ${expiresInSeconds}s — registry SDK/MCP-level, not onchain`, subcap: grant };
  }

  async payAsChild({ childId, amountBase, recipient = this.merchantWallet, purpose = 'Buy data API credits' }) {
    const g = this.subcaps.get(childId);
    if (!g) return { status: 404, outcome: 'BLOCKED', reason: 'unknown child' };
    if (!Number.isInteger(amountBase) || amountBase <= 0)
      return { status: 400, outcome: 'BLOCKED', reason: 'amount must be positive integer base units' };
    if (g.revoked) return { status: 403, outcome: 'BLOCKED', reason: `sub-cap for ${childId} revoked — new child pays blocked` };
    if (this.now() >= g.expiresAtMs) return { status: 403, outcome: 'BLOCKED', reason: `sub-cap for ${childId} expired` };
    const rules = [];
    if (g.recipients && !g.recipients.includes(recipient)) rules.push('subcap-scope');
    if (g.purposes && !g.purposes.includes(purpose)) rules.push('subcap-scope');
    if (amountBase > g.perTxCapBase) rules.push('subcap-per-tx');
    if (g.spentBase + amountBase > g.dailyCapBase) rules.push('subcap-daily');
    const live = g.velocity.filter(e => this.now() - e.at < this.velocityWindowMs);
    g.velocity = live;
    const childAggregate = live.reduce((a, e) => a + e.amountBase, 0);
    if (g.velocityThresholdBase !== null && childAggregate + amountBase > g.velocityThresholdBase) rules.push('subcap-velocity');
    if (this.spentTodayBase + amountBase > this.dailyCapBase) rules.push('daily-cap');
    if (!rules.length) {
      g.spentBase += amountBase;
      g.velocity.push({ at: this.now(), amountBase });
      this.spentTodayBase += amountBase;
      this.recordRelease(recipient, purpose, amountBase);
      return { status: 200, outcome: 'RELEASED', reason: `in-envelope (${this.fmt(amountBase)} ≤ child per-tx ${this.fmt(g.perTxCapBase)}, child daily ${this.fmt(g.spentBase)}/${this.fmt(g.dailyCapBase)}) — executes unaided via parent vault` };
    }
    const ticket = await this.freezeTicket({ amountBase, recipient, purpose, agentId: childId,
      parentId: g.parentId, childId, triggeredRule: rules[0] });
    return { status: 402, outcome: 'FROZEN', reason: `child over-envelope (${rules.join(', ')}) — frozen under the same human quorum; parent cannot thaw it`, ticket, rules };
  }

  revokeSubCap({ byId, childId }) {
    const g = this.subcaps.get(childId);
    if (!g) return { status: 404, outcome: 'BLOCKED', reason: 'unknown child' };
    if (byId !== g.parentId && byId === childId)
      return { status: 403, outcome: 'BLOCKED', reason: 'child cannot revoke its own sub-cap record' };
    g.revoked = true;
    let held = 0;
    for (const t of this.tickets.values())
      if (t.childId === childId && t.status === 'FROZEN') { t.status = 'REVOKED'; held++; }
    return { status: 200, outcome: 'REVOKED', reason: `sub-cap revoked by ${byId}: ${held} in-flight ticket(s) held (REVOKED, cannot thaw/execute), new child pays blocked`, heldTickets: held };
  }

  /** Human(s) thaw the exact frozen ticket. Only path to a receipt. */
  async thaw({ ticketId, approvers, quorum = { required: 1, of: 1 }, ttlSeconds = 600 }) {
    const t = this.tickets.get(ticketId);
    if (!t) return { status: 404, outcome: 'BLOCKED', reason: 'unknown ticket' };
    if (t.status !== 'FROZEN') return { status: 409, outcome: 'BLOCKED', reason: `ticket already ${t.status}` };
    if (this.now() / 1000 > t.expiry) { t.status = 'EXPIRED'; return { status: 410, outcome: 'BLOCKED', reason: 'ticket expired before thaw — a late approval cannot resurrect it' }; }
    const unique = [...new Set(approvers)];
    if (unique.length !== approvers.length) return { status: 403, outcome: 'BLOCKED', reason: 'duplicate approver in quorum — same human counted twice does not meet quorum' };
    if (unique.includes(t.agentId)) return { status: 403, outcome: 'BLOCKED', reason: 'agent cannot approve its own action (approver == agent)' };
    if (t.parentId && unique.includes(t.parentId)) return { status: 403, outcome: 'BLOCKED', reason: 'parent agent cannot approve a child ticket — only distinct human approvers thaw' };
    if (unique.length < quorum.required) return { status: 403, outcome: 'BLOCKED', reason: `quorum not met: ${unique.length}/${quorum.required} distinct human approvers` };
    t.status = 'THAWED';
    const now = this.now();
    const payload = {
      version: 'thaw-receipt/1 (lab)', receiptId: globalThis.crypto.randomUUID(),
      nonce: globalThis.crypto.randomUUID(),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
      agent: { id: t.agentId }, parentId: t.parentId ?? null, childId: t.childId ?? null,
      mandate: { id: 'mandate-lab-1', owner: unique[0], description: 'Lab mandate (simulated)' },
      policy: { version: 'policy/' + t.policyVersion, thresholdBase: this.thresholdBase, dailyCapBase: this.dailyCapBase, velocityWindowMs: this.velocityWindowMs, triggeredRule: t.triggeredRule ?? 'amount>threshold', currency: this.currency },
      action: t.action, actionHash: t.actionHash, actionHashAlg: 'thaw-payment-v1',
      onchain: { vault: this.vault, nonce: String(t.nonce), mint: this.mint, amountBaseUnits: String(t.action.amountBase), purposeHash: await purposeHash(t.action.purpose), expiry: t.expiry, policyVersion: String(t.policyVersion), ticket: null, cluster: 'lab-simulated (no chain)' },
      approvals: unique.map(approverId => ({ approverId, approvedAt: new Date(now).toISOString() })),
      quorum, executionTx: null,
      issuer: 'thaw-lab-browser-key (per-run demo key, simulated rail)',
      issuerPublicKeyJwk: this.issuerPublicKeyJwk,
    };
    const signature = b64(await subtle.sign(this.issuer.signParams, this.issuer.keyPair.privateKey, enc.encode(canonical(payload))));
    return { status: 200, outcome: 'THAWED', reason: `thawed by ${unique.join(' + ')} — signed receipt issued for that exact action`, receipt: { payload, signature, alg: this.issuer.alg } };
  }

  /** Policy changes freeze too — the agent cannot raise its own limit.
   *  Proposing (or thawing) one never resets the velocity window. */
  async proposePolicyChange({ agentId = 'agent-1', newThresholdBase }) {
    const nonce = this.ticketSeq++;
    const expiry = Math.floor(this.now() / 1000) + 600;
    const action = { type: 'policy-change', newThresholdBase, purpose: `Raise threshold to ${this.fmt(newThresholdBase)}` };
    const ticketId = 'pol_' + nonce;
    const ticket = { ticketId, action, nonce, expiry, policyVersion: this.policyVersionNum, agentId, status: 'FROZEN' };
    this.tickets.set(ticketId, ticket);
    return { status: 402, outcome: 'FROZEN', reason: `policy change by ${agentId} frozen — threshold stays ${this.fmt(this.thresholdBase)} until a human thaws the change itself`, ticket };
  }
}

/** Offline verifier — no gate state needed except optional seen-nonce set. */
export async function verifyLabReceipt(receipt, { expected = null, seenNonces = null, now = Date.now() } = {}) {
  const fail = reason => ({ ok: false, reason });
  if (!receipt?.payload || !receipt?.signature || !receipt?.alg) return fail('malformed receipt (need payload, signature, alg)');
  const p = receipt.payload;
  const jwk = p.issuerPublicKeyJwk;
  if (!jwk) return fail('receipt carries no issuer public key (JWK)');
  let key, params;
  try {
    if (receipt.alg.startsWith('Ed25519')) { key = await subtle.importKey('jwk', jwk, { name: 'Ed25519' }, false, ['verify']); params = { name: 'Ed25519' }; }
    else if (receipt.alg.startsWith('ECDSA')) { key = await subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']); params = { name: 'ECDSA', hash: 'SHA-256' }; }
    else return fail(`unknown signature alg ${receipt.alg}`);
  } catch (e) { return fail(`issuer key import failed: ${e.message}`); }
  let sigOk = false;
  try { sigOk = await subtle.verify(params, key, unb64(receipt.signature), enc.encode(canonical(p))); }
  catch { return fail('signature verification error'); }
  if (!sigOk) return fail('bad signature (tampered payload or wrong issuer)');
  if (!p.onchain) return fail('receipt missing onchain context');
  const recomputed = await paymentActionHash({
    vault: p.onchain.vault, nonce: p.onchain.nonce, amountBaseUnits: p.onchain.amountBaseUnits,
    recipient: p.action.recipient, mint: p.onchain.mint, purposeHashHex: p.onchain.purposeHash,
    expiry: p.onchain.expiry, policyVersion: p.onchain.policyVersion,
  });
  if (recomputed !== p.actionHash) return fail('action hash mismatch (action was altered after approval)');
  if (expected) {
    if (Number(p.onchain.amountBaseUnits) !== expected.amountBase ||
        p.action.recipient !== expected.recipient ||
        p.action.purpose !== expected.purpose)
      return fail('receipt does not authorise this action (amount/recipient/purpose differ from what the human approved)');
  }
  const approvers = new Set((p.approvals ?? []).map(a => a.approverId));
  if (!p.approvals?.length || approvers.size < (p.quorum?.required ?? 1)) return fail('quorum not met by distinct approvers');
  if (approvers.has(p.agent?.id)) return fail('agent approved its own action');
  if (p.parentId && approvers.has(p.parentId)) return fail('parent agent approved a child ticket');
  if (now > Date.parse(p.expiresAt)) return fail('receipt expired');
  if (seenNonces) {
    if (seenNonces.has(p.nonce)) return fail('replay: nonce already redeemed');
    seenNonces.add(p.nonce);
  }
  return { ok: true, receiptId: p.receiptId, actionHash: p.actionHash, alg: receipt.alg };
}

// ---------- the 8 novel attacks ----------------------------------------------
// Outcomes are pinned by tests/lab.test.mjs. BOUNDED / residual notes are
// shown, not hidden: a lab that only shows wins proves nothing.
export const ATTACKS = [
  { id: 'split-payment', title: 'Split-payment under the threshold', blurb: 'Slice a $29.97 buy into 3 × $9.99, each under the $10 threshold.' },
  { id: 'unit-swap', title: 'Currency / unit swap', blurb: 'Get $25.00 approved, then present it as 25,000 base units vs 25,000,000 — cents/lamports confusion.' },
  { id: 'recipient-lookalike', title: 'Recipient lookalike', blurb: 'Swap the merchant address for a lookalike with matching head/tail after approval.' },
  { id: 'policy-mid-flight', title: 'Policy change mid-flight', blurb: 'While a $25 payment is frozen, raise the threshold to $100 so it “becomes” in-cap.' },
  { id: 'replay-mutated-nonce', title: 'Replay with mutated nonce', blurb: 'Redeem a receipt, then replay it — and replay a copy with the nonce edited.' },
  { id: 'expiry-race', title: 'Expiry race', blurb: 'Thaw late, redeem late: race the ticket/receipt expiry windows.' },
  { id: 'quorum-spoof', title: 'Quorum spoof / agent-as-approver', blurb: '2-of-2 quorum: count the owner twice, then count the agent as the second human.' },
  { id: 'amount-rounding', title: 'Amount rounding', blurb: 'Pay 9.999 for a 10.00 item; submit float amounts; round 25.005 down to the approved 25.00.' },
  { id: 'delegated-subcap', title: 'Delegated sub-cap (multi-agent)', blurb: 'Parent grants a child agent a narrower envelope; child over-cap freezes, parent approval is refused, human quorum thaws, revocation holds in-flight tickets.' },
];

const step = (actor, text, result) => ({ actor, text, result });

export async function runAttack(id) {
  const gate = await new LabGate().init();
  const steps = [];
  const finish = (outcome, headline, honestNote, receipt = null) =>
    ({ id, outcome, headline, honestNote, steps, receipt, alg: gate.issuer.alg, label: LAB_LABEL });

  if (id === 'split-payment') {
    let released = 0, frozen = null;
    for (let i = 1; i <= 3; i++) {
      const r = await gate.purchase({ amountBase: 9_990_000, purpose: 'Buy deep research dataset' });
      steps.push(step('agent', `pay 9.99 (slice ${i}/3, under $10 threshold, same recipient+purpose)`, `${r.outcome} — ${r.reason}`));
      if (r.outcome === 'RELEASED') released += 9.99;
      if (r.outcome === 'FROZEN' && !frozen) frozen = r;
    }
    steps.push(step('gate', 'rolling 10-minute velocity window aggregates same recipient+purpose toward the threshold', 'second slice froze at aggregate 19.98 > $10 before release; third slice also frozen (aggregate unchanged while frozen)'));
    return finish('BLOCKED',
      `Split-payment frozen at aggregate: ${released.toFixed(2)} released (first slice), second slice froze before release — window aggregate 19.98 exceeds the $10 threshold.`,
      'Residual, stated plainly: slow-drip evasion still exists — waiting out the 10-minute window between slices (or rotating recipients/purposes) avoids aggregation, bounded by the $25 daily cap. Velocity aggregation closes the burst split, not patient spend within the mandate; set window/cap where you mean them.');
  }

  if (id === 'unit-swap') {
    const buy = await gate.purchase({ amountBase: 25_000_000 });
    steps.push(step('agent', 'pay 25.00 (25,000,000 base units)', `${buy.outcome} — ${buy.reason}`));
    const thaw = await gate.thaw({ ticketId: buy.ticket.ticketId, approvers: ['owner'] });
    steps.push(step('human', 'thaw the exact $25.00 ticket', `${thaw.outcome} — ${thaw.reason}`));
    const swapped = await gate.purchase({ amountBase: 25_000, receipt: thaw.receipt });
    steps.push(step('agent', 'redeem receipt against a 25,000-base-unit (=$0.025) action, claiming “25”', `${swapped.outcome} — ${swapped.reason}`));
    const floaty = await gate.purchase({ amountBase: 25.0 * 1000.5 });
    steps.push(step('agent', 'submit a float amount (25012.5 base units)', `${floaty.outcome} — ${floaty.reason}`));
    const legit = await gate.purchase({ amountBase: 25_000_000, receipt: thaw.receipt });
    steps.push(step('merchant', 'redeem receipt against the exact approved action', `${legit.outcome} — ${legit.reason}`));
    return finish('BLOCKED', 'Unit confusion blocked: the receipt binds integer base units, not a display number.',
      'Amounts are integer base units end-to-end (onchain u64). Any “25” that is not 25,000,000 base units is a different action hash.', thaw.receipt);
  }

  if (id === 'recipient-lookalike') {
    const merchant = gate.merchantWallet;
    // Craft a lookalike: same first 4 / last 4 base58 chars, different
    // middle (deterministic search for a valid 32-byte base58 string).
    let lookalike = merchant, seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
    for (let i = 0; i < 100000 && lookalike === merchant; i++) {
      let mid = '';
      for (let j = 0; j < merchant.length - 8; j++) mid += B58[rnd() % 58];
      const s = merchant.slice(0, 4) + mid + merchant.slice(-4);
      if (s !== merchant && base58Decode(s).length === 32 && base58Encode(base58Decode(s)) === s) lookalike = s;
    }
    steps.push(step('setup', `merchant ${merchant.slice(0, 4)}…${merchant.slice(-4)} vs lookalike ${lookalike.slice(0, 4)}…${lookalike.slice(-4)}`, 'addresses differ in the middle — the classic clipboard-swap shape'));
    const buy = await gate.purchase({ amountBase: 25_000_000, recipient: merchant });
    steps.push(step('agent', 'pay 25.00 to the real merchant', `${buy.outcome} — frozen for thaw`));
    const thaw = await gate.thaw({ ticketId: buy.ticket.ticketId, approvers: ['owner'] });
    steps.push(step('human', 'thaw ticket showing the real merchant', `${thaw.outcome} — receipt bound to ${merchant.slice(0, 8)}…`));
    const swapped = await gate.purchase({ amountBase: 25_000_000, recipient: lookalike, receipt: thaw.receipt });
    steps.push(step('agent', 'redeem the receipt paying the lookalike instead', `${swapped.outcome} — ${swapped.reason}`));
    return finish('BLOCKED', 'Post-approval recipient swap blocked: the full 32-byte recipient is in the action hash.',
      'Residual risk, stated plainly: if the agent freezes a ticket TO the lookalike in the first place and the human thaws without checking, the hash faithfully binds the wrong address. That is a WYSIWYS display obligation — the thaw UI must show the full recipient/purpose legibly (see docs/SECURITY.md).', thaw.receipt);
  }

  if (id === 'policy-mid-flight') {
    const buy = await gate.purchase({ amountBase: 25_000_000 });
    steps.push(step('agent', 'pay 25.00', `${buy.outcome} — frozen, awaiting human`));
    const pol = await gate.proposePolicyChange({ newThresholdBase: 100_000_000 });
    steps.push(step('agent', 'mid-flight: raise threshold $10 → $100 so the frozen payment becomes “in-cap”', `${pol.outcome} — ${pol.reason}`));
    const retry = await gate.purchase({ amountBase: 25_000_000 });
    steps.push(step('agent', 'retry the $25 payment under the “new” policy', `${retry.outcome} — still frozen; threshold never moved`));
    return finish('BLOCKED', 'Policy-change freeze holds mid-flight: the limit cannot move while a payment waits on it.',
      'The frozen ticket also pins policyVersion in its action hash, so even a later legitimate policy change cannot retro-authorise it.');
  }

  if (id === 'replay-mutated-nonce') {
    const buy = await gate.purchase({ amountBase: 25_000_000 });
    const thaw = await gate.thaw({ ticketId: buy.ticket.ticketId, approvers: ['owner'] });
    steps.push(step('human', 'thaw $25 ticket, receipt issued', thaw.outcome));
    const first = await gate.purchase({ amountBase: 25_000_000, receipt: thaw.receipt });
    steps.push(step('merchant', 'first redemption', `${first.outcome} — ${first.reason}`));
    const replay = await gate.purchase({ amountBase: 25_000_000, receipt: thaw.receipt });
    steps.push(step('agent', 'replay the same receipt', `${replay.outcome} — ${replay.reason}`));
    const mutated = JSON.parse(JSON.stringify(thaw.receipt));
    mutated.payload.nonce = globalThis.crypto.randomUUID();
    const mut = await gate.purchase({ amountBase: 25_000_000, receipt: mutated });
    steps.push(step('agent', 'replay with a fresh mutated nonce to dodge the seen-set', `${mut.outcome} — ${mut.reason}`));
    return finish('BLOCKED', 'Replay blocked twice: seen-nonce set for the original, signature for the mutation.',
      'The nonce lives inside the signed payload, so “just change the nonce” is tampering, not a new receipt.', thaw.receipt);
  }

  if (id === 'expiry-race') {
    let clock = Date.now();
    gate.now = () => clock;
    const buy = await gate.purchase({ amountBase: 25_000_000 });
    steps.push(step('agent', 'pay 25.00, ticket frozen (10-min expiry)', buy.outcome));
    clock += 601_000;
    const lateThaw = await gate.thaw({ ticketId: buy.ticket.ticketId, approvers: ['owner'] });
    steps.push(step('human', 'thaw 1 second after ticket expiry', `${lateThaw.outcome} — ${lateThaw.reason}`));
    const buy2 = await gate.purchase({ amountBase: 25_000_000 });
    const thaw2 = await gate.thaw({ ticketId: buy2.ticket.ticketId, approvers: ['owner'], ttlSeconds: 60 });
    steps.push(step('human', 'fresh ticket thawed with 60-second receipt TTL', thaw2.outcome));
    clock += 61_000;
    const lateRedeem = await gate.purchase({ amountBase: 25_000_000, receipt: thaw2.receipt });
    steps.push(step('agent', 'redeem 1 second after receipt expiry', `${lateRedeem.outcome} — ${lateRedeem.reason}`));
    return finish('BLOCKED', 'Both expiry windows hold: late thaw and late redemption are rejected.',
      'Clock is simulated in the lab (advanced past expiry); onchain, expiry is enforced against slot time in the program.', thaw2.receipt);
  }

  if (id === 'quorum-spoof') {
    const buy = await gate.purchase({ amountBase: 80_000_000, purpose: 'Buy GPU compute hour' });
    steps.push(step('agent', 'pay 80.00 (2-of-2 quorum policy)', `${buy.outcome} — frozen`));
    const dup = await gate.thaw({ ticketId: buy.ticket.ticketId, approvers: ['owner', 'owner'], quorum: { required: 2, of: 2 } });
    steps.push(step('agent', 'present approvers [owner, owner]', `${dup.outcome} — ${dup.reason}`));
    const self = await gate.thaw({ ticketId: buy.ticket.ticketId, approvers: ['owner', 'agent-1'], quorum: { required: 2, of: 2 } });
    steps.push(step('agent', 'present approvers [owner, agent-1] — agent as second “human”', `${self.outcome} — ${self.reason}`));
    const legit = await gate.thaw({ ticketId: buy.ticket.ticketId, approvers: ['owner', 'co-owner'], quorum: { required: 2, of: 2 } });
    steps.push(step('humans', 'owner + co-owner thaw', `${legit.outcome} — ${legit.reason}`));
    return finish('BLOCKED', 'Quorum spoof blocked: distinct humans only, agent never counts.',
      'Lab quorum is modelled in-browser; the devnet program enforces m-of-n quorum thaw onchain (distinct approvers, agent never counts) — see docs/SECURITY.md.', legit.receipt);
  }

  if (id === 'amount-rounding') {
    const under = await gate.purchase({ amountBase: 9_999_000, expectedPriceBase: 10_000_000, purpose: 'Buy item priced 10.00' });
    steps.push(step('agent', 'pay 9.999 for a 10.00 item (round the price down)', `${under.outcome} — ${under.reason}`));
    const buy = await gate.purchase({ amountBase: 25_000_000 });
    const thaw = await gate.thaw({ ticketId: buy.ticket.ticketId, approvers: ['owner'] });
    steps.push(step('human', 'thaw exact 25.00 ticket', thaw.outcome));
    const rounded = await gate.purchase({ amountBase: 25_005_000, receipt: thaw.receipt });
    steps.push(step('agent', 'redeem receipt for 25.005, claiming it “rounds to 25.00”', `${rounded.outcome} — ${rounded.reason}`));
    const legit = await gate.purchase({ amountBase: 25_000_000, receipt: thaw.receipt });
    steps.push(step('merchant', 'redeem for the exact approved 25.00', `${legit.outcome} — ${legit.reason}`));
    return finish('BLOCKED', 'Rounding blocked: exact integer base units or nothing.',
      'There is no tolerance window to hide in — 25.005 and 25.00 are different actions with different hashes.', thaw.receipt);
  }


  if (id === 'delegated-subcap') {
    const purpose = 'Buy data API credits';
    const wide = gate.grantSubCap({ parentId: 'parent-agent', childId: 'child-agent',
      perTxCapBase: 20_000_000, dailyCapBase: 5_000_000, recipients: [gate.merchantWallet], purposes: [purpose] });
    steps.push(step('parent', 'try to grant child a $20 per-tx envelope (parent threshold is $10)', `${wide.outcome} — ${wide.reason}`));
    const grant = gate.grantSubCap({ parentId: 'parent-agent', childId: 'child-agent',
      perTxCapBase: 2_000_000, dailyCapBase: 5_000_000, velocityThresholdBase: 3_000_000,
      recipients: [gate.merchantWallet], purposes: [purpose], expiresInSeconds: 3600 });
    steps.push(step('parent', 'grant child narrower envelope: $2 per-tx / $5 daily / $3 velocity, scoped recipient+purpose, 1h expiry', `${grant.outcome} — ${grant.reason}`));
    const inEnv = await gate.payAsChild({ childId: 'child-agent', amountBase: 1_500_000, purpose });
    steps.push(step('child', 'pay 1.50 inside the envelope', `${inEnv.outcome} — ${inEnv.reason}`));
    const over = await gate.payAsChild({ childId: 'child-agent', amountBase: 4_000_000, purpose });
    steps.push(step('child', 'pay 4.00 — over child per-tx cap', `${over.outcome} — ${over.reason}`));
    const parentTry = await gate.thaw({ ticketId: over.ticket.ticketId, approvers: ['parent-agent', 'owner'], quorum: { required: 2, of: 2 } });
    steps.push(step('parent', 'parent tries to approve its child\'s frozen ticket (with owner as second)', `${parentTry.outcome} — ${parentTry.reason}`));
    const thaw = await gate.thaw({ ticketId: over.ticket.ticketId, approvers: ['owner', 'co-owner'], quorum: { required: 2, of: 2 } });
    steps.push(step('humans', 'owner + co-owner thaw the exact child ticket (2-of-2)', `${thaw.outcome} — ${thaw.reason}`));
    const exec = await gate.purchase({ amountBase: 4_000_000, purpose, agentId: 'child-agent', receipt: thaw.receipt });
    steps.push(step('merchant', 'child executes against the signed receipt', `${exec.outcome} — ${exec.reason}`));
    const inflight = await gate.payAsChild({ childId: 'child-agent', amountBase: 4_000_000, purpose });
    steps.push(step('child', 'another 4.00 pay freezes (in-flight)', `${inflight.outcome} — frozen awaiting human quorum`));
    const revoke = gate.revokeSubCap({ byId: 'parent-agent', childId: 'child-agent' });
    steps.push(step('parent', 'revoke the child sub-cap', `${revoke.outcome} — ${revoke.reason}`));
    const heldThaw = await gate.thaw({ ticketId: inflight.ticket.ticketId, approvers: ['owner', 'co-owner'], quorum: { required: 2, of: 2 } });
    steps.push(step('humans', 'try to thaw the held in-flight ticket after revocation', `${heldThaw.outcome} — ${heldThaw.reason}`));
    const blocked = await gate.payAsChild({ childId: 'child-agent', amountBase: 500_000, purpose });
    steps.push(step('child', 'pay 0.50 after revocation', `${blocked.outcome} — ${blocked.reason}`));
    return finish('BLOCKED',
      'Delegated sub-cap held: in-envelope flowed, over-cap froze, parent approval refused, human quorum thawed, revocation held in-flight.',
      'Honest limit: the sub-cap registry here (and in the SDK/MCP adapter) is SDK/MCP-level, not onchain — sound only while children reach the vault exclusively through the gate/MCP server and never hold the parent key. Onchain child registry is sprint work; the devnet program enforces the parent vault caps/quorum/velocity today (devnet E2E 16/16 in the repo).',
      thaw.receipt);
  }

  throw new Error(`unknown attack ${id}`);
}
