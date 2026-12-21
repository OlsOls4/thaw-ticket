// Thaw plugin for Solana Agent Kit (SAK v2 Plugin shape:
// { name, methods, actions, initialize(agent) } — verified against
// sendaifun/solana-agent-kit MIGRATING.md, Dec 2026; re-verify at PR time).
// Prepared locally only — NOT submitted upstream (needs Olly's go).
// Devnet default. The agent can pay in-cap and freeze over-cap payments;
// approval (thaw) is owner-only and deliberately not an action here.
import { z } from 'zod';
import { ThawClient, toBaseUnits } from '../../thaw-client.mjs';

const paySchema = z.object({
  amount: z.string().describe('Amount in token units, e.g. "3.5"'),
  recipient: z.string().describe('Recipient wallet pubkey (base58)'),
  purpose: z.string().optional().describe('What this payment is for'),
});
const amount = (a) => String(toBaseUnits(a.amount, 6));

export function createThawPlugin(clientFactory = () => ThawClient.fromEnv()) {
  let client = null;
  const get = () => (client ??= clientFactory());
  const methods = {
    thawPolicy: async () => get().getPolicy(),
    thawPay: async (_agent, input) => get().pay({ amount: amount(input), recipient: input.recipient }),
    thawProposePayment: async (_agent, input) =>
      get().proposePayment({ amount: amount(input), recipient: input.recipient, purpose: input.purpose ?? '' }),
    thawTicketStatus: async (_agent, input) => get().ticketStatus(input.nonce),
    thawExecute: async (_agent, input) =>
      get().execute({ nonce: input.nonce, recipient: input.recipient, purpose: input.purpose ?? '' }),
  };
  const act = (name, description, similes, schema, method, example) => ({
    name, description, similes, schema,
    examples: [[{ input: example.input, output: example.output, explanation: example.explanation }]],
    handler: async (agent, input) => {
      try { return { ok: true, ...await methods[method](agent, input) }; }
      catch (e) { return { ok: false, message: String(e.message ?? e).slice(0, 500) }; }
    },
  });
  return {
    name: 'thaw',
    methods,
    actions: [
      act('THAW_POLICY', 'Read agent spend policy: caps, spent, allowlist, paused (Solana devnet)',
        ['check my spending limits', 'what is my agent budget'], z.object({}), 'thawPolicy',
        { input: {}, output: { perTxCap: '10000000' }, explanation: 'Policy is enforced onchain by thaw-vault' }),
      act('THAW_PAY', 'Pay from the agent vault within onchain caps (devnet). Over-cap is rejected — use THAW_PROPOSE_PAYMENT.',
        ['pay within my limit', 'make a small payment'], paySchema, 'thawPay',
        { input: { amount: '3.5', recipient: '<pubkey>' }, output: { status: 'executed' }, explanation: 'In-cap payments execute autonomously' }),
      act('THAW_PROPOSE_PAYMENT', 'Freeze an over-cap payment as a hash-bound ticket for human approval. The agent cannot approve itself; a human thaws that exact ticket.',
        ['request approval for a large payment', 'freeze this payment for my owner'], paySchema, 'thawProposePayment',
        { input: { amount: '25', recipient: '<pubkey>', purpose: 'dataset' }, output: { status: 'frozen', nonce: '0' }, explanation: 'Over-cap spend needs human thaw' }),
      act('THAW_TICKET_STATUS', 'Check whether a frozen ticket is frozen/thawed/executed/denied/expired',
        ['has my payment been approved', 'check ticket status'],
        z.object({ nonce: z.union([z.string(), z.number()]) }), 'thawTicketStatus',
        { input: { nonce: 0 }, output: { status: 'frozen' }, explanation: 'Poll after proposing' }),
      act('THAW_EXECUTE', 'Execute a human-thawed ticket exactly as approved; returns devnet tx + signed Thaw Receipt',
        ['execute the approved payment', 'complete the thawed payment'],
        z.object({ nonce: z.union([z.string(), z.number()]), recipient: z.string(), purpose: z.string().optional() }),
        'thawExecute',
        { input: { nonce: 0, recipient: '<pubkey>' }, output: { status: 'executed' }, explanation: 'Only after human thaw; recipient must match ticket' }),
    ],
    initialize(agent) {
      // SAK convention: bind methods onto agent.methods.
      if (agent && typeof agent === 'object') {
        agent.methods = agent.methods ?? {};
        for (const [name, fn] of Object.entries(methods)) agent.methods[name] = (...args) => fn(agent, ...args);
      }
    },
  };
}
export default createThawPlugin();
