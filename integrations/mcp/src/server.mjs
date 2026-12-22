#!/usr/bin/env node
// Thaw Ticket MCP server (stdio, JSON-RPC 2.0, zero MCP-SDK dependency).
// Agent-side tools only: pay in-cap, propose (freeze) over-cap / velocity /
// policy / quorum / velocity-param changes, check ticket, execute/apply
// after human thaw, read policy, verify receipt.
// There is deliberately NO approve/thaw tool: approval happens outside the
// agent's session, by human approvers (see owner.mjs, a separate CLI that
// must never share the agent's environment) — that is the product.
// Config (env): THAW_DEMO=1 for labelled in-memory demo; otherwise
// THAW_VAULT, THAW_MINT, THAW_AGENT_KEYPAIR (path), optional THAW_RPC_URL
// (default devnet), THAW_PROGRAM_ID, THAW_ISSUER_PRIVATE_KEY_PEM (path,
// receipt signing), THAW_ISSUER_PUBLIC_KEY_PEM (path, receipt verify).
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { ThawClient, toBaseUnits } from '../../thaw-client.mjs';
import { DemoBackend } from './demo-backend.mjs';
import { SubCapBackend } from './subcaps.mjs';

// Delegated sub-caps registry wraps either backend. THAW_ROLE=child +
// THAW_CHILD_ID pins this session to one child (grant attempts freeze,
// child pay is forced to that child). Registry is MCP-local, not
// onchain (sprint work) — children must never hold the parent key.
const rawBackend = process.env.THAW_DEMO === '1' ? new DemoBackend() : ThawClient.fromEnv();
const backend = new SubCapBackend(rawBackend, {
  parentId: process.env.THAW_PARENT_ID ?? 'parent-agent',
  stateFile: process.env.THAW_SUBCAPS_FILE || null,
});
const role = process.env.THAW_ROLE ?? 'parent';
const sessionChildId = process.env.THAW_CHILD_ID ?? null;
const actorId = role === 'child' ? sessionChildId : backend.parentId;
const amount = (a) => a.amountBaseUnits ?? String(toBaseUnits(a.amount, a.decimals ?? 6));
const issuerPublicKeyPem = process.env.THAW_ISSUER_PUBLIC_KEY_PEM
  ? readFileSync(process.env.THAW_ISSUER_PUBLIC_KEY_PEM, 'utf8') : undefined;

export const TOOLS = [
  { name: 'thaw_policy', description: 'Read the vault policy: per-tx/daily caps, velocity window/threshold, approvers/quorum, spent, paused, allowlist, policy version (base units). Devnet.',
    inputSchema: { type: 'object', properties: {} },
    run: () => backend.getPolicy() },
  { name: 'thaw_pay', description: 'Pay in-cap from the agent vault (devnet). Rejected onchain if over per-tx/daily cap, velocity aggregate for this recipient+purpose, non-allowlisted or paused — then use thaw_propose_payment. Amount in token units (e.g. "3.5") or amountBaseUnits. Always pass purpose: it keys velocity aggregation.',
    inputSchema: { type: 'object', required: ['recipient'], properties: {
      amount: { type: 'string' }, amountBaseUnits: { type: 'string' }, decimals: { type: 'number' },
      recipient: { type: 'string', description: 'recipient wallet pubkey (base58)' },
      purpose: { type: 'string', description: 'what this buys; keys velocity aggregation' } } },
    run: (a) => backend.pay({ amount: amount(a), recipient: a.recipient, purpose: a.purpose ?? '' }) },
  { name: 'thaw_propose_payment', description: 'Freeze an over-cap payment as a hash-bound ticket for human approval. Returns nonce + action hash. Human approvers must thaw that exact ticket (m-of-n quorum) outside this session; the agent cannot approve itself.',
    inputSchema: { type: 'object', required: ['recipient'], properties: {
      amount: { type: 'string' }, amountBaseUnits: { type: 'string' }, decimals: { type: 'number' },
      recipient: { type: 'string' }, purpose: { type: 'string' }, expirySeconds: { type: 'number' } } },
    run: (a) => backend.proposePayment({ amount: amount(a), recipient: a.recipient, purpose: a.purpose ?? '', expirySeconds: a.expirySeconds ?? 3600 }) },
  { name: 'thaw_propose_policy_change', description: 'Freeze a cap change (new per-tx/daily caps, base units) as a policy ticket. Raising your own limits always freezes for human quorum thaw; it never takes effect from this session.',
    inputSchema: { type: 'object', required: ['perTxCap', 'dailyCap'], properties: {
      perTxCap: { type: 'string' }, dailyCap: { type: 'string' }, expirySeconds: { type: 'number' } } },
    run: (a) => backend.proposePolicyChange({ perTxCap: a.perTxCap, dailyCap: a.dailyCap, expirySeconds: a.expirySeconds ?? 3600 }) },
  { name: 'thaw_propose_quorum_change', description: 'Freeze an approver-set/quorum change. Thaw-gated by the CURRENT quorum; the agent cannot lower quorum or add itself as approver.',
    inputSchema: { type: 'object', required: ['approvers', 'quorum'], properties: {
      approvers: { type: 'array', items: { type: 'string' } }, quorum: { type: 'number' }, expirySeconds: { type: 'number' } } },
    run: (a) => backend.proposeQuorumChange({ approvers: a.approvers, quorum: a.quorum, expirySeconds: a.expirySeconds ?? 3600 }) },
  { name: 'thaw_propose_velocity_change', description: 'Freeze a velocity window/threshold change (disable only as windowSecs 0 AND threshold 0). Thaw-gated by current quorum; applying never resets live aggregates.',
    inputSchema: { type: 'object', required: ['windowSecs', 'threshold'], properties: {
      windowSecs: { type: 'number' }, threshold: { type: 'string' }, expirySeconds: { type: 'number' } } },
    run: (a) => backend.proposeVelocityChange({ windowSecs: a.windowSecs, threshold: a.threshold, expirySeconds: a.expirySeconds ?? 3600 }) },
  { name: 'thaw_ticket_status', description: 'Check a frozen ticket: kind, frozen | thawed | executed | denied | expired, approvals so far vs quorum required, exact amount/recipient/action hash.',
    inputSchema: { type: 'object', required: ['nonce'], properties: { nonce: { type: ['string', 'number'] } } },
    run: (a) => backend.ticketStatus(a.nonce) },
  { name: 'thaw_execute', description: 'Execute a payment ticket humans have thawed to quorum. Fails unless status is thawed and recipient matches the approved ticket exactly. Returns devnet tx + signed Thaw Receipt carrying executionTx (when issuer key configured).',
    inputSchema: { type: 'object', required: ['nonce', 'recipient'], properties: {
      nonce: { type: ['string', 'number'] }, recipient: { type: 'string' }, purpose: { type: 'string' } } },
    run: (a) => backend.execute({ nonce: a.nonce, recipient: a.recipient, purpose: a.purpose ?? '' }) },
  { name: 'thaw_apply_policy_change', description: 'Apply a policy/quorum/velocity ticket humans have thawed to quorum. Fails unless status is thawed.',
    inputSchema: { type: 'object', required: ['nonce'], properties: { nonce: { type: ['string', 'number'] } } },
    run: (a) => backend.applyPolicyChange({ nonce: a.nonce }) },
  { name: 'thaw_verify_receipt', description: 'Verify a Thaw Receipt offline (signature, exact-action hash, quorum, agent!=approver, expiry). For merchants/auditors.',
    inputSchema: { type: 'object', required: ['receipt'], properties: {
      receipt: { type: 'object' }, issuerPublicKeyPem: { type: 'string' }, expectedAction: { type: 'object' } } },
    run: (a) => backend.verifyReceipt(a.receipt, a.issuerPublicKeyPem ?? issuerPublicKeyPem, a.expectedAction ?? null) },
  { name: 'thaw_grant_subcap', description: 'Parent agent grants a child agent a narrower envelope (per-tx/daily/velocity caps in base units, recipient+purpose scope, expiry). Caps must be a subset of the parent mandate. A child session calling this only freezes a ticket for human approval. Registry is MCP-local, not onchain.',
    inputSchema: { type: 'object', required: ['childId', 'perTxCap', 'dailyCap'], properties: {
      childId: { type: 'string' }, perTxCap: { type: 'string' }, dailyCap: { type: 'string' },
      velocityThreshold: { type: 'string' }, velocityWindowSecs: { type: 'number' },
      recipients: { type: 'array', items: { type: 'string' } },
      purposes: { type: 'array', items: { type: 'string' } }, expiresInSeconds: { type: 'number' } } },
    run: (a) => backend.grantSubCap({ actorId, ...a }) },
  { name: 'thaw_child_pay', description: 'Child agent pays inside its delegated sub-cap envelope (settles via parent vault; child never holds parent key). Over-envelope/scope/velocity freezes a hash-bound ticket for human quorum thaw — parent cannot approve it. Amount in token units or amountBaseUnits.',
    inputSchema: { type: 'object', required: ['recipient'], properties: {
      childId: { type: 'string' }, amount: { type: 'string' }, amountBaseUnits: { type: 'string' },
      decimals: { type: 'number' }, recipient: { type: 'string' }, purpose: { type: 'string' } } },
    run: (a) => backend.payAsChild({ childId: role === 'child' ? sessionChildId : a.childId,
      amount: amount(a), recipient: a.recipient, purpose: a.purpose ?? '' }) },
  { name: 'thaw_child_execute', description: 'Execute a child ticket humans have thawed to quorum. Rejected if sub-cap was revoked/expired or ticket belongs to another child.',
    inputSchema: { type: 'object', required: ['nonce', 'recipient'], properties: {
      childId: { type: 'string' }, nonce: { type: ['string', 'number'] },
      recipient: { type: 'string' }, purpose: { type: 'string' } } },
    run: (a) => backend.executeAsChild({ childId: role === 'child' ? sessionChildId : a.childId,
      nonce: a.nonce, recipient: a.recipient, purpose: a.purpose ?? '' }) },
  { name: 'thaw_revoke_subcap', description: 'Parent/human revokes a child sub-cap: blocks new child pays and holds in-flight frozen child tickets.',
    inputSchema: { type: 'object', required: ['childId'], properties: { childId: { type: 'string' } } },
    run: (a) => { if (role === 'child') throw new Error('child session cannot revoke sub-caps');
      return backend.revokeSubCap({ byId: actorId, childId: a.childId }); } },
  { name: 'thaw_propose_subcap_raise', description: 'Child proposes raising its own sub-cap. Always freezes for human approval; current envelope still applies.',
    inputSchema: { type: 'object', required: ['perTxCap', 'dailyCap'], properties: {
      childId: { type: 'string' }, perTxCap: { type: 'string' }, dailyCap: { type: 'string' },
      velocityThreshold: { type: 'string' } } },
    run: (a) => backend.proposeSubCapRaise({ childId: role === 'child' ? sessionChildId : a.childId, ...a }) },
  { name: 'thaw_subcap_status', description: 'Read a child sub-cap envelope, spent today, expiry/revoked state.',
    inputSchema: { type: 'object', required: ['childId'], properties: { childId: { type: 'string' } } },
    run: (a) => backend.subCapStatus(role === 'child' ? sessionChildId : a.childId) },
];

export async function handle(msg) {
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  const error = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  try {
    switch (msg.method) {
      case 'initialize':
        return reply({ protocolVersion: msg.params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'thaw-ticket-mcp', version: '0.3.0' },
          instructions: 'Agents can spend in-cap; over-cap, velocity-aggregate, policy changes and over-envelope child payments freeze for human quorum thaw. Parent can grant/revoke child sub-caps but cannot approve child tickets. There is no approve tool by design.' });
      case 'notifications/initialized': case 'notifications/cancelled': return null;
      case 'ping': return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case 'tools/call': {
        const tool = TOOLS.find((t) => t.name === msg.params?.name);
        if (!tool) return error(-32602, `unknown tool ${msg.params?.name}`);
        try {
          const out = await tool.run(msg.params?.arguments ?? {});
          return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: out });
        } catch (e) {
          return reply({ isError: true, content: [{ type: 'text', text: String(e.message ?? e).slice(0, 800) }] });
        }
      }
      default: return msg.id === undefined ? null : error(-32601, `method not found: ${msg.method}`);
    }
  } catch (e) { return error(-32603, String(e.message ?? e)); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rl = createInterface({ input: process.stdin });
  // Serialize: sub-cap grant -> child pay must not race out of order.
  let queue = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { return; }
    queue = queue.then(async () => {
      const res = await handle(msg);
      if (res) process.stdout.write(JSON.stringify(res) + '\n');
    });
  });
}
