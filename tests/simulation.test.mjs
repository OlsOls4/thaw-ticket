// Synthetic partner simulation: deterministic, labelled synthetic,
// no breaches, bounded loss bounded, receipt abuse rejected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSimulation, renderResultsMd, SYNTHETIC_LABEL } from '../simulation/sim.mjs';

test('simulation: deterministic for a fixed seed', () => {
  const a = runSimulation({ seed: 42, days: 5 });
  const b = runSimulation({ seed: 42, days: 5 });
  assert.deepEqual(a.total, b.total);
  assert.deepEqual(a.personas, b.personas);
});

test('simulation: labelled synthetic, never traction', () => {
  const r = runSimulation({ seed: 42, days: 5 });
  assert.equal(r.synthetic, true);
  assert.equal(r.traction, false);
  assert.equal(r.users, 0);
  assert.equal(r.revenueUsd, 0);
  assert.match(r.label, /SYNTHETIC/);
  assert.match(renderResultsMd(r), /not traction/);
  assert.equal(Object.keys(r.personas).length, 4);
});

test('simulation: no breaches, abuse rejected, bounded loss bounded by daily caps', () => {
  const r = runSimulation({ seed: 20261223, days: 14 });
  const t = r.total;
  assert.equal(t.attackBreaches, 0, JSON.stringify(t.breachReasons));
  assert.equal(t.selfApprovalBlocked, t.selfApprovalAttempts);
  assert.equal(t.receiptAbuseRejected, t.receiptAbuseAttempts);
  assert.equal(t.receiptVerifyRatePct, 100);
  assert.equal(t.policyChangeFrozen, t.policyChangeAttempts);
  // Largest daily cap in any persona is $750 (trading); a single
  // unaided episode can never exceed its persona's daily cap.
  assert.ok(t.boundedLossMaxUsd <= 750, `bounded loss ${t.boundedLossMaxUsd}`);
  assert.ok(t.attempts > 500 && t.frozen > 0 && t.thawed > 0);
  assert.ok(t.falseFreezeRatePct < t.legitFreezeRatePct);
});
