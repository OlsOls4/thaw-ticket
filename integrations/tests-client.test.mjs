import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeVault, decodeTicket, toBaseUnits } from './thaw-client.mjs';
import { Keypair } from '@solana/web3.js';

test('toBaseUnits', () => {
  assert.equal(toBaseUnits('3.5'), 3_500_000n);
  assert.equal(toBaseUnits('25'), 25_000_000n);
  assert.equal(toBaseUnits('0.000001'), 1n);
});
test('decodeVault/decodeTicket layouts', () => {
  const owner = Keypair.generate().publicKey, agent = Keypair.generate().publicKey, mint = Keypair.generate().publicKey;
  const d = Buffer.alloc(781);
  d.writeBigInt64LE(600n, 411); d.writeBigUInt64LE(5_000_000n, 419);
  owner.toBuffer().copy(d, 8); agent.toBuffer().copy(d, 40); mint.toBuffer().copy(d, 72);
  d.writeBigUInt64LE(5_000_000n, 104); d.writeBigUInt64LE(12_000_000n, 112);
  d.writeBigUInt64LE(2n, 137); d.writeBigUInt64LE(4n, 145);
  owner.toBuffer().copy(d, 153); d[409] = 1;
  const v = decodeVault(d);
  assert.equal(v.owner, owner.toBase58()); assert.equal(v.perTxCap, '5000000');
  assert.equal(v.policyVersion, '2'); assert.deepEqual(v.allowlist, [owner.toBase58()]);
  assert.equal(v.velocityWindowSecs, 600); assert.equal(v.velocityThreshold, '5000000');
  assert.equal(v.velocitySlots.length, 4);
  owner.toBuffer().copy(d, 619); agent.toBuffer().copy(d, 651); d[779] = 2; d[780] = 2;
  const v2 = decodeVault(d);
  assert.deepEqual(v2.approvers, [owner.toBase58(), agent.toBase58()]); assert.equal(v2.quorum, 2);
  const t = Buffer.alloc(551);
  t.writeBigUInt64LE(0n, 40); t[48] = 0; t[49] = 2; t.writeBigUInt64LE(50_000_000n, 50);
  owner.toBuffer().copy(t, 58);
  const tk = decodeTicket(t);
  assert.equal(tk.status, 'executed'); assert.equal(tk.amount, '50000000'); assert.equal(tk.recipient, owner.toBase58());
  owner.toBuffer().copy(t, 227); t[387] = 1; t[388] = 2;
  const tk2 = decodeTicket(t);
  assert.deepEqual(tk2.approvals, [owner.toBase58()]); assert.equal(tk2.quorumRequired, 2);
});
