#!/usr/bin/env node
// 10-minute Thaw Ticket quickstart: MCP + delegated sub-caps.
//
// Offline (default, ~10 seconds, no keys, no chain):
//   node examples/quickstart-10min/run.mjs
//   Labelled in-memory demo backend mirroring thaw-vault semantics.
//   The calls below are the exact MCP tool names/shapes; the human thaw
//   step is shown as the owner-only call it is in devnet (owner CLI),
//   deliberately NOT an MCP tool.
//
// Devnet (real vault, human approves out-of-band):
//   THAW_VAULT=… THAW_MINT=… THAW_AGENT_KEYPAIR=/path/agent.json \
//   THAW_RECIPIENT=<allowlisted merchant pubkey> \
//   THAW_ISSUER_PRIVATE_KEY_PEM=/path/issuer.pem \
//   THAW_ISSUER_PUBLIC_KEY_PEM=/path/issuer.pub.pem \
//     node examples/quickstart-10min/run.mjs --devnet
//   Spawns the real MCP server over stdio (agent key only), then pauses
//   at each freeze while human approvers run the owner CLI in another
//   terminal. Approver keys never enter this process or the MCP env.
//
// Honest limits: Solana devnet only, unaudited, no real funds. Sub-cap
// registry is MCP-process-local, NOT onchain (onchain child registry is
// sprint work) — sound only while children reach the vault exclusively
// through this MCP server and never hold the parent agent key. Keypair-
// file custody is demo-grade; lost approver keys can brick thawing.
import { spawn } from 'node:child_process';
import { DemoBackend } from '../../integrations/mcp/src/demo-backend.mjs';
import { SubCapBackend } from '../../integrations/mcp/src/subcaps.mjs';

const step = (log, n, label, detail) => log(`${String(n).padStart(2)}. ${label.padEnd(34)} ${detail}`);

/** Offline arc. Returns a summary object (used by tests). */
export async function runOffline(log = console.log) {
  const t0 = Date.now();
  const backend = new SubCapBackend(new DemoBackend(), { parentId: 'parent-agent' });
  const recipient = 'demo-merchant';
  const out = {};
  log('Thaw Ticket 10-minute quickstart — OFFLINE demo backend (not onchain, no real funds)\n');

  // 1. thaw_policy — the mandate the agent cannot raise itself.
  out.policy = await backend.getPolicy();
  step(log, 1, 'thaw_policy', `perTxCap=${out.policy.perTxCap} dailyCap=${out.policy.dailyCap} velocity=${out.policy.velocityThreshold}/${out.policy.velocityWindowSecs}s quorum=${out.policy.quorum} (demo base units)`);

  // 2. thaw_pay — in-cap executes autonomously.
  out.inCap = await backend.pay({ amount: '500000', recipient, purpose: 'data' });
  step(log, 2, 'thaw_pay (in-cap 0.50)', `-> ${out.inCap.status} sig=${out.inCap.signature}`);

  // 3. thaw_propose_payment — over-cap freezes a hash-bound ticket.
  out.ticket = await backend.proposePayment({ amount: '25000000', recipient, purpose: 'deep research dataset' });
  step(log, 3, 'thaw_propose_payment (25.00)', `-> ${out.ticket.status} nonce=${out.ticket.nonce} hash=${out.ticket.actionHash.slice(0, 16)}…`);

  // 4. thaw_execute before thaw is rejected — no self-approval.
  out.preThawError = await backend.execute({ nonce: out.ticket.nonce, recipient })
    .then(() => null, (e) => e.message);
  step(log, 4, 'thaw_execute (pre-thaw)', `-> rejected: ${out.preThawError}`);

  // 5. HUMAN STEP (owner CLI in devnet; never an MCP tool): thaw exact hash.
  backend.ownerThaw(out.ticket.nonce, out.ticket.actionHash);
  out.thawed = await backend.ticketStatus(out.ticket.nonce);
  step(log, 5, 'human thaw (owner-only)', `-> ${out.thawed.status}`);

  // 6. thaw_execute + thaw_verify_receipt.
  out.executed = await backend.execute({ nonce: out.ticket.nonce, recipient });
  out.verdict = backend.verifyReceipt(out.executed.receipt, out.executed.issuerPublicKeyPem);
  step(log, 6, 'thaw_execute + verify receipt', `-> ${out.executed.status} sig=${out.executed.signature} verify ok=${out.verdict.ok}`);

  // 7. thaw_grant_subcap — wider than parent is refused; narrower grants.
  out.wideGrantError = await backend.grantSubCap({ childId: 'research-child',
    perTxCap: '20000000', dailyCap: '5000000' }).then(() => null, (e) => e.message);
  step(log, 7, 'thaw_grant_subcap (too wide)', `-> rejected: ${out.wideGrantError}`);
  out.grant = await backend.grantSubCap({ childId: 'research-child', perTxCap: '2000000',
    dailyCap: '5000000', velocityThreshold: '3000000', recipients: [recipient],
    purposes: ['data'], expiresInSeconds: 3600 });
  step(log, 8, 'thaw_grant_subcap (narrower)', `-> ${out.grant.status} perTx=${out.grant.subcap.perTxCap} daily=${out.grant.subcap.dailyCap} velocity=${out.grant.subcap.velocityThreshold} registry=${out.grant.subcap.registry}`);

  // 9. thaw_child_pay in-envelope executes via the parent vault.
  out.childIn = await backend.payAsChild({ childId: 'research-child', amount: '1500000', recipient, purpose: 'data' });
  step(log, 9, 'thaw_child_pay (in-envelope 1.50)', `-> ${out.childIn.status} sig=${out.childIn.signature}`);

  // 10. thaw_child_pay over-envelope freezes; parent cannot approve it.
  out.childFrozen = await backend.payAsChild({ childId: 'research-child', amount: '4000000', recipient, purpose: 'data' });
  step(log, 10, 'thaw_child_pay (over-envelope 4.00)', `-> ${out.childFrozen.status} nonce=${out.childFrozen.nonce} rule=${out.childFrozen.triggeredRule}`);
  out.childPreThawError = await backend.executeAsChild({ childId: 'research-child',
    nonce: out.childFrozen.nonce, recipient, purpose: 'data' }).then(() => null, (e) => e.message);
  step(log, 11, 'parent approval attempt', '-> no approve tool exists; thaw_child_execute pre-thaw rejected: ' + out.childPreThawError);

  // 12. Human quorum thaws; child executes; receipt verifies offline.
  backend.ownerThaw(out.childFrozen.nonce, out.childFrozen.actionHash);
  out.childExecuted = await backend.executeAsChild({ childId: 'research-child',
    nonce: out.childFrozen.nonce, recipient, purpose: 'data' });
  out.childVerdict = backend.verifyReceipt(out.childExecuted.receipt, out.childExecuted.issuerPublicKeyPem);
  step(log, 12, 'human thaw + thaw_child_execute', `-> ${out.childExecuted.status} sig=${out.childExecuted.signature} verify ok=${out.childVerdict.ok}`);

  // 13. thaw_revoke_subcap holds in-flight tickets and blocks new pays.
  out.inFlight = await backend.payAsChild({ childId: 'research-child', amount: '4000000', recipient, purpose: 'data' });
  out.revoked = backend.revokeSubCap({ childId: 'research-child' });
  out.heldError = await backend.executeAsChild({ childId: 'research-child',
    nonce: out.inFlight.nonce, recipient, purpose: 'data' }).then(() => null, (e) => e.message);
  step(log, 13, 'thaw_revoke_subcap', `-> ${out.revoked.status} heldTickets=${out.revoked.heldTickets}; held execute rejected: ${out.heldError}`);

  out.elapsedMs = Date.now() - t0;
  log(`\nDone in ${(out.elapsedMs / 1000).toFixed(1)}s offline. Same tool names on devnet: see README.md in this folder.`);
  log('Limits: devnet only, unaudited, sub-cap registry MCP-local (not onchain), demo key custody.');
  return out;
}

/** Minimal MCP stdio client for devnet mode. */
function mcpClient(env) {
  const proc = spawn('node', [new URL('../../integrations/mcp/src/server.mjs', import.meta.url).pathname],
    { env, stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = ''; const waiters = new Map(); let nextId = 1;
  proc.stdout.on('data', (d) => { buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue; const msg = JSON.parse(line);
      if (waiters.has(msg.id)) { waiters.get(msg.id)(msg); waiters.delete(msg.id); } } });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++; waiters.set(id, resolve);
    setTimeout(() => reject(new Error(`MCP timeout ${method}`)), 120_000);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const call = async (name, args = {}) => {
    const res = (await rpc('tools/call', { name, arguments: args })).result;
    if (res.isError) throw new Error(`${name}: ${res.content[0].text}`);
    return res.structuredContent; };
  return { proc, rpc, call };
}

async function waitForThaw(call, nonce, log) {
  log(`\n  HUMAN STEP — each approver runs, in another terminal (approver key only):`);
  log(`    THAW_VAULT=${process.env.THAW_VAULT} THAW_APPROVER_KEYPAIR=/path/to/approver.json \\`);
  log(`      node integrations/mcp/src/owner.mjs approve ${nonce}`);
  log('  Polling ticket status (5s, up to 5 min)…');
  for (let i = 0; i < 60; i++) {
    const st = await call('thaw_ticket_status', { nonce });
    if (st.status === 'thawed') return st;
    if (['denied', 'expired', 'executed'].includes(st.status)) throw new Error(`ticket ${nonce} is ${st.status}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`ticket ${nonce} not thawed within 5 minutes`);
}

/** Devnet arc against a real vault the human already created (setup-vault). */
export async function runDevnet(log = console.log) {
  for (const k of ['THAW_VAULT', 'THAW_MINT', 'THAW_AGENT_KEYPAIR', 'THAW_RECIPIENT'])
    if (!process.env[k]) throw new Error(`--devnet needs ${k} (see README.md in this folder)`);
  const recipient = process.env.THAW_RECIPIENT;
  const { proc, rpc, call } = mcpClient({ ...process.env });
  try {
    await rpc('initialize', { protocolVersion: '2024-11-05' });
    const tools = (await rpc('tools/list')).result.tools.map((t) => t.name);
    log(`MCP tools (${tools.length}, no approve tool: ${!tools.some((n) => /approve|deny|owner/.test(n))}): ${tools.join(', ')}`);
    const policy = await call('thaw_policy');
    const perTx = BigInt(policy.perTxCap);
    step(log, 1, 'thaw_policy', `perTxCap=${policy.perTxCap} dailyCap=${policy.dailyCap} quorum=${policy.quorum} (base units, devnet)`);
    const inCap = perTx / 2n > 0n ? perTx / 2n : 1n;
    const paid = await call('thaw_pay', { amountBaseUnits: String(inCap), recipient, purpose: 'data' });
    step(log, 2, 'thaw_pay (in-cap)', `-> ${paid.status} sig=${paid.signature}`);
    const ticket = await call('thaw_propose_payment',
      { amountBaseUnits: String(perTx + 1n), recipient, purpose: 'deep research dataset' });
    step(log, 3, 'thaw_propose_payment (over-cap)', `-> ${ticket.status} nonce=${ticket.nonce}`);
    await waitForThaw(call, ticket.nonce, log);
    const executed = await call('thaw_execute', { nonce: ticket.nonce, recipient, purpose: 'deep research dataset' });
    step(log, 4, 'thaw_execute', `-> ${executed.status} sig=${executed.signature}`);
    if (executed.receipt) {
      const verdict = await call('thaw_verify_receipt', { receipt: executed.receipt });
      step(log, 5, 'thaw_verify_receipt', `-> ok=${verdict.ok}`);
    } else log('  (no receipt: set THAW_ISSUER_PRIVATE_KEY_PEM / THAW_ISSUER_PUBLIC_KEY_PEM)');

    const childPerTx = perTx / 5n > 0n ? perTx / 5n : 1n;
    const grant = await call('thaw_grant_subcap', { childId: 'research-child',
      perTxCap: String(childPerTx), dailyCap: String(childPerTx * 2n),
      velocityThreshold: String(childPerTx), recipients: [recipient], purposes: ['data'], expiresInSeconds: 3600 });
    step(log, 6, 'thaw_grant_subcap', `-> ${grant.status} perTx=${grant.subcap.perTxCap} (registry MCP-local, not onchain)`);
    const childIn = await call('thaw_child_pay',
      { childId: 'research-child', amountBaseUnits: String(childPerTx / 2n || 1n), recipient, purpose: 'data' });
    step(log, 7, 'thaw_child_pay (in-envelope)', `-> ${childIn.status} sig=${childIn.signature}`);
    const frozen = await call('thaw_child_pay',
      { childId: 'research-child', amountBaseUnits: String(childPerTx + 1n), recipient, purpose: 'data' });
    step(log, 8, 'thaw_child_pay (over-envelope)', `-> ${frozen.status} nonce=${frozen.nonce} rule=${frozen.triggeredRule} (parent cannot approve)`);
    await waitForThaw(call, frozen.nonce, log);
    const childExec = await call('thaw_child_execute',
      { childId: 'research-child', nonce: frozen.nonce, recipient, purpose: 'data' });
    step(log, 9, 'thaw_child_execute', `-> ${childExec.status} sig=${childExec.signature}`);
    if (childExec.receipt) {
      const verdict = await call('thaw_verify_receipt', { receipt: childExec.receipt });
      step(log, 10, 'thaw_verify_receipt (child)', `-> ok=${verdict.ok}`);
    }
    const revoked = await call('thaw_revoke_subcap', { childId: 'research-child' });
    step(log, 11, 'thaw_revoke_subcap', `-> ${revoked.status} heldTickets=${revoked.heldTickets}`);
    log('\nDevnet quickstart complete. Limits: devnet only, unaudited, sub-cap registry MCP-local.');
  } finally { proc.kill(); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const devnet = process.argv.includes('--devnet');
  (devnet ? runDevnet() : runOffline()).catch((e) => { console.error(e.message ?? e); process.exit(1); });
}
