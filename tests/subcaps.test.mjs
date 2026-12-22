// Delegated sub-caps: parent grants child a narrower envelope; child
// over-envelope freezes under human quorum; parent cannot approve.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGate, createAgentClient, createChildClient, createOwnerClient } from '../sdk/src/index.mjs';

function setup(nowRef = { t: Date.now() }) {
  const gate = createGate({ threshold: '10.00', dailyCap: '25.00', approvers: ['owner', 'alice'], quorum: 2,
    now: () => nowRef.t });
  const parent = createAgentClient(gate, { agentId: 'parent' });
  const child = createChildClient(gate, { childId: 'child', parentId: 'parent' });
  const owner = createOwnerClient(gate, { ownerId: 'owner' });
  const alice = createOwnerClient(gate, { ownerId: 'alice' });
  const grant = parent.grantSubCap('child', { perTxCap: '2.00', dailyCap: '5.00', velocityThreshold: '3.00',
    recipients: ['api.example'], purposes: ['data'], expiresInSeconds: 3600 });
  assert.equal(grant.status, 200);
  return { gate, parent, child, owner, alice, nowRef };
}

test('subcap: grant must be narrower than parent envelope', () => {
  const gate = createGate({ threshold: '10.00', dailyCap: '25.00' });
  const parent = createAgentClient(gate, { agentId: 'parent' });
  assert.equal(parent.grantSubCap('c1', { perTxCap: '20.00', dailyCap: '5.00' }).status, 400);
  assert.equal(parent.grantSubCap('c1', { perTxCap: '2.00', dailyCap: '99.00' }).status, 400);
  assert.equal(parent.grantSubCap('c1', { perTxCap: '2.00', dailyCap: '5.00' }).status, 200);
  assert.equal(parent.grantSubCap('c1', { perTxCap: '1.00', dailyCap: '2.00' }).status, 409);
});

test('subcap: in-envelope child pay executes; velocity + scope + per-tx freeze', () => {
  const { child } = setup();
  assert.equal(child.pay({ amount: '1.50', recipient: 'api.example', purpose: 'data' }).status, 200);
  // velocity: 1.50 + 1.50 = 3.00 ok boundary? aggregate+amount > 3.00 freezes at 1.51
  assert.equal(child.pay({ amount: '1.50', recipient: 'api.example', purpose: 'data' }).status, 200);
  const vel = child.pay({ amount: '0.50', recipient: 'api.example', purpose: 'data' });
  assert.equal(vel.status, 402); assert.equal(vel.challenge.triggeredRule, 'subcap-velocity');
  const scope = child.pay({ amount: '0.50', recipient: 'evil.example', purpose: 'data' });
  assert.equal(scope.status, 402); assert.ok(scope.challenge.rules.includes('subcap-scope'));
  const perTx = child.pay({ amount: '2.50', recipient: 'api.example', purpose: 'data' });
  assert.equal(perTx.status, 402); assert.ok(perTx.challenge.rules.includes('subcap-per-tx'));
});

test('subcap: over-envelope freezes; parent + child cannot approve; quorum thaws; execute + replay', () => {
  const { gate, parent, child, owner, alice } = setup();
  const frozen = child.pay({ amount: '4.00', recipient: 'api.example', purpose: 'data' });
  assert.equal(frozen.status, 402);
  const tid = frozen.challenge.ticketId;
  assert.equal(child.thaw, undefined); assert.equal(parent.thaw, undefined);
  assert.match(gate.thaw({ ticketId: tid, approverId: 'parent' }).error, /parent agent cannot approve/);
  assert.match(gate.thaw({ ticketId: tid, approverId: 'child' }).error, /cannot approve its own/);
  assert.equal(gate.thaw({ ticketId: tid, approverId: 'mallory' }).status, 403);
  const first = owner.thaw(tid);
  assert.equal(first.ticketStatus, 'FROZEN'); assert.equal(first.approvals, 1); assert.equal(first.receipt, null);
  assert.equal(owner.thaw(tid).status, 403); // duplicate approver
  const thawed = alice.thaw(tid);
  assert.equal(thawed.ticketStatus, 'THAWED');
  assert.equal(thawed.receipt.payload.quorum.required, 2);
  assert.equal(thawed.receipt.payload.agent.id, 'child');
  assert.equal(child.execute({ amount: '4.00', recipient: 'api.example', purpose: 'data', receipt: thawed.receipt }).status, 200);
  assert.equal(child.execute({ amount: '4.00', recipient: 'api.example', purpose: 'data', receipt: thawed.receipt }).status, 403);
});

test('subcap: revocation blocks new pays and holds in-flight tickets', () => {
  const { gate, parent, child, owner } = setup();
  const frozen = child.pay({ amount: '4.00', recipient: 'api.example', purpose: 'data' });
  const rev = parent.revokeSubCap('child');
  assert.equal(rev.status, 200); assert.equal(rev.heldTickets, 1);
  assert.equal(gate.ticketStatus(frozen.challenge.ticketId).status, 'REVOKED');
  assert.equal(owner.thaw(frozen.challenge.ticketId).status, 409);
  assert.equal(child.pay({ amount: '0.50', recipient: 'api.example', purpose: 'data' }).status, 403);
});

test('subcap: expiry blocks child pays; parent re-grant after expiry works', () => {
  const nowRef = { t: Date.now() };
  const { parent, child } = setup(nowRef);
  assert.equal(child.pay({ amount: '1.00', recipient: 'api.example', purpose: 'data' }).status, 200);
  nowRef.t += 3601_000;
  assert.match(child.pay({ amount: '1.00', recipient: 'api.example', purpose: 'data' }).error, /expired/);
  assert.equal(parent.grantSubCap('child', { perTxCap: '2.00', dailyCap: '5.00', expiresInSeconds: 3600 }).status, 200);
});

test('subcap: child self-raise and further grant freeze for quorum, apply only at quorum', () => {
  const { gate, child, owner, alice } = setup();
  const raise = child.proposeRaise({ perTxCap: '4.00', dailyCap: '9.00', velocityThreshold: '6.00' });
  assert.equal(raise.status, 402);
  assert.equal(child.subCapStatus().subcap.perTxCap, '2.00'); // unchanged while frozen
  assert.match(gate.thaw({ ticketId: raise.challenge.ticketId, approverId: 'parent' }).error, /parent agent cannot approve/);
  owner.thaw(raise.challenge.ticketId);
  assert.equal(child.subCapStatus().subcap.perTxCap, '2.00'); // 1/2 not applied
  const applied = alice.thaw(raise.challenge.ticketId);
  assert.equal(applied.ticketStatus, 'THAWED');
  assert.equal(child.subCapStatus().subcap.perTxCap, '4.00');

  const deeper = child.grantSubCap('grandchild', { perTxCap: '1.00', dailyCap: '2.00' });
  assert.equal(deeper.status, 402); // child cannot grant further unilaterally
  assert.equal(gate.subCapStatus('grandchild').status, 404);
  owner.thaw(deeper.challenge.ticketId);
  alice.thaw(deeper.challenge.ticketId);
  assert.equal(gate.subCapStatus('grandchild').status, 200);
});
