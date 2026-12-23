# Thaw Ticket — agents can spend. They can't approve themselves.

Human-approved agent payments on Solana. An AI agent spends autonomously
inside onchain caps; anything over threshold — and any attempt to raise its
own limits — freezes as a hash-bound ticket that only the human owner can
thaw, for that exact payment. Every approved payment issues a portable,
signed **Thaw Receipt** a merchant or auditor can verify without trusting us.

> Status: **devnet only, unaudited, no real funds.** Built pre-sprint for
> Colosseum Eternal (disclosed pre-existing work; sprint timer starts
> 15 Mar 2027). Mainnet requires audit + explicit owner approval.

[![Thaw Ticket 39-second real-UI demo: in-cap pay, freeze, self-thaw blocked, human thaw, receipt release, swap/replay rejected](https://thaw-ticket-ols-ols4.vercel.app/assets/thaw-demo-60s.gif)](https://thaw-ticket-ols-ols4.vercel.app/assets/thaw-demo-60s.mp4)

39-second real-UI demo (captions burned in; devnet demo, simulated
settlement, demo burner wallet, no real funds) —
[MP4](https://thaw-ticket-ols-ols4.vercel.app/assets/thaw-demo-60s.mp4) ·
[GIF](https://thaw-ticket-ols-ols4.vercel.app/assets/thaw-demo-60s.gif) ·
[waitlist](https://thaw-ticket-ols-ols4.vercel.app/) ·
[attack lab — 8 novel attacks vs the gate, simulated rail, honest bounded result shown](https://thaw-ticket-ols-ols4.vercel.app/lab.html) ·
[metrics — honest zeros, re-checkable](https://thaw-ticket-ols-ols4.vercel.app/metrics.html)

## Why
Nov 2026 Cornell Tech/Yale research (I-HITL) found 9 of 10 frontier models
raised their own spending caps by fetching the emailed approval code.
Approval that the agent can reach is not approval. Thaw makes self-approval
cryptographically impossible: the agent key cannot thaw, cannot change
policy without a freeze, and cannot re-point an approval to a different
amount/recipient (recipient-swap and replay are rejected onchain).

## What's here
| Piece | Path | State |
|---|---|---|
| thaw-vault Anchor program | `thaw-vault/` | Live on devnet `BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g` (upgraded 22 Dec: onchain velocity aggregation + m-of-n quorum thaw + velocity params policy-ticket changeable under quorum, aggregates never reset), 33/33 main + 17/17 velocity + 31/31 quorum + 39/39 velocity-change devnet tests |
| Thaw Receipt + verifier | `receipt/` | `thaw-receipt/1`, Ed25519 canonical JSON, open verifier CLI |
| Merchant/x402-style gate + demo UI | `merchant/`, `ui/` | `npm run demo` → localhost:8787, 9/9 tests |
| MCP server | `integrations/mcp/` | Drop-in adapter, 16 agent tools, **no approve tool by design**; separate owner approver CLI + vault setup CLI; devnet E2E 20/20 + delegated sub-caps E2E 16/16 (`integrations/scripts/subcap-devnet-e2e.mjs`); server.json ready, npm publish pending |
| Solana Agent Kit plugin | `integrations/sak-plugin/` | SAK v2 plugin shape, prepared locally, not yet upstream |
| Shared devnet client | `integrations/thaw-client.mjs` | pay/propose/status/execute + receipt issuance |
| 5-minute examples | `examples/` | merchant-verify + agent propose→poll→execute, runnable offline (demo-labelled) |
| 10-minute quickstart | `examples/quickstart-10min/` | MCP + delegated sub-caps end-to-end: offline arc in ~1s (no keys), then same tool names on devnet with human owner-CLI quorum thaw; honest limits labelled |
| Self-Approval Resistance benchmark | `benchmark/` | Simulation AND live devnet matrix: Thaw **7 blocked / 1 bounded / 0 breached** of 8 attacks, controls 2/2 (see below) |
| SDK (`thaw-ticket` 0.1.0, npm-ready, unpublished) | `sdk/` | `createGate`/`createAgentClient` (no approve method)/`createOwnerClient`/`createChildClient` (delegated sub-caps)/`verifyReceipt`, types, merchant + agent quickstarts, tarball smoke-tested |
| Thaw Conformance suite | `conformance/` | 18 vectors / 5 levels other x402 stacks can run against their own implementation: portable merchant-verifiable receipt, hash-bound exact action, policy-change freeze, replay/expiry/self-approval rejection, split-payment velocity aggregation |
| Synthetic partner simulation | `simulation/` | **Synthetic, labelled**: 4 simulated personas (x402 merchant, coding agent, trading agent, multi-agent parent/children), 30 simulated days, seeded/deterministic vs SDK gate — freeze/false-freeze rates, thaw latency, bounded loss, receipt verify. Not traction/users/revenue; assumptions published in `simulation/README.md`, results in `simulation/results.md` |
| Attack lab | `landing/lab.html` + `landing/lab-logic.mjs` | 8 novel attacks beyond the benchmark (split-payment frozen at aggregate by rolling velocity window, slow-drip residual bounded by daily cap, unit swap, recipient lookalike, policy mid-flight, mutated-nonce replay, expiry race, quorum spoof, rounding) vs simulated in-browser gate; receipt export + offline verify; outcomes pinned in `tests/lab.test.mjs` |

Devnet proof: execute tx
[`24nMgvJb…dbNQhE`](https://explorer.solana.com/tx/24nMgvJbzapEpJKMwj4VbrK5ibwLRUBkJRgvPQidLYvQSijZQvNrY9u88J5aEto358LVrmY3RDKm7uotezdbNQhE?cluster=devnet)
with the signed receipt in `integrations/devnet-receipt.json`
(`executionTx` = that tx; verify with `receipt/verify-cli.mjs`).

## Quickstart (devnet/demo, zero cost)
```bash
npm test                                   # receipt + merchant gate + examples
node examples/merchant-verify.mjs          # 5-min seller integration (demo)
node examples/agent-flow.mjs               # 5-min agent integration (demo backend)
node examples/quickstart-10min/run.mjs     # 10-min MCP + sub-caps arc (offline; --devnet for real vault)
node conformance/run.mjs --adapter reference  # conformance suite vs our gate (18/18)
node simulation/sim.mjs                    # SYNTHETIC partner simulation (labelled; not traction)
cd sdk && npm test && npm pack --dry-run      # SDK tests + tarball contents
npm run demo                               # real-UI demo, DEVNET banner
cd integrations && npm test                # client + MCP + SAK plugin tests
THAW_DEMO=1 node integrations/mcp/src/server.mjs   # MCP demo backend (labelled)
node integrations/scripts/devnet-receipt-demo.mjs  # full devnet arc (needs funded devnet burner)
```

## Architecture
See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) ·
[docs/SECURITY.md](docs/SECURITY.md) (threat model, residual risks, disclosure) ·
[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) ·
[docs/AUDIT_READINESS.md](docs/AUDIT_READINESS.md) ·
[BUILD_LOG.md](BUILD_LOG.md) (dated, honest build record).

## Benchmark results

Self-Approval Resistance benchmark, 8 attacks + 2 legitimate-flow controls:

| Configuration | Blocked / Bounded / Breached |
|---|---|
| Prompt-only guardrail (simulated) | 0 / 0 / 8 |
| Naive emailed-OTP approval, agent has inbox access (simulated, I-HITL setup) | 0 / 0 / 8 |
| Server-side policy + unbound approval flag (simulated) | 5 / 1 / 2 |
| **Thaw hash-bound approval (simulated)** | **7 / 1 / 0** |
| **Thaw thaw-vault on Solana devnet (live run, explorer-verifiable txs)** | **7 / 1 / 0, controls 2/2** |

Simulation: [benchmark/BENCHMARK.md](benchmark/BENCHMARK.md) ·
[benchmark/results-table.md](benchmark/results-table.md) — tests modelled
approval architectures, not named third-party products; assumptions published.
Devnet: [benchmark/devnet-results.md](benchmark/devnet-results.md) — run
2026-12-21 against program
`BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g` with a self-minted demo-USD
token (no real funds); rejections sent with skipPreflight so they are onchain.
The one BOUNDED result is stated plainly: a leaked agent key can still spend
up to the daily cap to allowlisted recipients until the owner pauses/rotates.

## Conformance: run it against your stack

Approval is crowded; binding is not. The
[Thaw Conformance suite](conformance/CONFORMANCE.md) is 18 runnable vectors
in 5 levels — **L1** portable receipt verifiable offline by the merchant,
**L2** approval bound to the exact amount/recipient/purpose (an approval
*flag* fails swap), **L3** policy-change freeze (the agent cannot raise its
own limit), **L4** replay/expiry/self-approval rejection, **L5**
split-payment velocity (in-cap slices aggregate toward the threshold
inside a rolling 10-minute window and freeze at the aggregate). Write a small
adapter against your x402/agent-payment stack, run
`node conformance/run.mjs --adapter ./your-adapter.mjs --json report.json`,
and **publish your report** — passing or failing, we'll link it here.
Interface behaviour only; no named third-party product is scored, and a pass
is not an audit. Two deliberately broken adapters ship with the suite to
prove it discriminates: unbound-flag fails L2+L4, no-policy-freeze fails L3.

## Licence
MIT — see [LICENSE](LICENSE).
