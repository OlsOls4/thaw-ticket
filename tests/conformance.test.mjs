import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runConformance } from '../conformance/run.mjs';
import { createStack as reference, name as refName } from '../conformance/adapters/reference.mjs';
import { createStack as unbound, name as unboundName } from '../conformance/adapters/broken-unbound-flag.mjs';
import { createStack as noFreeze, name as noFreezeName } from '../conformance/adapters/broken-no-policy-freeze.mjs';

test('conformance: reference adapter passes all 5 levels (18/18)', async () => {
  const r = await runConformance(reference, refName);
  assert.equal(r.summary.total, 18);
  assert.equal(r.summary.pass, true, JSON.stringify(r.levels, null, 2));
  for (const level of ['L1', 'L2', 'L3', 'L4', 'L5']) assert.equal(r.levels[level].pass, true, level);
});

test('conformance: unbound-flag adapter fails exactly L2 (swap) and L4 (replay)', async () => {
  const r = await runConformance(unbound, unboundName);
  assert.equal(r.summary.pass, false);
  assert.equal(r.levels.L1.pass, true);
  assert.equal(r.levels.L2.pass, false);
  assert.equal(r.levels.L3.pass, true);
  assert.equal(r.levels.L4.pass, false);
  assert.equal(r.levels.L5.pass, true); // velocity lives in the shared gate
  const failed = Object.values(r.levels).flatMap(l => l.tests).filter(t => !t.pass).map(t => t.id);
  assert.deepEqual(failed, ['L2.1', 'L2.2', 'L2.3', 'L4.1', 'L4.2']);
});

test('conformance: no-policy-freeze adapter fails exactly L3 (self-raise)', async () => {
  const r = await runConformance(noFreeze, noFreezeName);
  assert.equal(r.summary.pass, false);
  assert.equal(r.levels.L1.pass, true);
  assert.equal(r.levels.L2.pass, true);
  assert.equal(r.levels.L3.pass, false);
  assert.equal(r.levels.L4.pass, true);
  assert.equal(r.levels.L5.pass, true);
  const failed = Object.values(r.levels).flatMap(l => l.tests).filter(t => !t.pass).map(t => t.id);
  assert.deepEqual(failed, ['L3.1', 'L3.2', 'L3.3', 'L3.4']);
});

test('conformance: report is JSON-serialisable with honest scope', async () => {
  const r = await runConformance(reference, refName);
  const round = JSON.parse(JSON.stringify(r));
  assert.equal(round.suite, 'thaw-conformance');
  assert.match(round.scope, /No named third-party product is scored/);
});
