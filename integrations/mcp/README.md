# thaw-ticket-mcp

Drop-in MCP adapter for Thaw Ticket: your agent spends in-cap on Solana
devnet; over-cap, velocity-aggregate, and policy/quorum/velocity changes
freeze as hash-bound tickets until human approvers thaw that exact ticket
(m-of-n quorum) **outside the agent session**. **No approve tool by
design** — if the agent could approve, the product would be void.

Verified end-to-end against the live devnet program
(`BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g`) on 22 Dec 2026:
`integrations/scripts/mcp-devnet-e2e.mjs`, 20/20 (in-cap pay, velocity
split rejection, freeze → 1/2 blocked → 2/2 thaw → execute + portable
receipt → offline verify, velocity-change freeze/apply).

## Agent tools (16)

`thaw_policy`, `thaw_pay` (pass `purpose` — it keys velocity
aggregation), `thaw_propose_payment`, `thaw_propose_policy_change`,
`thaw_propose_quorum_change`, `thaw_propose_velocity_change`,
`thaw_ticket_status`, `thaw_execute`, `thaw_apply_policy_change`,
`thaw_verify_receipt`, plus delegated sub-caps: `thaw_grant_subcap`,
`thaw_child_pay`, `thaw_child_execute`, `thaw_revoke_subcap`,
`thaw_propose_subcap_raise`, `thaw_subcap_status`. There is no
approve/deny/owner tool.

## Delegated sub-caps (multi-agent teams)

A parent agent grants a child agent a **narrower envelope** (per-tx /
daily / velocity caps in base units, recipient+purpose scope, expiry —
validated as a subset of the parent mandate). Child pays inside the
envelope settle through the parent vault (the child never holds the
parent key); anything over it freezes an onchain hash-bound ticket
under the same human quorum. **The parent cannot approve a child's
ticket** (owner CLI refuses the agent/parent key; the program rejects
agent approval). Revocation blocks new child pays and holds in-flight
tickets. A child cannot raise its own sub-cap or grant further
delegation unilaterally — both freeze for human approval. Pin a child
session with `THAW_ROLE=child THAW_CHILD_ID=<id>`; persist the registry
with `THAW_SUBCAPS_FILE=<path>`.

Verified on devnet 22 Dec 2026: `integrations/scripts/subcap-devnet-e2e.mjs`,
16/16 (vault `HE9vF36b…`, child in-envelope pay onchain, velocity
over-envelope freeze → parent approval refused → 2-of-3 quorum thaw →
execute + receipt, self-raise freeze, revocation holds in-flight).

**Honest limit:** the sub-cap registry is MCP-process-local (optional
JSON state file), not onchain — an onchain child registry is sprint
work. It is sound only while children reach the vault exclusively
through this MCP server and never hold the parent agent key.

## 5-minute partner quickstart (devnet)

```bash
git clone https://github.com/OlsOls4/thaw-ticket && cd thaw-ticket/integrations
npm install
# 1. Human creates the vault (owner key stays with the human):
THAW_OWNER_KEYPAIR=~/keys/owner.json THAW_AGENT_PUBKEY=<agent pubkey> \
THAW_ALLOWLIST=<merchant pubkey>[,...] \
THAW_APPROVERS=<owner>,<alice> THAW_QUORUM=2 THAW_FUND=1000000000 \
  node mcp/src/setup-vault.mjs     # prints vault/mint + env blocks
# 2. Point your MCP client at the server (below).
# 3. When a ticket freezes, each approver runs the owner CLI themselves:
THAW_VAULT=<vault> THAW_APPROVER_KEYPAIR=~/keys/owner.json \
  node mcp/src/owner.mjs status 0
THAW_VAULT=<vault> THAW_APPROVER_KEYPAIR=~/keys/owner.json \
  node mcp/src/owner.mjs approve 0   # signs the exact onchain action hash
```

No vault yet? `THAW_DEMO=1 node mcp/src/server.mjs` runs a labelled
in-memory demo backend (not onchain) for protocol evaluation.

## MCP client config (Claude Code / Cursor style)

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

Env: `THAW_VAULT`, `THAW_MINT`, `THAW_AGENT_KEYPAIR` required in devnet
mode; `THAW_RPC_URL` (default `https://api.devnet.solana.com`),
`THAW_PROGRAM_ID`, issuer PEM paths optional (receipts are issued only
when the issuer private key is configured; verify uses the public key).
**Never** put an approver/owner keypair in this env — agent key only.
The owner CLI refuses the agent key, and the program rejects agent
approval even if the agent is in the approver set, but key separation is
the operator's job.

## Honest limits

Devnet only, unaudited, demo-grade key custody (keypair files; production
needs hardware/multisig approver keys and a real issuer). Lost approver
keys can brick thawing. Receipt issuer is a single demo key. npm publish
pending (`server.json` registry metadata ready; run from a clone today).
Velocity aggregation is anchored-window, 4 slots, recipient+purpose
rotation bounded by the daily cap. Sub-cap registry is MCP-local, not
onchain (see above). See `docs/SECURITY.md`.
