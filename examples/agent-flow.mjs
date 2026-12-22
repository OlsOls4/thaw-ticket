// 5-minute agent-side example: propose -> poll -> execute-after-thaw.
//
// The agent can pay in-cap and freeze over-cap payments as hash-bound
// tickets. It CANNOT approve: there is deliberately no approve tool/action
// in the MCP server or the Solana Agent Kit plugin. A human thaws outside
// the agent session; the agent polls status, then executes exactly what
// was approved and gets a signed Thaw Receipt to present to the merchant.
//
// Run:  node examples/agent-flow.mjs
// DEMO: labelled in-memory backend mirroring thaw-vault semantics (same
// canonical action hash), NOT onchain, no real funds. For devnet, swap
// DemoBackend for the MCP server (integrations/mcp/, THAW_VAULT env) or
// the SAK plugin (integrations/sak-plugin/) — same five calls:
//   MCP:  thaw_policy / thaw_pay / thaw_propose_payment /
//         thaw_ticket_status / thaw_execute (+ thaw_verify_receipt)
//   SAK:  THAW_POLICY / THAW_PAY / THAW_PROPOSE_PAYMENT /
//         THAW_TICKET_STATUS / THAW_EXECUTE
import { DemoBackend } from '../integrations/mcp/src/demo-backend.mjs';

export async function runAgentDemo(log = console.log) {
  const backend = new DemoBackend(); // DEMO backend, labelled
  const recipient = 'demo-merchant';

  // 1. Read the mandate: caps the agent cannot raise itself.
  const policy = await backend.getPolicy();
  log(`1. policy                  -> perTxCap=${policy.perTxCap} dailyCap=${policy.dailyCap} (demo base units)`);

  // 2. In-cap payment executes autonomously.
  const paid = await backend.pay({ amount: '500000', recipient });
  log(`2. in-cap pay              -> ${paid.status} sig=${paid.signature}`);

  // 3. Over-cap: freeze a hash-bound ticket for human approval.
  const ticket = await backend.proposePayment({
    amount: '25000000', recipient, purpose: 'Deep research dataset',
  });
  log(`3. propose over-cap        -> status=${ticket.status} nonce=${ticket.nonce} actionHash=${ticket.actionHash.slice(0, 16)}…`);

  // 4. Executing before thaw fails — the agent cannot self-approve.
  let preThawError = null;
  try { await backend.execute({ nonce: ticket.nonce, recipient }); }
  catch (e) { preThawError = e.message; }
  log(`4. execute before thaw     -> rejected: ${preThawError}`);

  // 5. Poll while waiting for the human (agent-side loop).
  const waiting = await backend.ticketStatus(ticket.nonce);
  log(`5. poll ticket status      -> ${waiting.status} (waiting for human)`);

  // 6. HUMAN STEP, outside the agent session: owner thaws the exact ticket
  //    hash. In devnet this is the owner wallet signing thaw() on
  //    thaw-vault; it is not exposed as an MCP tool / SAK action.
  backend.ownerThaw(ticket.nonce, ticket.actionHash);
  const thawed = await backend.ticketStatus(ticket.nonce);
  log(`6. human thaw (owner-only) -> ${thawed.status}`);

  // 7. Agent executes exactly what was approved; gets tx + signed receipt.
  const executed = await backend.execute({ nonce: ticket.nonce, recipient });
  log(`7. execute after thaw      -> ${executed.status} sig=${executed.signature} receipt=${executed.receipt.payload.receiptId}`);

  // 8. Anyone can verify the receipt (merchant does this before releasing;
  //    see examples/merchant-verify.mjs).
  const verdict = backend.verifyReceipt(executed.receipt, executed.issuerPublicKeyPem);
  log(`8. verify receipt          -> ok=${verdict.ok}`);

  return { policy, paid, ticket, preThawError, waiting, thawed, executed, verdict };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log('Thaw Ticket agent-flow example — DEMO backend (not onchain, no real funds)\n');
  await runAgentDemo();
  console.log('\nSame five calls via MCP tools or SAK actions on devnet. Reply with your stack and I\'ll wire it.');
}
