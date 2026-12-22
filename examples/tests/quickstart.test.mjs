import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runOffline } from '../quickstart-10min/run.mjs';

const quiet = () => {};

test('quickstart-10min offline: MCP + sub-caps arc, parent cannot approve', async () => {
  const r = await runOffline(quiet);
  // Agent arc: in-cap executes, over-cap freezes, no self-approval.
  assert.equal(r.inCap.status, 'executed');
  assert.equal(r.ticket.status, 'frozen');
  assert.match(r.preThawError, /not thawed/);
  assert.equal(r.thawed.status, 'thawed');
  assert.equal(r.executed.status, 'executed');
  assert.equal(r.verdict.ok, true);
  assert.equal(r.executed.receipt.payload.actionHash, r.ticket.actionHash);
  // Sub-caps: wider grant refused, narrower granted, registry labelled.
  assert.match(r.wideGrantError, /narrower/);
  assert.equal(r.grant.status, 'granted');
  assert.match(r.grant.subcap.registry, /mcp-local/);
  assert.equal(r.childIn.status, 'executed');
  assert.equal(r.childFrozen.status, 'frozen');
  assert.equal(r.childFrozen.triggeredRule, 'subcap-per-tx');
  assert.match(r.childPreThawError, /not thawed/);
  assert.equal(r.childExecuted.status, 'executed');
  assert.equal(r.childVerdict.ok, true);
  // Revocation holds in-flight tickets.
  assert.equal(r.revoked.status, 'revoked');
  assert.equal(r.revoked.heldTickets, 1);
  assert.match(r.heldError, /SubCapRevoked/);
  assert.ok(r.elapsedMs < 60_000, 'offline quickstart must stay well under 10 minutes');
});
