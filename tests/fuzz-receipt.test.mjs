// Bounded deterministic fuzz/property pass (council wave 3, gap 5):
// receipt verifier + canonical hash. Fixed seeds; no network.
// Property: NO mutation of a signed receipt payload/signature may verify;
// malformed inputs must return {ok:false}, never throw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueReceipt, verifyReceipt, generateApproverKey, paymentActionHash, base58Encode, base58Decode, demoId } from '../receipt/receipt.mjs';

// mulberry32 PRNG — deterministic across runs/platforms.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, arr) => arr[Math.floor(r() * arr.length)];

function validReceipt() {
  const k = generateApproverKey();
  const receipt = issueReceipt({
    action: { type: 'payment', amount: '25.00', currency: 'demo-USD (devnet)', recipient: demoId('merchant'), purpose: 'dataset', merchant: 'm', resource: '/data/deep' },
    onchain: { vault: demoId('vault'), nonce: '3', mint: demoId('mint'), amountBaseUnits: '25000000', expiry: 1893456000, policyVersion: '2', ticket: demoId('ticket'), cluster: 'devnet' },
    agent: { id: 'agent-1', wallet: demoId('agent') },
    mandate: { id: 'm1', owner: 'owner', description: 'd' },
    policy: { version: '2', threshold: '5000000', currency: 'base-units', triggeredRule: 'over_per_tx_cap' },
    approvals: [{ approverId: 'owner', approvedAt: new Date().toISOString() }],
    quorum: { required: 1, of: 1 }, executionTx: 'sig123',
    issuerPrivateKeyPem: k.privateKeyPem, issuerId: 'fuzz-issuer',
  });
  return { receipt, pub: k.publicKeyPem };
}

function mutate(r, value, depth = 0) {
  // Random single-point mutation somewhere in the structure.
  if (Array.isArray(value)) {
    const c = structuredClone(value);
    if (!c.length || r() < 0.2) return [...c, pick(r, [null, 0, 'x', {}, []])];
    const i = Math.floor(r() * c.length);
    c[i] = mutate(r, c[i], depth + 1);
    return c;
  }
  if (value && typeof value === 'object') {
    const c = structuredClone(value);
    const keys = Object.keys(c);
    const roll = r();
    if (roll < 0.15 && keys.length) { delete c[pick(r, keys)]; return c; }
    if (roll < 0.25) { c['injected_' + Math.floor(r() * 1e6)] = pick(r, [null, 1, 'x', true]); return c; }
    const key = pick(r, keys);
    c[key] = mutate(r, c[key], depth + 1);
    return c;
  }
  if (typeof value === 'string') {
    const roll = r();
    if (roll < 0.3) return value + pick(r, ['x', '0', ' ', '/..']);
    if (roll < 0.5) return value.slice(0, Math.max(0, value.length - 1 - Math.floor(r() * 3)));
    if (roll < 0.65) return pick(r, ['', '0', 'null', 'undefined', '999999999999999999999']);
    if (value.length) {
      const i = Math.floor(r() * value.length);
      return value.slice(0, i) + pick(r, 'abcXYZ019+/=') + value.slice(i + 1);
    }
    return 'x';
  }
  if (typeof value === 'number') return pick(r, [0, -1, value + 1, value - 1, 1e15, NaN, Infinity]);
  if (typeof value === 'boolean') return !value;
  return pick(r, [null, 0, 'x', true]);
}

test('fuzz: 2000 mutated receipts never verify, never throw (seed 1337)', () => {
  const { receipt, pub } = validReceipt();
  assert.equal(verifyReceipt(receipt, { issuerPublicKeyPem: pub }).ok, true);
  const r = rng(1337);
  let checked = 0, identical = 0;
  for (let i = 0; i < 2000; i++) {
    const m = mutate(r, receipt);
    if (JSON.stringify(m) === JSON.stringify(receipt)) { identical++; continue; }
    let v;
    assert.doesNotThrow(() => { v = verifyReceipt(m, { issuerPublicKeyPem: pub }); }, `iteration ${i}`);
    assert.equal(v.ok, false, `mutated receipt verified at iteration ${i}: ${JSON.stringify(m).slice(0, 200)}`);
    checked++;
  }
  assert.ok(checked > 1900, `too many identical mutations skipped: ${identical}`);
});

test('fuzz: malformed inputs return ok:false (seed 42)', () => {
  const { pub } = validReceipt();
  const r = rng(42);
  const junk = [null, undefined, 0, 'receipt', [], {}, { payload: null }, { payload: {}, signature: 1 },
    { payload: { version: 'thaw-receipt/1' }, signature: 'AAAA' },
    { payload: { version: 'thaw-receipt/1', action: null, onchain: 'x', actionHashAlg: 'thaw-payment-v1' }, signature: 'AAAA' }];
  for (let i = 0; i < 200; i++) junk.push(mutate(r, pick(r, junk)));
  for (const j of junk) {
    let v;
    assert.doesNotThrow(() => { v = verifyReceipt(j, { issuerPublicKeyPem: pub }); });
    assert.equal(v.ok, false);
  }
  // Wrong/garbage issuer keys also fail closed.
  const { receipt } = validReceipt();
  for (const key of ['', 'not a pem', demoId('x')]) {
    assert.equal(verifyReceipt(receipt, { issuerPublicKeyPem: key }).ok, false);
  }
});

test('property: paymentActionHash deterministic + field-sensitive (seed 7)', () => {
  const r = rng(7);
  const seen = new Map();
  for (let i = 0; i < 500; i++) {
    const f = {
      vault: demoId('vault' + Math.floor(r() * 5)), nonce: BigInt(Math.floor(r() * 1e6)),
      amountBaseUnits: BigInt(Math.floor(r() * 1e9)), recipient: demoId('recip' + Math.floor(r() * 5)),
      mint: demoId('mint'), purpose: 'p' + Math.floor(r() * 100),
      expiry: 1700000000 + Math.floor(r() * 1e7), policyVersion: BigInt(1 + Math.floor(r() * 5)),
    };
    const h1 = paymentActionHash(f), h2 = paymentActionHash({ ...f });
    assert.equal(h1, h2);
    assert.match(h1, /^[0-9a-f]{64}$/);
    const key = JSON.stringify(f, (k, v) => typeof v === 'bigint' ? String(v) : v);
    if (seen.has(h1)) assert.equal(seen.get(h1), key, 'hash collision across distinct fields');
    seen.set(h1, key);
    // Single-field perturbation must change hash.
    assert.notEqual(paymentActionHash({ ...f, amountBaseUnits: f.amountBaseUnits + 1n }), h1);
    assert.notEqual(paymentActionHash({ ...f, nonce: f.nonce + 1n }), h1);
  }
});

test('property: base58 roundtrip + bounds enforcement (seed 99)', () => {
  const r = rng(99);
  for (let i = 0; i < 300; i++) {
    const len = 1 + Math.floor(r() * 40);
    const buf = Buffer.from(Array.from({ length: len }, () => Math.floor(r() * 256)));
    if (buf.every(b => b === 0)) continue;
    assert.deepEqual(base58Decode(base58Encode(buf)), buf);
  }
  assert.throws(() => base58Decode('0OIl')); // non-alphabet chars
  assert.throws(() => paymentActionHash({ vault: demoId('v'), nonce: -1, amountBaseUnits: 1, recipient: demoId('r'), mint: demoId('m'), purpose: 'x', expiry: 1, policyVersion: 1 }), /u64/);
  assert.throws(() => paymentActionHash({ vault: demoId('v'), nonce: 0, amountBaseUnits: 2n ** 64n, recipient: demoId('r'), mint: demoId('m'), purpose: 'x', expiry: 1, policyVersion: 1 }), /u64/);
  assert.throws(() => paymentActionHash({ vault: 'short', nonce: 0, amountBaseUnits: 1, recipient: demoId('r'), mint: demoId('m'), purpose: 'x', expiry: 1, policyVersion: 1 }), /32-byte/);
});
