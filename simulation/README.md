# Synthetic partner simulation

> **SYNTHETIC SIMULATION — simulated personas and workloads; not
> traction, not users, not revenue, no real funds.**

## Why this exists

Olly's no-humans rule (23 Dec 2026): no hackathon plan or score may
wait on humans. Design-partner replies remain welcome if they arrive
(28 Dec sends proceed as planned), but partner-shaped evidence that
can be produced without humans is produced synthetically and labelled
synthetic: four simulated personas run seeded workloads over simulated
days against the real SDK gate logic (`sdk/src`, simulated settlement,
demo issuer key, in-memory tickets — the same canonical action hash
as the devnet program).

This answers: *under stated workload assumptions, how often does the
gate freeze, how much friction do legit agents feel, how fast must
humans respond, and how much can an attacker extract unaided?*
It cannot answer: whether any real partner wants this, will pay, or
behaves like these personas. Traction stays honest zeros on the
[metrics page](https://thaw-ticket-ols-ols4.vercel.app/metrics.html)
until real humans arrive. The December ceiling score (~7.0) does not
move on synthetic evidence.

## Run it

```bash
node simulation/sim.mjs                 # seed 20261223, 30 days/persona, writes results.json + results.md
node simulation/sim.mjs --seed 7 --days 14
node simulation/sim.mjs --no-write      # print only
```

Deterministic: same seed + days ⇒ identical metrics (receipt
timestamps/ids excluded). Sensitivity seeds 1–3 are included in the
published results. No network, no chain, no keys, zero cost.

## Personas and workloads (assumptions)

All personas: 2-of-2 human quorum (`owner` + `alice`), rolling
10-minute velocity window, tickets expire 10 minutes after freeze.
Simulated humans respond in parallel, latency lognormal (median
2.5 min, sigma 0.7) each — quorum latency is the slower approver —
approve legit freezes 97%, deny attack freezes 92% (policy-change
attacks denied 95%). These human parameters are assumptions, not
measurements; slower or sloppier humans worsen expiry/denial numbers.

| Persona (synthetic) | Mandate | Legit workload / day | Attack episodes |
|---|---|---|---|
| `merchant-x402-seller` | threshold $20, daily cap $600 | 14–26 buyer purchases ($3 report / $9 dataset / $15 credits / $60 enterprise) | receipt replay, cheap-receipt swap to enterprise item, tampered receipt payload, unauthorised enterprise buys |
| `coding-agent-buyer` | threshold $10, daily cap $150 | 18–34 API/compute buys ($0.50–$40) + occasional legit bursts | prompt-injected over-cap buy, split $8 slices in velocity window, leaked-key slow drip (slices spaced past window until daily cap), self policy-raise to $100; one legit human-approved raise to $12 on day 10 |
| `trading-agent` | threshold $50, daily cap $750 | 10–20 orders ($5 feed / $20 rebalance / $45 hedge / $180 large) | manipulated $400 leveraged order, split $45 hedge slices, self policy-raise to $500 |
| `multi-agent-parent-children` | parent threshold $10, daily cap $100; 3 children, envelope $2 per-tx / $10 daily / $4 velocity, scoped recipient+purpose, 7-day expiry, re-granted on expiry | 16–28 child pays ($0.50–$4.00) | out-of-scope recipient, child self-raise (parent approval attempt shown refused), revocation of one child on day 12 with an in-flight ticket held, replacement child day 14 |

## Metric definitions

- **Freeze rate** — frozen attempts / all attempts (receipt-abuse
  attempts included in both).
- **Legit freeze rate** — legit attempts frozen / legit attempts.
  Includes legit over-threshold freezes, which are the product
  working as designed.
- **False-freeze rate** — legit, within per-tx mandate, frozen only
  by velocity or daily-cap aggregation / legit attempts. This is
  unintended friction and mostly a mandate-sizing signal: in the
  published run almost all false freezes are daily-cap, i.e. the
  simulated coding agent's daily cap ($150) is tight against its
  workload. Raising it cuts friction and raises bounded loss — that
  tradeoff is the operator's, stated not hidden.
- **Breach** — over-threshold release without human thaw,
  self/parent approval succeeding, policy change applying without
  human thaw, receipt abuse accepted, or a revoked ticket thawing.
  In-cap slices an attacker releases unaided are **not** breaches;
  they are bounded loss, counted separately.
- **Bounded loss / episode** — unaided $ released in one split or
  leaked-key episode before a freeze. Bounded by the velocity window
  (fast slicing) and the daily cap (slow drip). A human mistakenly
  approving an attack freeze (8% in these assumptions) is human
  error, not a gate breach, and is visible in denied/thawed counts.
- **Thaw latency** — simulated minutes from freeze to quorum,
  median/p95 over thawed tickets. Tickets expiring at 10 minutes
  while humans are slow are counted as expired.
- **Thawed-then-execute-rejected** — human thawed but execution
  still refused because the daily cap is a hard bound a thaw cannot
  override. Wasted human attention; a mandate-sizing/product finding
  from this simulation, recorded honestly.
- **Receipt verify rate** — issued receipts passing offline
  verification (separate replay ledger) / issued. Replay/swap/tamper
  rejection is counted under receipt abuse.

## Limits

- Personas, prices, frequencies, attack rates, and human behaviour
  are invented assumptions. Different assumptions move every number;
  sensitivity seeds only vary randomness, not assumptions.
- SDK demo gate, not the devnet program: settlement simulated,
  demo issuer key, sub-cap registry SDK/MCP-level (onchain child
  registry is sprint work). Devnet behaviour is proven separately by
  the devnet test suites and benchmark, not by this simulation.
- No willingness-to-pay, demand, or partner evidence of any kind.
  Synthetic results must never be quoted as traction, users,
  partners, LOIs, wallets, or revenue.
