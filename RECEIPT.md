# Thaw Receipt + merchant gate + demo UI (workstream B, built 21 Dec 2026)

**Agents can spend. They can't approve themselves.** The receipt is portable,
signed proof that an identifiable human approved this exact agent action, under
this mandate, before execution — verifiable by any merchant/auditor/wallet.

Two modes, both labelled, no real funds, zero cost:
- **Offline (default)**: simulated settlement, demo burner keys, Node ≥18 only.
- **Devnet live**: settlement against deployed thaw-vault on Solana devnet
  (self-minted demo-USD). Setup once, then run with the mode flag:
  `node ui/devnet-setup.mjs && THAW_MODE=devnet npm run demo`
  Evidence: `ui/devnet-evidence.md`.

## Run it
```bash
cd ~/workspace/colosseum-eternal
npm test          # 9 tests, node:test
npm run demo      # http://localhost:8787  (PORT env to change)
```
Demo arc in the real UI: buy 0.50 ping (in-cap, auto) → buy 25.00 dataset
(402 approval_required, frozen ticket) → Thaw exact ticket → receipt issued,
agent retries, merchant verifies and releases → attack beats: swap receipt to
80.00 item (rejected), replay receipt (rejected), agent thaws own ticket
(blocked). Audit log + full receipt JSON shown on page.
Screenshot: `ui/demo-screenshot.png`.

## Pieces
- `receipt/receipt.mjs` — schema `thaw-receipt/1`, canonical-JSON Ed25519
  signing, **canonical action hash `thaw-payment-v1`: byte-identical to the
  thaw-vault onchain ticket hash** (sha256 over domain + vault/nonce/amount
  base-units/recipient/mint/purposeHash/expiry/policyVersion), so a devnet
  receipt's actionHash === the hash the human thawed onchain. Offline demo
  uses the same encoding with labelled demo identifiers. `issueReceipt`
  (takes `onchain` context), open `verifyReceipt` (strict envelope,
  signature, canonical hash recomputation, expected-action/hash match,
  quorum + distinct approvers, agent≠approver, expiry, nonce replay set).
  Legacy pre-unification receipts (no actionHashAlg) still verify via a
  labelled compat path. Payload: agent, mandate, policy, exact action +
  hash + onchain context, approvals, quorum, executionTx, issuer, nonce.
- `receipt/verify-cli.mjs` — `node receipt/verify-cli.mjs receipt.json issuer.pem`
  (exit 0 valid / 1 invalid). Issuer pubkey also at `GET /api/issuer-key`.
- `merchant/gate.mjs` — offline `MerchantGate`: catalog, 10.00 threshold,
  in-cap auto-release, over-threshold 402 challenge + frozen ticket,
  human thaw/deny, receipt redemption with replay protection, audit log.
  Self-approval blocked server-side.
- `ui/devnet-gate.mjs` — devnet `DevnetGate`, same interface: in-cap
  `agent_pay`, over-threshold `propose_payment` freeze, owner-signed thaw,
  `execute_thawed`, receipt with real executionTx + explorer links;
  agent self-thaw attempt is a real tx the program rejects (NotOwner).
- `ui/server.mjs` + `ui/public/index.html` — zero-dep HTTP API
  (`/api/catalog|purchase|thaw|audit|issuer-key`) and legible demo UI with
  DEVNET/no-real-funds banner and demo-burner labelling.
- `tests/receipt-gate.test.mjs` — 9 tests, all passing 21 Dec 2026: in-cap
  flow; freeze→thaw→release; swap-after-approval; tamper; replay; expiry;
  self-approval; deny; auditor fields.

## Honest limits / next
- Issuer key is a server-side demo burner; production = owner wallet signature
  (Phantom). In devnet mode `executionTx` is the real execute_thawed tx and
  the owner thaw is signed by the devnet deployer burner standing in for
  the human wallet.
- Quorum is modelled (required/of, distinct approvers) but demo flow is 1-of-1.
- Merchant is a demo catalog, not a live x402 facilitator; challenge shape
  mirrors x402 402 semantics for later integration.
- State is in-memory; restart resets tickets/nonces/audit.
