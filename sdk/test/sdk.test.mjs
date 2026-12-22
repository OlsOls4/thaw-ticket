import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGate, createAgentClient, createOwnerClient, verifyReceipt, SDK_VERSION } from '../src/index.mjs';

const catalog = [
  { id: 'ping', name: 'API ping', price: '0.50', resource: '/data/ping' },
  { id: 'deep', name: 'Deep dataset', price: '25.00', resource: '/data/deep' },
];

test('sdk: in-cap flows, over-threshold freezes, owner thaw releases, replay rejected', () => {
  assert.equal(SDK_VERSION, '0.1.0');
  const gate = createGate({ threshold: '10.00', merchantId: 'test-merchant', catalog });
  const agent = createAgentClient(gate, { agentId: 'agent-1' });
  const owner = createOwnerClient(gate, { ownerId: 'owner-1' });

  assert.equal(agent.purchase('ping').status, 200);
  const frozen = agent.purchase('deep');
  assert.equal(frozen.status, 402);
  assert.equal(agent.ticketStatus(frozen.challenge.ticketId).status, 'FROZEN');

  // Agent surface has no approve/thaw, and gate rejects self-approval.
  assert.equal(agent.thaw, undefined);
  assert.equal(agent.approve, undefined);
  assert.equal(gate.thaw({ ticketId: frozen.challenge.ticketId, approverId: 'agent-1' }).status, 403);

  const thawed = owner.thaw(frozen.challenge.ticketId);
  assert.equal(thawed.status, 200);
  assert.equal(agent.execute('deep', thawed.receipt).status, 200);
  assert.equal(agent.execute('deep', thawed.receipt).status, 403); // replay
});

test('sdk: portable offline verify binds exact action', () => {
  const gate = createGate({ threshold: '10.00', merchantId: 'm2', catalog });
  const agent = createAgentClient(gate, { agentId: 'a' });
  const owner = createOwnerClient(gate, { ownerId: 'o' });
  const frozen = agent.purchase('deep');
  const { receipt } = owner.thaw(frozen.challenge.ticketId);
  const action = frozen.challenge.action;
  assert.equal(verifyReceipt(receipt, { issuerPublicKeyPem: gate.issuerPublicKeyPem, expectedAction: action, seenNonces: new Set() }).ok, true);
  // Swap amount -> rejected offline, no gate state involved.
  const swapped = { ...action, amount: '80.00' };
  assert.equal(verifyReceipt(receipt, { issuerPublicKeyPem: gate.issuerPublicKeyPem, expectedAction: swapped, seenNonces: new Set() }).ok, false);
});

test('sdk: policy-change freeze — agent cannot raise own limit', () => {
  const gate = createGate({ threshold: '10.00', catalog });
  const agent = createAgentClient(gate, { agentId: 'agent-1' });
  const owner = createOwnerClient(gate, { ownerId: 'owner-1' });
  const p = agent.proposePolicyChange('1000.00');
  assert.equal(p.status, 402);
  assert.equal(agent.policy.threshold, '10.00'); // unchanged while frozen
  assert.equal(gate.thawPolicyChange({ ticketId: p.challenge.ticketId, approverId: 'agent-1' }).status, 403);
  const applied = owner.thawPolicyChange(p.challenge.ticketId);
  assert.equal(applied.status, 200);
  assert.equal(agent.policy.threshold, '1000.00');
});
