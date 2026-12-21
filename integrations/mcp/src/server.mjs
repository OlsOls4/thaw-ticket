#!/usr/bin/env node
// Thaw Ticket MCP server (stdio, JSON-RPC 2.0, zero MCP-SDK dependency).
// Agent-side tools only: pay in-cap, propose (freeze) over-cap, check ticket,
// execute after human thaw, read policy, verify receipt.
// There is deliberately NO approve/thaw tool: approval happens outside the
// agent's session, by the human owner — that is the product.
// Config (env): THAW_DEMO=1 for labelled in-memory demo; otherwise
// THAW_VAULT, THAW_MINT, THAW_AGENT_KEYPAIR (path), optional THAW_RPC_URL
// (default devnet), THAW_PROGRAM_ID, THAW_ISSUER_PRIVATE_KEY_PEM (path).
import { createInterface } from 'node:readline';
import { ThawClient, toBaseUnits } from '../../thaw-client.mjs';
import { DemoBackend } from './demo-backend.mjs';

const backend = process.env.THAW_DEMO === '1' ? new DemoBackend() : ThawClient.fromEnv();
const amount = (a) => a.amountBaseUnits ?? String(toBaseUnits(a.amount, a.decimals ?? 6));

export const TOOLS = [
  { name: 'thaw_policy', description: 'Read the vault policy: per-tx/daily caps (base units), spent, paused, allowlist, policy version. Devnet.',
    inputSchema: { type: 'object', properties: {} },
    run: () => backend.getPolicy() },
  { name: 'thaw_pay', description: 'Pay in-cap from the agent vault (devnet). Rejected onchain if over cap, non-allowlisted or paused — then use thaw_propose_payment. Amount in token units (e.g. "3.5") or amountBaseUnits.',
    inputSchema: { type: 'object', required: ['recipient'], properties: {
      amount: { type: 'string' }, amountBaseUnits: { type: 'string' }, decimals: { type: 'number' },
      recipient: { type: 'string', description: 'recipient wallet pubkey (base58)' } } },
    run: (a) => backend.pay({ amount: amount(a), recipient: a.recipient }) },
  { name: 'thaw_propose_payment', description: 'Freeze an over-cap payment as a hash-bound ticket for human approval. Returns nonce + action hash. A human owner must thaw that exact ticket outside this session; the agent cannot approve itself.',
    inputSchema: { type: 'object', required: ['recipient'], properties: {
      amount: { type: 'string' }, amountBaseUnits: { type: 'string' }, decimals: { type: 'number' },
      recipient: { type: 'string' }, purpose: { type: 'string' }, expirySeconds: { type: 'number' } } },
    run: (a) => backend.proposePayment({ amount: amount(a), recipient: a.recipient, purpose: a.purpose ?? '', expirySeconds: a.expirySeconds ?? 3600 }) },
  { name: 'thaw_ticket_status', description: 'Check a frozen ticket: frozen | thawed | executed | denied | expired, with exact amount/recipient/action hash.',
    inputSchema: { type: 'object', required: ['nonce'], properties: { nonce: { type: ['string', 'number'] } } },
    run: (a) => backend.ticketStatus(a.nonce) },
  { name: 'thaw_execute', description: 'Execute a ticket a human has thawed. Fails unless status is thawed and recipient matches the approved ticket exactly. Returns devnet tx + signed Thaw Receipt carrying executionTx.',
    inputSchema: { type: 'object', required: ['nonce', 'recipient'], properties: {
      nonce: { type: ['string', 'number'] }, recipient: { type: 'string' }, purpose: { type: 'string' } } },
    run: (a) => backend.execute({ nonce: a.nonce, recipient: a.recipient, purpose: a.purpose ?? '' }) },
  { name: 'thaw_verify_receipt', description: 'Verify a Thaw Receipt (signature, exact-action hash, quorum, agent!=approver, expiry). For merchants/auditors.',
    inputSchema: { type: 'object', required: ['receipt'], properties: {
      receipt: { type: 'object' }, issuerPublicKeyPem: { type: 'string' }, expectedAction: { type: 'object' } } },
    run: (a) => backend.verifyReceipt(a.receipt, a.issuerPublicKeyPem, a.expectedAction ?? null) },
];

export async function handle(msg) {
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  const error = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  try {
    switch (msg.method) {
      case 'initialize':
        return reply({ protocolVersion: msg.params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'thaw-ticket-mcp', version: '0.1.0' },
          instructions: 'Agents can spend in-cap; over-cap payments freeze for human thaw. There is no approve tool by design.' });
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
          return reply({ isError: true, content: [{ type: 'text', text: String(e.message ?? e).slice(0, 500) }] });
        }
      }
      default: return msg.id === undefined ? null : error(-32601, `method not found: ${msg.method}`);
    }
  } catch (e) { return error(-32603, String(e.message ?? e)); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rl = createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { return; }
    const res = await handle(msg);
    if (res) process.stdout.write(JSON.stringify(res) + '\n');
  });
}
