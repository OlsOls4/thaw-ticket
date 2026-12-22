# 10-minute quickstart — MCP + delegated sub-caps

**Agents can spend. They can't approve themselves.** In ~10 minutes you
will watch an agent pay in-cap, freeze an over-cap payment for human
quorum thaw, delegate a narrower envelope to a child agent, see the
child freeze over its envelope (parent cannot approve it), thaw with
human approvers, verify the signed receipt offline, and revoke the
child. There is **no approve tool** in the MCP server, by design.

> Status: **Solana devnet only, unaudited, no real funds.** Program
> `BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g`. Zero cost to try
> offline; devnet mode spends only devnet SOL for account rent/fees.

## Minute 0–1: clone + offline arc (no keys, no chain)

```bash
git clone https://github.com/OlsOls4/thaw-ticket && cd thaw-ticket
node examples/quickstart-10min/run.mjs
```

Labelled in-memory demo backend mirroring thaw-vault semantics, same
canonical action hash. Expected arc (13 steps, ~1s): policy → in-cap
pay → over-cap freeze → pre-thaw execute rejected → human thaw →
execute + receipt verify → too-wide sub-cap grant rejected → narrower
grant → child in-envelope pay → child over-envelope freeze → parent
approval impossible → human thaw + child execute + verify → revocation
holds the in-flight ticket. Root tests pin every beat:
`node --test examples/tests/quickstart.test.mjs`.

## Minute 1–4: create a devnet vault (human step)

You need three devnet keypairs (owner, agent, second approver) funded
with a little devnet SOL, plus a merchant pubkey to allowlist. The
owner key stays with the human; the agent key is the only key the MCP
server ever sees.

```bash
cd integrations && npm install && cd ..
THAW_OWNER_KEYPAIR=~/keys/owner.json THAW_AGENT_PUBKEY=<agent pubkey> \
THAW_ALLOWLIST=<merchant pubkey> \
THAW_APPROVERS=<owner>,<alice> THAW_QUORUM=2 THAW_FUND=1000000000 \
  node integrations/mcp/src/setup-vault.mjs   # prints vault/mint + env blocks
```

Generate a demo receipt-issuer keypair (PEM) with
`generateApproverKey()` from `receipt/receipt.mjs`, or skip receipts for
a first run (the script says so when no issuer is configured).

## Minute 4–6: point your MCP client at the server

Claude Code / Cursor style — agent key only, **never** an approver key:

```json
{
  "mcpServers": {
    "thaw-ticket": {
      "command": "node",
      "args": ["/path/to/thaw-ticket/integrations/mcp/src/server.mjs"],
      "env": {
        "THAW_VAULT": "<vault PDA from setup>",
        "THAW_MINT": "<mint from setup>",
        "THAW_AGENT_KEYPAIR": "/path/to/agent-keypair.json",
        "THAW_ISSUER_PRIVATE_KEY_PEM": "/path/to/issuer.pem",
        "THAW_ISSUER_PUBLIC_KEY_PEM": "/path/to/issuer.pub.pem"
      }
    }
  }
}
```

16 agent tools: `thaw_policy`, `thaw_pay`, `thaw_propose_payment`,
`thaw_propose_policy_change`, `thaw_propose_quorum_change`,
`thaw_propose_velocity_change`, `thaw_ticket_status`, `thaw_execute`,
`thaw_apply_policy_change`, `thaw_verify_receipt`, `thaw_grant_subcap`,
`thaw_child_pay`, `thaw_child_execute`, `thaw_revoke_subcap`,
`thaw_propose_subcap_raise`, `thaw_subcap_status`. No approve/deny/
owner tool. Full reference: [../../integrations/mcp/README.md](../../integrations/mcp/README.md).

## Minute 6–10: run the same arc on devnet

```bash
THAW_VAULT=<vault> THAW_MINT=<mint> THAW_AGENT_KEYPAIR=/path/to/agent.json \
THAW_RECIPIENT=<allowlisted merchant pubkey> \
THAW_ISSUER_PRIVATE_KEY_PEM=/path/to/issuer.pem \
THAW_ISSUER_PUBLIC_KEY_PEM=/path/to/issuer.pub.pem \
  node examples/quickstart-10min/run.mjs --devnet
```

The script spawns the real MCP server over stdio and pauses at each
freeze. Each human approver thaws from their own terminal (this is the
step the agent cannot reach):

```bash
THAW_VAULT=<vault> THAW_APPROVER_KEYPAIR=~/keys/owner.json \
  node integrations/mcp/src/owner.mjs approve <nonce>
```

Verified on devnet 22 Dec 2026 by the underlying E2E suites this arc
mirrors: MCP adapter 20/20 (`integrations/scripts/mcp-devnet-e2e.mjs`),
delegated sub-caps 16/16 (`integrations/scripts/subcap-devnet-e2e.mjs`).

## Honest limits

- Devnet only, **unaudited**, no real funds; demo-grade keypair-file
  custody (production needs hardware/multisig approver keys + real
  receipt issuer). Lost approver keys can brick thawing.
- Sub-cap registry is **MCP-process-local, not onchain** (optional
  `THAW_SUBCAPS_FILE` persistence; onchain child registry is sprint
  work). Sound only while children reach the vault exclusively through
  this MCP server and never hold the parent agent key.
- Receipt issuer is a single demo key. Velocity aggregation is
  anchored-window, 4 slots onchain; recipient+purpose rotation is
  bounded by the daily cap. See `docs/SECURITY.md`.
- npm publish pending — run from a clone today (`server.json` registry
  metadata is ready).

## Reply with your stack and I'll wire it

Building agents that buy APIs/compute/data, or selling to them? Reply
where you found this with your stack (framework, wallet, what your
agent buys, rough spend band) and I'll wire the integration against it
on devnet — design-partner pilot, 20 minutes, easy no.
Waitlist: https://thaw-ticket-ols-ols4.vercel.app/ ·
Attack lab: https://thaw-ticket-ols-ols4.vercel.app/lab.html

— Olly, solo founder, Bristol. Devnet only, no real funds.
