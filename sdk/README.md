# thaw-ticket SDK

**Agents can spend. They can't approve themselves.**

Hash-bound human approval + portable, merchant-verifiable receipts for
AI-agent payments. An agent spends autonomously inside its caps;
anything over threshold — and any attempt to raise its own limits —
freezes as a ticket only the human owner can thaw, for that exact
payment. The approved payment issues a signed **Thaw Receipt** any
merchant or auditor can verify offline, without trusting us.

> **Status: devnet/demo, unaudited, no real funds.** This package ships
> the offline gate (simulated settlement, demo burner issuer key,
> in-memory tickets) with the same canonical action hash
> (`thaw-payment-v1`) the thaw-vault program enforces on Solana devnet
> (`BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g`). Production wiring
> binds receipt signing to the owner wallet. Threat model + residual
> risks: [docs/SECURITY.md](https://github.com/OlsOls4/thaw-ticket/blob/main/docs/SECURITY.md).
> Not yet published to npm — install from the repo tarball for now.

Zero dependencies. Node ≥ 18. MIT.

## Merchant quickstart (5 minutes)

You sell something agents buy (API calls, compute, data — x402-style).
In-cap buys flow unaided; over-threshold buys freeze until a human
approves that exact payment; you verify the receipt before releasing.

```bash
npm install ./thaw-ticket-0.1.0.tgz   # until npm publish
```

```js
import { createGate, createAgentClient, createOwnerClient } from 'thaw-ticket';

const gate = createGate({
  threshold: '10.00',               // over this, a human must thaw
  merchantId: 'your-merchant-id',
  catalog: [
    { id: 'ping', name: 'API ping',        price: '0.50',  resource: '/data/ping' },
    { id: 'deep', name: 'Deep dataset',    price: '25.00', resource: '/data/deep' },
  ],
});

const agent = createAgentClient(gate, { agentId: 'coding-agent-1' });
const owner = createOwnerClient(gate, { ownerId: 'you' });

// In-cap: flows unaided.
agent.purchase('ping');             // 200, released

// Over threshold: freezes. The agent cannot thaw it — its client
// deliberately has no approve method.
const frozen = agent.purchase('deep');
frozen.status;                      // 402 approval_required
frozen.challenge.actionHash;        // bound to amount/recipient/purpose

// The human approves that exact ticket (your UI / wallet prompt).
const { receipt } = owner.thaw(frozen.challenge.ticketId);

// Agent retries with the receipt; gate verifies before releasing.
// Swap the amount or replay the receipt and this is 403.
agent.execute('deep', receipt);     // 200, released
agent.execute('deep', receipt);     // 403 replay
```

Verify a receipt **offline**, with no gate state — this is the part
that travels between merchants, wallets and auditors:

```js
import { verifyReceipt } from 'thaw-ticket';

const seenNonces = new Set();       // your replay ledger, persist it
const v = verifyReceipt(receipt, {
  issuerPublicKeyPem: gate.issuerPublicKeyPem,   // pin the issuer key
  expectedAction: { amount: '25.00', recipient: '<your wallet>', purpose: 'Buy Deep dataset' },
  seenNonces,
});
v.ok;                               // true only for that exact action, once, before expiry
```

Split payments don't defeat the threshold: released payments to the
same recipient+purpose inside a rolling 10-minute window
(`velocityWindowMs`, configurable) aggregate toward it — 2 × 9.99
under a 10.00 threshold freezes the second slice for human thaw.
Policy changes never reset the window; slow-drip across windows is
bounded by the optional `dailyCap`.

## Agent quickstart

Give the agent the agent client (or the MCP server in
`integrations/mcp/` — same shape, 6 tools, **no approve tool**):

```js
import { createGate, createAgentClient } from 'thaw-ticket';

const gate = createGate({ threshold: '10.00' });
const agent = createAgentClient(gate, { agentId: 'my-agent' });

const r = agent.purchase('api-deep');
if (r.status === 402) {
  // Frozen for human approval. Poll; do not retry-spam, and note you
  // have no method that can thaw this yourself.
  agent.ticketStatus(r.challenge.ticketId);   // { status: 'FROZEN', ... }
  // …once the owner thaws and hands you the receipt:
  // agent.execute('api-deep', receipt);
}

// Raising your own limit freezes too — policy is the owner's, not yours:
agent.proposePolicyChange('1000.00');         // 402; threshold unchanged
agent.policy.threshold;                       // still '10.00'
```

## API

| Export | What |
|---|---|
| `createGate(opts)` | Merchant gate: `purchase`, `thaw`, `ticketStatus`, `proposePolicyChange`, `thawPolicyChange`, `verifyReceipt`, `policy`, `issuerPublicKeyPem` |
| `createAgentClient(gate, {agentId})` | Agent side: `purchase/propose/execute/ticketStatus/proposePolicyChange`. **No approve/thaw, by design** |
| `createOwnerClient(gate, {ownerId})` | Human side: `thaw/deny/thawPolicyChange/denyPolicyChange` — the only thaw surface |
| `verifyReceipt(receipt, opts)` | Portable offline verification (signature, exact-action hash, quorum, agent≠approver, expiry, replay) |
| `paymentActionHash`, `policyActionHash`, `purposeHash` | Canonical hashes, byte-identical to the devnet program |
| `generateApproverKey()` | Ed25519 issuer keypair (PEM) |

TypeScript types ship in `src/index.d.ts`.

## Prove it against your stack

The repo's [conformance suite](https://github.com/OlsOls4/thaw-ticket/tree/main/conformance)
is 18 vectors / 5 levels (portable receipt, hash-bound exact action,
policy-change freeze, replay/expiry/self-approval, split-payment velocity) other x402 stacks
can run against their own implementation — including two deliberately
broken adapters proving it discriminates. Publish your report.

## Honest limits

Devnet/demo only; unaudited; demo issuer is a server burner (bind to
owner wallet in production); quorum modelled 1-of-1 in the demo gate (onchain program enforces m-of-n);
a leaked agent key can still spend up to its daily cap until paused —
bounded, not zero. Full list: SECURITY.md. Benchmark (simulation +
live devnet matrix, 7 blocked / 1 bounded / 0 breached):
[benchmark/BENCHMARK.md](https://github.com/OlsOls4/thaw-ticket/blob/main/benchmark/BENCHMARK.md).
