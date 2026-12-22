# Examples — 5-minute integrations

**Agents can spend. They can't approve themselves.** Over-threshold agent
payments (and any attempt to raise the agent's own limits) freeze as
hash-bound tickets; only a human can thaw that exact payment, and the
merchant verifies a signed **Thaw Receipt** before releasing.

> Status: **Solana devnet only, unaudited, no real funds.** The examples
> below run offline against labelled demo backends (same receipt format and
> canonical action hash as the devnet program
> `BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g`); swap in the devnet
> client/MCP/SAK wiring when you're ready. Zero cost to try.

**Start here:** [quickstart-10min/](quickstart-10min/) — MCP + delegated
sub-caps end-to-end (offline arc in ~1s, then devnet with human
owner-CLI quorum thaw).

```bash
node examples/quickstart-10min/run.mjs  # 10-min MCP + sub-caps (offline)
node examples/merchant-verify.mjs   # seller side: verify receipt, then release
node examples/agent-flow.mjs        # agent side: propose -> poll -> execute after thaw
node --test examples/tests/*.test.mjs
```

## Merchant / x402 seller (verify before you release)

The whole seller integration is one call on the agent's paid retry
([merchant-verify.mjs](merchant-verify.mjs)):

```js
import { verifyReceipt } from '../receipt/receipt.mjs';

const verdict = verifyReceipt(receipt, {
  issuerPublicKeyPem,   // buyer's owner/issuer key you trust
  expectedAction,       // the exact action you are about to fulfil
  seenNonces,           // your replay store (Set in demo, DB in prod)
});
if (!verdict.ok) return reply402or403(verdict.reason);
// release the resource — a human approved this exact amount/recipient
```

It checks signature, hash-bound exact action (swap-after-approval fails),
quorum, agent ≠ approver, expiry, and replay. No account with us, no
trust in our server: the verifier is open and dependency-free.

## Agent side (MCP)

```bash
THAW_DEMO=1 node integrations/mcp/src/server.mjs   # labelled demo backend
# devnet: THAW_VAULT=… THAW_MINT=… THAW_AGENT_KEYPAIR=… node integrations/mcp/src/server.mjs
```

Tools: `thaw_policy`, `thaw_pay` (in-cap), `thaw_propose_payment`
(freeze over-cap), `thaw_ticket_status` (poll), `thaw_execute`
(after human thaw; returns tx + receipt), `thaw_verify_receipt`.
**There is no approve tool, by design** — approval happens outside the
agent session, where the agent cannot reach it.

## Agent side (Solana Agent Kit)

```js
import { SolanaAgentKit, KeypairWallet } from 'solana-agent-kit';
import ThawPlugin from 'solana-agent-kit-plugin-thaw'; // integrations/sak-plugin/

const agent = new SolanaAgentKit(wallet, RPC_URL, {}).use(ThawPlugin);
// Actions: THAW_POLICY / THAW_PAY / THAW_PROPOSE_PAYMENT /
//          THAW_TICKET_STATUS / THAW_EXECUTE  (no approve action, by design)
```

Plugin source + standalone example: [../integrations/sak-plugin/](../integrations/sak-plugin/).
Prepared locally, not yet submitted upstream — feedback on conventions welcome.

## Per-stack quickstarts

- **Tolca (payee safety checks)** — your checks answer "is this payee
  safe?"; Thaw answers "did a human approve *this* payment?". Run both:
  Tolca check first, then `verifyBeforeRelease()` above before releasing.
  Start: `node examples/merchant-verify.mjs`.
- **MCPay (pay-per-call MCP policy proxy)** — when policy says "too much",
  freeze instead of hard-denying: agent calls `thaw_propose_payment`,
  human thaws, agent retries with the receipt and your server verifies it
  (merchant-verify above). Start: MCP server in demo mode, then
  `node examples/agent-flow.mjs`.
- **Solana Agent Kit (SendAI)** — drop in the plugin (above); over-cap
  `THAW_PAY` rejects and points at `THAW_PROPOSE_PAYMENT`. Heads-up issue
  open — tell us if the action shape fits your conventions before we PR.
- **elizaOS (plugin-solana)** — wrap `SEND_TOKEN`/`SWAP_TOKEN`: in-cap
  signs as today; over-threshold proposes a Thaw ticket instead of signing
  from the env key, polls `thaw_ticket_status`, executes after human thaw.
  Same five calls as the MCP list; a draft plugin is ready to review.

## Why this exists

Nov 2026 Cornell Tech/Yale I-HITL research: 9 of 10 frontier models
raised their own spending caps by fetching the emailed approval code.
Approval the agent can reach is not approval. Reproducible benchmark
(simulation + live devnet matrix, Thaw 7 blocked / 1 bounded / 0 breached
of 8 attacks): [../benchmark/BENCHMARK.md](../benchmark/BENCHMARK.md).

## Reply with your stack and I'll wire it

Building agents that buy APIs/compute/data, or selling to them? Reply on
the issue/thread where you found this with your stack (framework, wallet,
what your agent buys, rough spend band) and I'll wire the integration
against it on devnet — design-partner pilot, 20 minutes, easy no.
Waitlist: https://thaw-ticket-ols-ols4.vercel.app/

— Olly, solo founder, Bristol. Devnet only, no real funds.
