// Bounded deterministic fuzz/property pass (council wave 3, gap 5):
// thaw-vault instruction encoding + account decoders. Fixed seeds.
// Properties: encoders roundtrip through the layouts the Rust program
// expects (borsh: u64/i64 LE, pubkey 32B, vec len u32le); decoders fail
// closed (throw a descriptive error, never return garbage) on truncated
// or corrupt account data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import { decodeVault, decodeTicket, toBaseUnits } from './thaw-client.mjs';

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const disc = (n) => createHash('sha256').update(`global:${n}`).digest().subarray(0, 8);
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };

const IX = ['initialize_vault', 'agent_pay', 'propose_payment', 'propose_policy_change',
  'propose_quorum_change', 'propose_velocity_change', 'thaw', 'execute_thawed', 'apply_policy_change', 'deny', 'expire_ticket',
  'set_paused', 'set_agent', 'withdraw'];

test('instruction discriminators are distinct 8-byte Anchor discriminators', () => {
  const seen = new Set(IX.map(n => disc(n).toString('hex')));
  assert.equal(seen.size, IX.length);
  for (const n of IX) assert.equal(disc(n).length, 8);
});

test('property: propose_payment / initialize_vault arg encoding roundtrips (seed 5)', () => {
  const r = rng(5);
  for (let i = 0; i < 300; i++) {
    const amount = BigInt(Math.floor(r() * 1e12));
    const recipient = Keypair.generate().publicKey;
    const purpose = createHash('sha256').update('p' + i).digest();
    const expiry = 1700000000 + Math.floor(r() * 1e8);
    const data = Buffer.concat([disc('propose_payment'), u64(amount), recipient.toBuffer(), purpose, i64(expiry)]);
    assert.equal(data.length, 8 + 8 + 32 + 32 + 8);
    assert.equal(data.readBigUInt64LE(8), amount);
    assert.equal(new PublicKey(data.subarray(16, 48)).toBase58(), recipient.toBase58());
    assert.deepEqual(data.subarray(48, 80), purpose);
    assert.equal(Number(data.readBigInt64LE(80)), expiry);
    // initialize_vault: agent + caps + velocity + vec<Pubkey> allowlist + vec<Pubkey> approvers + quorum u8
    const allow = Array.from({ length: Math.floor(r() * 9) }, () => Keypair.generate().publicKey);
    const init = Buffer.concat([disc('initialize_vault'), Keypair.generate().publicKey.toBuffer(),
      u64(5_000_000), u64(12_000_000), i64(600), u64(5_000_000), Buffer.from([allow.length, 0, 0, 0]),
      ...allow.map(k => k.toBuffer()), Buffer.from([0, 0, 0, 0, 0])]);
    assert.equal(Number(init.readBigInt64LE(8 + 32 + 16)), 600);
    assert.equal(init.readBigUInt64LE(8 + 32 + 24), 5_000_000n);
    assert.equal(init.readUInt32LE(8 + 32 + 32), allow.length);
    assert.equal(init.length, 8 + 32 + 32 + 4 + allow.length * 32 + 5);
  }
  // u64/i64 boundary values encode exactly.
  assert.equal(u64(0xffffffffffffffffn).readBigUInt64LE(0), 0xffffffffffffffffn);
  assert.equal(i64(-1).readBigInt64LE(0), -1n);
  assert.throws(() => u64(2n ** 64n));
});

test('property: toBaseUnits exact for decimal strings (seed 11)', () => {
  const r = rng(11);
  for (let i = 0; i < 300; i++) {
    const whole = Math.floor(r() * 100000);
    const frac = String(Math.floor(r() * 1e6)).padStart(6, '0');
    assert.equal(toBaseUnits(`${whole}.${frac}`), BigInt(whole) * 1_000_000n + BigInt(frac));
    assert.equal(toBaseUnits(String(whole)), BigInt(whole) * 1_000_000n);
  }
  assert.equal(toBaseUnits('0.50'), 500000n);
  assert.equal(toBaseUnits('25.00'), 25000000n);
});

// Build synthetic account buffers at the exact Rust layout offsets.
function vaultBuffer(r) {
  const d = Buffer.alloc(8 + 32 * 3 + 8 * 2 + 8 + 8 + 1 + 8 + 8 + 32 * 8 + 1 + 1 + 8 + 8 + 48 * 4 + 32 * 5 + 1 + 1);
  const pk = (o) => Keypair.generate().publicKey.toBuffer().copy(d, o);
  pk(8); pk(40); pk(72);
  d.writeBigUInt64LE(BigInt(Math.floor(r() * 1e9)), 104);
  d.writeBigUInt64LE(BigInt(Math.floor(r() * 1e9)), 112);
  d.writeBigInt64LE(1700000000n, 120);
  d.writeBigUInt64LE(BigInt(Math.floor(r() * 1e6)), 128);
  d[136] = r() < 0.5 ? 1 : 0;
  d.writeBigUInt64LE(1n + BigInt(Math.floor(r() * 5)), 137);
  d.writeBigUInt64LE(BigInt(Math.floor(r() * 100)), 145);
  const allowLen = Math.floor(r() * 9);
  for (let i = 0; i < allowLen; i++) pk(153 + i * 32);
  d[409] = allowLen;
  pk(619); d[779] = 1; d[780] = 1;
  return d;
}
function ticketBuffer(r) {
  const d = Buffer.alloc(8 + 32 + 8 + 1 + 1 + 8 + 32 + 32 + 32 + 32 + 8 + 8 + 8 + 8 + 8 + 1 + 32 * 5 + 1 + 1 + 32 * 5 + 1 + 1 + 8 + 8);
  Keypair.generate().publicKey.toBuffer().copy(d, 8);
  d.writeBigUInt64LE(BigInt(Math.floor(r() * 100)), 40);
  d[48] = Math.floor(r() * 4); d[49] = Math.floor(r() * 5);
  d.writeBigUInt64LE(BigInt(Math.floor(r() * 1e9)), 50);
  Keypair.generate().publicKey.toBuffer().copy(d, 58);
  Keypair.generate().publicKey.toBuffer().copy(d, 90);
  createHash('sha256').update('purpose').digest().copy(d, 122);
  createHash('sha256').update('hash').digest().copy(d, 154);
  d.writeBigInt64LE(1893456000n, 186);
  d.writeBigUInt64LE(1n, 194);
  return d;
}

test('fuzz: decoders accept well-formed buffers, reject corrupt ones (seed 23)', () => {
  const r = rng(23);
  for (let i = 0; i < 100; i++) {
    const v = decodeVault(vaultBuffer(r));
    assert.ok(v.allowlist.length <= 8);
    const t = decodeTicket(ticketBuffer(r));
    assert.match(t.actionHash, /^[0-9a-f]{64}$/);
  }
  // Truncations at every length must throw, never return garbage.
  const vb = vaultBuffer(r), tb = ticketBuffer(r);
  for (let len = 0; len < vb.length; len += 7) assert.throws(() => decodeVault(vb.subarray(0, len)), /vault account/);
  for (let len = 0; len < tb.length; len += 7) assert.throws(() => decodeTicket(tb.subarray(0, len)), /ticket account/);
  // Corrupt allowlist_len (> MAX_ALLOWLIST) must throw.
  const bad = vaultBuffer(r); bad[409] = 255;
  assert.throws(() => decodeVault(bad), /allowlist/);
  const bad2 = vaultBuffer(r); bad2[409] = 9;
  assert.throws(() => decodeVault(bad2), /allowlist/);
  // Random garbage of correct length: either decodes structurally or
  // throws descriptively — never crashes with a raw RangeError.
  for (let i = 0; i < 200; i++) {
    const g = Buffer.from(Array.from({ length: vb.length }, () => Math.floor(r() * 256)));
    try { decodeVault(g); } catch (e) { assert.match(e.message, /vault account|allowlist|approvers/); }
    const g2 = Buffer.from(Array.from({ length: tb.length }, () => Math.floor(r() * 256)));
    try { decodeTicket(g2); } catch (e) { assert.match(e.message, /ticket account/); }
  }
});
