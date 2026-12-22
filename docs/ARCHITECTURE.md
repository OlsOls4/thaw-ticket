# Architecture

```mermaid
flowchart LR
  A[AI agent<br/>MCP / Solana Agent Kit] -->|thaw_pay in-cap| V[thaw-vault program<br/>Solana devnet]
  A -->|thaw_propose_payment over-cap<br/>or policy change| T[Frozen ticket PDA<br/>hash-bound exact action]
  T -->|owner wallet signs exact hash<br/>outside agent session| H[Human owner]
  H -->|thaw| T
  A -->|thaw_execute| V
  V -->|transfer + event| M[Merchant]
  V -->|execution tx| R[Thaw Receipt<br/>signed, portable]
  R -->|verify before releasing| M
  R -->|audit| AU[Auditor / wallet / facilitator]
```

## Components
- **thaw-vault** (Anchor, ~700 lines Rust): vault PDA holds tokens; policy
  (per-tx cap, rolling daily cap, velocity aggregation over 4 bounded
  recipient+purpose slots, recipient allowlist ≤8, pause/kill switch,
  policy version); ticket PDAs hash-bound to vault+nonce+amount+recipient+
  mint+purpose+expiry+policy version. Instructions: initialize_vault,
  agent_pay, propose_payment, propose_policy_change, propose_quorum_change, thaw (m-of-n approver quorum,
  exact-hash), execute_thawed (recompute + recipient/mint/expiry checks,
  replay-proof), apply_policy_change (bumps version, stale tickets die),
  deny, expire_ticket, set_paused, set_agent, withdraw. Events for every
  transition. In-cap delegation can compose with native Solana
  Subscriptions & Allowances; the vault is the freeze/thaw enforcement
  adapter Allowances doesn't provide.
- **Thaw Receipt** (`thaw-receipt/1`): Ed25519 over canonical JSON binding
  agent, mandate, policy version/threshold/rule, exact action + SHA-256
  action hash, approvals/quorum, expiry, nonce, executionTx. Open verifier
  (library + CLI); merchants verify before releasing goods/API access.
- **Merchant gate**: x402-style 402 `approval_required` challenge carrying
  the frozen ticket; retry with receipt; verify hash/expiry/nonce/approver.
- **Agent surfaces**: MCP server (6 tools, no approve tool) and Solana
  Agent Kit plugin (5 actions) over one shared devnet client. Approval is
  never reachable from the agent's session — the core security property.

## Trust boundaries
Agent key: bounded by onchain caps even if leaked (worst case = daily cap
to allowlisted recipients). Owner key: sole thaw authority. Issuer key
(demo burner today): signs receipts; production = owner wallet signature
bound to the onchain ticket. RPC: untrusted for safety (program enforces),
trusted only for liveness.
