// SDK copy of receipt/receipt.mjs (repo root) — keep in sync.
// Thaw Receipt — portable signed proof that an identifiable human approved
// this exact agent action, under this mandate, before execution.
// Wallet-agnostic: Ed25519 over canonical JSON. No dependencies (node:crypto).
//
// Canonical action hash (unified 21 Dec 2026, council wave 3): ONE
// construction everywhere — the exact binary encoding the thaw-vault
// program hashes onchain (programs/thaw-vault/src/lib.rs
// payment_action_hash):
//   sha256("thaw-payment-v1" || vault(32) || nonce u64le ||
//          amountBaseUnits u64le || recipient(32) || mint(32) ||
//          purposeHash(32) || expiry i64le || policyVersion u64le)
// A receipt issued for a devnet ticket therefore carries
// payload.actionHash === the onchain ticket.action_hash the human thawed.
// Offline/demo flows use the same function with clearly-labelled demo
// identifiers (see merchant/gate.mjs DEMO_* constants) so the encoding
// never diverges between demo and devnet.
//
// Verifier compatibility: receipts issued before unification have no
// payload.actionHashAlg / payload.onchain and used a canonical-JSON hash
// of the action object. verifyReceipt still accepts those via the legacy
// path (actionHashAlg absent or 'legacy-json-v1'); new receipts always
// carry actionHashAlg 'thaw-payment-v1' + payload.onchain. The legacy
// path exists only so already-issued artefacts (e.g.
// integrations/devnet-receipt.json) remain verifiable — do not issue new
// receipts without an onchain context.
import { createHash, generateKeyPairSync, sign, verify, randomUUID } from 'node:crypto';

export const RECEIPT_VERSION = 'thaw-receipt/1';
export const ACTION_HASH_ALG = 'thaw-payment-v1';
export const LEGACY_ACTION_HASH_ALG = 'legacy-json-v1';

export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58Decode(str) {
  if (typeof str !== 'string' || !str) throw new Error('base58: empty input');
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
  return Buffer.from([...Array(leading).fill(0), ...bytes]);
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
/** Deterministic labelled demo identifier (32 bytes -> base58 pubkey shape). */
export function demoId(label) {
  return base58Encode(createHash('sha256').update(`thaw-demo-id:${label}`).digest());
}

const pubkey32 = (v, name) => {
  const b = Buffer.isBuffer(v) || v instanceof Uint8Array ? Buffer.from(v) : base58Decode(v);
  if (b.length !== 32) throw new Error(`${name} must be a 32-byte pubkey (base58), got ${b.length} bytes`);
  return b;
};
const u64le = (v, name) => {
  const n = BigInt(v);
  if (n < 0n || n > 0xffffffffffffffffn) throw new Error(`${name} out of u64 range: ${v}`);
  const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b;
};
const i64le = (v, name) => {
  const n = BigInt(v);
  if (n < -0x8000000000000000n || n > 0x7fffffffffffffffn) throw new Error(`${name} out of i64 range: ${v}`);
  const b = Buffer.alloc(8); b.writeBigInt64LE(n); return b;
};

export function purposeHash(purpose) {
  return createHash('sha256').update(String(purpose ?? '')).digest('hex');
}

/**
 * THE canonical action hash — byte-identical to thaw-vault's onchain
 * payment_action_hash. Fields: {vault, nonce, amountBaseUnits, recipient,
 * mint, purposeHash (hex) | purpose, expiry (unix seconds), policyVersion}.
 * vault/recipient/mint are base58 pubkeys (or 32-byte buffers).
 */
export function paymentActionHash({ vault, nonce, amountBaseUnits, recipient, mint, purposeHash: ph, purpose, expiry, policyVersion }) {
  const purposeBytes = ph ? Buffer.from(ph, 'hex') : Buffer.from(purposeHash(purpose), 'hex');
  if (purposeBytes.length !== 32) throw new Error('purposeHash must be 32 bytes hex');
  return createHash('sha256').update(Buffer.concat([
    Buffer.from('thaw-payment-v1'),
    pubkey32(vault, 'vault'),
    u64le(nonce, 'nonce'),
    u64le(amountBaseUnits, 'amountBaseUnits'),
    pubkey32(recipient, 'recipient'),
    pubkey32(mint, 'mint'),
    purposeBytes,
    i64le(expiry, 'expiry'),
    u64le(policyVersion, 'policyVersion'),
  ])).digest('hex');
}

/** Canonical policy-change hash — mirrors thaw-vault policy_action_hash. */
export function policyActionHash({ vault, nonce, newPerTxCap, newDailyCap, expiry, policyVersion }) {
  return createHash('sha256').update(Buffer.concat([
    Buffer.from('thaw-policy-v1'),
    pubkey32(vault, 'vault'),
    u64le(nonce, 'nonce'),
    u64le(newPerTxCap, 'newPerTxCap'),
    u64le(newDailyCap, 'newDailyCap'),
    i64le(expiry, 'expiry'),
    u64le(policyVersion, 'policyVersion'),
  ])).digest('hex');
}

/** Legacy pre-unification hash (canonical JSON of action). Verify-only. */
export function legacyActionHash(action) {
  const exact = {
    type: action.type, amount: String(action.amount), currency: action.currency,
    recipient: action.recipient, purpose: action.purpose, merchant: action.merchant,
    resource: action.resource ?? null,
  };
  return createHash('sha256').update(canonical(exact)).digest('hex');
}
/** @deprecated Use paymentActionHash with an onchain context. Kept so old
 *  imports keep working; this is the legacy JSON construction. */
export const actionHash = legacyActionHash;

export function generateApproverKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/**
 * Issue a receipt. `approvals` = [{approverId, approvedAt}] collected by the
 * thaw flow; quorum = {required, of}. The issuer key signs the whole payload.
 * `onchain` = {vault, nonce, mint, purposeHash?, expiry, policyVersion,
 * amountBaseUnits, ticket?} — when present (always, for new receipts) the
 * actionHash is the canonical onchain hash; action.recipient must be the
 * recipient pubkey and amountBaseUnits the exact base-unit amount.
 */
export function issueReceipt({ action, agent, mandate, policy, approvals, quorum, executionTx = null, ttlSeconds = 600, now = Date.now(), issuerPrivateKeyPem, issuerId, onchain = null }) {
  if (!approvals?.length) throw new Error('no approvals: a receipt requires at least one human approval');
  if (approvals.length < quorum.required) throw new Error(`quorum not met: ${approvals.length}/${quorum.required}`);
  let hash, alg, onchainPayload = null;
  if (onchain) {
    const ph = onchain.purposeHash ?? purposeHash(action.purpose);
    hash = paymentActionHash({
      vault: onchain.vault, nonce: onchain.nonce, amountBaseUnits: onchain.amountBaseUnits,
      recipient: action.recipient, mint: onchain.mint, purposeHash: ph,
      expiry: onchain.expiry, policyVersion: onchain.policyVersion,
    });
    alg = ACTION_HASH_ALG;
    onchainPayload = {
      vault: String(onchain.vault), nonce: String(onchain.nonce), mint: String(onchain.mint),
      amountBaseUnits: String(onchain.amountBaseUnits), purposeHash: ph,
      expiry: Number(onchain.expiry), policyVersion: String(onchain.policyVersion),
      ticket: onchain.ticket ?? null, cluster: onchain.cluster ?? 'devnet',
    };
  } else {
    hash = legacyActionHash(action);
    alg = LEGACY_ACTION_HASH_ALG;
  }
  const payload = {
    version: RECEIPT_VERSION,
    receiptId: randomUUID(),
    nonce: randomUUID(),
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
    agent: { id: agent.id, wallet: agent.wallet ?? null },
    mandate: { id: mandate.id, owner: mandate.owner, description: mandate.description },
    policy: { version: policy.version, threshold: String(policy.threshold), currency: policy.currency, triggeredRule: policy.triggeredRule },
    action: { ...action, amount: String(action.amount) },
    actionHash: hash,
    actionHashAlg: alg,
    onchain: onchainPayload,
    approvals,
    quorum,
    executionTx, // devnet tx signature once settled, else null
    issuer: issuerId,
  };
  const signature = sign(null, Buffer.from(canonical(payload)), issuerPrivateKeyPem).toString('base64');
  return { payload, signature, alg: 'Ed25519' };
}

/**
 * Open verifier — anyone (merchant, auditor, another wallet) can run this.
 * opts: { issuerPublicKeyPem, expectedAction?, expectedActionHash?, now?,
 *         seenNonces? (Set, mutated on success) }
 * expectedAction may carry `.onchain` (same shape as issueReceipt) for an
 * exact canonical-hash comparison; without it, amount/recipient/purpose
 * fields are compared directly. Returns {ok:true, receiptId, actionHash}
 * or {ok:false, reason}.
 */
export function verifyReceipt(receipt, { issuerPublicKeyPem, expectedAction = null, expectedActionHash = null, now = Date.now(), seenNonces = null } = {}) {
  const fail = reason => ({ ok: false, reason });
  if (!receipt?.payload || !receipt?.signature) return fail('malformed receipt');
  // Strict envelope (fuzz finding, wave 3): fields outside the signed
  // payload must not be silently ignorable — an attacker could otherwise
  // smuggle meaning in unauthenticated keys or a misleading alg label.
  const envelopeKeys = Object.keys(receipt).sort().join(',');
  if (envelopeKeys !== 'alg,payload,signature') return fail('malformed receipt envelope');
  if (receipt.alg !== 'Ed25519') return fail(`unknown signature alg ${receipt.alg}`);
  if (typeof receipt.signature !== 'string' ||
      Buffer.from(receipt.signature, 'base64').toString('base64') !== receipt.signature)
    return fail('non-canonical signature encoding');
  const p = receipt.payload;
  if (p.version !== RECEIPT_VERSION) return fail(`unknown version ${p.version}`);
  let sigOk = false;
  try { sigOk = verify(null, Buffer.from(canonical(p)), issuerPublicKeyPem, Buffer.from(receipt.signature, 'base64')); }
  catch { return fail('signature verification error'); }
  if (!sigOk) return fail('bad signature (tampered or wrong issuer)');
  const alg = p.actionHashAlg ?? LEGACY_ACTION_HASH_ALG;
  if (alg === ACTION_HASH_ALG) {
    if (!p.onchain) return fail('canonical receipt missing onchain context');
    let recomputed;
    try {
      recomputed = paymentActionHash({
        vault: p.onchain.vault, nonce: p.onchain.nonce, amountBaseUnits: p.onchain.amountBaseUnits,
        recipient: p.action.recipient, mint: p.onchain.mint, purposeHash: p.onchain.purposeHash,
        expiry: p.onchain.expiry, policyVersion: p.onchain.policyVersion,
      });
    } catch (e) { return fail(`action hash recomputation failed: ${e.message}`); }
    if (recomputed !== p.actionHash) return fail('action hash mismatch (action was altered)');
    // purpose text is not recoverable from its hash; when present it must
    // match the hash bound onchain, when absent (null) the hash alone binds.
    if (p.action.purpose != null && purposeHash(p.action.purpose) !== p.onchain.purposeHash)
      return fail('purpose does not match purposeHash bound in action hash');
  } else if (alg === LEGACY_ACTION_HASH_ALG) {
    if (legacyActionHash(p.action) !== p.actionHash) return fail('action hash mismatch (action was altered)');
  } else return fail(`unknown actionHashAlg ${alg}`);
  if (expectedActionHash && expectedActionHash !== p.actionHash)
    return fail('receipt does not authorise this action (action hash differs)');
  if (expectedAction) {
    if (expectedAction.onchain) {
      let expectedHash;
      try {
        expectedHash = paymentActionHash({
          vault: expectedAction.onchain.vault, nonce: expectedAction.onchain.nonce,
          amountBaseUnits: expectedAction.onchain.amountBaseUnits, recipient: expectedAction.recipient,
          mint: expectedAction.onchain.mint,
          purposeHash: expectedAction.onchain.purposeHash ?? purposeHash(expectedAction.purpose),
          expiry: expectedAction.onchain.expiry, policyVersion: expectedAction.onchain.policyVersion,
        });
      } catch (e) { return fail(`expected action hash failed: ${e.message}`); }
      if (expectedHash !== p.actionHash)
        return fail('receipt does not authorise this action (amount/recipient/purpose differ)');
    } else if (alg === LEGACY_ACTION_HASH_ALG) {
      if (legacyActionHash(expectedAction) !== p.actionHash)
        return fail('receipt does not authorise this action (amount/recipient/purpose differ)');
    } else {
      // Canonical receipt, field-level expectation: exact fields must match.
      if (String(expectedAction.amount) !== String(p.action.amount) ||
          expectedAction.recipient !== p.action.recipient ||
          (expectedAction.purpose != null && expectedAction.purpose !== p.action.purpose))
        return fail('receipt does not authorise this action (amount/recipient/purpose differ)');
    }
  }
  if (!p.approvals?.length || p.approvals.length < p.quorum.required) return fail('quorum not met');
  const approvers = new Set(p.approvals.map(a => a.approverId));
  if (approvers.size !== p.approvals.length) return fail('duplicate approver in quorum');
  if (approvers.has(p.agent.id)) return fail('agent approved its own action');
  if (now > Date.parse(p.expiresAt)) return fail('receipt expired');
  if (now < Date.parse(p.issuedAt) - 60_000) return fail('receipt issued in the future');
  if (seenNonces) {
    if (seenNonces.has(p.nonce)) return fail('replay: nonce already redeemed');
    seenNonces.add(p.nonce);
  }
  return { ok: true, receiptId: p.receiptId, actionHash: p.actionHash, actionHashAlg: alg };
}
