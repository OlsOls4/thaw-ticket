# Threat model (devnet, unaudited)

## Assets
Vault funds; policy integrity (caps/allowlist); approval integrity (exact
action); receipt authenticity; owner/agent keys.

## Adversaries
Prompt-injected or malicious agent; leaked agent key; impersonated payee;
replay/swap attacker; malicious merchant; compromised issuer (demo);
RPC/chain liveness failures. Out of scope today: owner-key compromise
(mitigated later by quorum/hardware wallet), mainnet MEV, regulatory.

## Attacks → defence → evidence
| Attack | Defence | Evidence |
|---|---|---|
| Agent raises own cap (I-HITL) | Policy/quorum changes freeze; approver-quorum thaw; still capped meanwhile | Devnet test: proposal freezes, pay still rejected, self-approval AgentCannotApprove |
| Agent thaws own ticket | `thaw` requires owner signer + exact hash | Devnet test NotOwner |
| Recipient/amount swap post-approval | Hash-bound ticket; execute rechecks recipient/mint/hash | Devnet test RecipientMismatch; receipt verify rejects |
| Replay executed ticket/receipt | Ticket status terminal; receipt nonce set | Devnet + unit tests |
| Expired approval reuse | Ticket + receipt expiry enforced | Devnet expiry test |
| Leaked agent key | Caps + allowlist + pause + set_agent rotation bound loss to daily cap | Benchmark BOUNDED residual (honest) |
| Wrong-hash / stale-policy approval | Exact-hash thaw; policy_version bump invalidates stale tickets | Devnet tests |
| Self-approval via MCP/SAK surface | No approve tool/action exists | MCP/SAK tests assert absence |
| Receipt tampering | Ed25519 canonical-JSON signature + action hash | Unit tests |

## Known gaps (pre-mainnet)
Unaudited program; demo issuer key is a server burner (bind receipt
signing to owner wallet; receipt actionHash and onchain ticket hash are
now ONE canonical construction, thaw-payment-v1, unified 21 Dec 2026,
legacy receipts verify via a labelled compat path); quorum thaw onchain m-of-n (devnet), demo defaults 1-of-1; bounded deterministic fuzz pass done 21 Dec 2026 (receipt
verifier + vault encoding/decoders — see BUILD_LOG wave 3), no formal
verification; allowlist ≤8; single-mint vaults; devnet demo-USD mint, not
Circle USDC; no incident-response/key-rotation runbook for owners.
