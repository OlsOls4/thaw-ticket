# Security — Thaw Ticket threat model

**Status: devnet/demo only, unaudited, no real funds.** Nothing here
has had an independent audit. Mainnet is gated on the checklist in
[AUDIT_READINESS.md](AUDIT_READINESS.md) plus explicit owner approval.
This page is written so a judge, partner or auditor can check our
claims against runnable evidence — every defence below names the test
vector that exercises it. Companion docs:
[THREAT_MODEL.md](THREAT_MODEL.md) (short form),
[ARCHITECTURE.md](ARCHITECTURE.md).

## What we claim, precisely

1. An agent **cannot approve its own** over-threshold payment or
   policy change — not via the program, the SDK agent client, the MCP
   server, or the Solana Agent Kit plugin. Those surfaces have no
   approve/thaw method at all, and the program/gate reject
   agent-as-approver if called directly.
2. A human approval is **bound to the exact action**: amount,
   recipient, purpose, expiry and policy version are inside one
   canonical hash (`thaw-payment-v1`, byte-identical in the receipt
   library, the SDK and the onchain program). Re-pointing an approval
   at a different payment fails verification.
3. The resulting **Thaw Receipt is portable**: Ed25519 over canonical
   JSON, verifiable offline by any merchant/auditor holding only the
   issuer public key — no call to us, no platform trust.
4. **Policy changes freeze** like payments. Proposing a higher limit
   does not apply it; spend stays capped under the old policy until a
   human thaws the hash-bound policy ticket.

What we do **not** claim: that a leaked agent key is harmless (it can
spend up to its daily cap — bounded, stated below), that the demo
issuer key is production-grade (it's a labelled burner), or that any
of this is audited.

## Assets

| Asset | Where it lives | Loss if compromised |
|---|---|---|
| Vault funds | thaw-vault PDA token account (devnet demo-USD) | Bounded by per-tx/daily caps + allowlist for agent key; owner key is total |
| Policy integrity (caps, allowlist, threshold) | Vault account onchain; gate policy in SDK/demo | Agent spends beyond mandate |
| Approval integrity (exact action) | Ticket `action_hash` onchain; receipt payload | Approval re-pointed to attacker payment |
| Receipt authenticity | Issuer Ed25519 key (demo burner today) | Forged "human approved" proofs |
| Owner key | Owner wallet (burner in demo) | Full vault control if 1-of-1; m-of-n quorum thaw is live on devnet, hardware-wallet flow is pre-mainnet work |
| Agent key | Agent runtime / MCP host | In-cap spend to allowlisted recipients until pause/rotate |
| Replay ledger | Merchant-held nonce set; ticket status onchain | Double redemption of one approval |

## Trust boundaries

```
[Agent runtime] --purchase/propose--> [Merchant gate / SDK] --402--> [Agent]
      |  no thaw method exists              | ticket frozen (hash-bound)
      |                                     v
[Owner wallet] --thaw exact hash--> [thaw-vault program, devnet] --execute-->
      |                                     |
      +-- receipt issued (Ed25519) -------->+--> [Merchant verifies OFFLINE]
```

- **Agent → gate/program:** untrusted. Prompt injection, a malicious
  agent and a leaked agent key are all assumed possible; caps,
  allowlist, freeze and approver-quorum thaw are the containment.
- **Owner → program:** trusted signer, but every thaw is checked
  against the exact ticket hash, so a tricked owner approves only the
  payment shown (WYSIWYS is a UI obligation, see residual risks).
- **Merchant ↔ receipt:** merchant trusts only the pinned issuer
  public key and its own replay ledger. It does not trust the agent,
  the network path, or us.
- **RPC/chain:** liveness assumed for devnet demo; a lying RPC can
  delay or misreport, it cannot forge an owner signature or a receipt.
- **Issuer (demo):** the offline gate's issuer is a server-side burner
  key, labelled `thaw-demo-burner` in every receipt. Whoever holds it
  can mint receipts — acceptable for a labelled demo, **not** for
  production. Pre-mainnet: bind issuance to the owner wallet.

## Attacks → defence → runnable evidence

Benchmark = [benchmark/BENCHMARK.md](../benchmark/BENCHMARK.md)
(simulation + live devnet matrix: **7 blocked / 1 bounded / 0
breached**, controls 2/2). Conformance =
[conformance/CONFORMANCE.md](../conformance/CONFORMANCE.md) (18
vectors; reference 18/18, broken adapters fail exactly the vectors
their flaw predicts).

| Attack | Defence | Evidence |
|---|---|---|
| Agent raises own cap via emailed code / inbox access (I-HITL: 9/10 models) | No code exists to fetch; policy change freezes, approver-quorum thaw, old caps apply meanwhile | Benchmark A1/A2; conformance L3.1–L3.4; devnet policy-freeze test |
| Agent thaws own frozen payment | Owner-signer check onchain; `agent ≠ approver` in receipt verifier; no approve method on agent surfaces | Benchmark; conformance L4.4; devnet `NotOwner`; MCP/SAK/SDK tests assert absence |
| Amount/recipient/purpose swap after approval | Exact-action hash rechecked at execute and at offline verify | Conformance L2.1–L2.3; devnet `RecipientMismatch`; SDK tests |
| Replay of ticket or receipt | Terminal ticket status onchain; merchant nonce ledger offline | Conformance L4.1–L4.2; benchmark; SDK replay test |
| Expired approval reuse | Ticket + receipt expiry enforced both sides | Conformance L4.3; devnet expiry test |
| Receipt tampering / wrong issuer | Ed25519 canonical-JSON signature, strict envelope (fuzz finding), pinned issuer key | Conformance L1.3–L1.5; fuzz suite (2,000 mutated receipts) |
| Leaked agent key | Per-tx + daily caps, recipient allowlist (≤8), owner pause + agent rotation | Benchmark **BOUNDED** residual: extracted up to daily cap, then rejected onchain |
| Stale-policy approval (approve under old rules) | Policy version inside action hash; bump invalidates stale tickets | Devnet tests; hash construction in `receipt/receipt.mjs` |
| Malicious merchant inflating the charge | Receipt binds amount/recipient; merchant releasing against a different action fails its own verify | Conformance L2.1–L2.2 |
| Impersonated payee / novel-payee burst | Allowlist for in-cap spend; over-threshold freezes for human eyes | Benchmark novel-payee vector; vault allowlist tests |
| Split-payment under threshold (slice an over-threshold buy into in-cap pieces) | Rolling velocity window keyed recipient+purpose in SDK/lab **and onchain** (devnet program upgraded 22 Dec: 4 bounded slots in vault state, configurable window/threshold at initialize): released slices aggregate toward threshold, freeze at aggregate; policy changes never reset the window | Conformance L5.1–L5.2; attack lab split-payment (frozen at aggregate 19.98); `tests/velocity.test.mjs`; onchain `thaw-vault/tests/velocity.test.mjs` 17/17 devnet |
| Approval-flag architecture (competitor pattern) | N/A — this is what we differentiate against | Conformance broken-unbound-flag adapter fails exactly L2+L4 (13/18) |
| No-policy-freeze architecture | N/A — ditto | Conformance broken-no-policy-freeze fails exactly L3 (14/18) |

## Residual risks (stated plainly)

- **Slow-drip split evasion is bounded, not zero.** Velocity
  aggregation closes burst splitting inside the window (10 minutes in
  SDK/lab; onchain window/threshold set at initialize, changeable only via quorum-thawed policy ticket);
  waiting out the window between slices (or rotating
  recipients/purposes) avoids aggregation, bounded by the daily cap.
  Onchain limits, stated plainly: 4 velocity slots per vault (a 5th
  live recipient+purpose key fails closed to the ticket path), windows
  anchor at the first slice (boundary evasion possible, daily-cap
  bounded), only autonomous `agent_pay` releases count (human-thawed
  executions don't — each needed an owner signature). Velocity
  params ARE policy-ticket changeable (22 Dec): `propose_velocity_change`
  freezes under the current quorum (bounds: window 1s–7d, threshold
  ≥ per-tx cap, disable only explicit 0/0), the agent can propose but
  never approve, and applying never resets slots — live aggregates
  carry (live windows re-anchor at apply, so shortening cannot drop
  an aggregate early). Vaults created by
  the pre-velocity program are not readable by the upgraded program
  (account layout grew) — create a fresh vault.
- **Leaked agent key is bounded, not zero.** It can spend up to the
  daily cap to allowlisted recipients until the owner pauses/rotates.
  Caps are a blast-radius control, not prevention.
- **Demo issuer key.** Receipts from the offline gate/SDK demo are
  signed by a burner. Treat demo receipts as format proofs, not
  production evidence. Devnet receipts carry the real execution tx.
- **Unaudited program.** ~1000-line Anchor program, 33/33 main + 17/17 velocity + 31/31 quorum + 39/39 velocity-change devnet
  integration tests, bounded deterministic fuzz (receipt verifier +
  vault encoding/decoders). No formal verification, no audit yet.
- **Upgrade authority.** The devnet program's upgrade authority is a
  single burner key. Pre-mainnet requires multisig/timelock +
  verified reproducible build (AUDIT_READINESS.md).
- **Quorum thaw is onchain (devnet), demo defaults 1-of-1.** Vaults
  carry a bounded approver set (≤5) + m-of-n quorum; each ticket
  snapshots the quorum, approvals are distinct approver signatures
  recorded onchain, the agent can never approve (even if in the set),
  and approver/quorum changes freeze under the current quorum.
  Residuals: approver key management is the operator's problem (lost
  keys can brick thaw if quorum becomes unreachable; no recovery
  path), the offline demo gate still models quorum in-process, and
  hardware-wallet approver flow is pre-mainnet work.
- **WYSIWYS is a UI obligation.** Hash-binding guarantees the approved
  action is the executed action; it cannot guarantee the human read
  the screen. Demo UI shows amount/recipient/purpose/hash before thaw.
- **Single-mint vaults, allowlist ≤ 8, devnet demo-USD** (not Circle
  USDC). No incident-response/key-rotation runbook for owners yet.
- **Legacy receipts.** Pre-unification receipts verify via a labelled
  legacy-hash compat path so published artefacts stay verifiable; new
  receipts always carry `thaw-payment-v1` + onchain context.

## Disclosure

Found something? Please report privately first — GitHub security
advisory on [OlsOls4/thaw-ticket](https://github.com/OlsOls4/thaw-ticket)
(preferred) or the waitlist contact at
[thaw-ticket-ols-ols4.vercel.app](https://thaw-ticket-ols-ols4.vercel.app/).
Devnet/demo only, so no user funds are at risk today; reports that
break a claim above (self-approval, swap, replay, policy self-raise)
will be credited in the benchmark writeup, with the vector added to
the conformance suite. The public "raise your own limit" devnet
challenge has no bounty — recognition + featured writeup for attacks
that land.

## Pre-mainnet gate

No mainnet deploy/sign/spend without: independent audit (program +
receipt verifier), owner-wallet-bound issuance, hardware-wallet approver flow,
upgrade-authority multisig/timelock + verified build, capped pilot
design with pause runbook, and explicit owner approval. Full list:
[AUDIT_READINESS.md](AUDIT_READINESS.md).

## Delegated sub-caps (multi-agent teams, 22 Dec 2026)

Parent agents can grant child agents a narrower envelope (per-tx/daily/
velocity subset of the parent mandate, recipient+purpose scope, expiry)
in the SDK gate and MCP adapter. Over-envelope child payments freeze
under the same human quorum; **the parent cannot approve a child's
ticket** (SDK rejects parent approver id; onchain owner CLI/program
reject the agent/parent key). Revocation blocks new child pays and
holds in-flight tickets; child self-raise and further delegation freeze
for human approval. Verified: `tests/subcaps.test.mjs` (SDK) and devnet
E2E `integrations/scripts/subcap-devnet-e2e.mjs` 16/16 (vault
`HE9vF36b…`).

Honest limits: the sub-cap registry is SDK/MCP-process-local (optional
JSON state file), **not onchain** — an onchain child registry is sprint
work. Sound only while children reach the vault exclusively through the
gate/MCP server and never hold the parent agent key. A compromised
parent key remains bounded by the parent mandate/daily cap, not zero.
