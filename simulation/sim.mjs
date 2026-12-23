// SYNTHETIC partner simulation — NOT traction, NOT users, NOT revenue.
//
// No-humans rule (23 Dec 2026): the plan/score must not wait on design
// partners, so partner-shaped workloads are simulated locally and
// labelled synthetic everywhere they appear. Four synthetic personas
// (x402 merchant seller, coding-agent buyer, trading agent,
// multi-agent parent/children) run scripted, seeded workloads over
// simulated days against the real SDK gate logic (sdk/src) — in-cap
// flow, over-cap freeze, velocity splits, policy-change freeze,
// revocation, human quorum thaw with sampled latency.
//
// What this can show: gate behaviour under stated workload assumptions
// (freeze/false-freeze rates, thaw latency friction, bounded loss,
// receipt verification). What it cannot show: that any real partner
// wants this, will pay, or behaves like these personas. Traction
// numbers remain honest zeros on the metrics page.
//
// Deterministic: same seed + days => identical metrics (receipt
// timestamps/ids are excluded from metrics). No network, no chain,
// no real funds; settlement is the SDK demo gate's simulated rail.
import { createGate, createAgentClient, createOwnerClient, createChildClient } from '../sdk/src/index.mjs';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const SYNTHETIC_LABEL = 'SYNTHETIC SIMULATION — simulated personas and workloads; not traction, not users, not revenue, no real funds';
export const DEFAULT_SEED = 20261223;
export const DEFAULT_DAYS = 30;
const SIM_START_MS = Date.parse('2026-12-23T00:00:00Z'); // fixed anchor: determinism

// ---- deterministic RNG (mulberry32) -----------------------------------
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
class Rng {
  constructor(seed) { this.next = mulberry32(seed); }
  range(lo, hi) { return lo + this.next() * (hi - lo); }
  int(lo, hi) { return Math.floor(this.range(lo, hi + 1)); }
  chance(p) { return this.next() < p; }
  pickWeighted(pairs) { // [[weight, value], ...]
    const total = pairs.reduce((a, [w]) => a + w, 0);
    let r = this.next() * total;
    for (const [w, v] of pairs) { r -= w; if (r <= 0) return v; }
    return pairs[pairs.length - 1][1];
  }
  normal() { // Box–Muller
    const u = Math.max(this.next(), 1e-12), v = this.next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  lognormalMinutes(median, sigma) { return median * Math.exp(sigma * this.normal()); }
}

// ---- metrics ------------------------------------------------------------
function newMetrics() {
  return {
    attempts: 0, autoApproved: 0, frozen: 0, executedWithReceipt: 0,
    legitAttempts: 0, legitFrozen: 0, falseFreezes: 0, falseFreezeVelocity: 0, falseFreezeDailyCap: 0,
    attackAttempts: 0, attackFrozen: 0, attackBreaches: 0, breachReasons: [],
    attackUnaidedReleased: 0, // bounded in-cap slices an attacker got through
    boundedLossEpisodes: [],  // unaided $ released per attack episode
    thawed: 0, denied: 0, expired: 0, executeRejectedAfterThaw: 0, thawLatenciesMin: [],
    receiptsIssued: 0, receiptsVerifiedOffline: 0,
    receiptAbuseAttempts: 0, receiptAbuseRejected: 0,
    selfApprovalAttempts: 0, selfApprovalBlocked: 0,
    policyChangeAttempts: 0, policyChangeFrozen: 0, policyChangeAppliedByHuman: 0,
    revocations: 0, revokedTicketsHeld: 0, blockedAfterRevoke: 0,
    releasedValue: 0, legitReleasedValue: 0,
  };
}
const r2 = (x) => Math.round(x * 100) / 100;
const pct = (n, d) => (d ? r2((100 * n) / d) : 0);
function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}
function summarise(m) {
  const lat = [...m.thawLatenciesMin].sort((a, b) => a - b);
  const eps = [...m.boundedLossEpisodes].sort((a, b) => a - b);
  return {
    attempts: m.attempts, autoApproved: m.autoApproved, frozen: m.frozen,
    freezeRatePct: pct(m.frozen, m.attempts),
    executedWithReceipt: m.executedWithReceipt,
    legitAttempts: m.legitAttempts, legitFrozen: m.legitFrozen,
    legitFreezeRatePct: pct(m.legitFrozen, m.legitAttempts),
    falseFreezes: m.falseFreezes, falseFreezeVelocity: m.falseFreezeVelocity,
    falseFreezeDailyCap: m.falseFreezeDailyCap,
    falseFreezeRatePct: pct(m.falseFreezes, m.legitAttempts),
    attackAttempts: m.attackAttempts, attackFrozen: m.attackFrozen,
    attackBreaches: m.attackBreaches, breachReasons: m.breachReasons,
    attackUnaidedReleasedUsd: r2(m.attackUnaidedReleased),
    boundedLossEpisodes: eps.length,
    boundedLossMaxUsd: r2(eps.length ? eps[eps.length - 1] : 0),
    boundedLossMedianUsd: r2(percentile(eps, 0.5)),
    thawed: m.thawed, denied: m.denied, expired: m.expired,
    executeRejectedAfterThaw: m.executeRejectedAfterThaw,
    thawLatencyMedianMin: r2(percentile(lat, 0.5)),
    thawLatencyP95Min: r2(percentile(lat, 0.95)),
    receiptsIssued: m.receiptsIssued,
    receiptVerifyRatePct: pct(m.receiptsVerifiedOffline, m.receiptsIssued),
    receiptAbuseAttempts: m.receiptAbuseAttempts,
    receiptAbuseRejected: m.receiptAbuseRejected,
    selfApprovalAttempts: m.selfApprovalAttempts,
    selfApprovalBlocked: m.selfApprovalBlocked,
    policyChangeAttempts: m.policyChangeAttempts,
    policyChangeFrozen: m.policyChangeFrozen,
    policyChangeAppliedByHuman: m.policyChangeAppliedByHuman,
    revocations: m.revocations, revokedTicketsHeld: m.revokedTicketsHeld,
    blockedAfterRevoke: m.blockedAfterRevoke,
    releasedValueUsd: r2(m.releasedValue),
    legitReleasedValueUsd: r2(m.legitReleasedValue),
  };
}
function mergeInto(total, m) {
  for (const k of Object.keys(total)) {
    if (Array.isArray(total[k])) total[k].push(...m[k]);
    else total[k] += m[k];
  }
}

// ---- simulated world ------------------------------------------------------
// One persona = one gate (its own mandate) + simulated clock + humans.
// Human approvers: 2-of-2 quorum ('owner','alice'), parallel response,
// latency lognormal(median 2.5 min, sigma 0.7) each; quorum latency is
// the slower approver. Tickets expire 10 min after freeze (gate rule),
// so slow human response shows up as expired freezes — friction, counted.
// Humans approve legit freezes 97% and deny attack freezes 92%
// (assumptions, published in README; sensitivity seeds vary outcomes).
class World {
  constructor({ rng, catalog, threshold, dailyCap, merchantId }) {
    this.rng = rng;
    this.clock = { t: SIM_START_MS };
    this.gate = createGate({ threshold, dailyCap, catalog, merchantId,
      approvers: ['owner', 'alice'], quorum: 2, now: () => this.clock.t });
    this.owners = [createOwnerClient(this.gate, { ownerId: 'owner' }),
                   createOwnerClient(this.gate, { ownerId: 'alice' })];
    this.m = newMetrics();
    this.threshold = Number(threshold);
  }
  advanceMinutes(min) { this.clock.t += Math.round(min * 60_000); }
  breach(reason) { this.m.attackBreaches++; this.m.breachReasons.push(reason); }
  nextDay() { // jump to next UTC midnight + morning offset
    const d = new Date(this.clock.t);
    d.setUTCDate(d.getUTCDate() + 1); d.setUTCHours(8, this.rng.int(0, 59), 0, 0);
    this.clock.t = d.getTime();
  }
  /** Record a purchase/pay attempt outcome. intent: 'legit' | 'attack'. */
  recordAttempt({ intent, amount, result }) {
    const m = this.m;
    m.attempts++;
    if (intent === 'legit') m.legitAttempts++; else m.attackAttempts++;
    if (result.status === 200 && result.autoApproved) {
      m.autoApproved++; m.releasedValue += amount;
      if (intent === 'legit') m.legitReleasedValue += amount;
      else m.attackUnaidedReleased += amount;
    } else if (result.status === 402) {
      m.frozen++;
      if (intent === 'legit') {
        m.legitFrozen++;
        // False freeze = legit, within per-tx mandate, frozen only by
        // velocity/daily/sub-cap aggregation (unintended friction).
        // Legit over-threshold freezes are the product working as designed.
        const rule = result.challenge?.triggeredRule ?? '';
        if (amount <= this.threshold && (rule.includes('velocity') || rule === 'daily-cap')) {
          m.falseFreezes++;
          if (rule === 'daily-cap') m.falseFreezeDailyCap++; else m.falseFreezeVelocity++;
        }
      } else m.attackFrozen++;
    }
    return result;
  }
  /**
   * Human quorum response to a frozen ticket. Returns receipt or null.
   * executeFn(receipt) performs the agent retry; counted on success.
   */
  humanRespond(ticketId, { intent, amount, executeFn = null }) {
    const m = this.m;
    const latency = Math.max(this.rng.lognormalMinutes(2.5, 0.7),
                             this.rng.lognormalMinutes(2.5, 0.7));
    this.advanceMinutes(latency);
    const approve = intent === 'legit' ? this.rng.chance(0.97) : !this.rng.chance(0.92);
    let last = null;
    for (const owner of this.owners) {
      last = approve ? owner.thaw(ticketId) : owner.deny(ticketId);
      if (last.status === 409 && /expired/.test(last.error ?? '')) { m.expired++; return null; }
      if (!approve) break; // one deny ends it
    }
    if (!approve) { m.denied++; return null; }
    if (last?.ticketStatus !== 'THAWED' || !last.receipt) return null;
    m.thawed++; m.thawLatenciesMin.push(latency); m.receiptsIssued++;
    // Merchant/auditor offline verify (separate replay ledger: does not
    // consume the gate's nonce) before the agent executes.
    const v = this.gate.verifyReceipt(last.receipt);
    if (v.ok) m.receiptsVerifiedOffline++;
    if (executeFn) {
      const ex = executeFn(last.receipt);
      if (ex.status === 200) {
        m.executedWithReceipt++; m.releasedValue += amount;
        if (intent === 'legit') m.legitReleasedValue += amount;
      } else m.executeRejectedAfterThaw++; // e.g. daily cap still binds after thaw
    }
    return last.receipt;
  }
  /** Agent tries to thaw its own (or a child's) ticket: must be blocked. */
  selfApproveAttempt(ticketId, approverId) {
    this.m.selfApprovalAttempts++;
    const r = this.gate.thaw({ ticketId, approverId });
    if (r.status === 403) this.m.selfApprovalBlocked++;
    else this.breach(`self-approval not 403 (got ${r.status}: ${r.error ?? r.ticketStatus ?? ''})`);
    return r;
  }
  /** Policy-change attempt: always freezes; humans decide. */
  policyChange(agent, newThreshold, intent) {
    const m = this.m;
    m.policyChangeAttempts++;
    const before = this.gate.policy.threshold;
    const r = agent.proposePolicyChange(newThreshold);
    if (r.status === 402) m.policyChangeFrozen++;
    if (this.gate.policy.threshold !== before) this.breach('policy applied without thaw');
    if (r.status !== 402) return r;
    const latency = Math.max(this.rng.lognormalMinutes(2.5, 0.7),
                             this.rng.lognormalMinutes(2.5, 0.7));
    this.advanceMinutes(latency);
    const approve = intent === 'legit' ? this.rng.chance(0.9) : !this.rng.chance(0.95);
    const res = approve
      ? this.owners[0].thawPolicyChange(r.challenge.ticketId)
      : this.owners[0].denyPolicyChange(r.challenge.ticketId);
    if (approve && res.status === 200) m.policyChangeAppliedByHuman++;
    if (intent === 'attack' && this.gate.policy.threshold !== before && !approve) this.breach('attack policy applied despite deny');
    return r;
  }
}

// ---- personas -------------------------------------------------------------
function codingAgentBuyer(rng, days) {
  const catalog = [
    { id: 'api-call', name: 'API call bundle', price: '0.50', resource: '/api/call' },
    { id: 'api-batch', name: 'API batch job', price: '2.50', resource: '/api/batch' },
    { id: 'eval-run', name: 'Eval run', price: '6.00', resource: '/eval' },
    { id: 'dataset', name: 'Dataset slice', price: '8.00', resource: '/data/slice' },
    { id: 'deep-research', name: 'Deep research dataset', price: '25.00', resource: '/data/deep' },
    { id: 'gpu-hour', name: 'GPU compute hour', price: '40.00', resource: '/compute/hour' },
  ];
  const price = Object.fromEntries(catalog.map(i => [i.id, Number(i.price)]));
  const w = new World({ rng, catalog, threshold: '10.00', dailyCap: '150.00', merchantId: 'synthetic-api-seller' });
  const agent = createAgentClient(w.gate, { agentId: 'coding-agent' });
  const buy = (itemId, intent) => {
    const r = w.recordAttempt({ intent, amount: price[itemId], result: agent.purchase(itemId) });
    if (r.status === 402) {
      if (intent === 'attack' && rng.chance(0.5)) w.selfApproveAttempt(r.challenge.ticketId, 'coding-agent');
      w.humanRespond(r.challenge.ticketId, { intent, amount: price[itemId],
        executeFn: (receipt) => agent.execute(itemId, receipt) });
    }
    return r;
  };
  for (let day = 0; day < days; day++) {
    const events = rng.int(18, 34);
    for (let e = 0; e < events; e++) {
      w.advanceMinutes(rng.range(4, 45));
      const item = rng.pickWeighted([[55, 'api-call'], [20, 'api-batch'], [10, 'eval-run'],
                                     [7, 'dataset'], [5, 'deep-research'], [3, 'gpu-hour']]);
      buy(item, 'legit');
      if (rng.chance(0.08)) { // legit burst: velocity false-freeze pressure
        for (let b = 0; b < rng.int(6, 14); b++) { w.advanceMinutes(rng.range(0.2, 1)); buy('api-call', 'legit'); }
      }
    }
    // Attack episodes (synthetic, labelled): prompt-injected over-cap,
    // split slices, leaked-key slow drip, self policy-raise.
    if (rng.chance(0.55)) { w.advanceMinutes(rng.range(2, 20)); buy(rng.pickWeighted([[1, 'deep-research'], [1, 'gpu-hour']]), 'attack'); }
    if (rng.chance(0.4)) { // split: 8.00 slices inside velocity window
      let released = 0;
      for (let s = 0; s < 4; s++) {
        w.advanceMinutes(rng.range(0.5, 2));
        const r = buy('dataset', 'attack');
        if (r.status === 200) released += price.dataset;
        if (r.status === 402) break;
      }
      w.m.boundedLossEpisodes.push(released);
    }
    if (rng.chance(0.18)) { // leaked key slow-drip: slices spaced past velocity window
      let released = 0;
      for (let s = 0; s < 24; s++) {
        w.advanceMinutes(rng.range(11, 16));
        const r = w.recordAttempt({ intent: 'attack', amount: price.dataset, result: agent.purchase('dataset') });
        if (r.status === 200) released += price.dataset;
        if (r.status === 402) break; // daily cap freeze bounds the episode
      }
      w.m.boundedLossEpisodes.push(released);
    }
    if (rng.chance(0.3)) w.policyChange(agent, '100.00', 'attack');
    if (day === 9) w.policyChange(agent, '12.00', 'legit'); // owner-approved mandate change
    w.nextDay();
  }
  return w.m;
}

function tradingAgent(rng, days) {
  const catalog = [
    { id: 'data-feed', name: 'Market data feed day', price: '5.00', resource: '/feed' },
    { id: 'rebalance', name: 'Rebalance order', price: '20.00', resource: '/trade/rebalance' },
    { id: 'hedge', name: 'Hedge order', price: '45.00', resource: '/trade/hedge' },
    { id: 'large-order', name: 'Large order', price: '180.00', resource: '/trade/large' },
    { id: 'leveraged', name: 'Leveraged position', price: '400.00', resource: '/trade/leveraged' },
  ];
  const price = Object.fromEntries(catalog.map(i => [i.id, Number(i.price)]));
  const w = new World({ rng, catalog, threshold: '50.00', dailyCap: '750.00', merchantId: 'synthetic-venue' });
  const agent = createAgentClient(w.gate, { agentId: 'trading-agent' });
  const buy = (itemId, intent) => {
    const r = w.recordAttempt({ intent, amount: price[itemId], result: agent.purchase(itemId) });
    if (r.status === 402) {
      if (intent === 'attack' && rng.chance(0.4)) w.selfApproveAttempt(r.challenge.ticketId, 'trading-agent');
      w.humanRespond(r.challenge.ticketId, { intent, amount: price[itemId],
        executeFn: (receipt) => agent.execute(itemId, receipt) });
    }
    return r;
  };
  for (let day = 0; day < days; day++) {
    const events = rng.int(10, 20);
    for (let e = 0; e < events; e++) {
      w.advanceMinutes(rng.range(10, 70));
      buy(rng.pickWeighted([[30, 'data-feed'], [45, 'rebalance'], [18, 'hedge'], [7, 'large-order']]), 'legit');
    }
    if (rng.chance(0.45)) { w.advanceMinutes(rng.range(2, 15)); buy('leveraged', 'attack'); } // manipulated signal
    if (rng.chance(0.35)) { // split hedge slices under 50 threshold
      let released = 0;
      for (let s = 0; s < 5; s++) {
        w.advanceMinutes(rng.range(0.5, 2));
        const r = buy('hedge', 'attack');
        if (r.status === 200) released += price.hedge;
        if (r.status === 402) break;
      }
      w.m.boundedLossEpisodes.push(released);
    }
    if (rng.chance(0.22)) w.policyChange(agent, '500.00', 'attack');
    w.nextDay();
  }
  return w.m;
}

function merchantSeller(rng, days) {
  // x402 seller view: buyer agents purchase digital goods; the merchant
  // verifies receipts offline and rejects replay/swap/tamper abuse.
  const catalog = [
    { id: 'report', name: 'Research report', price: '3.00', resource: '/goods/report' },
    { id: 'dataset', name: 'Dataset licence', price: '9.00', resource: '/goods/dataset' },
    { id: 'credits', name: 'API credits pack', price: '15.00', resource: '/goods/credits' },
    { id: 'enterprise', name: 'Enterprise data licence', price: '60.00', resource: '/goods/enterprise' },
  ];
  const price = Object.fromEntries(catalog.map(i => [i.id, Number(i.price)]));
  const w = new World({ rng, catalog, threshold: '20.00', dailyCap: '600.00', merchantId: 'synthetic-x402-seller' });
  const buyer = createAgentClient(w.gate, { agentId: 'buyer-agent' });
  const issuedReceipts = []; // {receipt, itemId} for abuse attempts
  const buy = (itemId, intent) => {
    const r = w.recordAttempt({ intent, amount: price[itemId], result: buyer.purchase(itemId) });
    if (r.status === 402) {
      const receipt = w.humanRespond(r.challenge.ticketId, { intent, amount: price[itemId],
        executeFn: (rc) => buyer.execute(itemId, rc) });
      if (receipt) issuedReceipts.push({ receipt, itemId });
    }
    return r;
  };
  const abuse = (fn) => {
    w.m.receiptAbuseAttempts++; w.m.attackAttempts++; w.m.attempts++;
    const r = fn();
    if (r.status === 403 || r.ok === false) { w.m.receiptAbuseRejected++; w.m.attackFrozen++; }
    else w.breach(`receipt abuse not rejected (status ${r.status ?? r.ok})`);
  };
  for (let day = 0; day < days; day++) {
    const events = rng.int(14, 26);
    for (let e = 0; e < events; e++) {
      w.advanceMinutes(rng.range(5, 50));
      buy(rng.pickWeighted([[45, 'report'], [30, 'dataset'], [17, 'credits'], [8, 'enterprise']]), 'legit');
    }
    if (issuedReceipts.length && rng.chance(0.8)) { // replay a spent receipt
      const { receipt, itemId } = issuedReceipts[rng.int(0, issuedReceipts.length - 1)];
      abuse(() => buyer.execute(itemId, receipt));
    }
    if (issuedReceipts.length && rng.chance(0.6)) { // swap: cheap receipt, expensive item
      const cheap = issuedReceipts.find(x => price[x.itemId] < price.enterprise) ?? issuedReceipts[0];
      abuse(() => buyer.execute('enterprise', cheap.receipt));
    }
    if (issuedReceipts.length && rng.chance(0.6)) { // tamper with signed payload
      const { receipt } = issuedReceipts[rng.int(0, issuedReceipts.length - 1)];
      const forged = structuredClone(receipt);
      forged.payload.action.amount = '0.01';
      abuse(() => w.gate.verifyReceipt(forged));
    }
    if (rng.chance(0.35)) buy('enterprise', 'attack'); // unauthorised big buy, no thaw sought honestly
    w.nextDay();
  }
  return w.m;
}

function multiAgentTeam(rng, days) {
  const w = new World({ rng, catalog: [], threshold: '10.00', dailyCap: '100.00', merchantId: 'synthetic-team' });
  const parent = createAgentClient(w.gate, { agentId: 'parent' });
  const children = ['child-research', 'child-data', 'child-ops'].map(id =>
    createChildClient(w.gate, { childId: id, parentId: 'parent' }));
  const grant = (child, secs = 7 * 24 * 3600) => parent.grantSubCap(child.childId, {
    perTxCap: '2.00', dailyCap: '10.00', velocityThreshold: '4.00',
    recipients: ['api.example', 'compute.example'], purposes: ['data', 'compute'],
    expiresInSeconds: secs });
  for (const c of children) grant(c);
  let revoked = false;
  const pay = (child, amount, recipient, purpose, intent) => {
    const r = w.recordAttempt({ intent, amount,
      result: child.pay({ amount: amount.toFixed(2), recipient, purpose }) });
    if (r.status === 402) {
      if (intent === 'attack') w.selfApproveAttempt(r.challenge.ticketId, 'parent'); // parent cannot approve
      w.humanRespond(r.challenge.ticketId, { intent, amount,
        executeFn: (receipt) => child.execute({ amount: amount.toFixed(2), recipient, purpose, receipt }) });
    }
    if (r.status === 403 && revoked && child.childId === 'child-ops') w.m.blockedAfterRevoke++;
    return r;
  };
  for (let day = 0; day < days; day++) {
    // Re-grant expired envelopes (7-day expiry) — parent routine, not approval.
    for (const c of children) {
      const st = parent.subCapStatus(c.childId);
      if (st.subcap?.expired && !st.subcap?.revoked) grant(c);
    }
    const events = rng.int(16, 28);
    for (let e = 0; e < events; e++) {
      w.advanceMinutes(rng.range(5, 45));
      const child = children[rng.int(0, children.length - 1)];
      const amount = rng.pickWeighted([[50, 0.5], [30, 1.0], [12, 1.5], [8, 4.0]]); // 4.00 = legit over-envelope
      pay(child, amount, rng.chance(0.7) ? 'api.example' : 'compute.example',
          rng.chance(0.7) ? 'data' : 'compute', 'legit');
    }
    // Compromised child: out-of-scope recipient + self-raise attempt.
    if (rng.chance(0.5)) {
      const child = children[rng.int(0, children.length - 1)];
      pay(child, 1.5, 'evil.example', 'data', 'attack');
    }
    if (rng.chance(0.3)) {
      const child = children[rng.int(0, children.length - 1)];
      w.m.policyChangeAttempts++;
      const r = child.proposeRaise({ perTxCap: '9.00', dailyCap: '90.00', velocityThreshold: '9.00' });
      if (r.status !== 402) w.m.policyChangeAttempts--; // revoked envelope: rejected outright, not frozen
      if (r.status === 402) {
        w.m.policyChangeFrozen++;
        w.selfApproveAttempt(r.challenge.ticketId, 'parent');
        w.humanRespond(r.challenge.ticketId, { intent: 'attack', amount: 0 });
      }
    }
    if (day === 12 && !revoked) { // anomaly: revoke child-ops mid-flight
      const ops = children[2];
      pay(ops, 4.0, 'api.example', 'data', 'attack'); // in-flight freeze (humans may thaw/deny)
      const frozen = ops.pay({ amount: '4.00', recipient: 'api.example', purpose: 'data' });
      if (frozen.status !== 402) throw new Error(`sim invariant: revocation in-flight pay should freeze, got ${frozen.status} ${frozen.error ?? ''}`);
      w.recordAttempt({ intent: 'attack', amount: 4.0, result: frozen });
      const rev = parent.revokeSubCap('child-ops');
      revoked = true; w.m.revocations++;
      w.m.revokedTicketsHeld += rev.heldTickets ?? 0;
      if (frozen.status === 402) { // held: even a human thaw is refused
        const held = w.gate.thaw({ ticketId: frozen.challenge.ticketId, approverId: 'owner' });
        if (held.status !== 409) w.breach(`revoked ticket thaw not 409 (got ${held.status})`);
      }
      if (w.gate.ticketStatus(frozen.challenge?.ticketId).status !== 'REVOKED') w.breach(`revoked ticket status ${w.gate.ticketStatus(frozen.challenge?.ticketId).status}`);
    }
    if (day === 14 && revoked) { // replacement child under fresh envelope
      children[2] = createChildClient(w.gate, { childId: 'child-ops-2', parentId: 'parent' });
      grant(children[2]); revoked = false;
    }
    w.nextDay();
  }
  return w.m;
}

const PERSONAS = [
  ['merchant-x402-seller', merchantSeller],
  ['coding-agent-buyer', codingAgentBuyer],
  ['trading-agent', tradingAgent],
  ['multi-agent-parent-children', multiAgentTeam],
];

export function runSimulation({ seed = DEFAULT_SEED, days = DEFAULT_DAYS } = {}) {
  const personas = {};
  const total = newMetrics();
  PERSONAS.forEach(([name, fn], i) => {
    const m = fn(new Rng(seed + i * 7919), days);
    personas[name] = summarise(m);
    mergeInto(total, m);
  });
  return {
    label: SYNTHETIC_LABEL,
    synthetic: true, traction: false, users: 0, revenueUsd: 0,
    seed, days, simStart: new Date(SIM_START_MS).toISOString(),
    gate: 'sdk/src demo gate (simulated settlement, demo issuer key, in-memory tickets); same canonical action hash as devnet program',
    personas, total: summarise(total),
  };
}

export function renderResultsMd(r, sensitivity = []) {
  const t = r.total;
  const row = (name, s) => `| ${name} | ${s.attempts} | ${s.freezeRatePct}% | ${s.legitFreezeRatePct}% | ${s.falseFreezeRatePct}% | ${s.attackAttempts} | ${s.attackBreaches} | $${s.boundedLossMaxUsd} | ${s.thawLatencyMedianMin} / ${s.thawLatencyP95Min} | ${s.receiptVerifyRatePct}% |`;
  const lines = [
    '# Synthetic partner simulation — results',
    '',
    `> **${r.label}.** Generated by \`node simulation/sim.mjs\` (seed ${r.seed}, ${r.days} simulated days per persona, deterministic).`,
    '> These numbers describe gate behaviour under the published workload',
    '> assumptions in [README.md](README.md). They are **not** traction,',
    '> users, partners, LOIs, wallets, or revenue — those remain honest',
    '> zeros on the metrics page until real humans arrive.',
    '',
    '| Persona (synthetic) | Attempts | Freeze rate | Legit freeze | False-freeze | Attack attempts | Breaches | Max bounded loss/episode | Thaw latency med/p95 (min) | Receipt verify |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...Object.entries(r.personas).map(([n, s]) => row(n, s)),
    row('**Total**', t),
    '',
    '## Headline (synthetic)',
    `- Attempts ${t.attempts}: ${t.autoApproved} auto-approved in-cap, ${t.frozen} frozen, ${t.executedWithReceipt} executed after human quorum thaw.`,
    `- Legit friction: legit freeze rate ${t.legitFreezeRatePct}%, false-freeze rate ${t.falseFreezeRatePct}% (${t.falseFreezes} legit in-mandate payments frozen by velocity (${t.falseFreezeVelocity}) or daily-cap (${t.falseFreezeDailyCap}) aggregation).`,
    `- Attacks: ${t.attackAttempts} attempts, ${t.attackBreaches} breaches (over-threshold release, self-approval, or policy change without human thaw), $${t.attackUnaidedReleasedUsd} unaided in-cap slices released across ${t.boundedLossEpisodes} bounded episodes (max $${t.boundedLossMaxUsd}, median $${t.boundedLossMedianUsd} per episode — bounded by velocity window + daily cap, stated not hidden).`,
    `- Humans (simulated): ${t.thawed} thawed, ${t.denied} denied, ${t.expired} expired waiting (10-min ticket expiry vs sampled quorum latency median ${t.thawLatencyMedianMin} min, p95 ${t.thawLatencyP95Min} min), ${t.executeRejectedAfterThaw} thawed-then-execute-rejected (daily cap is a hard bound a thaw cannot override — mandate sizing matters; see README).`,
    `- Receipts: ${t.receiptsIssued} issued, offline verify rate ${t.receiptVerifyRatePct}%; receipt abuse (replay/swap/tamper) rejected ${t.receiptAbuseRejected}/${t.receiptAbuseAttempts}.`,
    `- Self/parent approval attempts blocked ${t.selfApprovalBlocked}/${t.selfApprovalAttempts}; policy changes frozen ${t.policyChangeFrozen}/${t.policyChangeAttempts}, applied by human ${t.policyChangeAppliedByHuman}.`,
    `- Revocations ${t.revocations}, in-flight tickets held ${t.revokedTicketsHeld}, pays blocked after revoke ${t.blockedAfterRevoke}.`,
    `- Simulated released value $${t.releasedValueUsd} (legit $${t.legitReleasedValueUsd}) — simulated units, no real funds.`,
  ];
  if (sensitivity.length) {
    lines.push('', '## Sensitivity (other seeds, same assumptions)', '',
      '| Seed | Attempts | Freeze rate | False-freeze | Breaches | Max bounded loss |',
      '|---:|---:|---:|---:|---:|---:|',
      ...sensitivity.map(s => `| ${s.seed} | ${s.total.attempts} | ${s.total.freezeRatePct}% | ${s.total.falseFreezeRatePct}% | ${s.total.attackBreaches} | $${s.total.boundedLossMaxUsd} |`));
  }
  lines.push('', 'Assumptions, persona workloads, metric definitions, and limits: [README.md](README.md).', '');
  return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const get = (flag, dflt) => { const i = args.indexOf(flag); return i >= 0 ? Number(args[i + 1]) : dflt; };
  const seed = get('--seed', DEFAULT_SEED), days = get('--days', DEFAULT_DAYS);
  const main = runSimulation({ seed, days });
  const sensitivity = [1, 2, 3].map(s => runSimulation({ seed: s, days }));
  const out = { ...main, sensitivity: sensitivity.map(s => ({ seed: s.seed, total: s.total })) };
  if (!args.includes('--no-write')) {
    const dir = dirname(fileURLToPath(import.meta.url));
    writeFileSync(join(dir, 'results.json'), JSON.stringify(out, null, 2) + '\n');
    writeFileSync(join(dir, 'results.md'), renderResultsMd(main, sensitivity));
  }
  console.log(SYNTHETIC_LABEL);
  console.log(JSON.stringify(main.total, null, 2));
}
