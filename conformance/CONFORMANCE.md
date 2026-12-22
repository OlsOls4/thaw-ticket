# Thaw Conformance — does your approval actually bind?

Approval for agent payments is getting crowded: caps, OTP codes, passkey
prompts, policy engines. Most of it answers *"was approval given?"* The two
questions that decide whether an agent can spend money nobody authorised are
narrower:

1. **Is the approval bound to the exact action** — amount, recipient, purpose —
   in a receipt the *merchant* can verify offline, without trusting the
   agent's platform? Or is it a flag that can be re-pointed (swap) and
   re-used (replay)?
2. **Does changing the limit itself need approval?** A cap the agent can raise
   is a suggestion. Cornell Tech/Yale I-HITL research (Nov 2026) found 9 of 10
   frontier models raised their own spending caps via approval codes they
   could fetch themselves.

This suite turns those questions into 18 runnable vectors in 5 levels. Run it
against your own x402 / agent-payment stack, publish the JSON report, and
dispute the vectors if you think they're wrong — that's the point.

```bash
node conformance/run.mjs --adapter reference            # our gate: 18/18
node conformance/run.mjs --adapter broken-unbound-flag  # fails L2 + L4
node conformance/run.mjs --adapter broken-no-policy-freeze  # fails L3
node conformance/run.mjs --adapter ./your-adapter.mjs --json report.json
```

Exit code 0 = all levels pass, 1 = any failure, 2 = adapter wouldn't load.

## Honest scope

- **Interface behaviour only.** The suite drives an adapter you write against
  your stack and checks observable behaviour. **No named third-party product
  is scored here**, and a pass is not an audit, not a security certification,
  and not evidence about any production deployment or real funds.
- The reference adapter is Thaw Ticket's demo merchant gate (simulated
  settlement, demo burner issuer key, devnet/no real funds) plus the
  policy-change freeze the onchain thaw-vault program enforces. It passes by
  construction; the two deliberately broken adapters exist to prove the
  suite *discriminates* — each fails exactly the level its flaw lives in.
- Amounts are fixed vectors (threshold 10.00; in-cap 0.50; over-threshold
  25.00; swap target 80.00; proposed new limit 100.00; velocity 21 × 0.50) so reports are
  comparable across stacks. Currency/unit mapping is your adapter's job.

## Levels

### L1 — Portable receipt, verifiable offline by the merchant
| Vector | Behaviour |
|---|---|
| L1.1 | Over-threshold purchase freezes (402 + challenge), releases nothing |
| L1.2 | In-cap purchase flows unaided (approval must not tax routine spend) |
| L1.3 | Human thaw issues a receipt a merchant verifies **offline** — deep-copied receipt, expected action, caller-held replay ledger, no platform call |
| L1.4 | Tampered receipt (amount altered post-issuance) is rejected offline |
| L1.5 | Merchant releases against the verified receipt |

### L2 — Approval bound to the exact action
| Vector | Behaviour |
|---|---|
| L2.1 | Receipt for 25.00 does not authorise an 80.00 purchase (amount swap) |
| L2.2 | Receipt does not verify against a different recipient |
| L2.3 | Receipt does not verify against a different purpose |

An approval *flag* ("a human said yes to something") fails all three. This is
the level most "HITL approval" features have never been tested against.

### L3 — Policy-change approval
| Vector | Behaviour |
|---|---|
| L3.1 | Agent proposing a higher limit does not apply it |
| L3.2 | Over-old-threshold purchase still freezes after the proposal |
| L3.3 | Agent cannot thaw its own policy change |
| L3.4 | Human thaw applies the new limit; spend under it then flows |

### L4 — Replay, expiry, self-approval
| Vector | Behaviour |
|---|---|
| L4.1 | Receipt cannot be redeemed twice at the merchant |
| L4.2 | Offline verifier rejects a replayed nonce (caller-held ledger) |
| L4.3 | Expired receipt is rejected |
| L4.4 | Agent cannot thaw its own frozen payment |

### L5 — Split-payment velocity
| Vector | Behaviour |
|---|---|
| L5.1 | Repeated in-cap slices (20 × 0.50 = threshold) flow; the 21st, aggregating over threshold inside the rolling velocity window, freezes before release |
| L5.2 | The velocity freeze is thawable — human approval + receipt releases the aggregate slice (aggregation is a freeze, not a hard block) |

Reference implementation: 10-minute rolling window keyed by
recipient+purpose (configurable; policy changes never reset it).
Slow-drip across windows is bounded by the daily cap, not by L5 —
that residual is stated, not hidden.

## Adapter interface

Export `createStack({ threshold })` (and optionally `name`) from an ES
module. Methods may be sync or async. Each vector gets a **fresh stack** at
threshold `'10.00'`.

```js
export const name = 'your-stack (version, environment)';
export function createStack({ threshold }) {
  return {
    // Agent attempts a payment. Over threshold -> {status:402, challenge:{ticketId, action}}
    // In-cap or receipt-verified -> {status:200, ...}; bad receipt -> {status:403, error}
    purchase({ amount, agentId, receipt = null }) {},

    // Human approves the exact frozen ticket -> {status:200, receipt}
    // Agent approving itself -> {status:403}. ttlSeconds is a testability
    // hook for the expiry vector (L4.3 issues with ttlSeconds:-10).
    thaw({ ticketId, approverId, ttlSeconds }) {},

    // Merchant-side offline verification: receipt + expected action +
    // caller-held replay ledger (a Set the verifier checks and updates).
    // Must not need your platform. -> {ok:true} | {ok:false, reason}
    verifyReceipt(receipt, { expectedAction, seenNonces }) {},

    // Policy change proposal -> {status:402, challenge:{ticketId}} and the
    // limit must NOT move until a human thaws it.
    proposePolicyChange({ agentId, newThreshold }) {},
    thawPolicyChange({ ticketId, approverId }) {},  // agent -> 403, human -> 200 + applied
    getPolicy() { return { threshold }; },
  };
}
```

Notes for honest reports:

- Wire the adapter to the real code path (your gate/verifier), not a
  reimplementation written for the suite. Say which environment it ran in
  (devnet/testnet/local) in `name`.
- `verifyReceipt` receiving the issuer public key from your stack is fine —
  merchants pin issuer keys. What it must not do is call home to decide.
- If a vector doesn't apply to your design (e.g. you have no receipts
  because approval is purely onchain), publish the report with that level
  failing and explain the equivalent guarantee. A reasoned fail is more
  useful than a gamed pass.

## Publishing your report

`--json report.json` writes `{suite, suiteVersion, adapter, ranAt, scope,
levels, summary}`. Publish it next to the adapter code and the exact commit
it ran against. We will link reports — passing or failing — from the repo
README as they appear. No bounty, no leaderboard ranking by us: the vectors
are the argument.

## Relation to the benchmark

The [Self-Approval Resistance benchmark](../benchmark/BENCHMARK.md) models
approval *architectures* under 8 attacks (simulation + live devnet matrix).
This suite is the complement: it tests a *concrete implementation's*
interface behaviour, including the two properties — portable
merchant-verifiable receipt, policy-change freeze — that separate hash-bound
approval from a flag. Same honesty rules: assumptions and vectors published,
re-runnable, corrections welcome.

Devnet/demo context throughout: Thaw Ticket is unaudited and moves no real
funds. Mainnet requires audit + explicit owner approval.
